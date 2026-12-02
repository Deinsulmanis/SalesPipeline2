'use strict';

// Fast-reply check-only passes must not cost a send window (2026-12-01): a pass
// started at 7:58 was still running at 8:00, so the 8:00 run was skipped.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { upcomingSendTick, PRE_TICK_QUIET_MINUTES } = require('../integrations/send-tick-guard');

// December: US Pacific is UTC-8. 2026-12-01 is a Tuesday, 2026-12-05 a Saturday.
const pt = (day, hhmmss) => {
  const [h, m, s = 0] = hhmmss.split(':').map(Number);
  return new Date(Date.UTC(2026, 11, day, h + 8, m, s));
};

test('holds a pass in the 5 minutes before each weekday send run, and only then', () => {
  assert.equal(PRE_TICK_QUIET_MINUTES, 5);
  assert.equal(upcomingSendTick(pt(1, '07:58:05')).label, '08:00', 'the pass that cost the 8:00 run');
  assert.equal(upcomingSendTick(pt(1, '09:28:15')).label, '09:30');
  assert.equal(upcomingSendTick(pt(1, '06:56:00')).label, '07:00', 'the first run of the day');
  assert.equal(upcomingSendTick(pt(1, '11:26:00')).label, '11:30', 'the last run of the day');
  assert.equal(upcomingSendTick(pt(1, '07:55:00')).label, '08:00', 'exactly five minutes before');
  assert.equal(upcomingSendTick(pt(1, '07:54:59')), null, 'just outside the quiet period');
  assert.equal(upcomingSendTick(pt(1, '08:00:00')), null, 'the run itself is not "upcoming"');
  assert.equal(upcomingSendTick(pt(1, '08:12:00')), null, 'between runs');
  assert.equal(upcomingSendTick(pt(1, '11:58:00')), null, 'there is no 12:00 run');
  assert.equal(upcomingSendTick(pt(1, '06:30:00')), null, 'before the first run');
});

test('no quiet period on weekends or for an invalid clock', () => {
  assert.equal(upcomingSendTick(pt(5, '07:58:00')), null, 'Saturday');
  assert.equal(upcomingSendTick(pt(6, '09:28:00')), null, 'Sunday');
  assert.equal(upcomingSendTick(new Date('nope')), null);
});

test('server: the probe skips inboxes not yet activated and holds its pass before a send run', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  // The probe's inbox list (shared with the reply lane, 2026-12-02).
  const start = server.indexOf('const fastReplyInboxes = () => observableSenders(configuredSenders())');
  const inboxBlock = server.slice(start, server.indexOf(');\n', start));
  assert.match(inboxBlock, /!\['warming', 'ready'\]\.includes\(String\(item\.status \|\| ''\)\.toLowerCase\(\)\)/);
  assert.match(inboxBlock, /!isArchivedMailbox\(item\)/);
  const probe = server.slice(server.indexOf('const fastReplyProbe = createReplyProbe({'));
  assert.match(probe, /^const fastReplyProbe = createReplyProbe\(\{\n\s+listInboxes: fastReplyInboxes,/);
  const cron = server.slice(server.indexOf('const probe = await fastReplyProbe();'));
  const guard = cron.indexOf('upcomingSendTick(new Date())');
  const spawn = cron.indexOf("spawnAgentCheckOnly({ FAST_REPLY_TRIGGER: 'true' })");
  assert.ok(guard > 0 && guard < spawn, 'the quiet-period check comes before any check-only pass starts');
  assert.match(cron, /if \(sendTick\) \{\n\s+console\.log\(`\[fast-reply\] \$\{probe\.newInbound\} new inbound message\(s\); check-only pass held until after the \$\{sendTick\.label\} send run`\);\n\s+\} else if/);
  // A held pass does not commit, so the same messages are retried after the run.
  const held = cron.slice(cron.indexOf('if (sendTick) {'), cron.indexOf('} else if (probe.newInbound > 0) {'));
  assert.doesNotMatch(held, /probe\.commit\(\)/);
  // The send scheduler's own rule is unchanged: a busy tick is skipped, never replayed.
  assert.match(server, /reason: 'prior_run_active', activeRunStartedAt: agentState\.startedAt/);
});
