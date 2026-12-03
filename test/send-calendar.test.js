'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cal = require('../integrations/send-calendar');
const ROLE = 'outreach-sender';
const { guardProviderSend } = require('../integrations/send-safety-revalidate');

const day = (key, env = {}) => cal.sendCalendarDay(key, env);
// 17:00 UTC is 09:00 Vancouver (PST), inside the morning send window.
const at = key => Date.parse(`${key}T17:00:00Z`);

test('SC1. default blackout days: Dec 24, 25, 31, Jan 1, Thanksgiving + Friday, Memorial Day, July 4, Labor Day', () => {
  const expected = {
    '2026-12-24': 'Christmas Eve', '2026-12-25': 'Christmas Day', '2026-12-31': "New Year's Eve", '2027-01-01': "New Year's Day",
    '2026-11-26': 'Thanksgiving', '2026-11-27': 'Friday after Thanksgiving', '2027-11-25': 'Thanksgiving',
    '2027-11-26': 'Friday after Thanksgiving', '2027-05-31': 'Memorial Day', '2027-07-04': 'Independence Day',
    '2027-09-06': 'Labor Day', '2028-05-29': 'Memorial Day', '2028-09-04': 'Labor Day',
  };
  for (const [key, name] of Object.entries(expected)) assert.equal(day(key).blackout, name, key);
  for (const key of ['2026-11-30', '2026-12-21', '2026-12-23', '2026-12-28', '2027-01-04', '2027-11-24', '2027-05-24', '2027-09-13']) {
    assert.equal(day(key).blackout, '', key);
  }
});

test('SC2. Email 1 freeze Dec 22 through Jan 2 (wraps the year end); follow-ups are not frozen', () => {
  for (const key of ['2026-12-22', '2026-12-23', '2026-12-28', '2026-12-30', '2027-01-02']) assert.match(day(key).email1Freeze, /12-22\.\.01-02/, key);
  for (const key of ['2026-12-21', '2027-01-03', '2027-01-04', '2026-11-30']) assert.equal(day(key).email1Freeze, '', key);
  assert.equal(cal.sendCalendarVerdict(at('2026-12-23'), { purpose: 'cold', step: 2 }).allowed, true, 'a follow-up goes during the freeze');
  const e1 = cal.sendCalendarVerdict(at('2026-12-23'), { purpose: 'cold', step: 1 });
  assert.deepEqual([e1.allowed, e1.code], [false, 'email1_freeze']);
  assert.equal(cal.sendCalendarVerdict(at('2026-12-23'), { purpose: 'cold', email1: true }).code, 'email1_freeze', 'a Smartlead enqueue is an Email 1');
  assert.equal(cal.sendCalendarVerdict(at('2026-12-21'), { purpose: 'cold', step: 1 }).allowed, true);
});

test('SC3. a blackout day refuses every prospecting send; warm replies always pass', () => {
  for (const options of [{ purpose: 'cold', step: 1 }, { purpose: 'cold', step: 2 }, { purpose: 'cold', step: 3 }, { purpose: 'sequence' }, { purpose: 'cold', email1: true }, {}]) {
    const verdict = cal.sendCalendarVerdict(at('2026-12-24'), options);
    assert.equal(verdict.allowed, false, JSON.stringify(options));
    assert.equal(verdict.code, 'send_blackout_day');
    assert.match(verdict.reason, /2026-12-24: Christmas Eve/);
  }
  for (const purpose of ['warm', 'human_reply']) assert.equal(cal.sendCalendarVerdict(at('2026-12-25'), { purpose }).allowed, true, purpose);
  // Vancouver calendar day, not UTC: 06:00 UTC on Dec 24 is still Dec 23 evening in Vancouver.
  assert.equal(cal.sendCalendarDay(Date.parse('2026-12-24T06:00:00Z')).dayKey, '2026-12-23');
});

test('SC4. the lists are configurable; a bad entry fails closed', () => {
  const env = { SEND_BLACKOUT_DAYS: '12-25, 2027-02-15 ,labor-day', SEND_EMAIL1_FREEZE: '2027-03-01..2027-03-05,08-10' };
  assert.equal(day('2026-12-24', env).blackout, '', 'the env list replaces the default');
  assert.equal(day('2026-12-25', env).blackout, 'Christmas Day');
  assert.equal(day('2027-02-15', env).blackout, 'blackout 2027-02-15');
  assert.equal(day('2027-09-06', env).blackout, 'Labor Day');
  assert.match(day('2027-03-03', env).email1Freeze, /2027-03-01\.\.2027-03-05/);
  assert.match(day('2027-08-10', env).email1Freeze, /08-10/);
  assert.equal(day('2026-12-23', env).email1Freeze, '');
  for (const bad of [{ SEND_BLACKOUT_DAYS: '12-32' }, { SEND_BLACKOUT_DAYS: 'easter' }, { SEND_EMAIL1_FREEZE: '12-22..01-02..03-01' }, { SEND_EMAIL1_FREEZE: '2027-03-05..2027-03-01' }]) {
    const verdict = day('2027-03-10', bad);
    assert.match(verdict.blackout, /send calendar misconfigured/, JSON.stringify(bad));
    assert.equal(cal.sendCalendarVerdict(at('2027-03-10'), { purpose: 'cold', step: 2 }, bad).allowed, false);
  }
  assert.equal(cal.stepFromActionId('gmail-cold:CE-abc:step:1'), 1);
  assert.equal(cal.stepFromActionId('gmail-cold:CE-abc:step:3'), 3);
  assert.equal(cal.stepFromActionId('warm:xyz'), undefined);
});

test('SC5. the final gate refuses before any canonical read on a blackout day and for an Email 1 in the freeze', async () => {
  let reads = 0;
  const env = { SENDING_ENABLED: 'true', SEND_AUTHORIZED_ENV: 'production', RAILWAY_ENVIRONMENT: 'production',
    SEND_AUTHORIZED_TOKEN: 'test-token', SEND_WORKER_ROLE: ROLE, SEND_LOCK_ENABLED: 'true' };
  const deps = { env, loadFreshLead: async () => { reads += 1; return null; }, loadSuppressedEmails: async () => { reads += 1; return new Set(); } };
  const blackout = await guardProviderSend({ id: 'L1', email: 'a@b.com' }, { ...deps, now: () => at('2026-12-25') }, { purpose: 'cold', step: 2 });
  assert.deepEqual([blackout.allowed, blackout.code], [false, 'send_blackout_day']);
  const freeze = await guardProviderSend({ id: 'L1', email: 'a@b.com' }, { ...deps, now: () => at('2026-12-28') }, { purpose: 'cold', step: 1 });
  assert.deepEqual([freeze.allowed, freeze.code], [false, 'email1_freeze']);
  assert.equal(reads, 0, 'refused before any canonical read');
  // A follow-up in the freeze reaches the canonical read (which here finds no lead and refuses on its own terms).
  const followUp = await guardProviderSend({ id: 'L1', email: 'a@b.com' }, { ...deps, now: () => at('2026-12-28') }, { purpose: 'cold', step: 2 });
  assert.equal(reads > 0, true);
  assert.notEqual(followUp.code, 'email1_freeze');
  const src = fs.readFileSync(path.join(__dirname, '..', 'integrations', 'send-safety-revalidate.js'), 'utf8');
  const guard = src.slice(src.indexOf('async function guardProviderSend('));
  assert.ok(guard.indexOf('sendCalendarVerdict(') > 0 && guard.indexOf('sendCalendarVerdict(') < guard.indexOf('revalidateFreshSendSafety('),
    'the calendar is checked in the final gate, before the canonical read');
});

test('SC6. the agent skips a blackout day, holds Email 1s in the freeze, and every Gmail send re-checks the calendar', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'outreach-agent.js'), 'utf8');
  assert.match(src, /const sendCalendar = sendCalendarDay\(senderDayKey\);\n  if \(sendCalendar\.blackout\) \{\n    console\.log\(`\[send-calendar\] day=\$\{senderDayKey\} SKIPPED: blackout/);
  assert.match(src, /if \(sendCalendar\.email1Freeze\) \{\n    console\.log\(`\[send-calendar\] day=\$\{senderDayKey\} EMAIL 1 FREEZE[^\n]*\n    queued\.splice\(0, queued\.length\);\n  \}\n  const newBatch    = fairShareQueuedOrder\(queued,/);
  assert.ok(src.indexOf('queued.splice(0, queued.length);') < src.indexOf('const plan = planDailySplit(split'), 'the freeze applies before the split is planned');
  const sendEmail = src.slice(src.indexOf('async function sendEmail('), src.indexOf('async function loadOutreachProviderState('));
  assert.match(sendEmail, /\.\.\.\(purpose === 'cold' \? \{ step: Number\(\(\/:step:\(\\d\+\)\$\/\.exec\(String\(sendAction\.actionId/,
    'the final gate inside sendEmail (after quota and action reservations, before Gmail) gets the step');
  assert.match(src, /\{ purpose: 'cold', email1: true \}\);\n  if \(!gate\.allowed\) throw new Error/, 'a Smartlead enqueue is an Email 1');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /loadSuppressedEmails: loadSuppressionEmails,\n    \}, \{ purpose: 'cold', email1: true \}\);/);
});
