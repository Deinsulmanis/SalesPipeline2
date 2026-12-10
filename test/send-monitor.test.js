'use strict';

// Send Monitor (read-only): counting rules, business-clock day boundaries,
// step attribution, bounce-rate math, the forecast's weekends / holidays /
// caps, and proof that the feature cannot write. All data here is fake.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { BUSINESS_TIMEZONE } = require('../integrations/business-clock');
const { wallClockInstant } = require('../test-support/zone-clock');
const sm = require('../integrations/send-monitor');
const route = require('../integrations/send-monitor-route');

const root = path.join(__dirname, '..');
const ms = wall => wallClockInstant(BUSINESS_TIMEZONE, wall);
const iso = wall => new Date(ms(wall)).toISOString();
const C3 = 'industrial_staffing_campaign_3';
const C4 = 'hold_company_test_campaign_4';

const ENV = Object.freeze({
  GMAIL_GLOBAL_DAILY_CEILING: '500', GMAIL_GLOBAL_PER_RUN_CEILING: '100',
  SCALELAB_MAX_DAILY: '12', CAMPAIGN_4_DAILY_SENDS: '4',
  SEND_BLACKOUT_DAYS: '12-25', SEND_EMAIL1_FREEZE: '12-22..01-02',
});
const SENDERS = Object.freeze([
  { id: 'inbox_a', email: 'a@example.test', status: 'active', provider: 'gmail', clientId: 'scalelab', dailyLimit: 10, perRunLimit: 3, credentialConfigured: true, sendEligible: true },
  { id: 'inbox_b', email: 'b@example.test', status: 'active', provider: 'gmail', clientId: 'scalelab', dailyLimit: 5, perRunLimit: 2, credentialConfigured: true, sendEligible: true },
  { id: 'inbox_w', email: 'w@example.test', status: 'warming', provider: 'gmail', clientId: 'scalelab', dailyLimit: 25, perRunLimit: 3, credentialConfigured: true, sendEligible: false },
  { id: 'jole_x', email: 'j@example.test', status: 'active', provider: 'gmail', clientId: 'jole', dailyLimit: 20, perRunLimit: 2, credentialConfigured: true, sendEligible: true },
]);

let seq = 0;
function send({ at, campaign = C3, step = 1, inbox = 'inbox_a', lead = `lead${++seq}`, pmid = `msg${++seq}`, type } = {}) {
  return {
    event_id: `ev${++seq}`, event_type: type || (step === 1 ? 'initial_email_sent' : 'follow_up_sent'),
    lead_id: `CE-${lead}`, source_lead_id: lead, occurred_at: at, campaign_version: campaign,
    sequence_step: step, sender_inbox_id: inbox, provider_message_id: pmid, metadata: { gmailMessageId: pmid },
  };
}
function bounce({ at, lead, original, type = 'email_bounced', inbox = 'inbox_a', id } = {}) {
  const eventId = id || `ev${++seq}`;
  return {
    event_id: eventId, event_type: type, lead_id: `CE-${lead}`, source_lead_id: lead, occurred_at: at,
    campaign_version: '', sequence_step: 1, sender_inbox_id: inbox, provider_message_id: `notice${++seq}`,
    metadata: { gmailMessageId: `notice${seq}`, originalGmailMessageId: original, deliveryClass: 'hard_bounce' },
  };
}
function reply({ at, lead, type, message, inbox = 'inbox_a' } = {}) {
  return {
    event_id: `ev${++seq}`, event_type: type, lead_id: `CE-${lead}`, source_lead_id: lead, occurred_at: at,
    campaign_version: '', sequence_step: null, sender_inbox_id: inbox, provider_message_id: message,
    metadata: { gmailMessageId: message },
  };
}

function model(options = {}) {
  return sm.buildSendMonitorModel({ senders: SENDERS, env: ENV, ...options });
}

// ── counting ───────────────────────────────────────────────────────────────

test('sends are deduplicated by provider message id, falling back to the metadata Gmail id', () => {
  const a = send({ at: iso('2026-12-09T07:00'), pmid: 'dup-1' });
  const copy = { ...a, event_id: 'ev-copy', event_type: 'sequence_step_sent' };
  const noColumn = { ...send({ at: iso('2026-12-09T07:01'), pmid: 'dup-2' }) };
  const metaOnly = { ...noColumn, event_id: 'ev-meta', provider_message_id: null };
  const sends = sm.canonicalSends([a, copy, noColumn, metaOnly, send({ at: iso('2026-12-09T07:02') })]);
  assert.equal(sends.length, 3);
  assert.deepEqual(sends.map(row => row.key), ['dup-1', 'dup-2', sends[2].key]);
});

test('Jole sends, bounces, replies, inboxes and leads are excluded', () => {
  const events = [
    send({ at: iso('2026-12-09T07:00') }),
    send({ at: iso('2026-12-09T07:00'), campaign: 'jole_btx_v5' }),
    send({ at: iso('2026-12-09T07:00'), inbox: 'jole_x' }),
    { ...send({ at: iso('2026-12-09T07:00') }), metadata: { clientId: 'jole' } },
  ];
  assert.equal(sm.canonicalSends(events).length, 1);
  const m = model({ events, nowMs: ms('2026-12-09T12:00'), leads: [
    { id: 'J1', clientId: 'jole', stage: 'Queued', emailStep: '0', senderInboxId: 'jole_x', intendedCampaignVersion: 'jole_btx_v5' },
  ] });
  assert.equal(m.inboxes.some(inbox => inbox.id === 'jole_x'), false);
  assert.equal(m.queue.email1Queue.length, 0);
});

test('days follow the business clock, not UTC: the last minute and the first minute of a day', () => {
  const events = [
    send({ at: iso('2026-12-08T23:59') }),              // Dec 8, although Dec 9 in UTC
    send({ at: iso('2026-12-09T00:00') }),              // Dec 9
    send({ at: '2026-12-09T07:30:00.000Z' }),           // 23:30 PT on Dec 8
  ];
  const sends = sm.canonicalSends(events);
  assert.deepEqual(sends.map(row => row.day), ['2026-12-08', '2026-12-08', '2026-12-09']);
  const view = sm.sendMonitorView(model({ events, nowMs: ms('2026-12-09T12:00') }), { from: '2026-12-08', to: '2026-12-09' });
  assert.equal(view.todaySection.sends.total, 1);
  assert.deepEqual(view.history.days.map(day => [day.day, day.totals.sends]), [['2026-12-08', 2], ['2026-12-09', 1]]);
});

test('a send counts under the campaign and step on its own send event', () => {
  const events = [
    send({ at: iso('2026-12-09T07:00'), step: 1, campaign: C3 }),
    send({ at: iso('2026-12-09T07:00'), step: 2, campaign: C3 }),
    send({ at: iso('2026-12-09T07:30'), step: 3, campaign: C4 }),
    { ...send({ at: iso('2026-12-09T07:30'), campaign: C4 }), sequence_step: null, event_type: 'initial_email_sent' },
  ];
  // The leads have since moved on (different step and campaign): irrelevant to counting.
  const leads = [{ id: 'x', stage: 'Done', emailStep: '3', intendedCampaignVersion: 'other' }];
  const view = sm.sendMonitorView(model({ events, leads, nowMs: ms('2026-12-09T12:00') }));
  assert.deepEqual(view.todaySection.sends.byStep, [{ step: 1, count: 2 }, { step: 2, count: 1 }, { step: 3, count: 1 }]);
  const byCampaign = Object.fromEntries(view.todaySection.sends.byCampaignStep.map(row => [row.id, row.steps]));
  assert.deepEqual(byCampaign[C3], { 1: 1, 2: 1, 3: 0 });
  assert.deepEqual(byCampaign[C4], { 1: 1, 2: 0, 3: 1 });
});

test('bounce rate = bounces / sends, warned at 3% and above, per campaign and per inbox', () => {
  const events = [];
  const c3Sends = [];
  for (let i = 0; i < 40; i++) {
    const row = send({ at: iso('2026-12-09T07:00'), campaign: C3, inbox: i < 20 ? 'inbox_a' : 'inbox_b', lead: `c3-${i}` });
    c3Sends.push(row); events.push(row);
  }
  for (let i = 0; i < 100; i++) events.push(send({ at: iso('2026-12-09T07:30'), campaign: C4, inbox: 'inbox_a', lead: `c4-${i}` }));
  // Campaign 3: 1 bounce of 40 (2.5%, no warning). Campaign 4: 3 of 100 (exactly 3%, warning).
  events.push(bounce({ at: iso('2026-12-09T08:00'), lead: 'c3-25', original: c3Sends[25].provider_message_id, inbox: 'inbox_b' }));
  for (let i = 0; i < 3; i++) events.push(bounce({ at: iso('2026-12-09T08:00'), lead: `c4-${i}`, original: events[40 + i].provider_message_id }));
  // A second notice for the same bounced send counts once.
  events.push(bounce({ at: iso('2026-12-09T09:00'), lead: 'c4-0', original: events[40].provider_message_id, type: 'email_delivery_failed' }));
  const view = sm.sendMonitorView(model({ events, nowMs: ms('2026-12-09T12:00') }));
  const byCampaign = Object.fromEntries(view.todaySection.bounces.byCampaign.map(row => [row.id, row]));
  assert.deepEqual([byCampaign[C3].bounces, byCampaign[C3].sends, byCampaign[C3].rate, byCampaign[C3].warning], [1, 40, 0.025, false]);
  assert.deepEqual([byCampaign[C4].bounces, byCampaign[C4].sends, byCampaign[C4].rate, byCampaign[C4].warning], [3, 100, 0.03, true]);
  const byInbox = Object.fromEntries(view.todaySection.bounces.byInbox.map(row => [row.id, row]));
  assert.deepEqual([byInbox.inbox_b.bounces, byInbox.inbox_b.sends, byInbox.inbox_b.rate, byInbox.inbox_b.warning], [1, 20, 0.05, true]);
  assert.deepEqual([byInbox.inbox_a.bounces, byInbox.inbox_a.sends], [3, 120]);
  assert.deepEqual([view.todaySection.bounces.total.bounces, view.todaySection.bounces.total.sends], [4, 140]);
});

test('a retracted bounce is not counted', () => {
  const s = send({ at: iso('2026-12-09T07:00'), lead: 'r1' });
  const b = bounce({ at: iso('2026-12-09T08:00'), lead: 'r1', original: s.provider_message_id, id: 'bounce-1' });
  const retraction = {
    event_id: 'bounce-retraction:bounce-1', event_type: 'email_bounce_retracted', lead_id: 'CE-r1', source_lead_id: 'r1',
    occurred_at: iso('2026-12-09T09:00'), metadata: { retractsEventId: 'bounce-1', decision: 'retract', retractedBy: 'tester', deliveryClass: 'sender_auth_failure' },
  };
  const { RETRACTION_DECISION, NON_RECIPIENT_CLASSES } = require('../integrations/delivery-status');
  retraction.metadata.decision = RETRACTION_DECISION;
  retraction.metadata.deliveryClass = [...NON_RECIPIENT_CLASSES][0];
  const sends = sm.canonicalSends([s]);
  assert.equal(sm.canonicalBounces([s, b], sends).length, 1);
  assert.equal(sm.canonicalBounces([s, b, retraction], sends).length, 0);
});

test('human replies: deduplicated by Gmail message id, out-of-office excluded, a person\'s override wins', () => {
  const s1 = send({ at: iso('2026-12-08T07:00'), lead: 'p1', campaign: C4 });
  const events = [
    s1,
    reply({ at: iso('2026-12-09T08:00'), lead: 'p1', type: 'positive_reply', message: 'r-1' }),
    reply({ at: iso('2026-12-09T08:00'), lead: 'p1', type: 'needs_human_reply', message: 'r-1' }), // same message
    reply({ at: iso('2026-12-09T08:10'), lead: 'p2', type: 'out_of_office_reply', message: 'r-2' }),
    reply({ at: iso('2026-12-09T08:20'), lead: 'p3', type: 'question_reply', message: 'r-3' }),
    reply({ at: iso('2026-12-09T08:30'), lead: 'p4', type: 'needs_human_reply', message: 'r-4' }),
    { event_id: 'o1', event_type: 'reply_classification_override', lead_id: 'CE-p4', source_lead_id: 'p4', occurred_at: iso('2026-12-09T09:00'),
      metadata: { kind: 'reply_classification_override', status: 'active', providerMessageId: 'r-4', next: { state: 'automated_reply' } } },
    reply({ at: iso('2026-12-09T08:40'), lead: 'p5', type: 'question_reply', message: 'r-5' }),
    { event_id: 'o2', event_type: 'reply_classification_override', lead_id: 'CE-p5', source_lead_id: 'p5', occurred_at: iso('2026-12-09T09:00'),
      metadata: { kind: 'reply_classification_override', status: 'active', providerMessageId: 'r-5', next: { state: 'positive' } } },
  ];
  const replies = sm.canonicalReplies(events, sm.canonicalSends(events));
  assert.deepEqual(replies.map(row => [row.key, row.positive]), [['m:r-1', true], ['m:r-3', false], ['m:r-5', true]]);
  assert.equal(replies[0].campaign, C4, 'a reply counts under the campaign of the send it answered');
  const view = sm.sendMonitorView(model({ events, nowMs: ms('2026-12-09T12:00') }));
  assert.deepEqual(view.todaySection.replies.total, { human: 3, positive: 2 });
});

// ── queue and forecast ─────────────────────────────────────────────────────

function queued(count, { campaign = C3, inbox = 'inbox_a', prefix = 'q' } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${String(i).padStart(3, '0')}`, email: `${prefix}${i}@example.test`, stage: 'Queued', emailStep: '0',
    emailStatus: '', senderInboxId: inbox, intendedCampaignVersion: campaign,
  }));
}

test('the forecast sends nothing on weekends or blackout days and resumes on the next send day', () => {
  const leads = [...queued(200, { inbox: 'inbox_a' }), ...queued(200, { inbox: 'inbox_b', prefix: 'r' })];
  // Thursday Dec 24 after the windows: Fri 25 is a blackout (Christmas), Sat/Sun are the weekend.
  const env = { ...ENV, SEND_EMAIL1_FREEZE: '01-15..01-16' };
  const m = sm.buildSendMonitorModel({ senders: SENDERS, env, leads, nowMs: ms('2026-12-24T12:00') });
  const view = sm.sendMonitorView(m);
  const days = Object.fromEntries(view.forecast.days.map(day => [day.day, day]));
  assert.equal(days['2026-12-24'].total, 0, 'the day\'s windows are over');
  assert.equal(days['2026-12-25'].total, 0); assert.ok(days['2026-12-25'].blackout);
  assert.equal(days['2026-12-26'].total, 0); assert.equal(days['2026-12-26'].sendDay, false);
  assert.equal(days['2026-12-27'].total, 0);
  assert.equal(days['2026-12-28'].total, 12, 'Monday: the ScaleLab cap');
  assert.equal(view.upNext.nextSendDay, '2026-12-28');
  for (const run of m.simulation.runs) {
    const weekday = new Date(`${run.day}T12:00:00Z`).getUTCDay();
    assert.ok(weekday >= 1 && weekday <= 5, `run on ${run.day}`);
  }
});

test('the Email 1 freeze stops new Email 1 in the forecast but not follow-ups', () => {
  const leads = [...queued(50), {
    id: 'f1', stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: iso('2026-12-18T07:00'),
    senderInboxId: 'inbox_a', intendedCampaignVersion: C3,
  }];
  const m = model({ leads, nowMs: ms('2026-12-21T12:00') });
  const day = sm.sendMonitorView(m).forecast.days.find(entry => entry.day === '2026-12-22');
  assert.ok(day.email1Freeze);
  assert.equal(day.email1, 0);
  assert.equal(day.followUps, 1, 'its Email 2 (due Dec 21, after that day\'s windows) still goes during the freeze');
  const dec21 = model({ leads, nowMs: ms('2026-12-21T06:00') });
  assert.equal(sm.sendMonitorView(dec21).forecast.days.find(entry => entry.day === '2026-12-21').followUps, 1);
});

test('the forecast never exceeds an inbox\'s per-window or daily limit, the per-run cap or the daily cap', () => {
  const leads = [...queued(300, { inbox: 'inbox_a' }), ...queued(300, { inbox: 'inbox_b', prefix: 'r' }),
    ...queued(300, { inbox: 'inbox_w', prefix: 'w' })];
  const m = model({ leads, nowMs: ms('2026-12-09T06:00') });
  const perDay = {};
  for (const run of m.simulation.runs) {
    assert.ok(run.total <= m.caps.perRun, `run total ${run.total} > ${m.caps.perRun}`);
    assert.ok((run.byInbox.inbox_a || 0) <= 3);
    assert.ok((run.byInbox.inbox_b || 0) <= 2);
    assert.equal(run.byInbox.inbox_w || 0, 0, 'a warming inbox does not send');
    const day = perDay[run.day] || (perDay[run.day] = { total: 0, inbox_a: 0, inbox_b: 0 });
    day.total += run.total; day.inbox_a += run.byInbox.inbox_a || 0; day.inbox_b += run.byInbox.inbox_b || 0;
  }
  assert.deepEqual(m.caps, { daily: 12, perRun: 5 });
  for (const [day, counts] of Object.entries(perDay)) {
    assert.ok(counts.total <= 12, `${day}: ${counts.total}`);
    assert.ok(counts.inbox_a <= 10 && counts.inbox_b <= 5, day);
  }
  assert.equal(perDay['2026-12-09'].total, 12);
});

test('today\'s sends already made count against today\'s caps', () => {
  const events = Array.from({ length: 8 }, () => send({ at: iso('2026-12-09T07:00'), inbox: 'inbox_a' }));
  const leads = [...queued(100, { inbox: 'inbox_a' }), ...queued(100, { inbox: 'inbox_b', prefix: 'r' })];
  const m = model({ events, leads, nowMs: ms('2026-12-09T07:10') });
  const today = m.simulation.days.find(day => day.day === '2026-12-09');
  assert.equal(today.total, 4, 'cap 12 minus the 8 already sent');
  const byInbox = {};
  for (const run of m.simulation.runs.filter(run => run.day === '2026-12-09')) {
    for (const [id, n] of Object.entries(run.byInbox)) byInbox[id] = (byInbox[id] || 0) + n;
  }
  assert.ok((byInbox.inbox_a || 0) <= 2, 'inbox_a had 8 of 10 left');
  const view = sm.sendMonitorView(m);
  assert.deepEqual(view.todaySection.capacity.total, { cap: 12, sent: 8, remaining: 4 });
});

test('follow-ups are due at Touch 1 + 3 days and Touch 3 at + 7 days, from the inbox that sent Touch 1', () => {
  const leads = [
    { id: 'f2', stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: iso('2026-12-07T07:00'), senderInboxId: 'inbox_b', intendedCampaignVersion: C3 },
    { id: 'f3', stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: iso('2026-12-08T07:00'), senderInboxId: 'inbox_b', intendedCampaignVersion: C4 },
    { id: 'f4', stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: iso('2026-12-04T07:00'), senderInboxId: 'inbox_a', intendedCampaignVersion: C3 },
    { id: 'done', stage: 'Done', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: iso('2026-12-04T07:00'), senderInboxId: 'inbox_a', intendedCampaignVersion: C3 },
  ];
  const m = model({ leads, nowMs: ms('2026-12-09T06:00') });
  const view = sm.sendMonitorView(m);
  const rows = Object.fromEntries(view.upNext.followUps.map(row => [`${row.campaign}|${row.step}`, row]));
  assert.deepEqual([rows[`${C3}|2`].dueToday, rows[`${C3}|2`].dueTomorrow, rows[`${C3}|2`].overdue], [1, 1, 1], 'f4 overdue (Dec 7), f2 due Dec 10');
  assert.equal(rows[`${C4}|2`].later, 1, 'f3 due Dec 11');
  const runsDec10 = m.simulation.runs.filter(run => run.day === '2026-12-10');
  assert.equal(runsDec10.reduce((sum, run) => sum + (run.byInbox.inbox_b || 0), 0), 1, 'f2 goes from inbox_b on Dec 10');
  // f4's Email 2 goes Dec 9, so its Email 3 is due Dec 11 (Touch 1 Dec 4 + 7) — and at least Dec 12 (Email 2 + 3).
  const dec11 = m.simulation.days.find(day => day.day === '2026-12-11');
  const dec14 = m.simulation.days.find(day => day.day === '2026-12-14');
  assert.equal(dec11.followUps, 1, 'f3 Email 2');
  assert.equal(dec14.followUps, 2, 'f4 Email 3 (Sat 12 → Mon 14) and f2 Email 3 (Dec 14)');
});

test('the Campaign 3 / 4 split: Campaign 4 Email 1 keeps to its share while Campaign 3 has demand, and takes the rest when not', () => {
  const both = [...queued(100, { campaign: C3, inbox: 'inbox_a' }), ...queued(100, { campaign: C4, inbox: 'inbox_b', prefix: 'k' })];
  const m = model({ leads: both, nowMs: ms('2026-12-09T06:00') });
  const day = m.simulation.days.find(entry => entry.day === '2026-12-09');
  assert.equal(day.byCampaign[C4].email1, 4, 'CAMPAIGN_4_DAILY_SENDS=4 of 12');
  assert.equal(day.byCampaign[C3].email1, 8);
  const c4Only = model({ leads: [...queued(50, { campaign: C4, inbox: 'inbox_a', prefix: 'k' }), ...queued(50, { campaign: C4, inbox: 'inbox_b', prefix: 'm' })],
    nowMs: ms('2026-12-09T06:00') });
  assert.equal(c4Only.simulation.days.find(entry => entry.day === '2026-12-09').byCampaign[C4].email1, 12,
    'Campaign 3 has no demand, so its share rolls over to Campaign 4, up to the daily cap');
});

test('readiness: REVIEW_READY and SEND_READY-unassigned per campaign, queued leads on a non-sending inbox apart', () => {
  // Same contract as the real readers: takes the lead, reads campaign_notes.
  const reader = lead => {
    const notes = String(lead.campaign_notes ?? lead.campaignNotes ?? '');
    if (!notes.startsWith('FAKE')) return { ok: false, reason: 'no fake profile' };
    return { ok: true, profile: { review_status: notes.split(':')[1] } };
  };
  const leads = [
    { id: 'i1', stage: 'Import', emailStep: '0', intendedCampaignVersion: 'commercial_roofing_campaign_1', campaignNotes: 'FAKE:REVIEW_READY' },
    // campaign_notes is the snapshot's real field name (outreach-state FIELD_MAP).
    { id: 'i2', stage: 'Import', emailStep: '0', intendedCampaignVersion: 'commercial_roofing_campaign_1', campaign_notes: 'FAKE:SEND_READY' },
    { id: 'i3', stage: 'Import', emailStep: '0', intendedCampaignVersion: 'commercial_roofing_campaign_1', campaignNotes: 'FAKE:SEND_READY', senderInboxId: 'inbox_a' },
    { id: 'i4', stage: 'Queued', emailStep: '0', intendedCampaignVersion: C3, senderInboxId: 'inbox_w' },
    { id: 'i5', stage: 'Queued', emailStep: '0', intendedCampaignVersion: C3, senderInboxId: 'inbox_a' },
  ];
  const view = sm.sendMonitorView(model({ leads, profileReaders: [reader], nowMs: ms('2026-12-09T06:00') }));
  const rows = Object.fromEntries(view.upNext.readiness.map(row => [row.campaign, row]));
  assert.deepEqual([rows.commercial_roofing_campaign_1.reviewReady, rows.commercial_roofing_campaign_1.sendReadyUnassigned], [1, 1]);
  assert.deepEqual([rows[C3].queuedReady, rows[C3].queuedNoInbox], [1, 1]);
});

test('the send path\'s own gates: archived, completed-campaign and MANUAL HOLD leads are not queued or due', () => {
  const { archiveMarker, ARCHIVE_REASONS } = require('../integrations/lead-archive');
  const contacted = (id, extra) => ({ id, stage: 'Contacted', emailStatus: 'emailed', emailStep: '1',
    lastEmailedAt: iso('2026-12-03T08:00'), senderInboxId: 'inbox_a', intendedCampaignVersion: C3, ...extra });
  const leads = [
    contacted('open'),
    contacted('held', { notes: 'checked by a person [MANUAL HOLD]' }),
    contacted('archived', { notes: archiveMarker(ARCHIVE_REASONS.MANUAL) }),
    // Industrial Staffing Agency (V1) was completed on 2026-10-23: nothing may be sent for it.
    contacted('completed', { campaign: 'Industrial Staffing Agency', intendedCampaignVersion: 'industrial_staffing_employer_acquisition_v1' }),
    { id: 'q-open', stage: 'Queued', emailStep: '0', senderInboxId: 'inbox_a', intendedCampaignVersion: C3 },
    { id: 'q-held', stage: 'Queued', emailStep: '0', senderInboxId: 'inbox_a', intendedCampaignVersion: C3, notes: '[MANUAL HOLD]' },
  ];
  const built = model({ leads, nowMs: ms('2026-12-09T06:00') });
  assert.deepEqual(built.queue.followUps.map(item => item.leadId), ['open']);
  assert.deepEqual(built.queue.email1Queue.map(item => item.leadId), ['q-open']);
  const row = sm.sendMonitorView(built).upNext.readiness.find(entry => entry.campaign === C3);
  assert.deepEqual([row.queuedReady, row.onHold], [1, 2]);
  assert.equal(sm.sendMonitorView(built).upNext.readiness.some(entry => entry.campaign === 'industrial_staffing_employer_acquisition_v1'), false);
});

test('lead-archive, which the monitor reads, is pure: no requires and no I/O', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'integrations', 'lead-archive.js'), 'utf8');
  assert.doesNotMatch(src, /require\(/);
  assert.doesNotMatch(src, /fetch\(|writeFile|process\.env/);
});

test('readiness reads a real sealed Commercial Roofing profile through the real reader', () => {
  const { readCommercialRoofingProfile, CR_SCHEMA_MARKER } = require('../integrations/commercial-roofing-profile');
  // An unsealed or tampered profile is not REVIEW_READY: it is reported as invalid, never guessed.
  const tampered = { id: 't1', stage: 'Import', emailStep: '0', intendedCampaignVersion: 'commercial_roofing_campaign_1',
    campaign_notes: `{${CR_SCHEMA_MARKER},"review_status":"REVIEW_READY"}` };
  const view = sm.sendMonitorView(model({ leads: [tampered], profileReaders: [readCommercialRoofingProfile], nowMs: ms('2026-12-09T06:00') }));
  const row = view.upNext.readiness.find(entry => entry.campaign === 'commercial_roofing_campaign_1');
  assert.deepEqual([row.reviewReady, row.profileInvalid], [0, 1]);
});

test('filters narrow every section; the response carries no lead id or email', () => {
  const events = [send({ at: iso('2026-12-09T07:00'), campaign: C3, inbox: 'inbox_a', lead: 'secret-lead-1' }),
    send({ at: iso('2026-12-09T07:00'), campaign: C4, inbox: 'inbox_b', lead: 'secret-lead-2' })];
  const leads = queued(5, { prefix: 'hidden' });
  const m = model({ events, leads, nowMs: ms('2026-12-09T07:10') });
  const c4 = sm.sendMonitorView(m, { campaign: C4 });
  assert.equal(c4.todaySection.sends.total, 1);
  assert.deepEqual(c4.upNext.email1, []);
  const a = sm.sendMonitorView(m, { inbox: 'inbox_a' });
  assert.equal(a.todaySection.sends.total, 1);
  assert.deepEqual(a.inboxHealth.map(row => row.id), ['inbox_a']);
  const json = JSON.stringify(sm.sendMonitorView(m));
  for (const secret of ['secret-lead', 'hidden0', '@example.test']) assert.equal(json.includes(secret), false, secret);
});

test('the history range defaults to the last 14 days and honours from / to', () => {
  const m = model({ nowMs: ms('2026-12-09T12:00') });
  const def = sm.sendMonitorView(m);
  assert.equal(def.history.days.length, 14);
  assert.deepEqual([def.history.from, def.history.to], ['2026-11-26', '2026-12-09']);
  const custom = sm.sendMonitorView(m, { from: '2026-12-01', to: '2026-12-03' });
  assert.deepEqual(custom.history.days.map(day => day.day), ['2026-12-01', '2026-12-02', '2026-12-03']);
  assert.equal(route.lookbackStartDay('2026-12-09', ''), '2026-11-25');
  assert.equal(route.lookbackStartDay('2026-12-09', '2026-01-01'), '2026-09-09', 'clamped to 92 days');
});

// ── no writes ──────────────────────────────────────────────────────────────

test('no writes: the route registers one GET handler and nothing else', () => {
  const calls = [];
  const app = new Proxy({}, { get: (_, method) => (...args) => calls.push([method, args[0]]) });
  route.registerSendMonitorRoutes(app, (req, res, next) => next(), { service: { view: async () => ({}) } });
  assert.deepEqual(calls, [['get', '/api/send-monitor']]);
});

test('no writes: the Supabase reader issues only GET requests for the narrow crm_events slice', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => [{ event_id: 'e1', event_type: 'initial_email_sent', occurred_at: iso('2026-12-09T07:00'), m_gmailMessageId: 'x' }] };
  };
  const result = await route.readMonitorEvents({ sinceIso: iso('2026-11-25T00:00'), env: { SUPABASE_URL: 'https://fake.supabase.test', SUPABASE_SECRET_KEY: 'fake-key' }, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.rows[0].metadata.gmailMessageId, 'x');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.method, 'GET');
  assert.equal(requests[0].options.body, undefined);
  const url = new URL(requests[0].url);
  assert.equal(url.pathname, '/rest/v1/crm_events');
  const select = url.searchParams.get('select');
  for (const column of ['email', 'company', 'subject', 'content']) assert.equal(select.split(',').includes(column), false, column);
  assert.match(url.searchParams.get('event_type'), /^in\.\(/);
  assert.match(url.searchParams.get('occurred_at'), /^gte\./);
});

test('no writes: the model is cached for 60 seconds, so page loads within a minute cost one read', async () => {
  let now = ms('2026-12-09T09:00');
  let reads = 0;
  const service = route.createSendMonitorService({
    env: ENV, now: () => now, getSenders: () => SENDERS, getDataset: async () => ({ leads: [], activities: [] }),
    readEvents: async () => { reads++; return { ok: true, rows: [send({ at: iso('2026-12-09T07:00') })] }; },
  });
  await service.view({}); await service.view({ campaign: C3 }); await service.view({ inbox: 'inbox_a' });
  assert.equal(reads, 1);
  now += 61 * 1000;
  await service.view({});
  assert.equal(reads, 2);
});

test('no writes: the feature\'s code calls no send, queue, cap, lead or inbox writer', () => {
  const files = ['integrations/send-monitor.js', 'integrations/send-monitor-route.js', 'scripts/send-monitor-accuracy-check.js', 'public/send-monitor.html'];
  for (const file of files) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(src, /method:\s*['"](POST|PUT|PATCH|DELETE)['"]/i, file);
    assert.doesNotMatch(src, /\b(app|router)\.(post|put|patch|delete|use)\(/, file);
    assert.doesNotMatch(src, /require\(['"][^'"]*\/(outreach-agent|outreach-state|google-sheets|sheets|gmail-send|gmail-sender|gmail-sender-routing|sequence-enrollment)['"]\)/, file);
    assert.doesNotMatch(src, /\b(upsert|insertRows|updateLead|writeLead|appendRow|sendEmail|queueLead|assignSender|setVariables)\b/, file);
  }
  const page = fs.readFileSync(path.join(root, 'public/send-monitor.html'), 'utf8');
  assert.doesNotMatch(page, /<form[^>]*\baction=/i);
  assert.equal((page.match(/fetch\(/g) || []).length, 1, 'one fetch: the GET of /api/send-monitor');
  assert.match(page, /fetch\(`\/api\/send-monitor\?/);
  // The pure module needs nothing that could write.
  const requires = [...fs.readFileSync(path.join(root, 'integrations/send-monitor.js'), 'utf8').matchAll(/require\('([^']+)'\)/g)].map(m => m[1]).sort();
  // paused-campaigns reads the three campaign modules for their marker and live
  // flag only (queued leads of a paused campaign are no expected send).
  assert.deepEqual(requires, ['./automation-ownership', './business-clock', './campaign-4-share', './campaign-versions',
    './day-key', './delivery-status', './gmail-sender-capacity', './lead-archive',
    './paused-campaigns', './send-calendar', './sequence-timing']);
  const pausedRequires = [...fs.readFileSync(path.join(root, 'integrations/paused-campaigns.js'), 'utf8').matchAll(/require\('([^']+)'\)/g)].map(m => m[1]).sort();
  assert.deepEqual(pausedRequires, ['./commercial-roofing-campaign', './insurance-campaign', './security-firms-campaign']);
});

test('the page sits behind the dashboard login and is linked from the dashboard nav', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const authAt = server.indexOf('app.use(requireAuth);');
  const staticAt = server.indexOf("app.use(express.static(path.join(__dirname, 'public')));");
  const routeAt = server.indexOf("require('./integrations/send-monitor-route').registerSendMonitorRoutes(app, requireAuth");
  assert.ok(authAt > 0 && routeAt > authAt && staticAt > authAt, 'route and static page are registered after the global auth');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.match(html, /data-workspace="sendmonitor" onclick="setWorkspace\('sendmonitor'\)"/);
  assert.match(html, /sendmonitor: \['Send Monitor'/);
  const { navigationFor } = require('../integrations/clients/navigation');
  const { getClient } = require('../integrations/clients/registry');
  assert.ok(navigationFor(getClient('scalelab')).workspaces.includes('sendmonitor'));
  assert.equal(navigationFor(getClient('jole')).workspaces.includes('sendmonitor'), false);
});
