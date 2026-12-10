'use strict';
// Fast-reply trigger filter (2026-12-09): only mail the check-only pass can tie
// to a lead starts a pass. Fake data only (example.test / example.com).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createReplyCandidateFilter, buildSenderIndex, classifyMessage, CANDIDATE_HEADERS } = require('../integrations/fast-reply-candidate');
const { createReplyProbe } = require('../integrations/gmail-reply-probe');
const { matchMailboxMessages } = require('../integrations/gmail-mailbox-observer');
const { fastReplyConfig } = require('../integrations/scalelab-fast-reply');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const headers = map => Object.entries(map).map(([name, value]) => ({ name, value }));
const msg = ({ id = 'm1', threadId = 't-other', from, extra = {}, body = '' } = {}) => ({
  id, threadId, labelIds: ['INBOX', 'UNREAD'], internalDate: String(Date.parse('2026-12-09T18:00:00Z')),
  payload: { mimeType: 'text/plain', headers: headers({ ...(from === undefined ? {} : { From: from }), Subject: 'Re: hello', ...extra }),
    body: body ? { data: Buffer.from(body).toString('base64url') } : {} },
});

const LEADS = [
  { id: 'L1', email: 'Pat.Lead@Example.test', lastEmailedAt: '2026-12-08T16:00:00Z' },
  { id: 'L2', email: 'sam.lead@example.test', lastEmailedAt: '2026-12-08T16:00:00Z' },
];
const ACTIVITIES = [
  { eventId: 'e1', sourceLeadId: 'L1', eventType: 'initial_email_sent',
    metadata: JSON.stringify({ senderInboxId: 'outbox_a', gmailThreadId: 't-lead-1', rfcMessageId: '<cold-1@mail.example.com>' }) },
  { eventId: 'e2', sourceLeadId: 'L2', eventType: 'follow_up_sent',
    metadata: { senderInboxId: 'outbox_a', gmailThreadId: 't-lead-2', rfcMessageId: 'cold-2@mail.example.com' } },
  { eventId: 'e3', sourceLeadId: 'L2', eventType: 'note', metadata: '{not json' },
];
const DATASET = { leads: LEADS, activities: ACTIVITIES };

// ── the verdict ──────────────────────────────────────────────────────────────
test('C1. the index holds lead addresses, our threads and our Message-IDs, and skips bad rows', () => {
  const index = buildSenderIndex({ ...DATASET, leads: [...LEADS, { id: 'L3', email: '' }, { id: 'L4', email: 'not-an-address' }] });
  assert.deepEqual([...index.emails].sort(), ['pat.lead@example.test', 'sam.lead@example.test']);
  assert.deepEqual([...index.threads].sort(), ['t-lead-1', 't-lead-2']);
  assert.equal(index.rfcIds.size, 2);
});

test('C2. a lead address, one of our threads, a reply to our Message-ID or a delivery notice starts a pass', () => {
  const index = buildSenderIndex(DATASET);
  const verdict = message => classifyMessage(message, index);
  assert.deepEqual(verdict(msg({ from: 'Pat Lead <PAT.LEAD@example.test>' })), { candidate: true, reason: 'lead_address' });
  assert.deepEqual(verdict(msg({ from: 'colleague@example.test', threadId: 't-lead-1' })), { candidate: true, reason: 'lead_thread' });
  assert.deepEqual(verdict(msg({ from: 'colleague@example.test', extra: { 'In-Reply-To': '<cold-2@mail.example.com>' } })),
    { candidate: true, reason: 'lead_reference' });
  assert.deepEqual(verdict(msg({ from: 'colleague@example.test', extra: { References: '<x@y.example> <cold-1@mail.example.com>' } })),
    { candidate: true, reason: 'lead_reference' });
  assert.deepEqual(verdict(msg({ from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>' })), { candidate: true, reason: 'delivery_notice' });
  assert.deepEqual(verdict(msg({ from: 'gateway@relay.example.com', extra: { 'Content-Type': 'multipart/report; report-type=delivery-status; boundary=x' } })),
    { candidate: true, reason: 'delivery_notice' });
});

test('C3. mail from anyone else waits for the :15/:45 pass; every doubt counts the message', () => {
  const index = buildSenderIndex(DATASET);
  assert.deepEqual(classifyMessage(msg({ from: 'Warm Up <hello@warmup-pool.example.com>' }), index), { candidate: false, reason: 'no_lead_match' });
  assert.deepEqual(classifyMessage(msg({ from: 'news@vendor.example.com', extra: { References: '<other@vendor.example.com>' } }), index),
    { candidate: false, reason: 'no_lead_match' });
  assert.deepEqual(classifyMessage(msg({}), index), { candidate: true, reason: 'no_from' });
  assert.deepEqual(classifyMessage(msg({ from: 'hello@warmup-pool.example.com' }), null), { candidate: true, reason: 'index_unavailable' });
});

test('C7. a message deleted before it could be read starts a pass only in one of our lead threads', () => {
  const index = buildSenderIndex(DATASET);
  assert.deepEqual(classifyMessage({ id: 'g1', threadId: 't-lead-1', deleted: true }, index), { candidate: true, reason: 'deleted_in_lead_thread' });
  assert.deepEqual(classifyMessage({ id: 'g2', threadId: 't-warm', deleted: true }, index), { candidate: false, reason: 'deleted_outside_lead_threads' });
  assert.deepEqual(classifyMessage({ id: 'g3', threadId: '', deleted: true }, index), { candidate: false, reason: 'deleted_outside_lead_threads' });
  assert.deepEqual(classifyMessage({ id: 'g4', threadId: 't-warm', deleted: true }, null), { candidate: true, reason: 'index_unavailable' });
});

test('C4. whatever the check-only pass would tie to a lead, the filter also lets through', () => {
  // The observer's own matcher on the same messages: a direct reply, a
  // colleague in our thread, a reply carrying only our Message-ID, a bounce,
  // and two warm-up messages.
  const messages = [
    msg({ id: 'direct', from: 'pat.lead@example.test' }),
    msg({ id: 'thread', from: 'boss@example.test', threadId: 't-lead-2' }),
    msg({ id: 'rfc', from: 'boss2@example.test', threadId: 't-new', extra: { 'In-Reply-To': '<cold-1@mail.example.com>' } }),
    msg({ id: 'bounce', from: 'mailer-daemon@googlemail.com', threadId: 't-b',
      body: 'Address not found. Your message to sam.lead@example.test could not be delivered. 550 5.1.1' }),
    msg({ id: 'warm1', from: 'a@warmup-pool.example.com', threadId: 't-w1' }),
    msg({ id: 'warm2', from: 'b@warmup-pool.example.com', threadId: 't-w2', extra: { References: '<w@warmup-pool.example.com>' } }),
  ];
  const index = buildSenderIndex(DATASET);
  for (const message of messages) {
    const observed = matchMailboxMessages([message], { leads: LEADS, activities: ACTIVITIES, senderInboxId: 'outbox_a', senderEmail: 'me@outbox.example.com' });
    const attributed = observed.replies.size + observed.bounces.size + observed.senderAuthFailures.size + observed.deliveryNotices.size > 0;
    const { candidate } = classifyMessage(message, index);
    if (attributed) assert.equal(candidate, true, `${message.id}: the check-only pass would act on it, so it must start a pass`);
    if (message.id.startsWith('warm')) {
      assert.equal(attributed, false, `${message.id}: the check-only pass ignores it`);
      assert.equal(candidate, false, `${message.id}: so it must not start a pass`);
    }
  }
  const attributedIds = messages.filter(message => {
    const observed = matchMailboxMessages([message], { leads: LEADS, activities: ACTIVITIES, senderInboxId: 'outbox_a', senderEmail: 'me@outbox.example.com' });
    return observed.replies.size + observed.bounces.size > 0;
  }).map(message => message.id);
  assert.deepEqual(attributedIds, ['direct', 'thread', 'rfc', 'bounce'], 'the fixture exercises every attribution path');
});

// ── the index refresh ────────────────────────────────────────────────────────
test('C5. the snapshot is read at most once per 10 minutes, and parallel verdicts share one read', async () => {
  let clock = 0;
  let loads = 0;
  const filter = createReplyCandidateFilter({ loadDataset: async () => { loads += 1; return DATASET; }, now: () => clock });
  const warm = msg({ from: 'a@warmup-pool.example.com' });
  await Promise.all([filter(warm), filter(warm), filter(warm)]);
  assert.equal(loads, 1);
  clock += 9 * 60 * 1000;
  await filter(warm);
  assert.equal(loads, 1, 'still fresh');
  clock += 2 * 60 * 1000;
  await filter(warm);
  assert.equal(loads, 2, 'rebuilt after 10 minutes');
});

test('C6. a failed or empty snapshot counts every message, keeps a previous index, and is retried after 10 minutes, not every probe', async () => {
  let clock = 0;
  let loads = 0;
  let next = () => { throw new Error('sheets unavailable'); };
  const logs = [];
  const filter = createReplyCandidateFilter({ loadDataset: async () => { loads += 1; return next(); }, now: () => clock, log: line => logs.push(line) });
  const warm = msg({ from: 'a@warmup-pool.example.com' });
  assert.deepEqual(await filter(warm), { candidate: true, reason: 'index_unavailable' });
  assert.match(logs[0], /lead index unavailable \(sheets unavailable\); counting every new message/);
  clock += 2 * 60 * 1000;
  await filter(warm);
  assert.equal(loads, 1, 'no reload on the next probe');
  next = () => ({ leads: [], activities: [] });
  clock += 9 * 60 * 1000;
  assert.equal((await filter(warm)).candidate, true, 'an empty snapshot never filters');
  assert.equal(loads, 2);
  next = () => DATASET;
  clock += 11 * 60 * 1000;
  assert.equal((await filter(warm)).candidate, false, 'a good snapshot filters');
  next = () => { throw new Error('later outage'); };
  clock += 11 * 60 * 1000;
  assert.equal((await filter(warm)).candidate, false, 'the previous index is kept through an outage');
  assert.match(logs.at(-1), /using the previous index/);
});

// ── the probe ────────────────────────────────────────────────────────────────
function fakeGmail({ history, messages, failGet = new Set(), gone = new Set() }) {
  const calls = { get: [] };
  const gmail = { users: {
    getProfile: async () => ({ data: { historyId: '100' } }),
    history: { list: async () => ({ data: history() }) },
    messages: { get: async params => {
      calls.get.push(params);
      if (failGet.has(params.id)) { const error = new Error('rate'); error.code = 429; throw error; }
      if (gone.has(params.id)) { const error = new Error('Requested entity was not found.'); error.code = 404; throw error; }
      return { data: messages[params.id] };
    } },
  } };
  return { gmail, calls };
}

test('P2. with the filter, warm-up mail is reported as nonLead and committed; a lead reply still starts a pass', async () => {
  const messages = {
    w1: msg({ id: 'w1', from: 'a@warmup-pool.example.com' }),
    r1: msg({ id: 'r1', from: 'pat.lead@example.test' }),
  };
  let added = [];
  const { gmail, calls } = fakeGmail({ messages, history: () => ({ historyId: String(101 + added.length), history: [{ messagesAdded: added }] }) });
  const filter = createReplyCandidateFilter({ loadDataset: async () => DATASET });
  const logs = [];
  const probe = createReplyProbe({ listInboxes: () => [{ id: 'outbox_a' }], gmailFor: () => gmail, isReplyCandidate: filter,
    candidateHeaders: CANDIDATE_HEADERS, log: line => logs.push(line) });
  (await probe()).commit();                                         // initialize
  added = [{ message: { id: 'w1', threadId: 't-w', labelIds: ['INBOX'] } },
    { message: { id: 's1', labelIds: ['SENT'] } }, { message: { id: 'd1', labelIds: ['DRAFT'] } }];
  const quiet = await probe();
  assert.equal(quiet.newInbound, 0);
  assert.equal(quiet.nonLead, 1);
  assert.match(logs.at(-1), /^\[fast-reply\] 1 new message\(s\) not from a lead; left for the :15\/:45 check-only pass$/);
  assert.deepEqual(calls.get.map(call => call.id), ['w1'], 'SENT and DRAFT are never read');
  assert.deepEqual(calls.get[0], { userId: 'me', id: 'w1', format: 'metadata', metadataHeaders: CANDIDATE_HEADERS });
  quiet.commit();
  added = [{ message: { id: 'w1', threadId: 't-w', labelIds: ['INBOX'] } }, { message: { id: 'r1', threadId: 't-r', labelIds: ['INBOX'] } }];
  const reply = await probe();
  assert.equal(reply.newInbound, 1);
  assert.equal(reply.nonLead, 1);
  assert.deepEqual(calls.get.map(call => call.id), ['w1', 'r1'], 'a verdict already reached is not read again');
});

test('P3. an unreadable message counts and is read again next time; a page overflow still counts', async () => {
  const messages = { x1: msg({ id: 'x1', from: 'a@warmup-pool.example.com' }) };
  const failGet = new Set(['x1']);
  let page = null;
  const { gmail, calls } = fakeGmail({ messages, failGet,
    history: () => ({ historyId: '102', nextPageToken: page, history: [{ messagesAdded: [{ message: { id: 'x1', labelIds: ['INBOX'] } }] }] }) });
  const logs = [];
  const probe = createReplyProbe({ listInboxes: () => [{ id: 'outbox_a' }], gmailFor: () => gmail,
    isReplyCandidate: createReplyCandidateFilter({ loadDataset: async () => DATASET }), candidateHeaders: CANDIDATE_HEADERS, log: line => logs.push(line) });
  (await probe()).commit();
  assert.equal((await probe()).newInbound, 1, 'counted when it cannot be read');
  assert.match(logs[0], /could not read a new message \(429\); counting it/);
  failGet.clear();
  const second = await probe();
  assert.equal(second.newInbound, 0, 'read on the next probe and found not to be from a lead');
  assert.equal(calls.get.length, 2);
  page = 'more';
  assert.equal((await probe()).newInbound, 1, 'more than one page of history still starts a pass');
});

test('P5. deleted warm-up mail is reported as deleted and not read again; deleted mail in a lead thread still starts a pass', async () => {
  const gone = new Set(['g1', 'g2']);
  let added = [];
  const { gmail, calls } = fakeGmail({ messages: {}, gone, history: () => ({ historyId: String(101 + added.length), history: [{ messagesAdded: added }] }) });
  const logs = [];
  const probe = createReplyProbe({ listInboxes: () => [{ id: 'outbox_a' }], gmailFor: () => gmail,
    isReplyCandidate: createReplyCandidateFilter({ loadDataset: async () => DATASET }), candidateHeaders: CANDIDATE_HEADERS, log: line => logs.push(line) });
  (await probe()).commit();
  added = [{ message: { id: 'g1', threadId: 't-warm', labelIds: ['INBOX'] } }];
  const warm = await probe();
  assert.equal(warm.newInbound, 0, 'deleted warm-up mail does not start a pass');
  assert.equal(warm.deleted, 1);
  assert.equal(warm.nonLead, 0);
  assert.equal(warm.errors, 0);
  assert.deepEqual(logs, ['[fast-reply] 1 new message(s) deleted before they could be read, none in a lead thread; left for the :15/:45 check-only pass']);
  warm.commit();
  assert.equal((await probe()).deleted, 1, 'the cached verdict is reused');
  assert.equal(calls.get.length, 1, 'a deleted message is not read again');
  added = [{ message: { id: 'g1', threadId: 't-warm', labelIds: ['INBOX'] } }, { message: { id: 'g2', threadId: 't-lead-2', labelIds: ['INBOX'] } }];
  const lead = await probe();
  assert.equal(lead.newInbound, 1, 'a deleted message in one of our lead threads starts a pass');
  assert.equal(lead.deleted, 1);
});

test('P6. without a lead index a deleted message still counts', async () => {
  const { gmail } = fakeGmail({ messages: {}, gone: new Set(['g1']),
    history: () => ({ historyId: '102', history: [{ messagesAdded: [{ message: { id: 'g1', threadId: 't-warm', labelIds: ['INBOX'] } }] }] }) });
  const probe = createReplyProbe({ listInboxes: () => [{ id: 'outbox_a' }], gmailFor: () => gmail,
    isReplyCandidate: createReplyCandidateFilter({ loadDataset: async () => { throw new Error('snapshot down'); } }), candidateHeaders: CANDIDATE_HEADERS });
  (await probe()).commit();
  const summary = await probe();
  assert.equal(summary.newInbound, 1);
  assert.equal(summary.deleted, 0);
});

test('P4. without the filter the probe never reads a message and counts every new INBOX message', async () => {
  let reads = 0;
  const gmail = { users: {
    getProfile: async () => ({ data: { historyId: '100' } }),
    history: { list: async () => ({ data: { historyId: '101', history: [{ messagesAdded: [{ message: { id: 'w1', labelIds: ['INBOX'] } }] }] } }) },
    messages: { get: async () => { reads += 1; return { data: {} }; } },
  } };
  const probe = createReplyProbe({ listInboxes: () => [{ id: 'outbox_a' }], gmailFor: () => gmail });
  (await probe()).commit();
  const summary = await probe();
  assert.equal(summary.newInbound, 1);
  assert.equal(summary.nonLead, 0);
  assert.equal(reads, 0);
});

// ── wiring and read-only guarantees ──────────────────────────────────────────
test('W1. the filter is on unless SCALELAB_FAST_REPLY_LEAD_FILTER=false', () => {
  assert.equal(fastReplyConfig({}).leadFilter, true);
  assert.equal(fastReplyConfig({ SCALELAB_FAST_REPLY_LEAD_FILTER: 'true' }).leadFilter, true);
  assert.equal(fastReplyConfig({ SCALELAB_FAST_REPLY_LEAD_FILTER: 'false' }).leadFilter, false);
});

test('W2. the server gives the probe the filter, fed by the cached outreach snapshot; the trigger code is unchanged', () => {
  const server = read('server.js');
  const block = server.slice(server.indexOf('const fastReplyCandidate = createReplyCandidateFilter({'), server.indexOf('// No-show prompt:'));
  assert.match(block, /loadDataset: \(\) => getOutreachDataset\(\)/);
  assert.match(block, /isReplyCandidate: fastReplyConfig\(\)\.leadFilter \? fastReplyCandidate : null, candidateHeaders: CANDIDATE_HEADERS/);
  const cron = server.slice(server.indexOf('const probe = await fastReplyProbe();'));
  // Nothing about the trigger changes: the same quiet period and commit rules follow.
  assert.match(cron, /^const probe = await fastReplyProbe\(\);\n\s+\/\/ A pass still running when a send window opens/);
  assert.match(cron, /\} else probe\.commit\(\);/);
});

test('W3. read-only: the filter module does no I/O of its own and the probe only reads Gmail', () => {
  const filter = read('integrations/fast-reply-candidate.js');
  const requires = [...filter.matchAll(/require\('([^']+)'\)/g)].map(match => match[1]).sort();
  assert.deepEqual(requires, ['./delivery-status', './gmail-mailbox-observer']);
  const probe = read('integrations/gmail-reply-probe.js');
  const calls = [...probe.matchAll(/gmail\.users\.([a-zA-Z.]+)\(/g)].map(match => match[1]).sort();
  assert.deepEqual(calls, ['getProfile', 'history.list', 'messages.get']);
  assert.doesNotMatch(probe + filter, /\b(?:modify|batchModify|trash|send|insert|import)\(/);
});
