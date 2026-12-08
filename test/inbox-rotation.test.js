'use strict';

// Inbox rotation (owner rule 2026-12-04): every ScaleLab inbox is rotated out
// 60 days after its first cold send; alerts only; primary is exempt for now;
// warm-up is 14 days. These pin the meter, the buy planner and the notices.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { rotationConfig, firstColdSends, planRotation, rotationNotices, noticeSms, KNOWN_DATES, DAY_MS } = require('../integrations/inbox-rotation');

const NOW = Date.parse('2026-12-04T20:25:00Z');          // Fri Dec 4, 12:25 PT
const config = (env = {}) => rotationConfig(env);
const inbox = (id, extra = {}) => ({ id, email: `${id}@example.com`, status: 'active', dailyLimit: 25, sendEligible: true, ...extra });
const send = (senderInboxId, occurredAt, eventType = 'initial_email_sent') => ({
  eventType, occurredAt, metadata: JSON.stringify(senderInboxId ? { senderInboxId } : {}),
});

// Production on 2026-12-04: first cold sends from the activity ledger.
function productionToday() {
  const firstSends = new Map([
    ['primary', Date.parse('2026-08-25T18:38:41Z')],
    ['deniels', Date.parse('2026-09-23T15:44:50Z')],
    ['outreachplateau_zoe', Date.parse('2026-11-20T15:01:11Z')],
    ['outreachplateau_merrick', Date.parse('2026-11-20T15:01:11Z')],
    ['outreachplateau_dave', Date.parse('2026-11-20T15:01:11Z')],
  ]);
  const inboxes = [
    inbox('primary', { email: 'deins@scalelabai.ca', dailyLimit: 50 }),
    inbox('deniels', { email: 'deniels@scalelabai.ca', dailyLimit: 45 }),
    ...['zoe', 'merrick', 'dave'].map(name => inbox(`outreachplateau_${name}`, { email: `${name}@outreachplateau.co` })),
    ...Object.keys(KNOWN_DATES).map(id => inbox(id, { status: 'warming', sendEligible: false })),
  ];
  return planRotation({ inboxes, firstSends, now: NOW, config: config() });
}

test('the clock starts at the first cold send; legacy rows are primary; a placement test does not count', () => {
  const firsts = firstColdSends([
    send('deniels', '2026-09-24T15:00:00Z', 'follow_up_sent'),
    send('deniels', '2026-09-23T15:44:50Z'),
    send('', '2026-08-25T18:38:41Z'),
    send('zoe', '2026-11-01T00:00:00Z', 'placement_test_sent'),
    send('zoe', '2026-11-20T15:01:11Z'),
    { eventType: 'email_bounced', occurredAt: '2026-01-01T00:00:00Z', metadata: '{"senderInboxId":"zoe"}' },
  ]);
  assert.equal(new Date(firsts.get('deniels')).toISOString(), '2026-09-23T15:44:50.000Z');
  assert.equal(new Date(firsts.get('primary')).toISOString(), '2026-08-25T18:38:41.000Z');
  assert.equal(new Date(firsts.get('zoe')).toISOString(), '2026-11-20T15:01:11.000Z');
});

test('production today: deniels overdue at 120%, outreachplateau at 23% until Jan 19, primary exempt', () => {
  const plan = productionToday();
  const byId = new Map(plan.inboxes.map(row => [row.id, row]));
  assert.deepEqual(
    (({ kind, percent, daysUsed, daysLeft, retireOn, level }) => ({ kind, percent, daysUsed, daysLeft, retireOn, level }))(byId.get('deniels')),
    { kind: 'rotating', percent: 120, daysUsed: 72, daysLeft: -12, retireOn: '2026-11-22', level: 'overdue' });
  assert.equal(byId.get('outreachplateau_zoe').percent, 23);
  assert.equal(byId.get('outreachplateau_zoe').retireOn, '2027-01-19');
  assert.equal(byId.get('primary').kind, 'exempt');
  assert.equal(byId.get('primary').level, 'exempt');
  assert.equal(byId.get('scalelabaigroup_deins').readyOn, '2026-12-09', '14-day warm-up from Nov 25');
  assert.equal(byId.get('scalelabaipartners_ulmanis').readyOn, '2026-12-14', '14-day warm-up from Nov 30');
});

test('production today: capacity inside the rule is 125/170 until the warm-ups are ready; next buy by Apr 28, 2027', () => {
  const plan = productionToday();
  assert.equal(plan.capacity.today, 125, 'primary 50 (exempt) + outreachplateau 75; overdue deniels counts nothing');
  assert.deepEqual(plan.shortTermGap, { from: '2026-12-04', until: '2026-12-09', shortfall: 45 });
  assert.equal(plan.buy.buyBy, '2027-04-28');
  assert.equal(plan.buy.gapStarts, '2027-05-19');
  assert.equal(plan.buy.inboxes, 5);
  assert.equal(plan.buy.status, 'ok');
  assert.equal(plan.buy.readyIfBoughtToday, '2026-12-25', '14 days warm-up + 7 days setup');
  assert.equal(plan.attention, 'action', 'an inbox past 100% needs action');
  assert.match(plan.summary[0], /^deniels@scalelabai\.ca is past its 60-day life \(120%\)/);
  assert.equal(plan.activations[0].id, 'scalelabaigroup_deins');
  assert.equal(plan.activations[0].on, '2026-12-09');
  assert.deepEqual(rotationNotices(plan, { now: NOW }), [], 'Friday: nothing starts today');
});

test('a ready inbox is not used up while capacity is met; its clock starts only when needed', () => {
  const firstSends = new Map([['a', NOW - 10 * DAY_MS]]);
  const plan = planRotation({ inboxes: [inbox('a', { dailyLimit: 25 }), inbox('r', { status: 'ready', sendEligible: false })],
    firstSends, now: NOW, config: config({ INBOX_ROTATION_TARGET_DAILY: '25' }) });
  assert.deepEqual(plan.activations.map(item => [item.id, item.day]), [['r', 50]], 'r takes over when a retires on day 50');
  assert.equal(plan.buy.gapStartDay, 110, 'r lasts 60 days from day 50');
  assert.equal(plan.buy.daysUntil, 89);
});

test('no replacements: the buy is late, attention is action, and the notice repeats daily', () => {
  const firstSends = new Map([['a', NOW - 50 * DAY_MS]]);
  const plan = planRotation({ inboxes: [inbox('a', { dailyLimit: 25 })], firstSends, now: NOW,
    config: config({ INBOX_ROTATION_TARGET_DAILY: '25' }) });
  assert.equal(plan.buy.gapStartDay, 10);
  assert.equal(plan.buy.status, 'late');
  assert.equal(plan.buy.daysUntil, -11);
  assert.equal(plan.attention, 'action');
  assert.match(rotationNotices(plan, { now: NOW }).join(' '), /^Buy 1 inbox now: capacity falls to 0\/day on Dec 14/);
});

test('buy notices: a heads-up 7 days ahead and one on the day, nothing in between', () => {
  const at = gap => {
    const firstSends = new Map([['a', NOW - (60 - gap) * DAY_MS]]);
    return planRotation({ inboxes: [inbox('a')], firstSends, now: NOW, config: config({ INBOX_ROTATION_TARGET_DAILY: '25' }) });
  };
  assert.equal(at(28).buy.daysUntil, 7);
  assert.match(rotationNotices(at(28), { now: NOW })[0], /^In 7 days \(Dec 11\) start buying 1 inbox/);
  assert.equal(at(28).attention, 'watch');
  assert.deepEqual(rotationNotices(at(25), { now: NOW }), []);
  assert.match(rotationNotices(at(21), { now: NOW })[0], /^Start buying 1 inbox today/);
});

test('per-inbox notices at 50, 75, 90 and 100%, and weekly on Mondays once overdue', () => {
  const big = config({ INBOX_ROTATION_TARGET_DAILY: '0' });   // no buy notices in this test
  const plan = (days, now = NOW) => planRotation({ inboxes: [inbox('a')], firstSends: new Map([['a', now - days * DAY_MS - 1000]]), now, config: big });
  assert.match(rotationNotices(plan(30), { now: NOW })[0], /is at 50% \(30 days left, rotate by Jan 3, 2027\)/);
  assert.match(rotationNotices(plan(45), { now: NOW })[0], /is at 75%/);
  assert.match(rotationNotices(plan(54), { now: NOW })[0], /is at 90%/);
  assert.match(rotationNotices(plan(60), { now: NOW })[0], /reached 60 days today: rotate it out/);
  assert.deepEqual(rotationNotices(plan(31), { now: NOW }), []);
  const monday = Date.parse('2026-12-07T20:25:00Z');
  assert.match(rotationNotices(plan(70, monday), { now: monday })[0], /is at 117%, past its 60-day life/);
  assert.deepEqual(rotationNotices(plan(70), { now: NOW }), [], 'not on a Friday');
});

test('exemption and mute are configurable; primary is exempt by default', () => {
  assert.deepEqual(config().exempt, ['primary']);
  assert.deepEqual(config({ INBOX_ROTATION_EXEMPT: '' }).exempt, []);
  assert.deepEqual(config({ INBOX_ROTATION_EXEMPT: 'primary, deniels' }).exempt, ['primary', 'deniels']);
  assert.equal(config().smsEnabled, true);
  assert.equal(config({ INBOX_ROTATION_SMS: 'false' }).smsEnabled, false);
  assert.equal(config().warmupDays, 14);
  assert.equal(config().leadDays, 21);
  assert.equal(config().lifetimeDays, 60);
});

test('the owner SMS is one message under 600 characters with the Settings link', () => {
  const text = noticeSms(Array.from({ length: 30 }, (_, i) => `notice ${i} with some words in it`), 'https://dash.example.com/');
  assert.ok(text.length <= 600);
  assert.match(text, /^ScaleLab inbox rotation:\n- notice 0/);
  assert.match(text, /\nhttps:\/\/dash\.example\.com\/#settings$/);
  assert.equal(noticeSms([], 'https://x'), '');
});

// ── wiring (source pins) ────────────────────────────────────────────────────
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('alert only: no send path reads the rotation module', () => {
  for (const file of ['outreach-agent.js', 'integrations/gmail-sender-routing.js', 'integrations/gmail-sender-capacity.js',
    'integrations/gmail-sender-lifecycle.js', 'integrations/campaign-4-share.js', 'integrations/sender-lanes.js']) {
    assert.doesNotMatch(read(file), /inbox-rotation/, file);
  }
});

test('server: status, endpoint and the 12:25 Pacific daily notice run', () => {
  const server = read('server.js');
  assert.match(server, /\.\.\.\(lifetimeById\.has\(inbox\.id\) \? \{ lifetime: lifetimeById\.get\(inbox\.id\) \} : \{\}\)/);
  assert.match(server, /app\.get\('\/api\/ops\/inbox-rotation', requireAuth,/);
  assert.match(server, /cron\.schedule\('25 12 \* \* \*', \(\) => \{\n\s+runInboxRotationNotices\(\)/);
  assert.match(server, /inbox\.clientId \|\| DEFAULT_CLIENT_ID\) === DEFAULT_CLIENT_ID && !inbox\.coldHold/);
});

test('UI: meter on each inbox card, rotation card and a ScaleLab-only banner', () => {
  const html = read('public/index.html');
  assert.match(html, /\$\{lifetimeMeter\(inbox\.lifetime\)\}/);
  assert.match(html, /\$\{activeClientIsManaged\(\) \? '' : rotationSummaryCard\(payload\?\.rotation\)\}/);
  assert.match(html, /role="meter" aria-label="Inbox lifetime used"/);
  assert.match(html, /renderRotationBanner\(\);\n\s+\/\/ Client-scoped read models reload/);
});
