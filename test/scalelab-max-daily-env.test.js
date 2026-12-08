'use strict';

// ScaleLab's aggregate daily maximum is a Railway variable (owner, 2026-12-07):
// activating the three scalelabaigroup.com inboxes (25/day, 3 per window each)
// raises ScaleLab from 170 to 245 a day. Unset or invalid keeps 170, and a
// lower ceiling or a smaller inbox sum still wins.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  senderCapacity, capacityFromEnv, scalelabMaxDailyFromEnv, DEFAULT_SCALELAB_MAX_DAILY, SCALELAB_MAX_DAILY,
} = require('../integrations/gmail-sender-capacity');

const inbox = (id, dailyLimit, perRunLimit, extra = {}) => ({ id, clientId: 'scalelab', sendEligible: true, dailyLimit, perRunLimit, ...extra });
// Production on 2026-12-07 after the owner activated scalelabaigroup.com.
const LIVE = [
  inbox('primary', 50, 6), inbox('deniels', 45, 5),
  ...['zoe', 'merrick', 'dave'].map(name => inbox(`outreachplateau_${name}`, 25, 3)),
  ...['deins', 'deniels', 'ulmanis'].map(name => inbox(`scalelabaigroup_${name}`, 25, 3)),
];
const RAISED = { SCALELAB_MAX_DAILY: '245', GMAIL_GLOBAL_DAILY_CEILING: '245', GMAIL_GLOBAL_PER_RUN_CEILING: '29' };
const scalelab = env => capacityFromEnv(LIVE, env).clientLimits.scalelab;

test('unset or invalid keeps the 170 default', () => {
  assert.equal(DEFAULT_SCALELAB_MAX_DAILY, 170);
  assert.equal(scalelabMaxDailyFromEnv({}), 170);
  for (const bad of ['', '  ', 'abc', '-5', '2.5', '245/day']) assert.equal(scalelabMaxDailyFromEnv({ SCALELAB_MAX_DAILY: bad }), 170, bad);
  assert.equal(scalelabMaxDailyFromEnv({ SCALELAB_MAX_DAILY: ' 245 ' }), 245);
  assert.equal(SCALELAB_MAX_DAILY, scalelabMaxDailyFromEnv(process.env), 'the exported value is read once from the process');
});

test('the three new inboxes alone do not lift ScaleLab past 170 without the variable', () => {
  assert.deepEqual(scalelab({ GMAIL_GLOBAL_DAILY_CEILING: '245', GMAIL_GLOBAL_PER_RUN_CEILING: '29' }), { daily: 170, perRun: 29 });
});

test('raised: 50 + 45 + 75 + 75 = 245 a day and 6 + 5 + 9 + 9 = 29 per window', () => {
  const capacity = capacityFromEnv(LIVE, RAISED);
  assert.equal(capacity.dailySum, 245);
  assert.equal(capacity.perRunSum, 29);
  assert.deepEqual(capacity.clientLimits.scalelab, { daily: 245, perRun: 29 });
  // Ten windows × 29 = 290 slots cover 245, and every inbox reaches its own day
  // inside ten windows (50 at 6, 45 at 5, 25 at 3).
  assert.ok(10 * capacity.clientLimits.scalelab.perRun >= capacity.clientLimits.scalelab.daily);
  for (const sender of LIVE) assert.ok(10 * sender.perRunLimit >= sender.dailyLimit, sender.id);
});

test('a maximum only: a lower ceiling or a smaller inbox sum still wins', () => {
  assert.equal(scalelab({ ...RAISED, GMAIL_GLOBAL_DAILY_CEILING: '200' }).daily, 200);
  assert.equal(scalelab({ ...RAISED, SCALELAB_MAX_DAILY: '300', GMAIL_GLOBAL_DAILY_CEILING: '300' }).daily, 245, 'never past the inbox sum');
  assert.equal(scalelab({ ...RAISED, SCALELAB_MAX_DAILY: '0' }).daily, 0, 'an explicit 0 stops ScaleLab');
  const paused = LIVE.map(sender => (sender.id.startsWith('scalelabaigroup_') ? { ...sender, sendEligible: false } : sender));
  assert.equal(senderCapacity(paused, { dailyCeiling: 245, perRunCeiling: 29, env: RAISED }).clientLimits.scalelab.daily, 170);
});
