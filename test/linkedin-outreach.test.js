'use strict';
// LinkedIn outreach on top of the HeyReach integration: caps, who is pushed and
// when, notes, tracking from webhooks, suppression in both directions, the
// InMail recommendation rule and the daily summary.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { linkedinConfig, pushQuota, armAllocation, inmailCredits, pushDayBlock, businessDaysBetween, addDays, dayKeyOf } = require('../integrations/linkedin-config');
const { noteFor, noteProblem, validateNoteConfig, loadNoteConfig, assignVariant, noteFirstName, noteCompany, NO_NOTE, MAX_NOTE_CHARS } = require('../integrations/linkedin-notes');
const { STATUSES, emailStop, excludedCampaign, nextEmailDay, pushVerdict, planDailyPush, heyreachLead, eventPatch, agingPlan,
  topQuarterScore, inmailPlan, summarize, manualStopText } = require('../integrations/linkedin-outreach');
const { planLoad, normalizeArm } = require('../integrations/linkedin-list');
const { createLinkedInStore } = require('../integrations/linkedin-outreach-store');
const { createHeyReachStore } = require('../integrations/heyreach-store');
const { loadList, runDailyPush, runAutoPush, runSweep, trackEvent, markInmailSent, markStoppedByHand, buildSummary, MAX_STOP_ATTEMPTS, testAdd, testStop, testEvents } = require('../integrations/linkedin-runner');
const { registerLinkedInOutreachRoutes } = require('../integrations/linkedin-routes');
const { receiveHeyReachEvent, retryUnfinishedEvents, createLeadActions } = require('../integrations/heyreach-webhook');
const { HeyReachError, createHeyReachClient } = require('../integrations/heyreach-client');
const { KeyedLock } = require('../integrations/smartlead-safety');
const { classifyReply } = require('../integrations/reply-classifier');
const { sendSuppressionReason } = require('../integrations/pipeline-state');
const { readCanonicalLeadStates, LEAD_STATE_COLUMNS } = require('../integrations/outreach-state');
const { STAFFING_CAMPAIGN_C4 } = require('../integrations/staffing-campaign');
const { INSURANCE_CAMPAIGN_1 } = require('../integrations/insurance-campaign');
const { createHeyReachPostgrestDouble } = require('../test-support/heyreach-postgrest-double');

const root = path.join(__dirname, '..');
const silent = { warn() {}, log() {}, error() {} };
const TUESDAY = '2026-12-01';
const at = (day, time = '18:00:00') => new Date(`${day}T${time}Z`);          // mid-morning Pacific on that day
const DAY_MS = 86400000;
const NOTE_FILE = require('../integrations/linkedin-note-variants.json');
const withVariants = change => ({ ...NOTE_FILE, variants: { ...NOTE_FILE.variants, ...change } });

// ── fixtures ────────────────────────────────────────────────────────────────

const lead = (id, overrides = {}) => ({
  id, company: `Company ${id}`, contactName: `First${id} Last${id}`, email: `${id.toLowerCase()}@example.test`, stage: 'Done',
  emailStatus: 'done', emailStep: '3', lastEmailedAt: '2026-10-01T18:00:00.000Z', notes: '', campaign: 'Industrial Campaign 3',
  campaign_notes: '', intendedCampaignVersion: '', emailTemplateId: '', leadNiche: '', clientId: 'scalelab', ...overrides,
});
const queuedRow = (id, overrides = {}) => ({ lead_id: id, linkedin_url: `https://www.linkedin.com/in/${id.toLowerCase()}`,
  profile_key: `linkedin.com/in/${id.toLowerCase()}`, arm: 're_engage', score: 50, title: 'Owner', ...overrides });
const row = (id, overrides = {}) => ({ ...queuedRow(id), status: 'queued', heyreach_campaign_id: '', heyreach_member_id: '', note_variant: '',
  pushed_at: null, request_sent_at: null, accepted_at: null, message_sent_at: null, inmail_recommended_at: null, inmail_sent_at: null,
  inmail_refunded_at: null, replied_at: null, not_accepted_at: null, suppressed_at: null, suppressed_reason: null,
  heyreach_stopped_at: null, heyreach_stop_attempts: 0, ...overrides });

const BASE_ENV = { HEYREACH_ENABLED: 'true', HEYREACH_CAMPAIGN_ID_SIDE_BY_SIDE: '101', HEYREACH_CAMPAIGN_ID_RE_ENGAGE: '102', LINKEDIN_START_DATE: TUESDAY,
  SCALELAB_FAST_REPLY_ENABLED: 'true', SCALELAB_REPLY_SMS_ENABLED: 'true', DASHBOARD_PUBLIC_URL: 'https://crm.example.test' };

/** The real stores over a strict PostgREST double, a recording HeyReach client and an in-memory CRM. */
function harness({ leads = [], env = {}, now = at(TUESDAY) } = {}) {
  const db = createHeyReachPostgrestDouble();
  const h = { db, now, env: { ...BASE_ENV, ...env }, leads: new Map(leads.map(item => [item.id, item])), suppressed: new Set(),
    activities: new Map(), calls: { add: [], stop: [], stopTried: 0, lookups: [], list: 0 }, addError: null, stopError: null, lookupError: null, memberIds: {}, log: [], sms: [], smsResult: null,
    status: {}, addResult: null, listError: null, sleeps: [] };
  h.store = createLinkedInStore({ env: db.env, fetchImpl: db.fetchImpl });
  h.leadMapStore = createHeyReachStore({ env: db.env, fetchImpl: db.fetchImpl });
  h.client = {
    listCampaigns: async () => { h.calls.list += 1; if (h.listError) throw h.listError; return [{ id: '101', name: 'Side by side', status: h.status['101'] || 'IN_PROGRESS' }, { id: '102', name: 'Re-engage', status: h.status['102'] || 'IN_PROGRESS' },
      { id: '999', name: 'API test', status: 'IN_PROGRESS' }]; },
    addLeadsToCampaign: async (campaignId, list, options) => {
      if (h.addError) throw h.addError;
      h.calls.add.push({ campaignId, leads: list, options });
      return h.addResult ? { requests: 1, ...h.addResult(campaignId, list) } : { added: list.length, updated: 0, failed: 0, requests: 1 };
    },
    // HeyReach's own record of a profile: where the member id a stop needs comes from.
    getLead: async url => { h.calls.lookups.push(url); if (h.lookupError) throw h.lookupError; return { memberId: url in h.memberIds ? h.memberIds[url] : `member-${url.split('/').pop()}` }; },
    stopLeadInCampaign: async args => { h.calls.stopTried += 1; if (h.stopError) throw h.stopError; h.calls.stop.push(args); return { stopped: true }; },
  };
  h.deps = {
    store: h.store, leadMapStore: h.leadMapStore, getClient: () => h.client, env: h.env, now: () => h.now, log: line => h.log.push(line),
    readCorpus: async () => ({ leads: [...h.leads.values()], suppressedEmails: h.suppressed, activitiesByLead: h.activities }),
    readLeadStates: async ids => new Map(ids.filter(id => h.leads.has(id)).map(id => [id, { ...h.leads.get(id) }])),
    readSuppressedStrict: async () => h.suppressed,
    sendSms: async text => { h.sms.push(text); return h.smsResult || { sent: true, id: 'sms-1' }; }, notify: async () => ({ sent: false }),
    sleep: async ms => { h.sleeps.push(ms); },
  };
  h.rows = () => [...db.rows.linkedin_outreach.values()];
  h.rowOf = id => db.rows.linkedin_outreach.get(id);
  h.ledger = day => db.rows.linkedin_ledger.get(day) || { requests_pushed: 0, requests_sent: 0, inmail_credits_used: 0, inmail_credits_refunded: 0 };
  h.push = async () => {
    const plan = await runDailyPush({ deps: h.deps });
    return runDailyPush({ deps: h.deps, apply: true, confirm: plan.digest });
  };
  return h;
}

async function withApp(configure, run) {
  const app = express();
  configure(app);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try { await run(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise(resolve => server.close(resolve)); }
}

// ── caps ────────────────────────────────────────────────────────────────────

test('caps: defaults, the week 1 ramp, and a bad value failing closed', () => {
  const config = linkedinConfig({});
  assert.deepEqual({ weekly: config.weeklyCap, daily: config.dailyCap, week1: config.dailyCapWeek1, credits: config.inmailMonthlyCredits,
    notes: config.notesEnabled, auto: config.autoPushEnabled }, { weekly: 100, daily: 20, week1: 15, credits: 50, notes: false, auto: false });
  assert.equal(linkedinConfig({ LINKEDIN_NOTES_ENABLED: 'true', LINKEDIN_AUTO_PUSH_ENABLED: 'TRUE' }).notesEnabled, true);
  assert.equal(linkedinConfig({ LINKEDIN_AUTO_PUSH_ENABLED: 'TRUE' }).autoPushEnabled, false, 'only the exact string "true"');

  // Week 1 (seven days from the start date) uses the lower cap, then the normal one.
  const started = linkedinConfig({ LINKEDIN_START_DATE: TUESDAY });
  assert.equal(pushQuota({ config: started, todayKey: '2026-12-01', ledger: [], env: {} }).dailyCap, 15);
  assert.equal(pushQuota({ config: started, todayKey: '2026-12-07', ledger: [], env: {} }).dailyCap, 15);
  assert.equal(pushQuota({ config: started, todayKey: '2026-12-08', ledger: [], env: {} }).dailyCap, 20);
  // With no start date, week 1 starts on the first day a lead was pushed.
  const ledger = [{ day: '2026-11-17', requests_pushed: 0 }, { day: '2026-11-18', requests_pushed: 15 }];
  assert.equal(pushQuota({ config, todayKey: '2026-11-24', ledger, env: {} }).week1, true);
  assert.equal(pushQuota({ config, todayKey: '2026-11-25', ledger, env: {} }).week1, false);
  assert.equal(pushQuota({ config, todayKey: TUESDAY, ledger: [], env: {} }).week1, true, 'nothing pushed yet: today is day one');
  // Week 1 is never looser than the weeks after it.
  assert.equal(linkedinConfig({ LINKEDIN_DAILY_CAP: '10', LINKEDIN_DAILY_CAP_WEEK1: '25' }).dailyCapWeek1, 10);

  // A value that is not a whole number allows nothing and names the variable.
  for (const env of [{ LINKEDIN_WEEKLY_CAP: 'lots' }, { LINKEDIN_DAILY_CAP: '-5' }, { LINKEDIN_DAILY_CAP_WEEK1: '1.5' }, { LINKEDIN_START_DATE: 'next week' }]) {
    const bad = linkedinConfig(env);
    assert.equal(bad.errors.length, 1, JSON.stringify(env));
    const quota = pushQuota({ config: bad, todayKey: TUESDAY, ledger: [], env: {} });
    assert.equal(quota.allowed, 0);
    assert.match(quota.block, /^configuration: /);
  }
});

test('caps: weekdays only, the email blackout days apply, and the weekly cap is the trailing seven days', () => {
  const config = linkedinConfig({ LINKEDIN_START_DATE: '2026-11-02' });
  assert.equal(pushDayBlock('2026-12-05', {}), 'weekend');
  assert.equal(pushDayBlock('2026-12-06', {}), 'weekend');
  assert.equal(pushDayBlock('2026-12-04', {}), '');
  // SEND_BLACKOUT_DAYS is the same variable email uses: its defaults and an override both apply.
  assert.match(pushDayBlock('2026-12-25', {}), /^blackout day: Christmas Day$/);
  assert.match(pushDayBlock('2026-11-26', {}), /Thanksgiving/);
  assert.equal(pushDayBlock('2026-12-02', {}), '');
  assert.match(pushDayBlock('2026-12-02', { SEND_BLACKOUT_DAYS: '2026-12-02' }), /^blackout day: /);
  assert.match(pushDayBlock('2026-12-02', { SEND_BLACKOUT_DAYS: 'not-a-day' }), /misconfigured/, 'a bad calendar holds every day, as for email');
  for (const day of ['2026-12-05', '2026-12-25']) assert.equal(pushQuota({ config, todayKey: day, ledger: [], env: {} }).allowed, 0);

  // 20 a day Monday to Thursday = 80 in the window: Friday may take 20, never more.
  const week = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'].map(day => ({ day, requests_pushed: 20 }));
  let quota = pushQuota({ config, todayKey: '2026-12-04', ledger: week, env: {} });
  assert.deepEqual([quota.pushedLast7, quota.remainingWeek, quota.remainingToday, quota.allowed], [80, 20, 20, 20]);
  // The weekly cap binds even when the daily cap would allow more.
  const heavy = linkedinConfig({ LINKEDIN_START_DATE: '2026-11-02', LINKEDIN_DAILY_CAP: '40', LINKEDIN_DAILY_SIDE_BY_SIDE: '28', LINKEDIN_DAILY_RE_ENGAGE: '12' });
  assert.deepEqual(heavy.errors, []);
  quota = pushQuota({ config: heavy, todayKey: '2026-12-02', ledger: [{ day: '2026-11-30', requests_pushed: 40 }, { day: '2026-12-01', requests_pushed: 40 }], env: {} });
  assert.deepEqual([quota.remainingToday, quota.remainingWeek, quota.allowed], [40, 20, 20]);
  quota = pushQuota({ config: heavy, todayKey: '2026-12-03', ledger: [{ day: '2026-11-30', requests_pushed: 40 }, { day: '2026-12-01', requests_pushed: 40 }, { day: '2026-12-02', requests_pushed: 20 }], env: {} });
  assert.equal(quota.allowed, 0, 'the week is full');
  // Seven days later the first day leaves the window.
  quota = pushQuota({ config: heavy, todayKey: '2026-12-07', ledger: [{ day: '2026-11-30', requests_pushed: 40 }, { day: '2026-12-01', requests_pushed: 40 }, { day: '2026-12-02', requests_pushed: 20 }], env: {} });
  assert.deepEqual([quota.pushedLast7, quota.allowed], [60, 40]);
  // Today's pushes count against today.
  assert.equal(pushQuota({ config, todayKey: '2026-12-01', ledger: [{ day: '2026-12-01', requests_pushed: 20 }], env: {} }).allowed, 0);
  assert.equal(businessDaysBetween('2026-12-04', '2026-12-07', {}), 1, 'Friday to Monday is one business day');
  assert.equal(businessDaysBetween('2026-12-23', '2026-12-28', {}), 1, 'Christmas Eve and Christmas Day are not business days');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('caps: the ledger reservation never grants more than the caps, however many runs ask', async () => {
  const h = harness();
  const config = linkedinConfig(h.env);
  // Twelve runs ask for 10 each at once. Each grant is a compare-and-set on the
  // value it read, so a run that lost a race reads again; the total is the cap.
  const grants = await Promise.all(Array.from({ length: 12 }, () => h.store.reservePushes({ todayKey: TUESDAY, wanted: 10, config, env: h.env })
    .then(result => result.granted)));
  assert.equal(grants.reduce((sum, n) => sum + n, 0), 15, 'week 1: fifteen in total, not fifteen each');
  assert.equal(h.ledger(TUESDAY).requests_pushed, 15);
  assert.equal((await h.store.reservePushes({ todayKey: TUESDAY, wanted: 5, config, env: h.env })).granted, 0);
  // Returned quota (HeyReach definitely refused the leads) can be used again, and never goes below zero.
  await h.store.releasePushes(TUESDAY, 4);
  assert.equal(h.ledger(TUESDAY).requests_pushed, 11);
  assert.equal((await h.store.reservePushes({ todayKey: TUESDAY, wanted: 9, config, env: h.env })).granted, 4);
  await h.store.releasePushes(TUESDAY, 500);
  assert.equal(h.ledger(TUESDAY).requests_pushed, 0);
  await assert.rejects(() => h.store.bump(TUESDAY, 'no_such_counter', 1), /unknown ledger counter/);
});

test('caps: a real push takes only the day\'s quota, a second run the same day takes nothing, and no seven days exceed the weekly cap', async () => {
  const leads = Array.from({ length: 160 }, (_, i) => lead(`R${String(i).padStart(3, '0')}`));
  const h = harness({ leads, env: { LINKEDIN_DAILY_CAP: '30', LINKEDIN_DAILY_CAP_WEEK1: '30', LINKEDIN_DAILY_SIDE_BY_SIDE: '20', LINKEDIN_DAILY_RE_ENGAGE: '10',
    LINKEDIN_DAILY_SIDE_BY_SIDE_WEEK1: '20', LINKEDIN_DAILY_RE_ENGAGE_WEEK1: '10' } });
  await h.store.insertQueued(leads.map((item, i) => queuedRow(item.id, { score: 1000 - i })));

  const dry = await runDailyPush({ deps: h.deps });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.summary.toPush, 30);
  assert.equal(h.calls.add.length, 0, 'a dry run sends nothing to HeyReach');
  assert.equal(h.ledger(TUESDAY).requests_pushed, 0, 'and spends no quota');
  assert.ok(h.rows().every(item => item.status === 'queued'));

  const pushedByDay = {};
  for (const day of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09']) {
    h.now = at(day);
    const result = await h.push();
    pushedByDay[day] = result.pushed;
    const again = await h.push();                      // the same day, run twice
    assert.equal(again.pushed, 0, `${day}: a second run pushes nobody`);
    assert.equal(h.ledger(day).requests_pushed, result.pushed);
  }
  assert.deepEqual(pushedByDay, { '2026-12-01': 30, '2026-12-02': 30, '2026-12-03': 30, '2026-12-04': 10, '2026-12-05': 0, '2026-12-06': 0,
    '2026-12-07': 0, '2026-12-08': 30, '2026-12-09': 30 }, 'Mon Dec 7: the week is still full until Dec 1 leaves the window');
  const days = Object.keys(pushedByDay);
  for (let i = 0; i < days.length; i += 1) {
    const window = days.filter(day => day <= days[i] && day > addDays(days[i], -7)).reduce((sum, day) => sum + pushedByDay[day], 0);
    assert.ok(window <= 100, `seven days ending ${days[i]}: ${window}`);
  }
  // Highest score first, and every pushed lead exactly once.
  const sent = h.calls.add.flatMap(call => call.leads.map(item => item.profileUrl));
  assert.equal(sent.length, 160);
  assert.equal(new Set(sent).size, 160);
  assert.equal(sent[0], 'https://www.linkedin.com/in/r000');
  assert.ok(h.calls.add.every(call => call.campaignId === '102' && call.leads.length <= 100));
  assert.equal(h.rows().filter(item => item.status === 'pushed').length, 160);
});

test('caps: the real run needs the switch on and the dry run\'s digest; a refusal from HeyReach returns the leads and their quota', async () => {
  const leads = ['A', 'B', 'C'].map(id => lead(id));
  const h = harness({ leads });
  await h.store.insertQueued(leads.map(item => queuedRow(item.id)));
  const dry = await runDailyPush({ deps: h.deps });

  await assert.rejects(() => runDailyPush({ deps: h.deps, apply: true }), error => error.code === 'plan_changed' && error.digest === dry.digest);
  await assert.rejects(() => runDailyPush({ deps: h.deps, apply: true, confirm: 'f'.repeat(64) }), error => error.code === 'plan_changed');
  h.env.HEYREACH_ENABLED = 'false';
  await assert.rejects(() => runDailyPush({ deps: h.deps, apply: true, confirm: dry.digest }), error => error.code === 'INTEGRATION_DISABLED' && error.status === 503);
  // Off: the dry run still plans, without asking HeyReach anything.
  const listed = h.calls.list;
  const offline = await runDailyPush({ deps: h.deps });
  assert.equal(offline.summary.toPush, 3);
  assert.equal(h.calls.list, listed);
  assert.equal(offline.campaigns.re_engage.status, 'unverified');
  h.env.HEYREACH_ENABLED = 'true';
  h.env.LINKEDIN_DAILY_CAP = 'twenty';
  await assert.rejects(() => runDailyPush({ deps: h.deps, apply: true, confirm: dry.digest }), error => error.code === 'configuration');
  delete h.env.LINKEDIN_DAILY_CAP;
  assert.equal(h.calls.add.length, 0);
  assert.equal(h.ledger(TUESDAY).requests_pushed, 0);

  // HeyReach definitely refuses (400): the leads go back to the queue and the quota is returned.
  h.addError = new HeyReachError('HeyReach 400: Campaign must be active', { status: 400, code: 'VALIDATION_ERROR' });
  let result = await h.push();
  assert.equal(result.pushed, 0);
  assert.equal(result.totals.returnedToQueue, 3);
  assert.match(result.errors[0], /VALIDATION_ERROR/);
  assert.ok(h.rows().every(item => item.status === 'queued' && item.pushed_at === null && item.note_variant === ''));
  assert.equal(h.ledger(TUESDAY).requests_pushed, 0);

  // An uncertain failure (timeout): the leads may be in HeyReach, so they stay pushed and the quota stays spent.
  h.addError = new HeyReachError('HeyReach request timed out', { retryable: true, code: 'TIMEOUT' });
  result = await h.push();
  assert.equal(result.totals.uncertain, 3);
  assert.ok(h.rows().every(item => item.status === 'pushed'));
  assert.equal(h.ledger(TUESDAY).requests_pushed, 3, 'never resent on uncertainty, never over the cap');
  h.addError = null;
  assert.equal((await h.push()).pushed, 0);
});

test('caps: a push whose plan was made before another run spent the quota takes only what the ledger still grants', async () => {
  const leads = Array.from({ length: 20 }, (_, i) => lead(`S${String(i).padStart(2, '0')}`));
  const h = harness({ leads });
  await h.store.insertQueued(leads.map((item, i) => queuedRow(item.id, { score: 100 - i })));
  const dry = await runDailyPush({ deps: h.deps });
  assert.equal(dry.summary.toPush, 15);
  // Another run takes 12 of today's 15 after this run read the ledger (the read here is stale on purpose).
  await h.store.reservePushes({ todayKey: TUESDAY, wanted: 12, config: linkedinConfig(h.env), env: h.env });
  const staleDeps = { ...h.deps, store: { ...h.store, listLedger: async () => [] } };
  const result = await runDailyPush({ deps: staleDeps, apply: true, confirm: dry.digest });
  assert.deepEqual([result.totals.reserved, result.pushed], [3, 3], 'the plan said 15; the ledger granted 3');
  assert.equal(h.calls.add.flatMap(call => call.leads).length, 3);
  assert.deepEqual(h.calls.add[0].leads.map(item => item.profileUrl), ['https://www.linkedin.com/in/s00', 'https://www.linkedin.com/in/s01', 'https://www.linkedin.com/in/s02'], 'the highest scores');
  assert.equal(h.ledger(TUESDAY).requests_pushed, 15, 'never over the day\'s cap');
  assert.equal(h.rows().filter(item => item.status === 'pushed').length, 3);
  assert.equal(h.rows().filter(item => item.status === 'queued').length, 17);
});

// ── the daily split between the arms ─────────────────────────────────────────

test('arm split: each arm has a reserved share of the day, set by env vars; unused slots go to the other arm', () => {
  const config = linkedinConfig({});
  assert.deepEqual([config.splitWeek1, config.split], [{ side_by_side: 10, re_engage: 5 }, { side_by_side: 14, re_engage: 6 }]);
  const custom = linkedinConfig({ LINKEDIN_DAILY_SIDE_BY_SIDE: '12', LINKEDIN_DAILY_RE_ENGAGE: '8', LINKEDIN_DAILY_SIDE_BY_SIDE_WEEK1: '9', LINKEDIN_DAILY_RE_ENGAGE_WEEK1: '6' });
  assert.deepEqual([custom.errors, custom.split, custom.splitWeek1], [[], { side_by_side: 12, re_engage: 8 }, { side_by_side: 9, re_engage: 6 }]);
  // The period's shares travel with the quota.
  const started = linkedinConfig({ LINKEDIN_START_DATE: TUESDAY });
  assert.deepEqual(pushQuota({ config: started, todayKey: '2026-12-07', ledger: [], env: {} }).shares, { side_by_side: 10, re_engage: 5 });
  assert.deepEqual(pushQuota({ config: started, todayKey: '2026-12-08', ledger: [], env: {} }).shares, { side_by_side: 14, re_engage: 6 });
  // The two shares must add up to the day's cap. If they do not, nothing is pushed until they do: no guess is made.
  for (const env of [{ LINKEDIN_DAILY_CAP: '25' }, { LINKEDIN_DAILY_SIDE_BY_SIDE: '15' }, { LINKEDIN_DAILY_RE_ENGAGE_WEEK1: '4' }, { LINKEDIN_DAILY_SIDE_BY_SIDE_WEEK1: 'ten' }]) {
    const bad = linkedinConfig(env);
    assert.equal(bad.errors.length, 1, JSON.stringify([env, bad.errors]));
    const quota = pushQuota({ config: bad, todayKey: TUESDAY, ledger: [], env: {} });
    assert.deepEqual([quota.allowed, /^configuration: /.test(quota.block)], [0, true]);
  }
  assert.equal(linkedinConfig({ LINKEDIN_DAILY_CAP: '25' }).errors[0], 'LINKEDIN_DAILY_SIDE_BY_SIDE + LINKEDIN_DAILY_RE_ENGAGE (14 + 6) must equal LINKEDIN_DAILY_CAP (25)');
  // Lowering the daily cap also lowers week 1 (never looser than the weeks after), so both periods' shares need setting.
  assert.deepEqual(linkedinConfig({ LINKEDIN_DAILY_CAP: '10' }).errors, ['LINKEDIN_DAILY_SIDE_BY_SIDE + LINKEDIN_DAILY_RE_ENGAGE (14 + 6) must equal LINKEDIN_DAILY_CAP (10)',
    'LINKEDIN_DAILY_SIDE_BY_SIDE_WEEK1 + LINKEDIN_DAILY_RE_ENGAGE_WEEK1 (10 + 5) must equal LINKEDIN_DAILY_CAP_WEEK1 (10)']);
  // A cap that is itself invalid is reported once, not three times.
  assert.deepEqual(linkedinConfig({ LINKEDIN_DAILY_CAP: 'lots' }).errors, ['LINKEDIN_DAILY_CAP is not a whole number']);
  assert.deepEqual(linkedinConfig({ LINKEDIN_DAILY_CAP: '25', LINKEDIN_DAILY_SIDE_BY_SIDE: '17', LINKEDIN_DAILY_RE_ENGAGE: '8' }).errors, []);

  const week1 = { side_by_side: 10, re_engage: 5 };
  const later = { side_by_side: 14, re_engage: 6 };
  const take = input => armAllocation(input).take;
  assert.deepEqual(take({ allowed: 15, shares: week1, eligible: { side_by_side: 258, re_engage: 150 } }), { side_by_side: 10, re_engage: 5 });
  assert.deepEqual(take({ allowed: 20, shares: later, eligible: { side_by_side: 258, re_engage: 150 } }), { side_by_side: 14, re_engage: 6 });
  // One arm is short: its unused slots go to the other, in either direction.
  assert.deepEqual(take({ allowed: 15, shares: week1, eligible: { side_by_side: 3, re_engage: 150 } }), { side_by_side: 3, re_engage: 12 });
  assert.deepEqual(take({ allowed: 15, shares: week1, eligible: { side_by_side: 50, re_engage: 2 } }), { side_by_side: 13, re_engage: 2 });
  assert.deepEqual(take({ allowed: 15, shares: week1, eligible: { side_by_side: 0, re_engage: 0 } }), { side_by_side: 0, re_engage: 0 });
  assert.deepEqual(take({ allowed: 15, shares: week1, eligible: { side_by_side: 4, re_engage: 3 } }), { side_by_side: 4, re_engage: 3 });
  // Fewer slots than the shares (the weekly cap binds): the shares shrink in proportion, and the total never exceeds what is left.
  assert.deepEqual(take({ allowed: 5, shares: later, eligible: { side_by_side: 50, re_engage: 50 } }), { side_by_side: 4, re_engage: 1 });
  assert.deepEqual(take({ allowed: 1, shares: later, eligible: { side_by_side: 0, re_engage: 9 } }), { side_by_side: 0, re_engage: 1 });
  assert.deepEqual(take({ allowed: 0, shares: week1, eligible: { side_by_side: 50, re_engage: 50 } }), { side_by_side: 0, re_engage: 0 });
  // A second run the same day: what each arm already used comes off its share.
  assert.deepEqual(take({ allowed: 4, shares: week1, used: { side_by_side: 10, re_engage: 1 }, eligible: { side_by_side: 50, re_engage: 50 } }), { side_by_side: 0, re_engage: 4 });
  assert.deepEqual(take({ allowed: 9, shares: week1, used: { side_by_side: 4, re_engage: 2 }, eligible: { side_by_side: 20, re_engage: 0 } }), { side_by_side: 9, re_engage: 0 });
  for (let allowed = 0; allowed <= 25; allowed += 1) {
    for (const eligible of [{ side_by_side: 30, re_engage: 30 }, { side_by_side: 2, re_engage: 30 }, { side_by_side: 30, re_engage: 1 }]) {
      const result = take({ allowed, shares: later, eligible });
      assert.ok(result.side_by_side + result.re_engage <= Math.min(allowed, 20), `allowed ${allowed}`);
      assert.equal(result.side_by_side + result.re_engage, Math.min(allowed, 20, eligible.side_by_side + eligible.re_engage), `allowed ${allowed}: no slot is left unused while a lead is eligible`);
    }
  }
});

test('arm split: a real day pushes 10 side_by_side and 5 re_engage in week 1, 14 and 6 after, and a second run respects what was used', async () => {
  const emailed = { stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: '2026-11-30T18:00:00.000Z' };
  const side = Array.from({ length: 40 }, (_, i) => lead(`S${String(i).padStart(2, '0')}`, emailed));
  const back = Array.from({ length: 40 }, (_, i) => lead(`B${String(i).padStart(2, '0')}`));
  const h = harness({ leads: [...side, ...back] });
  await h.store.insertQueued([...side.map((item, i) => queuedRow(item.id, { arm: 'side_by_side', score: 70 - i })), ...back.map((item, i) => queuedRow(item.id, { score: 99 - i }))]);
  const armsOf = call => call.leads.length;
  const dry = await runDailyPush({ deps: h.deps });
  assert.deepEqual([dry.summary.byArm, dry.summary.split.shares, dry.summary.split.eligible], [{ side_by_side: 10, re_engage: 5 }, { side_by_side: 10, re_engage: 5 }, { side_by_side: 40, re_engage: 40 }]);
  assert.deepEqual(dry.push.map(item => item.leadId), ['S00', 'S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08', 'S09', 'B00', 'B01', 'B02', 'B03', 'B04'],
    're_engage keeps its five slots although every side_by_side lead qualifies and some re_engage leads score higher');
  const first = await h.push();
  assert.equal(first.pushed, 15);
  assert.deepEqual(h.calls.add.map(call => [call.campaignId, armsOf(call)]), [['101', 10], ['102', 5]]);
  assert.equal((await h.push()).pushed, 0, 'the day is full');
  // After week 1 the shares are 14 and 6.
  h.now = at('2026-12-08');
  for (const item of side) item.lastEmailedAt = '2026-12-07T18:00:00.000Z';
  const later = await h.push();
  assert.deepEqual([later.pushed, later.summary.byArm], [20, { side_by_side: 14, re_engage: 6 }]);

  // A day that starts short of leads: the first run pushes what there is, and a later run the same day
  // gives each arm only what is left of its share before sharing out the rest.
  const g = harness({ leads: [...side.slice(0, 20), ...back.slice(0, 20)] });
  for (const item of side) item.lastEmailedAt = '2026-11-30T18:00:00.000Z';
  await g.store.insertQueued(side.slice(0, 10).map(item => queuedRow(item.id, { arm: 'side_by_side' })));
  assert.deepEqual((await g.push()).summary.byArm, { side_by_side: 10, re_engage: 0 }, 'only side_by_side leads are queued so far');
  await g.store.insertQueued([...side.slice(10, 20).map(item => queuedRow(item.id, { arm: 'side_by_side' })), ...back.slice(0, 20).map(item => queuedRow(item.id))]);
  const second = await g.push();
  assert.deepEqual([second.summary.split.usedToday, second.summary.split.shares, second.summary.byArm], [{ side_by_side: 10, re_engage: 0 }, { side_by_side: 0, re_engage: 5 }, { side_by_side: 0, re_engage: 5 }],
    'side_by_side has used its ten for today: the five slots left are re_engage\'s');
  assert.equal(g.ledger(TUESDAY).requests_pushed, 15);
  assert.equal(g.rows().filter(item => item.status === 'pushed' && item.arm === 'side_by_side').length, 10);
  assert.equal(g.rows().filter(item => item.status === 'pushed' && item.arm === 're_engage').length, 5);
});

test('pool move: a side_by_side lead whose email sequence ended without a push joins the re_engage pool and keeps its history', async () => {
  const emailed = { stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: '2026-11-30T18:00:00.000Z' };
  const leads = [lead('DONEA', { contactName: 'Dana Ames' }), lead('DONEB', { stage: 'Contacted', emailStatus: 'emailed', emailStep: '3' }), lead('LIVE', emailed),
    lead('WAITING', { stage: 'Queued', emailStatus: '', emailStep: '' }), lead('OLD'), lead('GONE', { emailStatus: 'replied' })];
  const queue = [queuedRow('DONEA', { arm: 'side_by_side', score: 90 }), queuedRow('DONEB', { arm: 'side_by_side', score: 40 }), queuedRow('LIVE', { arm: 'side_by_side', score: 70 }),
    queuedRow('WAITING', { arm: 'side_by_side', score: 95 }), queuedRow('OLD', { score: 70 }), queuedRow('GONE', { arm: 'side_by_side', score: 99 })];
  const h = harness({ leads, env: { LINKEDIN_DAILY_CAP_WEEK1: '3', LINKEDIN_DAILY_SIDE_BY_SIDE_WEEK1: '2', LINKEDIN_DAILY_RE_ENGAGE_WEEK1: '1', LINKEDIN_NOTES_ENABLED: 'true' } });
  await h.store.insertQueued(queue);
  assert.ok(h.rows().every(item => item.original_arm === item.arm), 'a lead is loaded with its arm as its origin');

  // Dry run: the plan shows the move and writes nothing.
  const dry = await runDailyPush({ deps: h.deps });
  assert.deepEqual(dry.move, [{ leadId: 'DONEA', from: 'side_by_side', to: 're_engage' }, { leadId: 'DONEB', from: 'side_by_side', to: 're_engage' }]);
  assert.deepEqual([dry.summary.movedToReEngage, dry.summary.movedPushedToday, dry.summary.split.eligible], [2, 1, { side_by_side: 1, re_engage: 3 }]);
  assert.ok(h.rows().every(item => item.arm === item.original_arm && item.arm_moved_at === null));
  // side_by_side has one eligible lead for its two slots, so re_engage gets the spare one: DONEA (90) then OLD (70).
  assert.deepEqual(dry.push.map(item => [item.leadId, item.arm, item.originalArm, item.campaignId]), [['LIVE', 'side_by_side', 'side_by_side', '101'],
    ['DONEA', 're_engage', 'side_by_side', '102'], ['OLD', 're_engage', 're_engage', '102']]);
  // A lead still waiting for Email 1 is not moved, and a lead that replied leaves the queue instead.
  assert.deepEqual(dry.waiting.filter(item => item.leadId === 'WAITING').map(item => [item.arm, item.reason]), [['side_by_side', 'email_1_not_sent_yet']]);
  assert.deepEqual(dry.suppress, [{ leadId: 'GONE', reason: 'email_reply' }]);

  const result = await runDailyPush({ deps: h.deps, apply: true, confirm: dry.digest });
  assert.deepEqual([result.pushed, result.totals.moved], [3, 2]);
  const moved = h.rowOf('DONEA');
  assert.deepEqual([moved.status, moved.arm, moved.original_arm, moved.arm_moved_at, moved.heyreach_campaign_id], ['pushed', 're_engage', 'side_by_side', h.now.toISOString(), '102']);
  assert.ok(['B1', 'B2'].includes(moved.note_variant) && moved.note_text.startsWith('Hi Dana, '), 'it gets a re_engage note, pushed to the re_engage campaign');
  // Moved but not pushed today: it is in the re_engage pool from now on.
  assert.deepEqual((({ status, arm, original_arm, arm_moved_at }) => [status, arm, original_arm, arm_moved_at])(h.rowOf('DONEB')), ['queued', 're_engage', 'side_by_side', h.now.toISOString()]);
  assert.deepEqual([h.rowOf('LIVE').arm, h.rowOf('WAITING').arm, h.rowOf('OLD').original_arm], ['side_by_side', 'side_by_side', 're_engage']);
  assert.deepEqual(h.calls.add.map(call => [call.campaignId, call.leads.map(item => item.profileUrl.split('/').pop())]), [['101', ['live']], ['102', ['donea', 'old']]]);
  // The next day it is pushed as a re_engage lead and counts against the re_engage share.
  h.now = at('2026-12-02');
  h.leads.get('LIVE').lastEmailedAt = '2026-12-01T18:00:00.000Z';
  const next = await h.push();
  assert.deepEqual(next.push.map(item => [item.leadId, item.arm, item.originalArm]), [['DONEB', 're_engage', 'side_by_side']]);
  assert.deepEqual(next.move, [], 'a lead is moved once');

  // Reporting still shows where each lead came from: moved leads are their own group.
  await trackEvent({ store: h.store, leadId: 'DONEA', type: 'connection_request_sent', at: h.now.toISOString() });
  await trackEvent({ store: h.store, leadId: 'DONEA', type: 'connection_request_accepted', at: h.now.toISOString() });
  const summary = await buildSummary({ deps: h.deps });
  assert.deepEqual(summary.byArm.map(group => [group.key, group.pushed, group.sent, group.accepted]),
    [['re_engage', 1, 0, 0], ['re_engage_from_side_by_side', 2, 1, 1], ['side_by_side', 1, 0, 0]]);
});

// ── the unattended push: what a person checked by hand on the first day ─────

test('a campaign that is not running is never pushed to: its leads wait and its slots go to the other arm', async () => {
  const emailed = { stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: '2026-11-30T18:00:00.000Z' };
  const side = Array.from({ length: 12 }, (_, i) => lead(`S${i}`, emailed));
  const back = Array.from({ length: 12 }, (_, i) => lead(`B${i}`));
  const h = harness({ leads: [...side, ...back] });
  await h.store.insertQueued([...side.map(item => queuedRow(item.id, { arm: 'side_by_side' })), ...back.map(item => queuedRow(item.id))]);
  for (const status of ['PAUSED', 'DRAFT', 'FINISHED', 'CANCELED', 'FAILED', 'STARTING', 'SCHEDULED']) {
    h.status = { 102: status };
    const dry = await runDailyPush({ deps: h.deps });
    assert.deepEqual([dry.summary.byArm, dry.summary.waitingReasons.campaign_not_active], [{ side_by_side: 12, re_engage: 0 }, 12], status);
    assert.ok(dry.notes.includes(`campaign 102 (re_engage) is ${status}: nothing is pushed to it until it is running`), status);
    assert.ok(dry.waiting.filter(item => item.reason === 'campaign_not_active').every(item => item.arm === 're_engage' && item.detail === status));
  }
  // The real push: nothing reaches the paused campaign.
  h.status = { 102: 'PAUSED' };
  await h.push();
  assert.deepEqual(h.calls.add.map(call => [call.campaignId, call.leads.length]), [['101', 12]], 'side_by_side takes the paused arm\'s slots (12 eligible, 15 allowed)');
  assert.equal(h.rows().filter(item => item.arm === 're_engage' && item.status === 'pushed').length, 0);
  // Both campaigns running again: back to normal.
  h.status = {};
  h.now = at('2026-12-02');
  for (const item of side) item.lastEmailedAt = '2026-12-01T18:00:00.000Z';
  assert.deepEqual((await runDailyPush({ deps: h.deps })).summary.byArm, { side_by_side: 0, re_engage: 12 }, 'side_by_side used its leads; re_engage is pushable again');
});

test('HeyReach answering "OK, 0 added" sends the leads back to the queue; a short count is kept and reported', async () => {
  const h = harness({ leads: Array.from({ length: 6 }, (_, i) => lead(`R${i}`)) });
  await h.store.insertQueued(Array.from({ length: 6 }, (_, i) => queuedRow(`R${i}`, { score: 90 - i })));
  // What the paused test campaign answered on the first day: 200 with nothing added.
  h.addResult = () => ({ added: 0, updated: 0, failed: 0 });
  let result = await h.push();
  assert.deepEqual([result.pushed, result.totals.returnedToQueue, result.totals.shortfall], [0, 6, 0]);
  assert.deepEqual(result.errors, ['campaign 102: HeyReach accepted the request but added none of 6 lead(s)']);
  assert.ok(h.rows().every(item => item.status === 'queued' && item.pushed_at === null));
  assert.equal(h.ledger(TUESDAY).requests_pushed, 0, 'the quota is returned');
  // HeyReach adds some and fails some: it does not say which, so they stay pushed (never resent blind) and it is reported.
  h.addResult = (_id, list) => ({ added: list.length - 2, updated: 0, failed: 2 });
  result = await h.push();
  assert.deepEqual([result.pushed, result.totals.added, result.totals.failed, result.totals.shortfall], [6, 4, 2, 2]);
  assert.deepEqual(result.errors, ['campaign 102: HeyReach added 4, updated 0, failed 2 of 6']);
  assert.equal(h.rows().filter(item => item.status === 'pushed').length, 6);
  assert.equal(h.ledger(TUESDAY).requests_pushed, 6);
  // Updated counts as taken: a lead HeyReach already had is not a shortfall.
  const g = harness({ leads: [lead('U1'), lead('U2')] });
  await g.store.insertQueued([queuedRow('U1'), queuedRow('U2')]);
  g.addResult = () => ({ added: 1, updated: 1, failed: 0 });
  result = await g.push();
  assert.deepEqual([result.pushed, result.errors], [2, []]);
});

test('the unattended push: a clean day sends no text; any problem texts the owner with counts, never a person', async () => {
  const setup = async (env = {}) => {
    const leads = Array.from({ length: 20 }, (_, i) => lead(`A${i}`, { contactName: `Annabel Person${i}`, company: `Secret Co ${i}` }));
    const h = harness({ leads, env });
    await h.store.insertQueued(leads.map(item => queuedRow(item.id)));
    return h;
  };
  // A clean day: the day's quota, no text.
  let h = await setup();
  let outcome = await runAutoPush({ deps: h.deps });
  assert.deepEqual([outcome.result.pushed, outcome.problems, outcome.alert, h.sms.length], [15, [], null, 0]);
  // Run again the same day (a restart, a manual push first): nothing owed, nothing pushed, no text.
  outcome = await runAutoPush({ deps: h.deps });
  assert.deepEqual([outcome.result.pushed, outcome.problems, h.sms.length], [0, [], 0]);
  // A weekend or blackout day: no text either.
  h.now = at('2026-12-05');
  outcome = await runAutoPush({ deps: h.deps });
  assert.deepEqual([outcome.result.quota.block, outcome.problems, h.sms.length], ['weekend', [], 0]);

  // A campaign that is not running: its slots go to the other arm (here there is none), and the owner is told.
  h = await setup();
  h.status = { 102: 'PAUSED' };
  outcome = await runAutoPush({ deps: h.deps });
  assert.deepEqual([outcome.result.pushed, outcome.problems], [0, ['campaign 102 (re_engage) is PAUSED']]);
  assert.deepEqual(h.sms, ['ScaleLab LinkedIn auto push 2026-12-01: pushed 0 of 15. campaign 102 (re_engage) is PAUSED Open: https://crm.example.test/#linkedin']);

  // HeyReach adds none, or fewer than it was sent.
  h = await setup();
  h.addResult = (_id, list) => ({ added: list.length - 3, updated: 0, failed: 3 });
  outcome = await runAutoPush({ deps: h.deps });
  assert.deepEqual(outcome.problems, ['campaign 102: HeyReach added 12, updated 0, failed 3 of 15']);
  assert.match(h.sms[0], /^ScaleLab LinkedIn auto push 2026-12-01: pushed 15 of 15\. campaign 102: HeyReach added 12, updated 0, failed 3 of 15 Open: /);

  // A passing failure (a storage blip, HeyReach unreachable) is tried once more two minutes later.
  h = await setup();
  h.listError = new HeyReachError('HeyReach request timed out', { retryable: true, code: 'TIMEOUT' });
  const realList = h.client.listCampaigns;
  let calls = 0;
  h.client.listCampaigns = async () => { calls += 1; if (calls === 1) throw h.listError; h.listError = null; return realList(); };
  outcome = await runAutoPush({ deps: h.deps });
  assert.deepEqual([outcome.result.pushed, outcome.problems, h.sleeps, h.sms.length], [15, [], [120000], 0], 'the retry pushed the day: no text');
  assert.ok(h.log.some(line => /auto push failed \(TIMEOUT\); trying once more in 120s/.test(line)));
  // Still failing on the retry: nothing pushed, and the owner is told it did not run.
  h = await setup();
  h.client.listCampaigns = async () => { throw new HeyReachError('HeyReach request failed (503)', { status: 503, retryable: true, code: 'REQUEST_ERROR' }); };
  outcome = await runAutoPush({ deps: h.deps });
  assert.deepEqual([outcome.result, outcome.failure, h.sleeps.length, h.calls.add.length], [null, 'REQUEST_ERROR', 1, 0]);
  assert.deepEqual(h.sms, ['ScaleLab LinkedIn auto push 2026-12-01: pushed 0. did not run: REQUEST_ERROR Open: https://crm.example.test/#linkedin']);
  // A configuration error is not retried: it cannot change in two minutes.
  h = await setup({ LINKEDIN_DAILY_CAP: 'twenty' });
  outcome = await runAutoPush({ deps: h.deps });
  assert.deepEqual([outcome.failure, h.sleeps.length], ['configuration', 0]);
  assert.match(h.sms[0], /did not run: configuration/);
  // Nothing ready on a push day (the queue ran out): the owner is told once that day.
  h = harness({ leads: [] });
  outcome = await runAutoPush({ deps: h.deps });
  assert.deepEqual(outcome.problems, ['no lead was ready to push today']);
  // The owner SMS switch is off: nothing is sent, the problem is still returned and logged.
  h = await setup({ SCALELAB_REPLY_SMS_ENABLED: 'false' });
  h.status = { 102: 'PAUSED' };
  outcome = await runAutoPush({ deps: h.deps });
  assert.deepEqual([outcome.alert.sent, outcome.alert.sms, h.sms.length], [false, 'sms_disabled', 0]);
  // No text ever names a person or a company, or carries an address.
  for (const text of h.sms) assert.equal(/Annabel|Person|Secret Co|@/.test(text), false, text);
});

test('test mode refuses a campaign that is not running instead of reporting "added 0"', async () => {
  const h = harness({ env: { HEYREACH_CAMPAIGN_ID_TEST: '999' } });
  const realList = h.client.listCampaigns;
  h.client.listCampaigns = async () => (await realList()).map(item => (item.id === '999' ? { ...item, status: 'PAUSED' } : item));
  await assert.rejects(() => testAdd({ deps: h.deps, linkedinUrl: 'https://www.linkedin.com/in/owner-test', apply: true }),
    error => error.code === 'test_campaign_not_active' && /The test campaign is PAUSED/.test(error.message));
  assert.equal(h.calls.add.length, 0);
  // The stop is not affected: HeyReach stops a lead in a paused campaign.
  assert.equal((await testStop({ deps: h.deps, linkedinUrl: 'https://www.linkedin.com/in/owner-test', apply: true })).stopped, true);
});

// ── who is pushed, and when ─────────────────────────────────────────────────

test('eligibility: a reply, an opt-out, a bounce, a booking or a hold on the email side stops LinkedIn outreach', () => {
  const stop = (overrides, extra = {}) => emailStop(lead('L', overrides), { suppressedEmails: new Set(), ...extra });
  assert.equal(stop({}), '');
  assert.equal(stop({ notes: '[REPLY: Unsubscribed]' }), 'opted_out');
  assert.equal(stop({ stage: 'Unsub' }), 'opted_out');
  assert.equal(stop({}, { suppressedEmails: new Set(['l@example.test']) }), 'opted_out');
  assert.equal(stop({ notes: '[BOUNCED: hard]' }), 'bounced');
  assert.equal(stop({ emailStatus: 'replied' }), 'email_reply');
  assert.equal(stop({ notes: '[REPLY: Interested]' }), 'email_reply');
  assert.equal(stop({ notes: '[REPLY: Not Interested]' }), 'email_reply');
  assert.equal(stop({ stage: 'Replied' }), 'email_reply');
  assert.equal(stop({ stage: 'Promoted' }), 'booked');
  assert.equal(stop({ stage: 'call_booked' }), 'booked');
  assert.equal(stop({ notes: '[MANUAL HOLD] owner is talking to them' }), 'human_hold');
  assert.equal(stop({ stage: 'Review' }), 'human_hold');
  assert.equal(stop({ notes: '[ARCHIVED: campaign_completed]', stage: 'Archived' }), 'archived');
  assert.equal(stop({ clientId: 'jole' }), 'not_scalelab', 'no Jole lead is ever in LinkedIn outreach');
  assert.equal(emailStop(null), 'lead_missing');
  // A finished sequence is exactly a re-engage lead: not a stop. An out-of-office reply is not a reply.
  assert.equal(stop({ stage: 'Done', emailStatus: 'done' }), '');
  for (const marker of ['[REPLY: OOO until 2026-12-10]', '[REPLY: OOO — retry in 7d]', '[REPLY: OOO — no return date, review]']) {
    assert.equal(stop({ notes: marker, emailStatus: 'emailed', emailStep: '1', stage: 'Contacted' }), '', marker);
  }
  assert.equal(stop({ notes: '[REPLY: OOO until 2026-12-10] [REPLY: Interested]', emailStatus: 'emailed' }), 'email_reply', 'a real reply after the autoresponder still stops it');

  assert.equal(excludedCampaign(lead('L', { intendedCampaignVersion: STAFFING_CAMPAIGN_C4.id })), 'hold_company_test');
  assert.equal(excludedCampaign(lead('L', { campaign: STAFFING_CAMPAIGN_C4.name })), 'hold_company_test');
  assert.equal(excludedCampaign(lead('L', { campaign: INSURANCE_CAMPAIGN_1.name })), 'insurance_campaign_1');
  assert.equal(excludedCampaign(lead('L', { leadNiche: INSURANCE_CAMPAIGN_1.niche })), 'insurance_campaign_1');
  assert.equal(excludedCampaign(lead('L')), '');
});

test('Arm A (side_by_side): pushed only when the next email, by the real sends and send windows, is at most two business days away', () => {
  const now = at(TUESDAY).getTime();
  const verdict = (overrides, { when = now, activities = [], env = {} } = {}) => pushVerdict(row('L', { arm: 'side_by_side' }), lead('L', overrides),
    { suppressedEmails: new Set(), now: when, env, todayKey: dayKeyOf(when), activities });
  const contacted = extra => ({ stage: 'Contacted', emailStatus: 'emailed', ...extra });
  // Email 1 on Monday: Email 2 is due Thursday, two business days from Tuesday.
  const { emailDueAt, ...due } = verdict(contacted({ emailStep: '1', lastEmailedAt: '2026-11-30T18:00:00.000Z' }));
  assert.deepEqual(due, { ok: true, emailStep: 2, emailDay: '2026-12-03', emailBasis: 'touch1_plus_3d', businessDaysAway: 2 });
  assert.equal(dayKeyOf(emailDueAt), '2026-12-03');
  // Email 1 today: Email 2 is due Friday, three business days away. Not yet.
  const notYet = verdict(contacted({ emailStep: '1', lastEmailedAt: '2026-12-01T17:00:00.000Z' }));
  assert.deepEqual([notYet.ok, notYet.reason, notYet.final, notYet.detail], [false, 'email_not_due_yet', false, 'Email 2 on 2026-12-04']);
  // An overdue follow-up goes in the next send window: today.
  assert.deepEqual([verdict(contacted({ emailStep: '1', lastEmailedAt: '2026-11-20T18:00:00.000Z' })).emailDay,
    verdict(contacted({ emailStep: '1', lastEmailedAt: '2026-11-20T18:00:00.000Z' })).businessDaysAway], ['2026-12-01', 0]);
  // Due on a Sunday: it goes Monday, one business day from Friday.
  const friday = verdict(contacted({ emailStep: '1', lastEmailedAt: '2026-12-03T18:00:00.000Z' }), { when: at('2026-12-04').getTime() });
  assert.deepEqual([friday.ok, friday.emailDay, friday.businessDaysAway], [true, '2026-12-07', 1]);
  // Due after the day's last send window (11:30 Pacific): it goes the next morning, not that day.
  const afterWindows = verdict(contacted({ emailStep: '1', lastEmailedAt: '2026-11-28T22:00:00.000Z' }));
  assert.deepEqual([afterWindows.ok, afterWindows.emailDay, afterWindows.businessDaysAway], [true, '2026-12-02', 1]);
  // Due on a blackout day: it goes the next send day.
  const blackout = verdict(contacted({ emailStep: '1', lastEmailedAt: '2026-11-30T18:00:00.000Z' }), { env: { SEND_BLACKOUT_DAYS: '2026-12-03' } });
  assert.deepEqual([blackout.ok, blackout.emailDay], [true, '2026-12-04']);
  assert.equal(verdict(contacted({ emailStep: '1', lastEmailedAt: '2026-11-30T18:00:00.000Z' }), { env: { SEND_BLACKOUT_DAYS: 'not-a-day' } }).reason, 'no_email_due',
    'a broken calendar schedules nothing, so nothing is pushed beside it');

  // Email 3 follows the ledger: the later of Email 1 + 7 days and Email 2 + 3 days.
  const emailTwoLate = contacted({ emailStep: '2', lastEmailedAt: '2026-11-30T18:00:00.000Z' });
  const ledger = [{ leadId: 'L', sourceLeadId: 'L', eventType: 'initial_email_sent', occurredAt: '2026-11-24T18:00:00.000Z' }];
  const emailThree = verdict(emailTwoLate, { activities: ledger });
  assert.deepEqual([emailThree.ok, emailThree.emailStep, emailThree.emailDay, emailThree.emailBasis, emailThree.businessDaysAway], [true, 3, '2026-12-03', 'touch2_plus_3d', 2]);
  // With no record of Email 1 the cadence takes its upper bound (Email 2 + 4 days), so the push waits a day.
  const unproven = verdict(emailTwoLate);
  assert.deepEqual([unproven.ok, unproven.reason, unproven.detail], [false, 'email_not_due_yet', 'Email 3 on 2026-12-04']);
  assert.equal(nextEmailDay(lead('L', emailTwoLate), { now, env: {} }).basis, 'touch2_plus_4d_touch1_unproven');

  // Waiting for Email 1: it has no date (it goes when its inbox has room), so the lead is not pushed on a guess.
  for (const overrides of [{ stage: 'Queued', emailStatus: '', emailStep: '' }, { stage: 'Import', emailStatus: '', emailStep: '' }]) {
    const queued = verdict(overrides);
    assert.deepEqual([queued.ok, queued.reason, queued.final], [false, 'email_1_not_sent_yet', false]);
  }
  assert.equal(nextEmailDay(lead('L', { stage: 'Queued', emailStatus: '', emailStep: '' }), { now, env: {} }), null);
  // ...and once Email 1 has gone it is pushed the next business day (Email 2 is then two business days away).
  const sentMonday = contacted({ emailStep: '1', lastEmailedAt: '2026-11-30T16:30:00.000Z' });
  assert.equal(verdict(sentMonday, { when: at('2026-11-30', '19:00:00').getTime() }).reason, 'email_not_due_yet');
  assert.equal(verdict(sentMonday).ok, true);
  // The sequence is over and the lead was never pushed: it joins the re_engage pool.
  for (const overrides of [{ stage: 'Done', emailStatus: 'done' }, contacted({ emailStep: '3' })]) {
    assert.deepEqual(verdict(overrides), { ok: true, moveTo: 're_engage' });
  }
  // Email still owns the lead but its next email cannot be dated (the ledger already shows that step sent): it waits where it is.
  const stale = contacted({ emailStep: '1', lastEmailedAt: '2026-11-27T18:00:00.000Z' });
  const staleLedger = [{ leadId: 'L', sourceLeadId: 'L', eventType: 'initial_email_sent', occurredAt: '2026-11-27T18:00:00.000Z' },
    { leadId: 'L', sourceLeadId: 'L', eventType: 'follow_up_sent', occurredAt: '2026-11-30T18:00:00.000Z', metadata: { sequenceStep: 2 } }];
  const waits = verdict(stale, { activities: staleLedger });
  assert.deepEqual([waits.ok, waits.reason, waits.final], [false, 'no_email_due', false]);
  // A re_engage row is never moved anywhere.
  assert.deepEqual(pushVerdict(row('L'), lead('L'), { suppressedEmails: new Set(), now, env: {}, todayKey: TUESDAY }), { ok: true });
});

test('Arm B (re_engage) waits while email is still working the lead; nobody replied, opted out, bounced, booked or in an excluded campaign is ever pushed', () => {
  const now = at(TUESDAY).getTime();
  const verdict = (overrides, extra = {}) => pushVerdict(row('L'), lead('L', overrides), { suppressedEmails: new Set(), now, env: {}, todayKey: TUESDAY, ...extra });
  assert.deepEqual(verdict({}), { ok: true });
  assert.deepEqual(verdict({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '3' }), { ok: true }, 'sequence exhausted');
  for (const overrides of [{ stage: 'Queued', emailStatus: '', emailStep: '' }, { stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' }]) {
    const waiting = verdict(overrides);
    assert.deepEqual([waiting.ok, waiting.reason, waiting.final], [false, 'active_sequence', false]);
  }
  const sequence = verdict({}, { activities: [{ eventType: 'sequence_enrolled', occurredAt: '2026-11-20T00:00:00Z', metadata: '{"sequenceId":"no_show_recovery_v1"}' }] });
  assert.equal(sequence.reason, 'active_sequence');
  assert.equal(verdict({ emailStatus: 'mystery' }).reason, 'state_unknown');
  // Final: these leave the queue.
  for (const [overrides, reason] of [[{ emailStatus: 'replied' }, 'email_reply'], [{ notes: '[REPLY: Unsubscribed]' }, 'opted_out'],
    [{ notes: '[BOUNCED]' }, 'bounced'], [{ stage: 'Promoted' }, 'booked'], [{ notes: '[MANUAL HOLD]' }, 'human_hold'],
    [{ clientId: 'jole' }, 'not_scalelab'], [{ intendedCampaignVersion: STAFFING_CAMPAIGN_C4.id }, 'hold_company_test'],
    [{ campaign: INSURANCE_CAMPAIGN_1.name }, 'insurance_campaign_1']]) {
    assert.deepEqual(verdict(overrides), { ok: false, reason, final: true }, reason);
  }
  assert.deepEqual(pushVerdict(row('L'), null, { suppressedEmails: new Set(), now, env: {}, todayKey: TUESDAY }), { ok: false, reason: 'lead_missing', final: true });
  assert.equal(pushVerdict(row('L', { status: 'pushed' }), lead('L'), { suppressedEmails: new Set(), now, env: {}, todayKey: TUESDAY }).reason, 'status_pushed');
});

test('the daily plan: side_by_side then re_engage, highest score first in each, inside the quota', () => {
  const emailed = at1 => ({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: at1 });
  const leads = [
    lead('A1', emailed('2026-11-30T18:00:00.000Z')), lead('A2', emailed('2026-11-30T18:00:00.000Z')),   // Email 2 on Thursday
    lead('A3', emailed('2026-12-01T17:00:00.000Z')),                                                    // Email 2 on Friday: not yet
    lead('A4', { stage: 'Queued', emailStatus: '', emailStep: '' }),                                    // Email 1 not sent yet
    lead('B1'), lead('B2'), lead('B3'), lead('GONE', { emailStatus: 'replied' }),
  ];
  const rows = [row('B1', { score: 99 }), row('A1', { arm: 'side_by_side', score: 10 }), row('A2', { arm: 'side_by_side', score: 70 }),
    row('A3', { arm: 'side_by_side', score: 95 }), row('A4', { arm: 'side_by_side', score: 98 }), row('B2', { score: 80 }), row('B3', { score: 60 }),
    row('GONE', { score: 100 })];
  const config = linkedinConfig({ LINKEDIN_START_DATE: TUESDAY });
  const campaigns = { side_by_side: { id: '101', name: 'Side by side', status: 'IN_PROGRESS' }, re_engage: { id: '102', name: 'Re-engage', status: 'IN_PROGRESS' } };
  const args = { rows, leadsById: new Map(leads.map(item => [item.id, item])), suppressedEmails: new Set(), config, campaigns, now: at(TUESDAY).getTime(), env: {} };
  const quota = allowed => ({ ...pushQuota({ config, todayKey: TUESDAY, ledger: [], env: {} }), allowed });

  let plan = planDailyPush({ ...args, quota: quota(4) });
  assert.deepEqual(plan.push.map(item => item.leadId), ['A2', 'A1', 'B1', 'B2'], 'each arm in score order; only two side_by_side leads qualify, so re_engage takes the other two slots');
  assert.deepEqual(plan.push.map(item => item.campaignId), ['101', '101', '102', '102']);
  assert.deepEqual(plan.suppress, [{ leadId: 'GONE', reason: 'email_reply' }]);
  assert.deepEqual(plan.summary.waitingReasons, { email_not_due_yet: 1, email_1_not_sent_yet: 1, over_quota: 1 });
  assert.deepEqual(plan.summary.byArm, { side_by_side: 2, re_engage: 2 });
  assert.ok(plan.push.every(item => item.noteVariant === NO_NOTE && item.noteText === ''), 'notes are off unless LINKEDIN_NOTES_ENABLED is true');
  assert.deepEqual(plan.push[0], { leadId: 'A2', arm: 'side_by_side', originalArm: 'side_by_side', moved: false, score: 70, profileKey: 'linkedin.com/in/a2',
    profileUrl: 'https://www.linkedin.com/in/a2', campaignId: '101', campaignName: 'Side by side', firstName: 'FirstA2', lastName: 'LastA2',
    company: 'Company A2', email: 'a2@example.test', noteVariant: NO_NOTE, noteText: '', emailStep: 2, emailDay: '2026-12-03' });
  assert.deepEqual(plan.move, []);

  // A quota of one takes the best Arm A lead only. Zero (a weekend) takes nobody.
  assert.deepEqual(planDailyPush({ ...args, quota: quota(1) }).push.map(item => item.leadId), ['A2']);
  plan = planDailyPush({ ...args, quota: { ...quota(0), block: 'weekend' } });
  assert.equal(plan.push.length, 0);
  assert.equal(plan.summary.waitingReasons.not_a_push_day, 5);
  // An arm with no HeyReach campaign configured is not pushed.
  plan = planDailyPush({ ...args, quota: quota(10), campaigns: { side_by_side: null, re_engage: campaigns.re_engage } });
  assert.deepEqual(plan.push.map(item => item.leadId), ['B1', 'B2', 'B3']);
  assert.equal(plan.summary.waitingReasons.campaign_not_configured, 2);
  // Scores tie often. Among equal scores: the soonest email day, then the email that has been due longest
  // (the order the sender itself works through follow-ups), then lead id.
  const tied = [lead('T1', emailed('2026-11-30T18:00:00.000Z')), lead('T2', emailed('2026-11-27T18:00:00.000Z')), lead('T3', emailed('2026-11-30T18:00:00.000Z')),
    lead('T4', emailed('2026-11-25T18:00:00.000Z')), lead('T5', emailed('2026-11-27T17:00:00.000Z'))];
  const tiedPlan = planDailyPush({ ...args, rows: tied.map(item => row(item.id, { arm: 'side_by_side', score: 70 })), leadsById: new Map(tied.map(item => [item.id, item])), quota: quota(4) });
  assert.deepEqual(tiedPlan.push.map(item => [item.leadId, item.emailDay]), [['T4', '2026-12-01'], ['T5', '2026-12-01'], ['T2', '2026-12-01'], ['T1', '2026-12-03']],
    'three emails are due today: the one overdue since Saturday first; the Thursday email after them, by lead id');
  // The digest names the day, the leads, their campaign and their note.
  assert.notEqual(planDailyPush({ ...args, quota: quota(4) }).digest, planDailyPush({ ...args, quota: quota(3) }).digest);
  assert.equal(planDailyPush({ ...args, quota: quota(4) }).digest, planDailyPush({ ...args, quota: quota(4) }).digest);
  assert.throws(() => planDailyPush({ ...args, quota: quota(4), suppressedEmails: null }), /Suppression list is required/);
});

// ── notes ───────────────────────────────────────────────────────────────────

test('notes: two variants per arm with the owner\'s copy, variables filled in per lead, 280 characters at most', () => {
  const config = loadNoteConfig();
  assert.deepEqual([config.placeholder, config.customField, MAX_NOTE_CHARS], [false, 'linkedin_note', 280]);
  // The copy, exactly as the owner gave it.
  assert.deepEqual(config.variants, {
    side_by_side: [
      { id: 'A1', text: "Hi {first_name}, I emailed you about getting {company} in front of employers who need workers. Figured I'd connect here too in case LinkedIn is easier." },
      { id: 'A2', text: 'Hi {first_name}, I help industrial staffing agencies land meetings with employers who are hiring, and we only get paid for meetings that actually happen. Would be great to connect.' }],
    re_engage: [
      { id: 'B1', text: 'Hi {first_name}, I reached out by email a while back about winning more employer accounts for {company}. Not sure it landed, so connecting here instead.' },
      { id: 'B2', text: 'Hi {first_name}, I work with staffing agencies on landing new employer accounts. Always good to connect with agency owners.' }],
  });

  // A lead gets one of its own arm's variants, always the same one, and each arm's split is close to even.
  const counts = { A1: 0, A2: 0, B1: 0, B2: 0 };
  for (let i = 0; i < 400; i += 1) for (const arm of ['side_by_side', 're_engage']) counts[assignVariant(`lead-${i}`, config.variants[arm]).id] += 1;
  assert.ok(Object.values(counts).every(count => count > 150), JSON.stringify(counts));
  const idFor = (arm, variant) => Array.from({ length: 60 }, (_, i) => `lead-${i}`).find(id => assignVariant(id, config.variants[arm]).id === variant);
  const render = (arm, variant, who = {}) => noteFor({ leadId: idFor(arm, variant), arm, contactName: 'Anna Lee', company: 'Acme Staffing', ...who }, { enabled: true });
  // Rendered here, per lead: nothing is left for HeyReach to fill in.
  assert.deepEqual(render('side_by_side', 'A1'), { variant: 'A1', text: "Hi Anna, I emailed you about getting Acme Staffing in front of employers who need workers. Figured I'd connect here too in case LinkedIn is easier." });
  assert.deepEqual(render('side_by_side', 'A2'), { variant: 'A2', text: 'Hi Anna, I help industrial staffing agencies land meetings with employers who are hiring, and we only get paid for meetings that actually happen. Would be great to connect.' });
  assert.deepEqual(render('re_engage', 'B1'), { variant: 'B1', text: 'Hi Anna, I reached out by email a while back about winning more employer accounts for Acme Staffing. Not sure it landed, so connecting here instead.' });
  assert.deepEqual(render('re_engage', 'B2'), { variant: 'B2', text: 'Hi Anna, I work with staffing agencies on landing new employer accounts. Always good to connect with agency owners.' });
  // Off: no note at all, and it is recorded as such.
  assert.deepEqual(noteFor({ leadId: 'lead-7', arm: 're_engage', contactName: 'Anna Lee', company: 'Acme' }, { enabled: false }), { variant: NO_NOTE, text: '' });

  // Fail closed on an unfilled variable: no usable first name, or no company where the variant names one.
  for (const contactName of ['', 'J. Smith', 'info@acme.example', 'Dr.', '{first_name}']) {
    assert.deepEqual(render('re_engage', 'B2', { contactName }), { problem: 'note_unfilled_first_name', variant: 'B2' }, contactName);
  }
  assert.deepEqual(render('side_by_side', 'A1', { company: '' }), { problem: 'note_unfilled_company', variant: 'A1' });
  assert.deepEqual(render('re_engage', 'B1', { company: '   ' }), { problem: 'note_unfilled_company', variant: 'B1' });
  assert.equal(render('side_by_side', 'A2', { company: '' }).variant, 'A2', 'a variant that does not name the company does not need one');
  // Fail closed over 280 characters: a long company name is not trimmed to fit, the lead is not pushed.
  assert.deepEqual(render('side_by_side', 'A1', { company: 'X'.repeat(160) }), { problem: 'note_too_long', variant: 'A1' });
  assert.equal(render('side_by_side', 'A1', { company: 'X'.repeat(146) }).text.length, 280, 'exactly 280 is allowed');
  assert.deepEqual(render('side_by_side', 'A1', { company: 'X'.repeat(147) }), { problem: 'note_too_long', variant: 'A1' });
  // The name and the company as the emails write them; a brace in a CRM value can never read as a variable.
  assert.deepEqual(['Dr. Anna Lee', 'Mary-Anne Cole', 'AJ Bless', 'J. Smith', 'X'].map(noteFirstName), ['Anna', 'Mary-Anne', 'AJ', '', '']);
  assert.deepEqual(['Acme Staffing | Home', 'Acme - Staffing Agency', 'Mary-Anne\'s Crew', '  Acme   Labor '].map(noteCompany), ['Acme Staffing', 'Acme', 'Mary-Anne\'s Crew', 'Acme Labor']);
  assert.match(render('side_by_side', 'A1', { company: 'Acme {Labor}' }).text, /getting Acme Labor in front of/);

  assert.equal(noteProblem('Hi Anna, would like to connect.'), '');
  assert.equal(noteProblem('x'.repeat(280)), '');
  assert.match(noteProblem('x'.repeat(281)), /281 characters; the limit is 280/);
  for (const text of ['Hi {first_name}, hello', 'Hi Anna } hello', 'Hi {{first_name}}']) assert.equal(noteProblem(text), 'the note has an unfilled variable', text);
  for (const text of ['We charge $500 per meeting', 'Our pricing is simple', 'No retainer and no fee', 'Free trial for 30 days', 'only 10% of firms']) {
    assert.equal(noteProblem(text), 'the note mentions pricing', text);
  }
  assert.equal(noteProblem(''), 'the note is empty');

  // The file is checked when it is read.
  const [a1, a2] = NOTE_FILE.variants.side_by_side;
  assert.throws(() => validateNoteConfig(withVariants({ re_engage: [NOTE_FILE.variants.re_engage[0]] })), /re_engage needs two or three variants/);
  assert.throws(() => validateNoteConfig(withVariants({ side_by_side: [a1, a2, a1, a2] })), /side_by_side needs two or three variants/);
  assert.throws(() => validateNoteConfig(withVariants({ re_engage: [a1, { id: 'B2', text: 'Hi {first_name}' }] })), /variant A1 is defined twice/);
  assert.throws(() => validateNoteConfig(withVariants({ side_by_side: [a1, { id: 'A2', text: 'Hi {first_name}, only $99 a month' }] })), /A2 mentions pricing/);
  assert.throws(() => validateNoteConfig(withVariants({ side_by_side: [a1, { id: 'A2', text: 'Hi {nickname}' }] })), /A2 uses an unknown variable \{nickname\}/);
  assert.throws(() => validateNoteConfig(withVariants({ side_by_side: [a1, { id: 'A2', text: 'Hi {first_name' }] })), /A2 has a stray brace/);
  assert.throws(() => validateNoteConfig(withVariants({ side_by_side: [a1, { id: 'A2', text: 'x'.repeat(281) }] })), /A2 is empty or longer than 280/);
  assert.throws(() => validateNoteConfig({ ...NOTE_FILE, customField: 'note text' }), /customField/);
  // Copy marked as placeholder can never be sent.
  assert.deepEqual(noteFor({ leadId: 'L', arm: 're_engage', contactName: 'Anna Lee', company: 'Acme' }, { enabled: true, config: validateNoteConfig({ ...NOTE_FILE, placeholder: true }) }),
    { problem: 'note_copy_is_placeholder' });
});

test('notes: a push sends each lead its own arm\'s note; a lead whose note cannot be rendered is not pushed', async () => {
  const emailed = { stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: '2026-11-30T18:00:00.000Z' };
  // A lead id whose variant is B1, the re_engage note that names the company.
  const LONG = ['LONGA', 'LONGB', 'LONGC', 'LONGD', 'LONGE', 'LONGF'].find(id => assignVariant(id, loadNoteConfig().variants.re_engage).id === 'B1');
  const leads = [lead('SIDE', { contactName: 'Sam Ortiz', company: 'Ortiz Labor | Home', ...emailed }), lead('BACK', { contactName: 'Bea Novak', company: 'Novak Crews' }),
    lead('NONAME', { contactName: 'J. Doe', company: 'Doe Staffing' }), lead(LONG, { contactName: 'Lou Vega', company: 'V'.repeat(150) })];
  const h = harness({ leads, env: { LINKEDIN_NOTES_ENABLED: 'true' } });
  await h.store.insertQueued([queuedRow('SIDE', { arm: 'side_by_side' }), queuedRow('BACK'), queuedRow('NONAME'), queuedRow(LONG)]);
  const result = await h.push();
  assert.equal(result.pushed, 2);
  // NONAME has no first name to greet; the long company name would take its note over 280 characters. Neither is pushed.
  assert.deepEqual(result.waiting.filter(item => item.leadId === 'NONAME').map(item => item.reason), ['note_unfilled_first_name']);
  assert.deepEqual(result.waiting.filter(item => item.leadId === LONG).map(item => [item.reason, item.detail]), [['note_too_long', 'B1']]);
  assert.deepEqual([h.rowOf('NONAME').status, h.rowOf(LONG).status], ['queued', 'queued']);
  const side = h.rowOf('SIDE');
  const back = h.rowOf('BACK');
  assert.ok(['A1', 'A2'].includes(side.note_variant) && ['B1', 'B2'].includes(back.note_variant), `${side.note_variant} ${back.note_variant}`);
  assert.ok(side.note_text.startsWith('Hi Sam, ') && back.note_text.startsWith('Hi Bea, '));
  if (side.note_variant === 'A1') assert.ok(side.note_text.includes('getting Ortiz Labor in front of'), 'the company as the emails write it');
  for (const stored of [side, back]) assert.ok(stored.note_text.length <= 280 && !/[{}]/.test(stored.note_text));
  // What HeyReach receives: the rendered text as the lead's custom field, for {linkedin_note} in the step.
  const sent = h.calls.add.flatMap(call => call.leads);
  assert.equal(sent.find(item => item.profileUrl.endsWith('/side')).customUserFields.find(field => field.name === 'linkedin_note').value, side.note_text);
  assert.equal(sent.find(item => item.profileUrl.endsWith('/back')).customUserFields.find(field => field.name === 'linkedin_note').value, back.note_text);
  assert.equal(sent.some(item => item.profileUrl.endsWith('/noname')), false);

  // Copy marked as placeholder: nobody is pushed, with or without a note.
  const config = linkedinConfig({ LINKEDIN_START_DATE: TUESDAY, LINKEDIN_NOTES_ENABLED: 'true' });
  const plan = planDailyPush({ rows: [row('BACK')], leadsById: new Map(leads.map(item => [item.id, item])), suppressedEmails: new Set(), config,
    campaigns: { side_by_side: null, re_engage: { id: '102', name: 'Re-engage', status: 'IN_PROGRESS' } }, noteConfig: validateNoteConfig({ ...NOTE_FILE, placeholder: true }),
    quota: pushQuota({ config, todayKey: TUESDAY, ledger: [], env: {} }), now: at(TUESDAY).getTime(), env: {} });
  assert.deepEqual([plan.push.length, plan.summary.waitingReasons], [0, { note_copy_is_placeholder: 1 }]);
});

test('notes: the rendered note goes to HeyReach as the lead\'s custom field, and the variant and text are stored on the lead', async () => {
  const item = { profileUrl: 'https://www.linkedin.com/in/a', firstName: 'Anna', lastName: 'Lee', company: 'Acme', email: 'a@example.test',
    noteVariant: 'B2', noteText: 'Hi Anna, would like to connect.' };
  assert.deepEqual(heyreachLead(item, 'linkedin_note'), { profileUrl: 'https://www.linkedin.com/in/a', firstName: 'Anna', lastName: 'Lee',
    companyName: 'Acme', emailAddress: 'a@example.test', customUserFields: [{ name: 'first_name', value: 'Anna' }, { name: 'last_name', value: 'Lee' },
      { name: 'company', value: 'Acme' }, { name: 'email', value: 'a@example.test' }, { name: 'linkedin_note', value: 'Hi Anna, would like to connect.' }] });
  // Notes off: the field is not sent at all, so HeyReach has no value for the variable.
  assert.equal(heyreachLead({ ...item, noteVariant: NO_NOTE, noteText: '' }, 'linkedin_note').customUserFields.some(field => field.name === 'linkedin_note'), false);

  // The real client accepts a planned push, note included.
  const leads = [lead('A', { contactName: 'Anna Lee' }), lead('B', { contactName: 'Bo Chen' }), lead('C', { contactName: 'Cy Diaz' })];
  const config = linkedinConfig({ LINKEDIN_START_DATE: TUESDAY, LINKEDIN_NOTES_ENABLED: 'true' });
  const plan = planDailyPush({ rows: leads.map(l => row(l.id)), leadsById: new Map(leads.map(l => [l.id, l])), suppressedEmails: new Set(), config,
    campaigns: { side_by_side: null, re_engage: { id: '102', name: 'Re-engage', status: 'IN_PROGRESS' } },
    quota: pushQuota({ config, todayKey: TUESDAY, ledger: [], env: {} }), now: at(TUESDAY).getTime(), env: {} });
  assert.equal(plan.push.length, 3);
  assert.ok(plan.push.every(i => ['B1', 'B2'].includes(i.noteVariant) && i.noteText.startsWith(`Hi ${i.firstName}, `) && i.noteText.length <= 280));
  const sent = [];
  const client = createHeyReachClient({ env: { HEYREACH_ENABLED: 'true', HEYREACH_API_KEY: 'test-key-not-real-0123456789' },
    fetchImpl: async (_url, options) => { sent.push(JSON.parse(options.body)); return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{"addedLeadsCount":3}' }; } });
  await client.addLeadsToCampaign('102', plan.push.map(i => heyreachLead(i, 'linkedin_note')));
  assert.equal(sent[0].accountLeadPairs[0].lead.customUserFields.find(field => field.name === 'linkedin_note').value, plan.push[0].noteText);

  // A real push stores the variant on the row (here notes are off: "no_note").
  const h = harness({ leads: [lead('A')] });
  await h.store.insertQueued([queuedRow('A')]);
  await h.push();
  const stored = h.rowOf('A');
  assert.deepEqual([stored.status, stored.note_variant, stored.note_text, stored.heyreach_campaign_id, stored.arm, stored.original_arm], ['pushed', NO_NOTE, '', '102', 're_engage', 're_engage']);
  assert.equal(stored.pushed_at, at(TUESDAY).toISOString());
  assert.equal(h.db.rows.heyreach_leads.get('linkedin.com/in/a').lead_id, 'A', 'the profile mapping lets webhook events find the lead');
});

// ── list load ───────────────────────────────────────────────────────────────

test('load: a list is queued as status queued, each skipped row has its reason, and loading never pushes', async () => {
  const leads = [lead('OK1'), lead('OK2', { stage: 'Queued', emailStatus: '', emailStep: '' }), lead('UNSUB', { notes: '[REPLY: Unsubscribed]' }),
    lead('REPLIED', { emailStatus: 'replied' }), lead('BOUNCED', { notes: '[BOUNCED]' }), lead('BOOKED', { stage: 'Promoted' }),
    lead('C4', { intendedCampaignVersion: STAFFING_CAMPAIGN_C4.id }), lead('INS', { campaign: INSURANCE_CAMPAIGN_1.name }),
    lead('JOLE', { clientId: 'jole' }), lead('LISTED'), lead('NOARM')];
  const csvRow = (id, extra = {}) => ({ line: 0, linkedinUrl: `https://www.linkedin.com/in/${id.toLowerCase()}/`, email: `${id.toLowerCase()}@example.test`,
    leadId: '', arm: 're_engage', score: '70', title: 'Owner', ...extra });
  const rows = [csvRow('OK1', { score: '91.5' }), csvRow('OK2', { arm: 'Side-by-side', score: '' }), csvRow('UNSUB'), csvRow('REPLIED'), csvRow('BOUNCED'),
    csvRow('BOOKED'), csvRow('C4'), csvRow('INS'), csvRow('JOLE'), csvRow('LISTED'), csvRow('NOARM', { arm: 'maybe' }),
    csvRow('OK1'), csvRow('STRANGER'), csvRow('OK1', { linkedinUrl: 'https://www.linkedin.com/company/x' })].map((item, index) => ({ ...item, line: index + 2 }));
  const plan = planLoad({ rows, leads, suppressedEmails: new Set(['listed@example.test']), batch: 'linkedin-reengage-2026-12-01' });
  assert.deepEqual(plan.load, [
    { lead_id: 'OK1', linkedin_url: 'https://www.linkedin.com/in/ok1', profile_key: 'linkedin.com/in/ok1', arm: 're_engage', score: 91.5, title: 'Owner', source_batch: 'linkedin-reengage-2026-12-01' },
    { lead_id: 'OK2', linkedin_url: 'https://www.linkedin.com/in/ok2', profile_key: 'linkedin.com/in/ok2', arm: 'side_by_side', score: 0, title: 'Owner', source_batch: 'linkedin-reengage-2026-12-01' },
  ]);
  assert.deepEqual(plan.skipped.map(item => item.reason), ['opted_out', 'email_reply', 'bounced', 'booked', 'hold_company_test', 'insurance_campaign_1',
    'unknown_lead', 'opted_out', 'bad_arm', 'duplicate_in_file', 'unknown_lead', 'no_linkedin_url']);
  assert.ok(plan.skipped.every(item => Object.keys(item).join() === 'line,reason'), 'a skipped row is a line number and a reason, never a person');
  assert.deepEqual(plan.summary.byArm, { side_by_side: 1, re_engage: 1 });
  assert.deepEqual(['A', 'b', 'Side by Side', 'RE-ENGAGE', 'reengage', 'other'].map(normalizeArm), ['side_by_side', 're_engage', 'side_by_side', 're_engage', 're_engage', '']);
  // A row with no arm takes the default; a row with a wrong arm never does.
  assert.equal(planLoad({ rows: [csvRow('OK1', { arm: '' })], leads, suppressedEmails: new Set(), defaultArm: 're_engage' }).load[0].arm, 're_engage');
  assert.equal(planLoad({ rows: [csvRow('OK1', { arm: '' })], leads, suppressedEmails: new Set() }).skipped[0].reason, 'bad_arm');

  const h = harness({ leads });
  h.suppressed.add('listed@example.test');
  const dry = await loadList({ rows, deps: h.deps, batch: 'b' });
  assert.deepEqual([dry.dryRun, dry.queued, dry.summary.toQueue, h.rows().length], [true, 0, 2, 0]);
  const loaded = await loadList({ rows, deps: h.deps, apply: true, batch: 'b' });
  assert.equal(loaded.queued, 2);
  assert.deepEqual(h.rows().map(item => [item.lead_id, item.status, item.arm, item.score, item.pushed_at]), [['OK1', 'queued', 're_engage', 91.5, null], ['OK2', 'queued', 'side_by_side', 0, null]]);
  assert.equal(h.calls.add.length + h.calls.list, 0, 'loading asks nothing of HeyReach');
  // Loading the same list again changes nothing, even after a lead has moved on.
  await h.store.transition('OK1', { status: 'queued' }, { status: 'pushed' });
  const again = await loadList({ rows, deps: h.deps, apply: true, batch: 'b' });
  assert.equal(again.queued, 0);
  assert.equal(again.summary.reasons.already_loaded, 2);
  assert.equal(h.rowOf('OK1').status, 'pushed');
});

// ── tracking from webhooks ──────────────────────────────────────────────────

test('tracking: each HeyReach event moves the lead\'s status forward, sets its time once, and never moves it back', () => {
  const t = hours => new Date(at(TUESDAY).getTime() + hours * 3600000).toISOString();
  let current = row('L', { status: 'pushed', pushed_at: t(0) });
  const apply = (type, when, extra = {}) => { const result = eventPatch(current, { type, at: when, ...extra }); if (result) current = { ...current, ...result.patch }; return result; };

  let result = apply('connection_request_sent', t(1), { memberId: '724131259' });
  assert.deepEqual(result.patch, { heyreach_member_id: '724131259', request_sent_at: t(1), status: 'request_sent' });
  assert.deepEqual(result.effects, { sent: TUESDAY });
  assert.equal(apply('connection_request_sent', t(2)), null, 'a second delivery changes nothing and counts nothing');
  assert.deepEqual(apply('connection_request_accepted', t(30)).patch, { accepted_at: t(30), status: 'accepted' });
  assert.deepEqual(apply('message_sent', t(31)).patch, { message_sent_at: t(31), status: 'messaged' });
  // A late "request sent" after acceptance does not move the status back.
  assert.equal(apply('connection_request_sent', t(40)), null);
  assert.deepEqual(apply('message_reply_received', t(50)).patch, { replied_at: t(50), status: 'replied' });
  assert.equal(current.status, 'replied');
  assert.equal(apply('message_sent', t(60)), null, 'a later message does not undo "replied"');

  // The InMail path, and the credit refund on a reply (once).
  current = row('M', { status: 'inmail_recommended', request_sent_at: t(-200) });
  result = apply('inmail_sent', t(1));
  assert.deepEqual([result.patch.status, result.effects.inmailUsed], ['inmail_sent', TUESDAY]);
  result = apply('inmail_reply_received', t(5));
  assert.deepEqual([result.patch.status, result.patch.inmail_refunded_at, result.effects.inmailRefunded], ['inmail_replied', t(5), TUESDAY]);
  assert.equal(apply('inmail_reply_received', t(6)), null, 'the credit is refunded once');
  assert.equal(eventPatch(row('N', { status: 'request_sent' }), { type: 'inmail_reply_received', at: t(1) }).effects.inmailRefunded, undefined, 'no refund when no InMail was recorded');

  // Acceptance after "not accepted" or an InMail recommendation is still an acceptance.
  for (const status of ['not_accepted', 'inmail_recommended', 'withdrawn']) {
    assert.equal(eventPatch(row('L', { status, request_sent_at: t(-400) }), { type: 'connection_request_accepted', at: t(1) }).patch.status, 'accepted');
  }
  // A suppressed lead keeps that status; the time is still recorded.
  assert.deepEqual(eventPatch(row('L', { status: 'suppressed' }), { type: 'connection_request_accepted', at: t(1) }).patch, { accepted_at: t(1) });
  assert.equal(eventPatch(row('L'), { type: 'follow_sent', at: t(1) }), null);
  assert.deepEqual([...STATUSES], ['queued', 'pushed', 'request_sent', 'accepted', 'messaged', 'replied', 'inmail_recommended', 'inmail_sent',
    'inmail_replied', 'not_accepted', 'suppressed', 'withdrawn']);
});

test('tracking: events update the row and the ledger exactly once, through the real store', async () => {
  const h = harness({ leads: [lead('A')] });
  await h.store.insertQueued([queuedRow('A')]);
  await h.push();
  const sentAt = at(TUESDAY, '19:00:00').toISOString();
  assert.equal(await trackEvent({ store: h.store, leadId: 'A', type: 'connection_request_sent', at: sentAt, memberId: '77' }), 'request_sent');
  assert.equal(await trackEvent({ store: h.store, leadId: 'A', type: 'connection_request_sent', at: sentAt, memberId: '77' }), 'unchanged');
  assert.deepEqual([h.rowOf('A').status, h.rowOf('A').request_sent_at, h.rowOf('A').heyreach_member_id], ['request_sent', sentAt, '77']);
  assert.equal(h.ledger(TUESDAY).requests_sent, 1, 'a repeated event is not counted twice');
  assert.equal(await trackEvent({ store: h.store, leadId: 'A', type: 'connection_request_accepted', at: at('2026-12-02').toISOString() }), 'accepted');
  assert.equal(await trackEvent({ store: h.store, leadId: 'A', type: 'message_reply_received', at: at('2026-12-03').toISOString() }), 'replied');
  assert.equal(h.rowOf('A').replied_at, at('2026-12-03').toISOString());
  // A lead that is not in LinkedIn outreach has no row to follow.
  assert.equal(await trackEvent({ store: h.store, leadId: 'NOBODY', type: 'connection_request_sent', at: sentAt }), 'no_row');
});

// ── suppression, both directions ────────────────────────────────────────────

/** The webhook pipeline with real stores, a CRM double and LinkedIn tracking wired as in server.js. */
function webhookDeps(h, { failTracking = () => false, env = {} } = {}) {
  const log = [];
  const readLead = async id => (h.leads.has(id) ? { ...h.leads.get(id) } : null);
  const writeLead = async (id, patch) => { log.push(`write:${Object.keys(patch).sort().join('+')}`); Object.assign(h.leads.get(id), patch); };
  const ledger = [];
  return { log, ledger, deps: {
    store: h.leadMapStore, locks: new KeyedLock(), env: { SCALELAB_FAST_REPLY_ENABLED: 'true', SCALELAB_REPLY_SMS_ENABLED: 'true', ...env }, now: () => h.now, log: () => {},
    getLeadById: readLead, getLeadByEmail: async email => [...h.leads.values()].find(item => item.email === email) || null,
    ...createLeadActions({ readLead, writeLead }),
    addSuppression: async email => { log.push('suppress'); h.suppressed.add(email); },
    appendTimeline: async (event, { checkExisting = false } = {}) => { if (checkExisting && ledger.some(item => item.eventId === event.eventId)) return; log.push(`timeline:${event.eventType}`); ledger.push(event); },
    classify: ({ text, lead: who }) => classifyReply({ provider: 'heyreach', lead: who, subject: '', plainTextReply: text, apiKey: '' }),
    sendSms: async () => ({ sent: true }), notify: async () => ({ sent: false }),
    trackOutreach: async args => { if (failTracking()) throw new Error('LinkedIn outreach storage returned 503 for linkedin_outreach'); log.push(`track:${args.type}`); return trackEvent({ store: h.store, ...args }); },
  } };
}
const event = (type, leadId, extra = {}) => ({ event_type: type, timestamp: at(TUESDAY, '19:00:05').toISOString(), conversation_id: `conv-${leadId}`,
  campaign: { id: 102, name: 'Re-engage' }, sender: { id: 7, full_name: 'Owner' },
  lead: { id: '724131259', profile_url: `https://www.linkedin.com/in/${leadId.toLowerCase()}`, first_name: 'First', last_name: 'Last', company_name: 'Co' }, ...extra });
const replyEvent = (leadId, message, type = 'message_reply_received') => event(type, leadId, { recent_messages: [
  { creation_time: at(TUESDAY, '18:30:00').toISOString(), message: 'our note', is_reply: false },
  { creation_time: at(TUESDAY, '19:00:00').toISOString(), message, is_reply: true }] });

test('suppression, LinkedIn to email: a LinkedIn reply stops the email sequence, is classified, alerts the owner and shows as replied', async () => {
  const h = harness({ leads: [lead('A', { stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: '2026-11-30T18:00:00.000Z' }), lead('B')] });
  await h.store.insertQueued([queuedRow('A', { arm: 'side_by_side' }), queuedRow('B')]);
  await h.push();
  const { deps, log, ledger } = webhookDeps(h);

  assert.equal((await receiveHeyReachEvent(event('connection_request_sent', 'A'), deps)).status, 'processed');
  assert.equal(h.rowOf('A').status, 'request_sent');
  assert.equal(h.rowOf('A').heyreach_member_id, '724131259');
  assert.equal(h.ledger(TUESDAY).requests_sent, 1);
  assert.equal((await receiveHeyReachEvent(event('connection_request_accepted', 'A'), deps)).status, 'processed');
  assert.equal(h.rowOf('A').status, 'accepted');
  assert.equal((await receiveHeyReachEvent(event('message_sent', 'A'), deps)).status, 'processed');
  assert.equal(h.rowOf('A').status, 'messaged');
  assert.equal(sendSuppressionReason(h.leads.get('A'), { suppressedEmails: new Set() }), null, 'nothing but a reply holds the lead');

  log.length = 0;
  const result = await receiveHeyReachEvent(replyEvent('A', 'Yes, lets talk next week'), deps);
  assert.equal(result.classification, 'MEETING_REQUEST');
  // The hold is still the first thing that happens; tracking is the last.
  assert.deepEqual(log, ['write:notes', 'timeline:linkedin_message_reply', 'timeline:linkedin_reply_task', 'track:message_reply_received']);
  assert.ok(h.leads.get('A').notes.includes('[MANUAL HOLD]'));
  assert.equal(sendSuppressionReason(h.leads.get('A'), { suppressedEmails: new Set() }), '[MANUAL HOLD]', 'every email send gate now refuses the lead');
  assert.deepEqual([h.rowOf('A').status, h.rowOf('A').replied_at], ['replied', at(TUESDAY, '19:00:00').toISOString()]);
  const stored = [...h.db.rows.heyreach_events.values()].find(item => item.event_type === 'message_reply_received');
  assert.deepEqual(stored.steps, { match: 'linkedin_url', hold: 'verified', timeline: 'done', task: 'done', alert: 'queued', outreach: 'done' });
  assert.equal(stored.alert_status, 'pending', 'the existing owner alert is queued');
  assert.equal(ledger.filter(item => item.eventType === 'linkedin_reply_task').length, 1);

  // An opt-out on LinkedIn also suppresses the address for email, and the next sweep has nothing to stop.
  await receiveHeyReachEvent(replyEvent('B', 'Please unsubscribe me'), deps);
  assert.ok(h.leads.get('B').notes.includes('[REPLY: Unsubscribed]'));
  assert.equal(h.suppressed.has('b@example.test'), true);
  assert.equal(h.rowOf('B').status, 'replied');
  const sweep = await runSweep({ deps: h.deps, apply: true });
  assert.deepEqual([sweep.suppressed.length, h.calls.stop.length], [0, 0], 'a lead that replied on LinkedIn is not "suppressed by email"');
  // Redelivery of the reply: nothing happens twice.
  assert.equal((await receiveHeyReachEvent(replyEvent('A', 'Yes, lets talk next week'), deps)).status, 'already_processed');
});

test('suppression, LinkedIn to email: tracking is the last step, so a tracking failure never delays the hold, and is retried', async () => {
  const h = harness({ leads: [lead('A', { stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })] });
  await h.store.insertQueued([queuedRow('A', { arm: 'side_by_side' })]);
  await h.store.transition('A', { status: 'queued' }, { status: 'request_sent', pushed_at: at(TUESDAY).toISOString(), request_sent_at: at(TUESDAY).toISOString(), heyreach_campaign_id: '101' });
  await h.leadMapStore.upsertLeadMap([{ profile_key: 'linkedin.com/in/a', lead_id: 'A', source: 'push' }]);
  let failing = true;
  const { deps, log } = webhookDeps(h, { failTracking: () => failing });
  await assert.rejects(() => receiveHeyReachEvent(replyEvent('A', 'Sounds good, can you send details?'), deps), /returned 503/);
  assert.ok(h.leads.get('A').notes.includes('[MANUAL HOLD]'), 'the lead is held although tracking failed');
  assert.deepEqual(log, ['write:notes', 'timeline:linkedin_message_reply', 'timeline:linkedin_reply_task']);
  assert.equal(h.rowOf('A').status, 'request_sent');
  failing = false;
  assert.deepEqual((await retryUnfinishedEvents(deps)).map(item => item.status), ['processed']);
  assert.equal(h.rowOf('A').status, 'replied');
  assert.deepEqual(log.slice(3), ['track:message_reply_received'], 'the retry repeats no finished step');
  // A lead with no LinkedIn outreach row: the event is handled as before and there is nothing to track.
  h.leads.set('Z', lead('Z'));
  await h.leadMapStore.upsertLeadMap([{ profile_key: 'linkedin.com/in/z', lead_id: 'Z', source: 'push' }]);
  assert.equal((await receiveHeyReachEvent(event('connection_request_sent', 'Z'), deps)).status, 'processed');
});

test('suppression, email to LinkedIn: an email reply, opt-out, bounce or booking takes the lead out of its HeyReach campaign', async () => {
  const ids = ['REPLY', 'OPTOUT', 'BOUNCE', 'BOOKED', 'FINE', 'QUEUED'];
  const h = harness({ leads: ids.map(id => lead(id)) });
  await h.store.insertQueued(ids.map(id => queuedRow(id)));
  await h.store.transition('QUEUED', { status: 'queued' }, { score: 1 });
  Object.assign(h.env, { LINKEDIN_DAILY_CAP_WEEK1: '5', LINKEDIN_DAILY_SIDE_BY_SIDE_WEEK1: '3', LINKEDIN_DAILY_RE_ENGAGE_WEEK1: '2' });
  await h.push();                                                   // five pushed; QUEUED (lowest score) waits
  assert.equal(h.rowOf('QUEUED').status, 'queued');
  await trackEvent({ store: h.store, leadId: 'REPLY', type: 'connection_request_sent', at: h.now.toISOString(), memberId: '900' });
  await trackEvent({ store: h.store, leadId: 'BOOKED', type: 'connection_request_accepted', at: h.now.toISOString() });

  // Email happens.
  Object.assign(h.leads.get('REPLY'), { emailStatus: 'replied', stage: 'Replied' });
  Object.assign(h.leads.get('OPTOUT'), { notes: '[REPLY: Unsubscribed]', stage: 'Unsub', emailStatus: 'done' });
  Object.assign(h.leads.get('BOUNCE'), { notes: '[BOUNCED: hard]' });
  Object.assign(h.leads.get('BOOKED'), { stage: 'Promoted', notes: '[MANUAL HOLD]' });
  Object.assign(h.leads.get('QUEUED'), { emailStatus: 'replied' });

  // Dry run: reported, nothing changed, nothing asked of HeyReach.
  h.now = at(TUESDAY, '20:00:00');
  const dry = await runSweep({ deps: h.deps });
  assert.deepEqual(dry.suppressed.map(item => [item.leadId, item.reason]).sort(), [['BOOKED', 'booked'], ['BOUNCE', 'bounced'], ['OPTOUT', 'opted_out'], ['REPLY', 'email_reply']]);
  assert.equal(h.calls.stop.length, 0);
  assert.ok(['REPLY', 'OPTOUT', 'BOUNCE', 'BOOKED'].every(id => h.rowOf(id).status !== 'suppressed'));

  const swept = await runSweep({ deps: h.deps, apply: true });
  assert.equal(swept.stopped, 4);
  for (const [id, reason] of [['REPLY', 'email_reply'], ['OPTOUT', 'opted_out'], ['BOUNCE', 'bounced'], ['BOOKED', 'booked']]) {
    const stored = h.rowOf(id);
    assert.deepEqual([stored.status, stored.suppressed_reason, stored.heyreach_stopped_at], ['suppressed', reason, h.now.toISOString()], id);
  }
  assert.equal(h.rowOf('FINE').status, 'pushed', 'a lead with no email-side stop is left alone');
  // The stop names the campaign and the profile, and HeyReach's member id when an event supplied it.
  // The stop names the campaign, the profile and the member id HeyReach requires, read from HeyReach's own record of the profile.
  assert.deepEqual(h.calls.stop.find(call => call.leadUrl.endsWith('/reply')), { campaignId: '102', leadUrl: 'https://www.linkedin.com/in/reply', leadMemberId: 'member-reply' });
  assert.deepEqual(h.calls.stop.find(call => call.leadUrl.endsWith('/optout')), { campaignId: '102', leadUrl: 'https://www.linkedin.com/in/optout', leadMemberId: 'member-optout' });
  assert.equal(h.calls.lookups.length, 4, 'one lookup per stop');
  assert.equal(h.rowOf('OPTOUT').heyreach_member_id, 'member-optout', 'and it is kept on the row');
  // A second sweep stops nobody again.
  assert.equal((await runSweep({ deps: h.deps, apply: true })).stopped, 0);
  assert.equal(h.calls.stop.length, 4);

  // The lead that was only queued never reaches HeyReach: it leaves the queue at the next push.
  h.now = at('2026-12-02');
  const push = await h.push();
  assert.deepEqual(push.suppress, [{ leadId: 'QUEUED', reason: 'email_reply' }]);
  assert.deepEqual([h.rowOf('QUEUED').status, h.rowOf('QUEUED').suppressed_reason, h.rowOf('QUEUED').pushed_at], ['suppressed', 'email_reply', null]);
  assert.equal(h.calls.stop.length, 4, 'nothing to stop for a lead that was never pushed');
  assert.equal(h.calls.add.flatMap(call => call.leads).some(item => item.profileUrl.endsWith('/queued')), false);
});

test('suppression, email to LinkedIn: a stop HeyReach cannot do is retried, then handed to the owner by one SMS naming the lead', async () => {
  const unreachable = () => new HeyReachError('HeyReach request failed (503)', { status: 503, retryable: true, code: 'REQUEST_ERROR' });
  const h = harness({ leads: [lead('A', { contactName: 'Anna Lee', company: 'Acme Staffing' })] });
  await h.store.insertQueued([queuedRow('A')]);
  await h.push();
  h.leads.get('A').emailStatus = 'replied';
  // HeyReach is unreachable: the lead is suppressed here at once, and the stop is owed and retried.
  h.stopError = unreachable();
  const first = await runSweep({ deps: h.deps, apply: true });
  assert.deepEqual([first.suppressed.length, first.stopped, first.stopErrors.length, first.manualStops.alerted], [1, 0, 1, 0]);
  let stored = h.rowOf('A');
  assert.deepEqual([stored.status, stored.heyreach_stopped_at, stored.heyreach_stop_attempts], ['suppressed', null, 1]);
  assert.match(stored.heyreach_stop_error, /REQUEST_ERROR/);
  assert.deepEqual((({ stopsOwed, manualStops }) => [stopsOwed, manualStops])((await buildSummary({ deps: h.deps })).queue), [1, 0]);
  // It works on a later pass: stopped, and the owner was never bothered.
  h.stopError = null;
  assert.equal((await runSweep({ deps: h.deps, apply: true })).stopped, 1);
  stored = h.rowOf('A');
  assert.deepEqual([stored.heyreach_stopped_at, stored.heyreach_stop_error, stored.manual_stop_alert_at], [h.now.toISOString(), null, null]);
  assert.deepEqual(h.sms, []);

  // Still failing after MAX_STOP_ATTEMPTS passes: suppressed, and the owner gets one SMS naming the lead.
  const g = harness({ leads: [lead('B', { contactName: 'Bo Chen', company: 'Beta Labor' })] });
  await g.store.insertQueued([queuedRow('B')]);
  await g.push();
  g.leads.get('B').notes = '[BOUNCED: hard]';
  g.stopError = unreachable();
  for (let i = 0; i < MAX_STOP_ATTEMPTS - 1; i += 1) await runSweep({ deps: g.deps, apply: true });
  assert.deepEqual([g.rowOf('B').heyreach_stop_attempts, g.sms.length], [MAX_STOP_ATTEMPTS - 1, 0], 'no alert while the API may still do it');
  const last = await runSweep({ deps: g.deps, apply: true });
  assert.deepEqual(last.manualStops, { owed: 1, alerted: 1, waiting: '' });
  assert.deepEqual(g.sms, ['Stop Bo Chen at Beta Labor in HeyReach by hand (email bounced). HeyReach could not remove them. Open: https://crm.example.test/#linkedin']);
  assert.deepEqual([g.rowOf('B').status, g.rowOf('B').suppressed_reason, g.rowOf('B').manual_stop_alert_at], ['suppressed', 'bounced', g.now.toISOString()]);
  // After that: no more tries, and no second SMS.
  for (let i = 0; i < 3; i += 1) await runSweep({ deps: g.deps, apply: true });
  assert.deepEqual([g.calls.stopTried, g.sms.length, g.rowOf('B').heyreach_stop_attempts], [MAX_STOP_ATTEMPTS, 1, MAX_STOP_ATTEMPTS]);

  // HeyReach refuses outright: retrying cannot help, so the owner is alerted on that pass.
  const k = harness({ leads: [lead('C', { contactName: 'Cy Diaz', company: 'Gamma Trades' })] });
  await k.store.insertQueued([queuedRow('C')]);
  await k.push();
  Object.assign(k.leads.get('C'), { stage: 'Promoted' });
  k.stopError = new HeyReachError('HeyReach 400: lead is not in this campaign', { status: 400, code: 'VALIDATION_ERROR' });
  const refused = await runSweep({ deps: k.deps, apply: true });
  assert.deepEqual([refused.manualStops.alerted, k.rowOf('C').heyreach_stop_attempts, k.calls.stopTried], [1, MAX_STOP_ATTEMPTS, 1]);
  assert.deepEqual(k.sms, ['Stop Cy Diaz at Gamma Trades in HeyReach by hand (booked). HeyReach could not remove them. Open: https://crm.example.test/#linkedin']);
  // The dashboard lists it, with the name, until the owner marks it stopped.
  let summary = await buildSummary({ deps: k.deps });
  assert.deepEqual(summary.manualStops, [{ leadId: 'C', name: 'Cy Diaz', company: 'Gamma Trades', linkedinUrl: 'https://www.linkedin.com/in/c', reason: 'booked',
    campaignId: '102', alertedAt: k.now.toISOString() }]);
  assert.deepEqual([summary.queue.stopsOwed, summary.queue.manualStops], [1, 1]);
  assert.deepEqual(await markStoppedByHand({ store: k.store, leadId: 'C', now: k.now }), { ok: true, already: false });
  assert.deepEqual(await markStoppedByHand({ store: k.store, leadId: 'C', now: k.now }), { ok: true, already: true });
  summary = await buildSummary({ deps: k.deps });
  assert.deepEqual([summary.manualStops, summary.queue.stopsOwed], [[], 0]);
  assert.equal(k.rowOf('C').status, 'suppressed', 'marking the stop never unsuppresses the lead');
  await assert.rejects(() => markStoppedByHand({ store: k.store, leadId: 'NOBODY', now: k.now }), error => error.code === 'not_found');
  await k.store.insertQueued([queuedRow('FINE')]);
  await assert.rejects(() => markStoppedByHand({ store: k.store, leadId: 'FINE', now: k.now }), error => error.code === 'not_eligible');

  // The alert text: a name and a company, never an address, a link of theirs or anything longer.
  assert.equal(manualStopText({ name: 'dana@example.test', company: 'https://their.example/site ' + 'x'.repeat(90), reason: 'opted_out', link: 'L' }),
    `Stop A lead at ${'x'.repeat(60)} in HeyReach by hand (opted out). HeyReach could not remove them. Open: L`);
});

test('suppression, email to LinkedIn: an owner alert that is not delivered is never lost, and quiet hours are kept', async () => {
  const setup = async env => {
    const q = harness({ leads: [lead('D', { contactName: 'Dee Park', company: 'Delta Crew' })], env });
    await q.store.insertQueued([queuedRow('D')]);
    await q.push();
    q.leads.get('D').emailStatus = 'replied';
    q.stopError = new HeyReachError('HeyReach 404: not found', { status: 404, code: 'NOT_FOUND' });
    return q;
  };
  // 23:00 or later Pacific: the lead is suppressed now; the SMS waits for the morning.
  const q = await setup();
  q.now = at('2026-12-02', '07:00:00');
  const night = await runSweep({ deps: q.deps, apply: true });
  assert.deepEqual([night.suppressed.length, night.manualStops.owed, night.manualStops.alerted, night.manualStops.waiting], [1, 1, 0, 'quiet_hours']);
  assert.deepEqual([q.rowOf('D').status, q.rowOf('D').manual_stop_alert_at, q.sms.length], ['suppressed', null, 0]);
  // Morning, but the SMS provider fails: the claim is released and it is tried again next pass.
  q.now = at('2026-12-02');
  q.smsResult = { sent: false, reason: 'provider_error' };
  const failed = await runSweep({ deps: q.deps, apply: true });
  assert.deepEqual([failed.manualStops.alerted, failed.manualStops.waiting, q.rowOf('D').manual_stop_alert_at, q.sms.length], [0, 'provider_error', null, 1]);
  assert.equal((await buildSummary({ deps: q.deps })).manualStops[0].alertedAt, null, 'the dashboard still shows the lead, marked not alerted');
  q.smsResult = null;
  assert.equal((await runSweep({ deps: q.deps, apply: true })).manualStops.alerted, 1);
  assert.equal((await runSweep({ deps: q.deps, apply: true })).manualStops.alerted, 0);
  assert.deepEqual([q.sms.length, q.calls.stopTried], [2, 1], 'one delivered alert, one HeyReach attempt');

  // The owner SMS switch is off: nothing is sent, and the lead stays on the dashboard list.
  const off = await setup({ SCALELAB_REPLY_SMS_ENABLED: 'false' });
  const result = await runSweep({ deps: off.deps, apply: true });
  assert.deepEqual([result.manualStops.alerted, result.manualStops.waiting, off.sms.length], [0, 'sms_disabled', 0]);
  assert.equal((await buildSummary({ deps: off.deps })).manualStops.length, 1);
  // A dry run alerts nobody and changes nothing.
  const dry = await setup();
  const dryRun = await runSweep({ deps: dry.deps });
  assert.deepEqual([dryRun.suppressed.length, dry.rowOf('D').status, dry.sms.length, dry.calls.stopTried], [1, 'pushed', 0, 0]);

  // If lead state cannot be read the sweep changes nothing: it never guesses.
  const u = harness({ leads: [lead('E')] });
  await u.store.insertQueued([queuedRow('E')]);
  await u.push();
  u.deps.readLeadStates = async () => { throw new Error('lead state unreadable (HTTP 503)'); };
  await assert.rejects(() => runSweep({ deps: u.deps, apply: true }), /unreadable/);
  assert.equal(u.rowOf('E').status, 'pushed');
});

test('stopping a lead: the member id HeyReach requires comes from its own record of the profile, and no id means no silent success', async () => {
  // The real client: GetLead by profile URL returns linkedin_id; StopLeadInCampaign is sent campaignId, leadMemberId and leadUrl.
  const sent = [];
  const client = createHeyReachClient({ env: { HEYREACH_ENABLED: 'true', HEYREACH_API_KEY: 'test-key-not-real-0123456789' },
    fetchImpl: async (url, options) => {
      sent.push([String(url).replace(/^https:\/\/[^/]+/, ''), JSON.parse(options.body), options.headers['X-API-KEY'] ? 'key sent in header' : 'no key']);
      const body = String(url).endsWith('/lead/GetLead') ? '{"linkedin_id":"58344979","firstName":"John","lastName":"Doe","companyName":"ACME"}' : '';
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => body };
    } });
  assert.deepEqual(await client.getLead('https://www.linkedin.com/in/john-doe'), { memberId: '58344979', fullName: 'John Doe', company: 'ACME' });
  assert.deepEqual(await client.stopLeadInCampaign({ campaignId: '123', leadUrl: 'https://www.linkedin.com/in/john-doe', leadMemberId: '58344979' }), { stopped: true });
  assert.deepEqual(sent, [['/api/public/lead/GetLead', { profileUrl: 'https://www.linkedin.com/in/john-doe' }, 'key sent in header'],
    ['/api/public/campaign/StopLeadInCampaign', { campaignId: 123, leadMemberId: '58344979', leadUrl: 'https://www.linkedin.com/in/john-doe' }, 'key sent in header']]);
  // Without a member id the client refuses before any request: HeyReach would reject it anyway.
  await assert.rejects(() => client.stopLeadInCampaign({ campaignId: '123', leadUrl: 'https://www.linkedin.com/in/john-doe' }), error => error.code === 'MEMBER_ID_UNKNOWN');
  await assert.rejects(() => client.getLead('https://example.test/in/john'), error => error.code === 'VALIDATION_ERROR');
  assert.equal(sent.length, 2);

  const setup = async () => {
    const h = harness({ leads: [lead('A', { contactName: 'Anna Lee', company: 'Acme Staffing' })] });
    await h.store.insertQueued([queuedRow('A')]);
    await h.push();
    h.leads.get('A').emailStatus = 'replied';
    return h;
  };
  // The lookup cannot be made right now, but a webhook already gave us the id: that one is used.
  let h = await setup();
  await trackEvent({ store: h.store, leadId: 'A', type: 'connection_request_sent', at: h.now.toISOString(), memberId: '900' });
  h.lookupError = new HeyReachError('HeyReach request failed (503)', { status: 503, retryable: true, code: 'REQUEST_ERROR' });
  assert.equal((await runSweep({ deps: h.deps, apply: true })).stopped, 1);
  assert.deepEqual(h.calls.stop, [{ campaignId: '102', leadUrl: 'https://www.linkedin.com/in/a', leadMemberId: '900' }]);
  // The lookup cannot be made and there is no id at all: nothing is sent, the stop stays owed and is tried again.
  h = await setup();
  h.lookupError = new HeyReachError('HeyReach request timed out', { retryable: true, code: 'TIMEOUT' });
  let swept = await runSweep({ deps: h.deps, apply: true });
  assert.deepEqual([swept.stopped, h.calls.stopTried, h.rowOf('A').heyreach_stop_attempts, h.rowOf('A').status, h.sms.length], [0, 0, 1, 'suppressed', 0]);
  h.lookupError = null;
  assert.equal((await runSweep({ deps: h.deps, apply: true })).stopped, 1);
  assert.equal(h.calls.stop[0].leadMemberId, 'member-a');
  // HeyReach does not know the profile: that cannot improve on a retry, so the owner is told at once.
  h = await setup();
  h.lookupError = new HeyReachError('HeyReach 404: lead not found', { status: 404, code: 'NOT_FOUND' });
  swept = await runSweep({ deps: h.deps, apply: true });
  assert.deepEqual([swept.stopped, h.calls.stopTried, swept.manualStops.alerted, h.rowOf('A').status], [0, 0, 1, 'suppressed']);
  assert.match(h.sms[0], /^Stop Anna Lee at Acme Staffing in HeyReach by hand \(replied by email\)\./);
  // HeyReach knows the profile but gives no id: the same.
  h = await setup();
  h.memberIds['https://www.linkedin.com/in/a'] = '';
  swept = await runSweep({ deps: h.deps, apply: true });
  assert.deepEqual([swept.stopped, h.calls.stopTried, swept.manualStops.alerted], [0, 0, 1]);
  assert.match(h.rowOf('A').heyreach_stop_error, /MEMBER_ID_UNKNOWN/);
});

// ── test mode ───────────────────────────────────────────────────────────────

test('test mode: one named profile in the test campaign, outside the caps and the lead tables', async () => {
  const TESTER = 'https://www.linkedin.com/in/owner-test/';
  const h = harness({ leads: [lead('REAL', { email: 'real@example.test' })], env: { HEYREACH_CAMPAIGN_ID_TEST: '999' } });
  await h.store.insertQueued([queuedRow('REAL')]);
  const untouched = () => [h.ledger(TUESDAY).requests_pushed, h.rows().length, h.rowOf('REAL').status, h.db.rows.heyreach_leads.size];

  // Dry run: shows what would be sent, sends nothing.
  const dry = await testAdd({ deps: h.deps, linkedinUrl: TESTER, firstName: 'Owner', company: 'ScaleLab', note: 'Hi Owner, this is a test note.' });
  assert.deepEqual(dry, { dryRun: true, campaignId: '999', profileUrl: 'https://www.linkedin.com/in/owner-test', fields: ['first_name', 'company', 'linkedin_note'], noteLength: 30 });
  assert.deepEqual([h.calls.add.length, h.calls.list], [0, 0]);
  // Real: exactly one lead, to the test campaign, with the note as the same custom field a real push uses.
  const added = await testAdd({ deps: h.deps, linkedinUrl: TESTER, firstName: 'Owner', company: 'ScaleLab', note: 'Hi Owner, this is a test note.', apply: true });
  assert.deepEqual([added.dryRun, added.campaign, added.added], [false, { name: 'API test', status: 'IN_PROGRESS' }, 1]);
  assert.deepEqual(h.calls.add, [{ campaignId: '999', options: { linkedInAccountId: null }, leads: [{ profileUrl: 'https://www.linkedin.com/in/owner-test', firstName: 'Owner',
    companyName: 'ScaleLab', customUserFields: [{ name: 'first_name', value: 'Owner' }, { name: 'company', value: 'ScaleLab' }, { name: 'linkedin_note', value: 'Hi Owner, this is a test note.' }] }] }]);
  // Outside the caps and the lead tables: no quota spent, no queue row, no profile mapping.
  assert.deepEqual(untouched(), [0, 1, 'queued', 0]);

  // The stop is the same lookup and call a real stop makes.
  assert.deepEqual(await testStop({ deps: h.deps, linkedinUrl: TESTER }), { dryRun: true, campaignId: '999', profileUrl: 'https://www.linkedin.com/in/owner-test' });
  assert.equal(h.calls.stopTried, 0);
  assert.deepEqual(await testStop({ deps: h.deps, linkedinUrl: TESTER, apply: true }),
    { dryRun: false, campaignId: '999', profileUrl: 'https://www.linkedin.com/in/owner-test', stopped: true, memberId: 'member-owner-test' });
  assert.deepEqual(h.calls.stop, [{ campaignId: '999', leadUrl: 'https://www.linkedin.com/in/owner-test', leadMemberId: 'member-owner-test' }]);
  h.stopError = new HeyReachError('HeyReach 400: lead is not in this campaign', { status: 400, code: 'VALIDATION_ERROR' });
  await assert.rejects(() => testStop({ deps: h.deps, linkedinUrl: TESTER, apply: true }), error => error.code === 'VALIDATION_ERROR', 'a refusal from HeyReach is shown, not hidden');
  h.stopError = null;
  assert.deepEqual(untouched(), [0, 1, 'queued', 0]);

  // Refusals.
  const refused = async (run, code) => assert.rejects(run, error => error.code === code, code);
  await refused(() => testAdd({ deps: h.deps, linkedinUrl: 'https://www.linkedin.com/company/acme', apply: true }), 'invalid_profile');
  await refused(() => testAdd({ deps: h.deps, linkedinUrl: 'https://www.linkedin.com/in/real', apply: true }), 'profile_is_a_lead');
  await refused(() => testStop({ deps: h.deps, linkedinUrl: 'https://www.linkedin.com/in/real', apply: true }), 'profile_is_a_lead');
  await h.leadMapStore.upsertLeadMap([{ profile_key: 'linkedin.com/in/mapped', lead_id: 'REAL', source: 'push' }]);
  await refused(() => testAdd({ deps: h.deps, linkedinUrl: 'https://www.linkedin.com/in/mapped' }), 'profile_is_a_lead');
  for (const note of ['x'.repeat(281), 'Hi {first_name}', 'Only $5 a meeting']) await refused(() => testAdd({ deps: h.deps, linkedinUrl: TESTER, note }), 'invalid_note');
  h.env.HEYREACH_ENABLED = 'false';
  await refused(() => testAdd({ deps: h.deps, linkedinUrl: TESTER, apply: true }), 'INTEGRATION_DISABLED');
  await refused(() => testStop({ deps: h.deps, linkedinUrl: TESTER, apply: true }), 'INTEGRATION_DISABLED');
  assert.equal((await testAdd({ deps: h.deps, linkedinUrl: TESTER })).dryRun, true, 'the dry run works while the switch is off');
  h.env.HEYREACH_ENABLED = 'true';
  h.env.HEYREACH_CAMPAIGN_ID_TEST = '102';
  await refused(() => testAdd({ deps: h.deps, linkedinUrl: TESTER, apply: true }), 'test_campaign_invalid');
  assert.equal(linkedinConfig(h.env).testCampaignProblem, 'HEYREACH_CAMPAIGN_ID_TEST must not be the campaign of either arm');
  h.env.HEYREACH_CAMPAIGN_ID_TEST = '555';
  await refused(() => testAdd({ deps: h.deps, linkedinUrl: TESTER, apply: true }), 'test_campaign_missing');
  delete h.env.HEYREACH_CAMPAIGN_ID_TEST;
  await refused(() => testAdd({ deps: h.deps, linkedinUrl: TESTER }), 'test_campaign_unset');
  await refused(() => testEvents({ deps: h.deps }), 'test_campaign_unset');
  assert.equal(h.calls.add.length, 1, 'no refusal reached HeyReach');
  // Before the outreach tables exist, test mode still works: only the profile mapping is checked.
  h.env.HEYREACH_CAMPAIGN_ID_TEST = '999';
  const early = { ...h.deps, store: { ...h.store, listIdentities: async () => { throw new Error('LinkedIn outreach storage returned 404 for linkedin_outreach'); } } };
  assert.equal((await testAdd({ deps: early, linkedinUrl: TESTER })).dryRun, true);
});

test('test mode: webhook events from the test campaign are recorded and touch nothing, even when they name a real lead\'s address', async () => {
  const h = harness({ leads: [lead('REAL', { email: 'real@example.test', stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })], env: { HEYREACH_CAMPAIGN_ID_TEST: '999' } });
  const { deps, log, ledger } = webhookDeps(h, { env: { HEYREACH_CAMPAIGN_ID_TEST: '999' } });
  const fromTest = (payload, extraLead = {}) => ({ ...payload, campaign: { id: 999, name: 'API test' },
    lead: { ...payload.lead, profile_url: 'https://www.linkedin.com/in/owner-test', email_address: 'real@example.test', ...extraLead } });
  for (const type of ['connection_request_sent', 'connection_request_accepted', 'message_sent']) {
    const result = await receiveHeyReachEvent(fromTest(event(type, 'TESTER')), deps);
    assert.deepEqual([result.status, result.orphan], ['processed', 'test_campaign'], type);
  }
  // A reply, and one that reads as an opt-out: on a real campaign this would hold the lead and suppress the address.
  const reply = await receiveHeyReachEvent(fromTest(replyEvent('TESTER', 'Please unsubscribe me')), deps);
  assert.deepEqual([reply.status, reply.orphan], ['processed', 'test_campaign']);
  assert.deepEqual(log, [], 'no lead write, no timeline row, no suppression, no tracking');
  assert.deepEqual([ledger.length, h.suppressed.size, h.leads.get('REAL').notes, h.sms.length], [0, 0, '', 0]);
  const stored = [...h.db.rows.heyreach_events.values()];
  assert.equal(stored.length, 4);
  assert.ok(stored.every(item => item.status === 'processed' && item.orphan === true && item.orphan_reason === 'test_campaign' && item.lead_id === null
    && !item.classification && !item.alert_status && !item.task_status), 'recorded, and nothing else');
  // What the owner checks after a test: the events that arrived.
  const seen = await testEvents({ deps: h.deps });
  assert.deepEqual([seen.campaignId, seen.count, seen.events.map(item => item.type).sort(), seen.events.every(item => item.touchedALead === false && item.recordedAs === 'test_campaign')],
    ['999', 4, ['connection_request_accepted', 'connection_request_sent', 'message_reply_received', 'message_sent'], true]);
  assert.equal(seen.events[0].profileUrl, 'https://www.linkedin.com/in/owner-test');

  // The same events from a real campaign still do their job (the address matches the real lead).
  const real = await receiveHeyReachEvent({ ...replyEvent('TESTER', 'Please unsubscribe me'), conversation_id: 'conv-real',
    lead: { id: '1', profile_url: 'https://www.linkedin.com/in/owner-test', email_address: 'real@example.test' } }, deps);
  assert.equal(real.status, 'processed');
  assert.ok(h.leads.get('REAL').notes.includes('[REPLY: Unsubscribed]') && h.suppressed.has('real@example.test'));
  // With no test campaign configured, nothing is treated as a test.
  const plain = webhookDeps(harness({ leads: [] }));
  const orphan = await receiveHeyReachEvent(fromTest(event('connection_request_sent', 'TESTER')), plain.deps);
  assert.deepEqual([orphan.status, orphan.orphan], ['processed', 'no_match']);
});

// ── 14 days, and InMail recommendations ─────────────────────────────────────

test('not accepted: a request with no acceptance after 14 days becomes not_accepted; a later acceptance still counts', async () => {
  const now = at(TUESDAY).getTime();
  const ago = days => new Date(now - days * DAY_MS).toISOString();
  const rows = [row('OLD', { status: 'request_sent', request_sent_at: ago(14) }), row('YOUNG', { status: 'request_sent', request_sent_at: ago(13.9) }),
    row('REC', { status: 'inmail_recommended', request_sent_at: ago(20) }), row('ACC', { status: 'accepted', request_sent_at: ago(30), accepted_at: ago(2) }),
    row('INMAIL', { status: 'inmail_sent', request_sent_at: ago(20), inmail_sent_at: ago(3) }), row('PUSHED', { status: 'pushed', pushed_at: ago(30) })];
  assert.deepEqual(agingPlan({ rows, now }).map(item => item.leadId), ['OLD', 'REC']);

  const h = harness({ leads: [lead('A')] });
  await h.store.insertQueued([queuedRow('A')]);
  await h.push();
  await trackEvent({ store: h.store, leadId: 'A', type: 'connection_request_sent', at: at(TUESDAY).toISOString() });
  h.now = at('2026-12-14');
  assert.deepEqual((await runSweep({ deps: h.deps, apply: true })).notAccepted, []);
  h.now = at('2026-12-15');
  assert.deepEqual((await runSweep({ deps: h.deps, apply: true })).notAccepted, ['A']);
  assert.deepEqual([h.rowOf('A').status, h.rowOf('A').not_accepted_at], ['not_accepted', h.now.toISOString()]);
  assert.equal(h.calls.stop.length, 0, 'HeyReach has no withdraw call; its own "withdraw after N days" setting does that');
  assert.equal(await trackEvent({ store: h.store, leadId: 'A', type: 'connection_request_accepted', at: at('2026-12-16').toISOString() }), 'accepted');
});

test('InMail rule: 7 days without acceptance, top quarter by score, no email stop, and never more than the credits left', () => {
  const now = at(TUESDAY).getTime();
  const ago = days => new Date(now - days * DAY_MS).toISOString();
  // Twenty scored leads: the top quarter is the five scoring 96 to 100.
  const filler = Array.from({ length: 12 }, (_, i) => row(`F${i}`, { status: 'queued', score: 10 + i }));
  const rows = [
    row('TOP1', { status: 'request_sent', score: 100, request_sent_at: ago(8) }),
    row('TOP2', { status: 'request_sent', score: 99, request_sent_at: ago(7) }),
    row('TOP3', { status: 'request_sent', score: 98, request_sent_at: ago(10) }),
    row('EARLY', { status: 'request_sent', score: 97, request_sent_at: ago(6.9) }),          // not 7 days yet
    row('ACCEPTED', { status: 'accepted', score: 96, request_sent_at: ago(9), accepted_at: ago(1) }),
    row('LOW', { status: 'request_sent', score: 60, request_sent_at: ago(9) }),              // not in the top quarter
    row('STALE', { status: 'request_sent', score: 95.5, request_sent_at: ago(15) }),         // past 14 days: not_accepted instead
    row('SUPP', { status: 'suppressed', score: 95, request_sent_at: ago(9) }),
    ...filler,
  ];
  assert.equal(rows.length, 20);
  assert.equal(topQuarterScore(rows), 96);
  const leadsById = new Map(rows.map(item => [item.lead_id, lead(item.lead_id)]));
  const plan = credits => inmailPlan({ rows, leadsById, suppressedEmails: new Set(), creditsRemaining: credits, now });
  assert.deepEqual(plan(50).recommend, [{ leadId: 'TOP1', score: 100 }, { leadId: 'TOP2', score: 99 }, { leadId: 'TOP3', score: 98 }], 'ranked by score');
  // Capped at the credits left; none left, none recommended.
  assert.deepEqual(plan(2).recommend.map(item => item.leadId), ['TOP1', 'TOP2']);
  assert.equal(plan(2).overCredits, 1);
  assert.deepEqual(plan(0).recommend, []);
  // Leads already recommended use the same credits.
  const withPending = [...rows, row('P1', { status: 'inmail_recommended', score: 5 }), row('P2', { status: 'inmail_recommended', score: 5 })];
  const pending = inmailPlan({ rows: withPending, leadsById, suppressedEmails: new Set(), creditsRemaining: 3, now });
  assert.deepEqual([pending.pending, pending.room, pending.recommend.map(item => item.leadId)], [2, 1, ['TOP1']]);
  // An email reply, an opt-out or a hold rules a lead out.
  leadsById.set('TOP1', lead('TOP1', { emailStatus: 'replied' }));
  leadsById.set('TOP2', lead('TOP2', { notes: '[MANUAL HOLD]' }));
  assert.deepEqual(plan(50).recommend.map(item => item.leadId), ['TOP3']);
  assert.deepEqual(inmailPlan({ rows, leadsById, suppressedEmails: new Set(['top3@example.test']), creditsRemaining: 50, now }).recommend, []);
  leadsById.delete('TOP3');
  assert.deepEqual(plan(50).recommend, [], 'a lead that is no longer in the CRM is not recommended');
  // The bar is measured over everyone in LinkedIn outreach, so it does not drop when high scorers leave.
  const few = rows.filter(item => ['TOP3', 'LOW'].includes(item.lead_id));
  leadsById.set('TOP3', lead('TOP3'));
  assert.deepEqual(inmailPlan({ rows: few, leadsById, suppressedEmails: new Set(), creditsRemaining: 50, now }).recommend.map(item => item.leadId), ['TOP3'], 'alone, LOW would not qualify either');
  assert.deepEqual(inmailPlan({ rows: [few[1]], population: rows, leadsById, suppressedEmails: new Set(), creditsRemaining: 50, now }).recommend, [], 'LOW is still outside the top quarter of all twenty');
  assert.deepEqual(inmailPlan({ rows: [few[1]], leadsById, suppressedEmails: new Set(), creditsRemaining: 50, now }).recommend.map(item => item.leadId), ['LOW'], 'which is why the sweep passes the whole population');
  assert.equal(topQuarterScore([]), Infinity);
  assert.equal(topQuarterScore([row('X', { score: 7 })]), 7);
});

test('InMail credits: a sent InMail uses one, a reply refunds it, and the month\'s allowance caps the recommendations', async () => {
  assert.deepEqual(inmailCredits({ config: linkedinConfig({}), todayKey: TUESDAY, ledger: [
    { day: '2026-11-28', inmail_credits_used: 40, inmail_credits_refunded: 0 },             // last month does not count
    { day: '2026-12-01', inmail_credits_used: 12, inmail_credits_refunded: 3 }] }),
  { month: '2026-12', monthly: 50, used: 12, refunded: 3, remaining: 41 });
  assert.equal(inmailCredits({ config: linkedinConfig({ INMAIL_MONTHLY_CREDITS: '5' }), todayKey: TUESDAY, ledger: [{ day: TUESDAY, inmail_credits_used: 9 }] }).remaining, 0);

  const leads = Array.from({ length: 8 }, (_, i) => lead(`H${i}`));
  const h = harness({ leads, env: { INMAIL_MONTHLY_CREDITS: '2' } });
  await h.store.insertQueued(leads.map((item, i) => queuedRow(item.id, { score: 100 - i })));
  await h.push();
  for (const item of leads) await trackEvent({ store: h.store, leadId: item.id, type: 'connection_request_sent', at: at(TUESDAY).toISOString() });
  h.now = at('2026-12-07');
  assert.deepEqual((await runSweep({ deps: h.deps, apply: true })).inmail.recommended, [], 'six days: too early');
  h.now = at('2026-12-08');
  const dry = await runSweep({ deps: h.deps });
  assert.deepEqual(dry.inmail.recommended, ['H0', 'H1'], 'top quarter of eight is two leads, and two credits remain');
  assert.equal(h.rowOf('H0').status, 'request_sent', 'a dry run flags nobody');
  const swept = await runSweep({ deps: h.deps, apply: true });
  assert.deepEqual(swept.inmail.recommended, ['H0', 'H1']);
  assert.deepEqual([h.rowOf('H0').status, h.rowOf('H0').inmail_recommended_at], ['inmail_recommended', h.now.toISOString()]);
  assert.equal(h.calls.add.length, 1, 'recommending sends nothing to HeyReach');
  assert.deepEqual((await runSweep({ deps: h.deps, apply: true })).inmail.recommended, [], 'flagged once');

  // The owner sends one by hand: one credit used.
  assert.deepEqual(await markInmailSent({ store: h.store, leadId: 'H0', now: h.now }), { ok: true, already: false, status: 'inmail_sent' });
  assert.deepEqual(await markInmailSent({ store: h.store, leadId: 'H0', now: h.now }), { ok: true, already: true, status: 'inmail_sent' });
  assert.equal(h.ledger('2026-12-08').inmail_credits_used, 1, 'recorded once');
  let summary = await buildSummary({ deps: h.deps });
  assert.deepEqual([summary.inmail.used, summary.inmail.refunded, summary.inmail.remaining], [1, 0, 1]);
  assert.deepEqual(summary.inmail.candidates.map(item => item.leadId), ['H1']);
  // HeyReach reports the other InMail as sent: the second credit is used and no credit is left.
  await trackEvent({ store: h.store, leadId: 'H1', type: 'inmail_sent', at: h.now.toISOString() });
  assert.equal((await buildSummary({ deps: h.deps })).inmail.remaining, 0);
  // The reply refunds the credit, once.
  h.now = at('2026-12-09');
  assert.equal(await trackEvent({ store: h.store, leadId: 'H0', type: 'inmail_reply_received', at: h.now.toISOString() }), 'inmail_replied');
  assert.equal(await trackEvent({ store: h.store, leadId: 'H0', type: 'inmail_reply_received', at: h.now.toISOString() }), 'unchanged');
  assert.equal(h.ledger('2026-12-09').inmail_credits_refunded, 1);
  summary = await buildSummary({ deps: h.deps });
  assert.deepEqual([summary.inmail.used, summary.inmail.refunded, summary.inmail.remaining], [2, 1, 1]);
  await assert.rejects(() => markInmailSent({ store: h.store, leadId: 'NOBODY', now: h.now }), error => error.code === 'not_found');
  // A lead that already replied (or is suppressed) cannot have an InMail recorded against it, and no credit is used.
  await trackEvent({ store: h.store, leadId: 'H5', type: 'message_reply_received', at: h.now.toISOString() });
  await assert.rejects(() => markInmailSent({ store: h.store, leadId: 'H5', now: h.now }), error => error.code === 'not_eligible');
  assert.equal((await buildSummary({ deps: h.deps })).inmail.used, 2);
});

// ── summary ─────────────────────────────────────────────────────────────────

test('summary: requests against the caps, acceptance, replies, credits, the candidates, and results by arm and by note variant', () => {
  const now = at('2026-12-10').getTime();
  const iso = day => at(day).toISOString();
  const rows = [
    row('A1', { arm: 'side_by_side', status: 'replied', note_variant: 'note_a', pushed_at: iso('2026-12-01'), request_sent_at: iso('2026-12-01'), accepted_at: iso('2026-12-03'), replied_at: iso('2026-12-10') }),
    row('A2', { arm: 'side_by_side', status: 'accepted', note_variant: 'note_b', pushed_at: iso('2026-12-01'), request_sent_at: iso('2026-12-02'), accepted_at: iso('2026-12-04') }),
    row('A3', { arm: 'side_by_side', status: 'request_sent', note_variant: 'note_a', pushed_at: iso('2026-12-08'), request_sent_at: iso('2026-12-09') }),
    row('B1', { status: 'inmail_recommended', score: 95, title: 'President', note_variant: 'note_b', pushed_at: iso('2026-12-01'), request_sent_at: iso('2026-12-01') }),
    row('B2', { status: 'inmail_recommended', score: 97, title: 'Owner', note_variant: 'note_a', pushed_at: iso('2026-12-01'), request_sent_at: iso('2026-12-02') }),
    row('B3', { status: 'inmail_replied', note_variant: 'no_note', pushed_at: iso('2026-12-01'), request_sent_at: iso('2026-12-01'), inmail_sent_at: iso('2026-12-08'), replied_at: iso('2026-12-09') }),
    row('B4', { status: 'suppressed', pushed_at: iso('2026-12-01'), suppressed_reason: 'email_reply', note_variant: 'no_note' }),
    row('B5', { status: 'queued' }),
  ];
  const ledger = [{ day: '2026-12-01', requests_pushed: 6, requests_sent: 4 }, { day: '2026-12-02', requests_sent: 2 }, { day: '2026-12-08', requests_pushed: 1, inmail_credits_used: 1 },
    { day: '2026-12-09', requests_sent: 1, inmail_credits_refunded: 1 }, { day: '2026-12-10', requests_pushed: 3, requests_sent: 2 }];
  const config = linkedinConfig({ LINKEDIN_START_DATE: '2026-12-01' });
  const quota = pushQuota({ config, todayKey: '2026-12-10', ledger, env: {} });
  const credits = inmailCredits({ config, todayKey: '2026-12-10', ledger });
  const leadsById = new Map([['B2', lead('B2', { contactName: 'Bo Chen', company: 'Beta Labor', emailStep: '3', lastEmailedAt: '2026-11-12T18:00:00.000Z' })],
    ['B1', lead('B1', { contactName: 'Cy Diaz', company: 'Gamma Trades', emailStep: '', campaign: '' })]]);
  const summary = summarize({ rows, ledger, quota, credits, leadsById, todayKey: '2026-12-10' });
  assert.deepEqual(summary.requests, { pushedToday: 3, dailyCap: 20, pushedLast7: 4, weeklyCap: 100, sentToday: 2, sentLast7: 3, remainingToday: 17, week1: false, block: '',
    shares: { side_by_side: 14, re_engage: 6 } });
  assert.deepEqual(summary.acceptance, { sent: 6, accepted: 2, rate: 33.3 });
  assert.deepEqual(summary.replies, { total: 2, today: 1, message: 1, inmail: 1 });
  assert.deepEqual({ used: summary.inmail.used, refunded: summary.inmail.refunded, remaining: summary.inmail.remaining, recommended: summary.inmail.recommended }, { used: 1, refunded: 1, remaining: 50, recommended: 2 });
  // Candidates: name, company, title, LinkedIn URL, score and the emails they have had, best score first.
  assert.deepEqual(summary.inmail.candidates, [
    { leadId: 'B2', name: 'Bo Chen', company: 'Beta Labor', title: 'Owner', linkedinUrl: 'https://www.linkedin.com/in/b2', score: 97, arm: 're_engage',
      emails: '3 emails sent (Industrial Campaign 3), last 2026-11-12', requestSentAt: iso('2026-12-02') },
    { leadId: 'B1', name: 'Cy Diaz', company: 'Gamma Trades', title: 'President', linkedinUrl: 'https://www.linkedin.com/in/b1', score: 95, arm: 're_engage',
      emails: 'no email sent', requestSentAt: iso('2026-12-01') },
  ]);
  assert.deepEqual(summary.byArm, [
    { key: 're_engage', pushed: 4, sent: 3, accepted: 0, replied: 1, inmailSent: 1, inmailReplied: 1, acceptanceRate: 0, replyRate: 33.3 },
    { key: 'side_by_side', pushed: 3, sent: 3, accepted: 2, replied: 1, inmailSent: 0, inmailReplied: 0, acceptanceRate: 66.7, replyRate: 33.3 },
  ]);
  assert.deepEqual(summary.byNoteVariant.map(group => [group.key, group.pushed, group.sent, group.accepted, group.replied]),
    [['no_note', 2, 1, 0, 1], ['note_a', 3, 3, 1, 1], ['note_b', 2, 2, 1, 0]]);
  assert.deepEqual(summary.queue, { queued: 1, suppressed: 1, stopsOwed: 1, manualStops: 0 });
  assert.deepEqual(summary.manualStops, []);
  // The list never exceeds the credits left.
  const tight = summarize({ rows, ledger, quota, credits: { ...credits, remaining: 1 }, leadsById, todayKey: '2026-12-10' });
  assert.deepEqual(tight.inmail.candidates.map(item => item.leadId), ['B2']);
  assert.equal(summarize({ rows: [], ledger: [], quota, credits, todayKey: '2026-12-10' }).acceptance.rate, null);
  assert.ok(now);
});

// ── canonical reads, HTTP, wiring ───────────────────────────────────────────

test('lead state for the sweep is read from canonical Supabase only, narrowly, and never from a mirror', async () => {
  const requests = [];
  const fetchImpl = async url => { requests.push(String(url)); return { ok: true, status: 200, headers: { get: () => null }, json: async () => [
    { lead_id: 'A', company: 'Acme', contact_name: 'Anna Lee', email: 'a@example.test', stage: 'Done', email_status: 'done', email_step: '3', notes: '[MANUAL HOLD]', client_id: 'scalelab' }] }; };
  const original = global.fetch;
  global.fetch = fetchImpl;
  try {
    const canonical = { SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SECRET_KEY: 'sb_secret_TESTONLY_not_a_real_key', SUPABASE_OUTREACH_MODE: 'primary', SUPABASE_OUTREACH_WRITES: 'supabase' };
    const result = await readCanonicalLeadStates(['A', 'A', '', 'B'], { env: canonical });
    assert.equal(result.ok, true);
    assert.deepEqual([...result.byId.keys()], ['A']);
    assert.deepEqual([result.byId.get('A').id, result.byId.get('A').contactName, result.byId.get('A').notes, result.byId.get('A').clientId], ['A', 'Anna Lee', '[MANUAL HOLD]', 'scalelab']);
    assert.equal(requests.length, 1, 'one request for the whole set');
    assert.ok(requests[0].includes(`select=${LEAD_STATE_COLUMNS.join(',')}`) && !requests[0].includes('campaign_notes'), 'never the sealed profile');
    assert.ok(requests[0].includes('lead_id=in.("A","B")'));
    // Unless Supabase is the authority the read is refused: it cannot decide from a mirror.
    for (const env of [{ ...canonical, SUPABASE_OUTREACH_MODE: 'dual' }, { ...canonical, SUPABASE_OUTREACH_WRITES: 'sheets' }, {}]) {
      const refused = await readCanonicalLeadStates(['A'], { env });
      assert.deepEqual([refused.ok, refused.reason, refused.byId.size], [false, 'canonical outreach authority required', 0]);
    }
    assert.equal(requests.length, 1);
    global.fetch = async () => ({ ok: false, status: 503, headers: { get: () => null }, json: async () => ({}) });
    assert.deepEqual(await readCanonicalLeadStates(['A'], { env: canonical }).then(r => [r.ok, r.reason]), [false, 'HTTP 503']);
  } finally { global.fetch = original; }
});

test('routes: all behind the dashboard auth; a real push needs the switch and the digest; missing tables say so', async () => {
  const h = harness({ leads: [lead('A'), lead('B')] });
  await h.store.insertQueued([queuedRow('A'), queuedRow('B')]);
  const requireAuth = (req, res, next) => (req.headers.authorization === 'Basic ok' ? next() : res.status(401).send('Unauthorized'));
  let deps = h.deps;
  const call = (base, method, route, body) => fetch(`${base}${route}`, { method, headers: { authorization: 'Basic ok', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  await withApp(app => { app.use(express.json()); registerLinkedInOutreachRoutes(app, requireAuth, { getDeps: () => deps, env: h.env, logger: silent }); }, async base => {
    for (const [method, route] of [['POST', '/api/linkedin/outreach/load'], ['POST', '/api/linkedin/outreach/push'], ['POST', '/api/linkedin/outreach/sweep'],
      ['POST', '/api/linkedin/outreach/A/inmail-sent'], ['POST', '/api/linkedin/outreach/A/stopped'], ['GET', '/api/linkedin/summary'],
      ['POST', '/api/linkedin/heyreach/test/add'], ['POST', '/api/linkedin/heyreach/test/stop'], ['GET', '/api/linkedin/heyreach/test/events']]) {
      assert.equal((await fetch(`${base}${route}`, { method })).status, 401, `${method} ${route}`);
    }
    let response = await call(base, 'POST', '/api/linkedin/outreach/push', {});
    const dry = await response.json();
    assert.deepEqual([response.status, dry.dryRun, dry.pushed, dry.summary.toPush], [200, true, 0, 2]);
    assert.equal(JSON.stringify(dry).includes('example.test'), false, 'the plan names lead ids, never addresses or names');
    response = await call(base, 'POST', '/api/linkedin/outreach/push', { apply: true, confirm: 'e'.repeat(64) });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json().then(body => [body.code, body.digest]), ['plan_changed', dry.digest]);
    h.env.HEYREACH_ENABLED = 'false';
    response = await call(base, 'POST', '/api/linkedin/outreach/push', { apply: true, confirm: dry.digest });
    assert.deepEqual([response.status, (await response.json()).code], [503, 'INTEGRATION_DISABLED']);
    assert.equal((await call(base, 'POST', '/api/linkedin/outreach/sweep', { apply: true })).status, 503);
    assert.equal((await call(base, 'POST', '/api/linkedin/outreach/sweep', {})).status, 200, 'a dry-run sweep works while off');
    h.env.HEYREACH_ENABLED = 'true';
    assert.equal(h.calls.add.length, 0);
    response = await call(base, 'POST', '/api/linkedin/outreach/push', { apply: true, confirm: dry.digest });
    assert.deepEqual([response.status, (await response.json()).pushed], [200, 2]);

    response = await call(base, 'GET', '/api/linkedin/summary');
    const summary = await response.json();
    assert.deepEqual([response.status, summary.requests.pushedToday, summary.config.notes, summary.config.notePlaceholder], [200, 2, false, false]);
    // Test mode: refused until its own campaign id is set; then one profile per call, dry run unless apply.
    response = await call(base, 'POST', '/api/linkedin/heyreach/test/add', { linkedinUrl: 'https://www.linkedin.com/in/owner-test', apply: true });
    assert.deepEqual([response.status, (await response.json()).code], [409, 'test_campaign_unset']);
    h.env.HEYREACH_CAMPAIGN_ID_TEST = '999';
    response = await call(base, 'POST', '/api/linkedin/heyreach/test/add', { linkedinUrl: 'not a profile' });
    assert.deepEqual([response.status, (await response.json()).code], [400, 'invalid_profile']);
    const addsBefore = h.calls.add.length;
    response = await call(base, 'POST', '/api/linkedin/heyreach/test/add', { linkedinUrl: 'https://www.linkedin.com/in/owner-test', apply: 'yes' });
    assert.deepEqual([response.status, (await response.json()).dryRun, h.calls.add.length], [200, true, addsBefore], 'only apply === true is a real run');
    response = await call(base, 'POST', '/api/linkedin/heyreach/test/add', { linkedinUrl: 'https://www.linkedin.com/in/owner-test', apply: true });
    assert.deepEqual([response.status, (await response.json()).added, h.calls.add.length], [200, 1, addsBefore + 1]);
    response = await call(base, 'POST', '/api/linkedin/heyreach/test/stop', { linkedinUrl: 'https://www.linkedin.com/in/owner-test', apply: true });
    assert.deepEqual([response.status, (await response.json()).stopped], [200, true]);
    response = await call(base, 'GET', '/api/linkedin/heyreach/test/events');
    assert.deepEqual([response.status, (await response.json()).count], [200, 0]);
    assert.equal((await call(base, 'POST', '/api/linkedin/outreach/load', {})).status, 400);
    assert.equal((await call(base, 'POST', '/api/linkedin/outreach/bad id!/inmail-sent', {})).status, 400);
    assert.equal((await call(base, 'POST', '/api/linkedin/outreach/NOBODY/inmail-sent', {})).status, 404);
    assert.equal((await call(base, 'POST', '/api/linkedin/outreach/A/inmail-sent', {})).status, 200);
    assert.equal((await call(base, 'POST', '/api/linkedin/outreach/A/stopped', {})).status, 409, 'no stop is owed for a lead that is not suppressed');
    assert.equal((await call(base, 'POST', '/api/linkedin/outreach/NOBODY/stopped', {})).status, 404);

    // Before the migration is applied the tables do not exist: every route says so, and nothing is pushed.
    const missing = { ...h.deps, store: createLinkedInStore({ env: h.db.env, fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }) }) };
    deps = missing;
    for (const [method, route, body] of [['GET', '/api/linkedin/summary'], ['POST', '/api/linkedin/outreach/push', {}], ['POST', '/api/linkedin/outreach/sweep', {}]]) {
      response = await call(base, method, route, body);
      assert.deepEqual([response.status, (await response.json()).code], [503, 'not_installed'], route);
    }
  });
});

test('wiring: both jobs are off by default, tracking tolerates missing tables, and the migration is additive and unapplied by code', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(server, /cron\.schedule\('7,37 6-20 \* \* \*', \(\) => \{ runLinkedInSweep\(\); \}, \{ timezone: BUSINESS_TIMEZONE \}\);/);
  assert.match(server, /cron\.schedule\('35 6 \* \* 1-5', \(\) => \{ runLinkedInAutoPush\(\); \}, \{ timezone: BUSINESS_TIMEZONE \}\);/);
  assert.match(server, /async function runLinkedInSweep\(\) \{\s*if \(!heyreachConfig\(\)\.enabled \|\| linkedinSweepRunning\) return;/);
  assert.match(server, /async function runLinkedInAutoPush\(\) \{\s*if \(!heyreachConfig\(\)\.enabled \|\| !linkedinConfig\(\)\.autoPushEnabled\) return;/, 'two switches, both off by default');
  assert.match(server, /await runLinkedInSweep\(\);[^\n]*\n\s*const outcome = await linkedinRunner\.runAutoPush\(\{ deps: linkedinDeps\(\) \}\);/, 'the weekday job is the guarded unattended push, after a sweep');
  assert.match(server, /if \(\/returned 404\/\.test\(String\(error\.message\)\)\) return 'not_installed'; throw error;/, 'tracking before the tables exist is a no-op, not a failed event');
  assert.match(server, /linkedin: await linkedinDigestBlock\(day\),/);
  assert.match(server, /if \(!heyreachConfig\(\)\.enabled \|\| day !== vanDay\(\)\) return null;/, 'the owner digest carries LinkedIn only while HeyReach is on');
  assert.match(server, /registerLinkedInOutreachRoutes\(app, requireAuth, \{ getDeps: \(\) => linkedinDeps\(\) \}\);/);
  assert.match(server, /readSuppressedStrict: loadSuppressionEmails,\s*\/\/[^\n]*\n\s*sendSms: text => sendOwnerSms\(text\), notify: notifyOwner,/, 'a failed HeyReach stop alerts through the existing owner SMS');
  // The uncapped list push is gone: a list is loaded into the queue, and only the capped daily push reaches HeyReach.
  assert.equal(server.includes('heyreachPushInputs') || server.includes('/api/linkedin/heyreach/push'), false);
  const runner = fs.readFileSync(path.join(root, 'integrations/linkedin-runner.js'), 'utf8');
  // Two places add leads to HeyReach: the capped daily push, after the quota is spent, and test mode, which
  // adds exactly one named profile to the test campaign and nothing else.
  assert.equal((runner.match(/addLeadsToCampaign\(/g) || []).length, 2);
  assert.ok(runner.indexOf('reservePushes(') < runner.indexOf('addLeadsToCampaign('), 'the quota is spent before the push');
  const testAddSource = runner.slice(runner.indexOf('async function testAdd('), runner.indexOf('async function testStop('));
  assert.match(testAddSource, /client\.addLeadsToCampaign\(ctx\.campaignId, \[lead\], /);
  const testMode = runner.slice(runner.indexOf('// ── Test mode'));
  assert.equal(/reservePushes|releasePushes|insertQueued|upsertLeadMap|insertLeadMapIfAbsent|\.transition\(|\.bump\(/.test(testMode), false, 'test mode writes no ledger, queue or mapping row');
  const webhook = fs.readFileSync(path.join(root, 'integrations/heyreach-webhook.js'), 'utf8');
  assert.ok(webhook.indexOf('String(event.campaign.id) === testCampaignId') < webhook.indexOf('const match = await matchLead(event, deps);'), 'a test-campaign event is set aside before any lead is looked up');
  for (const file of ['linkedin-routes.js', 'linkedin-outreach.js', 'linkedin-list.js', 'linkedin-notes.js', 'linkedin-config.js', 'linkedin-outreach-store.js']) {
    assert.equal(/addLeadsToCampaign\(|sendMessage|SendMessage/.test(fs.readFileSync(path.join(root, 'integrations', file), 'utf8')), false, file);
  }

  const sql = fs.readFileSync(path.join(root, 'supabase/migrations/20261201130000_linkedin_outreach.sql'), 'utf8');
  for (const table of ['linkedin_outreach', 'linkedin_ledger']) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table} \\(`));
    assert.match(sql, new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY;`));
    assert.match(sql, new RegExp(`REVOKE ALL ON public\\.${table} FROM PUBLIC, anon, authenticated;`));
  }
  for (const status of STATUSES) assert.ok(sql.includes(`'${status}'`), status);
  for (const column of ['lead_id', 'linkedin_url', 'arm', 'original_arm', 'arm_moved_at', 'score', 'heyreach_campaign_id', 'status', 'note_variant', 'note_text', 'pushed_at', 'request_sent_at',
    'accepted_at', 'message_sent_at', 'inmail_sent_at', 'replied_at', 'suppressed_reason', 'manual_stop_alert_at', 'requests_pushed', 'requests_sent', 'inmail_credits_used', 'inmail_credits_refunded']) {
    assert.match(sql, new RegExp(`\\n  ${column} `), column);
  }
  assert.equal(/\bDROP TABLE\b|\bDELETE\b|\bTRUNCATE\b|\bUPDATE public\./.test(sql), false);
  assert.deepEqual(sql.match(/DROP [A-Z]+/g), ['DROP CONSTRAINT'], 'the only drop is the event-type check it widens');

  const env = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const line of ['LINKEDIN_WEEKLY_CAP=100', 'LINKEDIN_DAILY_CAP=20', 'LINKEDIN_DAILY_CAP_WEEK1=15', 'INMAIL_MONTHLY_CREDITS=50', 'LINKEDIN_NOTES_ENABLED=false',
    'LINKEDIN_AUTO_PUSH_ENABLED=false', 'HEYREACH_CAMPAIGN_ID_SIDE_BY_SIDE=', 'HEYREACH_CAMPAIGN_ID_RE_ENGAGE=', 'LINKEDIN_START_DATE=',
    'LINKEDIN_DAILY_SIDE_BY_SIDE=14', 'LINKEDIN_DAILY_RE_ENGAGE=6', 'LINKEDIN_DAILY_SIDE_BY_SIDE_WEEK1=10', 'LINKEDIN_DAILY_RE_ENGAGE_WEEK1=5', 'HEYREACH_CAMPAIGN_ID_TEST=']) {
    assert.match(env, new RegExp(`^${line}$`, 'm'), line);
  }
  const script = fs.readFileSync(path.join(root, 'scripts/heyreach-push-linkedin-list.js'), 'utf8');
  assert.equal(/HEYREACH_API_KEY/.test(script), false);
  assert.match(script, /const COMMANDS = \['load', 'push', 'sweep', 'summary', 'test-add', 'test-stop', 'test-events'\];/);
});
