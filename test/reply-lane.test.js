'use strict';

// Reply lane (2026-12-02): a reply that lands while a send run is sending no
// longer waits for the run to end. Key2Source (08:06) waited 5:50 and a
// 2026-11-27 reply waited 11:48 against a 5-minute target. The lane is a
// check-only pass beside the send run that reads incoming replies only, never
// moves a mailbox cursor and never judges sent mail or delivery notices.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  SEND_PHASE_MARKER, REPLY_LANE_IDLE_WAIT_MS,
  replyLaneEnabled, replyLaneMessages, replyLaneObservation, replyLaneMayPlan, replyLaneSenderIds,
  replyLaneVerdict, createReplyLane,
} = require('../integrations/reply-lane');
const { observeMailbox } = require('../integrations/gmail-mailbox-observer');
const { planMailboxEvents } = require('../integrations/mailbox-observation-events');

const root = path.join(__dirname, '..');
const readSource = file => fs.readFileSync(path.join(root, file), 'utf8').split('\r\n').join('\n');
const agentSrc = readSource('outreach-agent.js');
const serverSrc = readSource('server.js');

const SENDER = 'merrick@outreachplateau.co';
const lead = {
  id: 'l1', email: 'pat@examplestaffing.com', company: 'Example Staffing', emailStatus: 'emailed',
  emailStep: '2', senderInboxId: 'merrick', lastEmailedAt: '2026-11-20T15:00:00Z', notes: '',
};

const message = (id, { from, to = SENDER, text = '', at, labels = ['INBOX'], thread = 't1', headers = [], mimeType = 'text/plain', parts }) => ({
  id, threadId: thread, internalDate: String(Date.parse(at)), labelIds: labels,
  payload: { mimeType, headers: [{ name: 'From', value: from }, { name: 'To', value: to },
    { name: 'Subject', value: 'Re: staffing' }, { name: 'Message-ID', value: `<${id}@test>` }, ...headers],
  body: { data: Buffer.from(text).toString('base64url') }, ...(parts ? { parts } : {}) },
});

// The thread: our Touch 1, the prospect's out-of-office, then — during the send
// run — our automated Touch 2, a bounce for another send, and a real reply.
const ooo = message('in-ooo', { from: lead.email, text: 'I am out of the office until Monday.', at: '2026-11-21T16:00:00Z' });
const touch2 = message('out-touch2', { from: SENDER, to: lead.email, text: 'Following up on my note.',
  at: '2026-12-02T16:03:00Z', labels: ['SENT'] });
const bounce = message('dsn-1', { from: 'mailer-daemon@googlemail.com', text: 'Address not found: someone@else.com',
  at: '2026-12-02T16:04:00Z', thread: 't9' });
const gatewayNotice = message('dsn-2', { from: 'postmaster@corp.example', text: 'Delivery has failed',
  at: '2026-12-02T16:04:30Z', thread: 't8', headers: [{ name: 'Content-Type', value: 'multipart/report; report-type=delivery-status' }] });
const draft = message('draft-1', { from: SENDER, to: lead.email, text: 'draft', at: '2026-12-02T16:05:00Z', labels: ['DRAFT'] });
const reply = message('in-reply', { from: `Pat <${lead.email}>`, text: 'May I know what industry you are targeting?',
  at: '2026-12-02T16:06:00Z' });

function mailbox(messages, threadMessages) {
  const gmail = { users: {
    getProfile: async () => ({ data: { historyId: '500', emailAddress: SENDER } }),
    history: { list: async () => ({ data: { historyId: '501',
      history: messages.map(m => ({ messagesAdded: [{ message: { id: m.id, threadId: m.threadId, labelIds: m.labelIds } }] })) } }) },
    messages: { get: async p => ({ data: messages.find(m => m.id === p.id) }) },
    threads: { get: async () => ({ data: { messages: threadMessages } }) },
  } };
  const input = { gmail, leads: [lead], activities: [
    { eventId: 'gmail-send:t1', eventType: 'initial_email_sent', sourceLeadId: lead.id, leadId: `CE-${lead.id}`,
      email: lead.email, occurredAt: '2026-11-20T15:00:00Z', metadata: JSON.stringify({ gmailThreadId: 't1', gmailMessageId: 'out-touch1', senderInboxId: 'merrick' }) },
    { eventId: 'gmail-reply:in-ooo', eventType: 'gmail_reply_out_of_office', sourceLeadId: lead.id, leadId: `CE-${lead.id}`,
      email: lead.email, occurredAt: '2026-11-21T16:00:00Z', metadata: JSON.stringify({ gmailThreadId: 't1', gmailMessageId: 'in-ooo', senderInboxId: 'merrick' }) },
  ], senderInboxId: 'merrick', senderEmail: SENDER, historyId: '500',
  lastSuccessfulObservationAt: '2026-12-02T16:01:00Z', now: new Date('2026-12-02T16:07:00Z') };
  return { gmail, input };
}

test('the lane judges incoming replies only: no sent mail, drafts or delivery notices', () => {
  const kept = replyLaneMessages([touch2, bounce, gatewayNotice, draft, reply, ooo]).map(m => m.id);
  assert.deepEqual(kept, ['in-reply', 'in-ooo']);
  assert.deepEqual(replyLaneMessages(undefined), []);
  const observed = { mode: 'history', messages: [touch2, reply], unavailable: [{ id: 'gone' }], recovered: true, nextHistoryId: '501' };
  const lane = replyLaneObservation(observed);
  assert.deepEqual(lane.messages.map(m => m.id), ['in-reply']);
  assert.deepEqual(lane.unavailable, [], 'gap evidence stays with the regular check');
  assert.equal(lane.recovered, false, 'catch-up evidence stays with the regular check');
  assert.equal(observed.messages.length, 2, 'the observation itself is not modified');
});

test('the send run\'s own unrecorded send would be misfiled as a person\'s reply; the lane never sees it', async () => {
  const thread = [ooo, touch2, reply];
  const { gmail, input } = mailbox([touch2, bounce, reply], thread);
  const observed = await observeMailbox(input);
  assert.ok(replyLaneMayPlan(observed), 'a plain incremental read');

  // Why the lane must not read sent mail: Touch 2 is in a thread with an
  // inbound message (the OOO) and the send run has not recorded it yet.
  const full = await planMailboxEvents({ ...input, gmail, observation: observed });
  assert.ok(full.events.some(event => event.eventType === 'human_response_sent'),
    'a full read beside a send run would record our automated Touch 2 as a manual reply');

  const lane = await planMailboxEvents({ ...input, gmail, observation: replyLaneObservation(observed) });
  assert.ok(!lane.events.some(event => event.eventType === 'human_response_sent'));
  assert.ok(!lane.events.some(event => /bounce|delivery/.test(event.eventType)), 'no bounce is judged mid-run');
  assert.deepEqual(lane.replies.map(item => item.message.id), ['in-reply'], 'the prospect reply is handled now');
  assert.ok(lane.events.some(event => event.eventId === 'gmail-reply:in-reply'));
});

test('the lane reads only a plain incremental observation', () => {
  assert.equal(replyLaneMayPlan({ mode: 'history', trustworthy: true }), true);
  assert.equal(replyLaneMayPlan({ mode: 'bootstrap' }), false);
  assert.equal(replyLaneMayPlan({ mode: 'history', recovery: { active: true } }), false);
  assert.equal(replyLaneMayPlan({ mode: 'history', recovered: true }), false);
  assert.equal(replyLaneMayPlan({ mode: 'history', historyIncomplete: true }), false);
  assert.equal(replyLaneMayPlan({ mode: 'history', trustworthy: false }), false);
});

test('switch and inbox list', () => {
  assert.equal(replyLaneEnabled({}), true, 'on unless switched off');
  assert.equal(replyLaneEnabled({ SCALELAB_REPLY_LANE_ENABLED: 'false' }), false);
  assert.equal(replyLaneEnabled({ SCALELAB_REPLY_LANE_ENABLED: ' FALSE ' }), false);
  assert.equal(replyLaneEnabled({ SCALELAB_REPLY_LANE_ENABLED: 'true' }), true);
  assert.deepEqual([...replyLaneSenderIds({ REPLY_LANE_SENDER_IDS: 'merrick, zoe,,dave ' })], ['merrick', 'zoe', 'dave']);
  assert.equal(replyLaneSenderIds({}).size, 0);
});

const sending = { running: true, childActive: true, kind: 'send', dryRun: false, sendPhaseAt: '2026-12-02T16:02:10Z' };

test('a lane starts only beside a live send run that has finished checking replies', () => {
  const ids = ['merrick'];
  assert.deepEqual(replyLaneVerdict({ agent: sending, senderIds: ids }), { start: true, reason: 'send_phase' });
  assert.equal(replyLaneVerdict({ enabled: false, agent: sending, senderIds: ids }).reason, 'disabled');
  assert.equal(replyLaneVerdict({ agent: sending, laneRunning: true, senderIds: ids }).reason, 'lane_running');
  assert.equal(replyLaneVerdict({ agent: { running: false }, senderIds: ids }).reason, 'no_send_run');
  assert.equal(replyLaneVerdict({ agent: { ...sending, childActive: false }, senderIds: ids }).reason, 'no_send_run',
    'a lane alone never starts another lane');
  assert.equal(replyLaneVerdict({ agent: { ...sending, kind: 'check' }, senderIds: ids }).reason, 'not_a_live_send_run',
    'a check-only pass owns the cursor; the probe simply retries after it');
  assert.equal(replyLaneVerdict({ agent: { ...sending, dryRun: true }, senderIds: ids }).reason, 'not_a_live_send_run');
  assert.equal(replyLaneVerdict({ agent: { ...sending, sendPhaseAt: null }, senderIds: ids }).reason,
    'send_run_still_checking_replies', 'the run is still observing and writing its cursor');
  assert.equal(replyLaneVerdict({ agent: sending, senderIds: [] }).reason, 'no_inboxes');
});

function fakeSpawner() {
  const spawned = [];
  return { spawned, spawnProcess: env => {
    const child = new EventEmitter();
    child.killed = null;
    child.kill = signal => { child.killed = signal; };
    spawned.push({ env, child });
    return child;
  } };
}

test('the lane process: check-only env, one at a time, slot released on exit', async () => {
  const { spawned, spawnProcess } = fakeSpawner();
  let agent = { ...sending };
  const exits = [];
  const lane = createReplyLane({ spawnProcess, readAgent: () => agent, onExit: code => exits.push(code), env: {},
    now: () => new Date('2026-12-02T16:06:40Z') });

  assert.equal(lane.start(['merrick', 'zoe', 'merrick', '']).start, true);
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].env, { DRY_RUN: 'false', CHECK_ONLY: 'true', REPLY_LANE: 'true',
    FAST_REPLY_TRIGGER: 'true', REPLY_LANE_SENDER_IDS: 'merrick,zoe' });
  assert.equal(lane.running, true);
  assert.deepEqual(lane.snapshot(), { running: true, startedAt: '2026-12-02T16:06:40.000Z', exitCode: null, inboxes: 2 });
  assert.equal(lane.start(['merrick']).reason, 'lane_running');
  assert.equal(spawned.length, 1, 'never two lanes');

  const waiting = lane.idle(60000);
  spawned[0].child.emit('exit', 0);
  assert.equal(await waiting, true);
  assert.deepEqual(exits, [0]);
  assert.equal(lane.running, false);
  spawned[0].child.emit('exit', 0);
  assert.deepEqual(exits, [0], 'exit is handled once');
  assert.equal(await lane.idle(10), true, 'idle at once when no lane runs');

  agent = { ...sending, sendPhaseAt: null };
  assert.equal(lane.start(['merrick']).start, false);
  assert.equal(spawned.length, 1);
});

test('a lane that cannot start, a stop, a wait that times out, and the switch', async () => {
  const { spawned, spawnProcess } = fakeSpawner();
  const exits = [];
  const lane = createReplyLane({ spawnProcess, readAgent: () => sending, onExit: code => exits.push(code), env: {} });
  lane.start(['merrick']);
  spawned[0].child.emit('error', new Error('spawn failed'));
  assert.equal(lane.running, false, 'an error with no exit still frees the lane');
  assert.deepEqual(exits, [null]);

  lane.start(['merrick']);
  assert.equal(await lane.idle(5), false, 'the wait gives up');
  lane.stop();
  assert.equal(spawned[1].child.killed, 'SIGTERM');
  spawned[1].child.emit('exit', null);
  assert.equal(lane.running, false);

  const off = createReplyLane({ spawnProcess, readAgent: () => sending, env: { SCALELAB_REPLY_LANE_ENABLED: 'false' } });
  assert.equal(off.start(['merrick']).reason, 'disabled');
  assert.equal(spawned.length, 2);
  assert.equal(REPLY_LANE_IDLE_WAIT_MS, 4 * 60 * 1000);
});

test('agent: the lane is a live check-only pass that stops before the cursor, watchdog and bounce passes', () => {
  const inner = agentSrc.slice(agentSrc.indexOf('async function runInner()'));
  assert.match(inner, /if \(REPLY_LANE && \(!CHECK_ONLY \|\| DRY_RUN\)\) throw new Error\('REPLY_LANE requires a live CHECK_ONLY pass'\);/);
  const outboundPass = agentSrc.slice(agentSrc.indexOf('async function runHumanOutboundPass('));
  assert.match(outboundPass, /^async function runHumanOutboundPass\(leads, activitiesForCycle, sender = null, \{ candidateOnly = false \} = \{\}\) \{\n(?:\s*\/\/.*\n)+\s+if \(REPLY_LANE\) return \{ ok: true, written: 0, inspected: 0, skipped: 'reply_lane', senders: \[\] \};\n\s+if \(!sender\) \{/,
    'the lane never scans sent mail, before any mailbox is touched');
  const laneReturn = inner.indexOf('if (REPLY_LANE) {');
  const laneBlock = inner.slice(laneReturn, inner.indexOf('return;', laneReturn));
  assert.match(laneBlock, /await runReplyCheckPass\(all, todaySent, outbound\.ok, ownershipActivities, replyLaneSenderIds\(\),\n\s+\{ advanceCheckpoint: false, inboundOnly: true \}\);/);
  const returned = laneReturn + laneBlock.length;
  for (const later of ['const replyObservation = await runReplyCheckPass(all, todaySent, outbound.ok, ownershipActivities);',
    'orphanedHumanReplies(watch)', 'await runLateReplyCheckPass(', 'await runBounceCheckPass(',
    'await commitMailboxObservationCheckpoints(replyObservation);']) {
    assert.ok(laneReturn > 0 && returned < inner.indexOf(later), `the lane returns before ${later}`);
  }
  // The send run announces its send phase only after its cursor is committed,
  // and a check-only pass never announces one.
  const commit = inner.indexOf('await commitMailboxObservationCheckpoints(replyObservation);');
  const marker = inner.indexOf('if (!DRY_RUN && !CHECK_ONLY) console.log(SEND_PHASE_MARKER);');
  assert.ok(commit > 0 && marker > commit && marker < inner.indexOf('if (CHECK_ONLY) {', commit));
  assert.equal(agentSrc.split('SEND_PHASE_MARKER').length - 1, 2, 'imported once, printed once');
});

test('agent: in the lane the reply pass routes ScaleLab replies but never writes observer state', () => {
  const pass = agentSrc.slice(agentSrc.indexOf('async function runReplyCheckPass'),
    agentSrc.indexOf('async function runScaleLabReplyCycle'));
  assert.match(pass, /const scaleLab = !DRY_RUN && \(advanceCheckpoint \|\| inboundOnly\) \? routingConfig\(\) : null;/);
  assert.match(pass, /observation: inboundOnly \? replyLaneObservation\(observed\) : observed,/);
  assert.match(pass, /if \(inboundOnly && !replyLaneMayPlan\(observed\)\) \{/);
  assert.match(pass, /if \(inboundOnly && \(!gmailObservationHistoryBySender\.get\(sender\.id\)\n\s+\|\| \(gmailObservationDetailsBySender\.get\(sender\.id\) \|\| \{\}\)\.recovery\)\) \{/);
  // Every observer-state write in the pass is behind advanceCheckpoint.
  const writes = [...pass.matchAll(/persistGmailObservationState\(/g)].map(match => pass.slice(Math.max(0, match.index - 220), match.index));
  assert.equal(writes.length, 2);
  for (const before of writes) assert.match(before, /advanceCheckpoint/);
  // Conversations in a mailbox the lane did not read are not routed by it.
  assert.match(pass, /if \(inboundOnly\) \{\n\s+for \(const sender of GMAIL_SENDERS\) if \(!observedStateBySender\.has\(sender\.id\)\) failedSenderIds\.add\(sender\.id\);/);
});

test('server: the probe starts a lane only when a check-only pass cannot start, and only commits a lane that started', () => {
  const cron = serverSrc.slice(serverSrc.indexOf('const probe = await fastReplyProbe();'));
  const guard = cron.indexOf('upcomingSendTick(new Date())');
  const check = cron.indexOf("if (spawnAgentCheckOnly({ FAST_REPLY_TRIGGER: 'true' })) probe.commit();");
  const lane = cron.indexOf('const lane = replyLane.start(fastReplyInboxes().map(inbox => inbox.id));');
  assert.ok(guard > 0 && guard < check && check < lane, 'quiet period first, then a check-only pass, then a lane');
  const laneBlock = cron.slice(lane, cron.indexOf('} else probe.commit();'));
  assert.match(laneBlock, /if \(lane\.start\) \{\n\s+console\.log\('\[fast-reply\] send run in progress; reply lane started beside it'\);\n\s+probe\.commit\(\);\n\s+\} else \{/);
  assert.equal(laneBlock.split('probe.commit()').length - 1, 1, 'a lane that did not start leaves the messages for the next probe');
});

test('server: the agent slot stays busy until the send run and its lane have both exited', () => {
  assert.match(serverSrc, /\/\/ A reply lane still running keeps the slot until it exits \(replyLane\.onExit\)\.\n\s+agentState\.running  = replyLane\.running;/);
  assert.match(serverSrc, /onExit: code => \{\n\s+console\.log\(`\[reply-lane\] finished \(exit \$\{code\}\)`\);\n\s+if \(!agentChild\) agentState\.running = false;/);
  assert.match(serverSrc, /agentState\.kind      = extraEnv\.CHECK_ONLY === 'true' \|\| extraEnv\.PLACEMENT_TEST_LABEL \? 'check' : 'send';/);
  assert.match(serverSrc, /if \(agentState\.kind === 'send' && !agentState\.sendPhaseAt && lines\.some\(l => l\.includes\(SEND_PHASE_MARKER\)\)\) \{/);
  assert.match(serverSrc, /readAgent: \(\) => \(\{ running: agentState\.running, childActive: Boolean\(agentChild\), kind: agentState\.kind,/);
  assert.match(serverSrc, /if \(agentChild\) agentChild\.kill\('SIGTERM'\);\n\s+replyLane\.stop\(\);/, 'Stop stops the lane too');
  // The lane's process is a plain check-only agent with no IPC channel: the
  // sender pause message is for the send run only.
  const spawnBlock = serverSrc.slice(serverSrc.indexOf('const replyLane = createReplyLane({'), serverSrc.indexOf('readAgent: () =>'));
  assert.match(spawnBlock, /stdio: \['ignore', 'pipe', 'pipe'\]/);
  // Its output interleaves with the send run's, so every line is labelled.
  assert.match(spawnBlock, /sink\.write\(`\$\{prefix\}\$\{line\}\\n`\);/);
  assert.doesNotMatch(spawnBlock, /\.pipe\(process\.std(?:out|err)\)/);
});

test('server: a send window or :15/:45 check waits for a lane instead of being skipped', () => {
  for (const label of ['scheduled outreach run', 'scheduled Jole outreach run']) {
    const at = serverSrc.indexOf(`await waitForReplyLane('${label}');`);
    assert.ok(at > 0, label);
    const busy = serverSrc.indexOf('if (agentState.running || automationLaunchReserved) {', at);
    assert.ok(busy > at && busy - at < 120, `${label}: the wait comes right before the busy check`);
  }
  const checkCron = serverSrc.slice(serverSrc.indexOf("cron.schedule('15,45 * * * *', async () => {"));
  const due = checkCron.indexOf('const lateReplyDue = isDailyLateReplyWindow();');
  const wait = checkCron.indexOf("await waitForReplyLane('check-only pass');");
  assert.ok(due > 0 && wait > due, 'the 12:15 late-reply window is read before any wait');
  assert.match(serverSrc, /async function waitForReplyLane\(label\) \{\n\s+if \(!replyLane\.running \|\| agentChild\) return;/,
    'only a lane alone is waited for; a send run still running is the existing skip');
  // The scheduler's own rule is unchanged: a busy tick is skipped, never replayed.
  assert.match(serverSrc, /reason: 'prior_run_active', activeRunStartedAt: agentState\.startedAt/);
});

test('the marker the server watches is the one the agent prints', () => {
  assert.equal(SEND_PHASE_MARKER, '[send-run] reply observation committed; send phase starting');
  assert.match(serverSrc, /const \{ SEND_PHASE_MARKER, REPLY_LANE_IDLE_WAIT_MS, createReplyLane \} = require\('\.\/integrations\/reply-lane'\);/);
  assert.match(agentSrc, /const \{ SEND_PHASE_MARKER, replyLaneObservation, replyLaneMayPlan, replyLaneSenderIds \} = require\('\.\/integrations\/reply-lane'\);/);
});
