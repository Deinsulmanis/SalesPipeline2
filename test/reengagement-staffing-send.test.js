'use strict';

// Re-engagement Staffing Campaign send path (owner request 2026-12-11, "#2").
// Pins: configuration off by default and fail-closed, business-day cadence,
// the journey's readiness (approval, verification at most 14 days old for
// Email 1, start date), threading for Emails 2 and 3, the send calendar, the
// stop rules, the daily share above Campaign 3/4's protected 170, the final
// gate's own purpose, and the pass's order of durable writes around the
// provider call (never resend on uncertainty). Invented leads only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rs = require('../integrations/reengagement-staffing-send');
const { runReengagementStaffingPass } = require('../integrations/reengagement-staffing-pass');
const { evaluateFreshSendSafety } = require('../integrations/send-safety-revalidate');
const { readReengagementStaffingProfile } = require('../integrations/reengagement-staffing-profile');
const { ARMED_ENV, rsLead, at } = require('../test-support/reengagement-staffing-fixture');

const {
  RS_SEQUENCE_ID, EVENTS, reengagementStaffingSendConfig, businessDayKey, addBusinessDayKeys, daysBetweenKeys,
  reengagementJourneyLeadBlock, renderReengagementStep, stepEventId, enrollmentEventId, journeyLeadId,
  planReengagementStep, orderReengagementCandidates, chooseStep1Inbox, reengagementShare, reengagementSendsToday,
  capAfterReengagement,
} = rs;

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const SUBJECT = 'employer meetings in q1';
const INBOX = 'scalelabaiteam';
const armed = (extra = {}) => reengagementStaffingSendConfig({ ...ARMED_ENV, ...extra });

function sentRow(lead, step, dayKey, extra = {}) {
  return {
    eventId: stepEventId(lead, step), leadId: journeyLeadId(lead), sourceLeadId: lead.id, email: lead.email,
    eventType: EVENTS.STEP_SENT, occurredAt: at(dayKey).toISOString(), subject: step === 1 ? SUBJECT : `Re: ${SUBJECT}`,
    metadata: JSON.stringify({ sequenceId: RS_SEQUENCE_ID, step, senderInboxId: INBOX, gmailThreadId: `thr-${lead.id}`,
      providerMessageId: `gm-${lead.id}-${step}`, rfcMessageId: `<rfc-${lead.id}-${step}@x>`, ...extra }),
  };
}
function reservedRow(lead, step, dayKey, k = 1) {
  return {
    eventId: `${stepEventId(lead, step)}:attempt:${k}`, leadId: journeyLeadId(lead), sourceLeadId: lead.id,
    eventType: EVENTS.SEND_RESERVED, occurredAt: at(dayKey).toISOString(),
    metadata: JSON.stringify({ sequenceId: RS_SEQUENCE_ID, step, stepEventId: stepEventId(lead, step), senderInboxId: INBOX }),
  };
}
function failedRow(reservation) {
  const data = JSON.parse(reservation.metadata);
  return { ...reservation, eventId: `${reservation.eventId}:failed`, eventType: EVENTS.SEND_FAILED,
    metadata: JSON.stringify({ ...data, reservationEventId: reservation.eventId }) };
}
const plan = (lead, dayKey, activities = [], options = {}) =>
  planReengagementStep(lead, { activities, config: armed(), dayKey, suppressedEmails: new Set(), ...options });

test('RSS1. configuration: off by default, every value required, invalid values fail closed', () => {
  const off = reengagementStaffingSendConfig({});
  assert.deepEqual([off.live, off.inboxes, off.dailySends, off.startDate, off.armed], [false, [], 0, '2027-01-05', false]);
  assert.match(off.reason, /REENGAGEMENT_STAFFING_LIVE is not "true"/);
  assert.match(reengagementStaffingSendConfig({ REENGAGEMENT_STAFFING_LIVE: 'true', REENGAGEMENT_STAFFING_DAILY_SENDS: '10' }).reason, /no inbox is chosen/);
  assert.match(reengagementStaffingSendConfig({ ...ARMED_ENV, REENGAGEMENT_STAFFING_DAILY_SENDS: '0' }).reason, /DAILY_SENDS is 0/);
  for (const bad of ['ten', '-1', '1.5', '501']) {
    const config = armed({ REENGAGEMENT_STAFFING_DAILY_SENDS: bad });
    assert.equal(config.armed, false, bad);
    assert.equal(config.dailySends, 0, bad);
    assert.match(config.reason, /whole number up to 500/);
  }
  for (const bad of ['2027-02-30', '05/01/2027', 'monday']) {
    const config = armed({ REENGAGEMENT_STAFFING_START_DATE: bad });
    assert.equal(config.armed, false, bad);
    assert.equal(config.startDate, '');
  }
  assert.equal(armed({ REENGAGEMENT_STAFFING_LIVE: 'TRUE' }).armed, false, 'only the exact value "true" arms it');
  const on = armed({ REENGAGEMENT_STAFFING_INBOXES: ` ${INBOX}, other ,${INBOX},` });
  assert.equal(on.armed, true);
  assert.deepEqual(on.inboxes, [INBOX, 'other']);
  assert.ok(Object.isFrozen(on) && Object.isFrozen(on.inboxes));
});

test('RSS2. business days: weekends skipped, day keys on the business clock', () => {
  assert.equal(addBusinessDayKeys('2027-01-05', 3), '2027-01-08', 'Email 2: Tuesday + 3 business days = Friday');
  assert.equal(addBusinessDayKeys('2027-01-08', 4), '2027-01-14', 'Email 3: Friday + 4 business days = Thursday');
  assert.equal(addBusinessDayKeys('2027-01-08', 1), '2027-01-11');
  assert.equal(addBusinessDayKeys('2027-01-09', 0), '2027-01-09');
  assert.equal(addBusinessDayKeys('not-a-day', 3), '');
  assert.equal(daysBetweenKeys('2026-12-28', '2027-01-05'), 8);
  assert.ok(Number.isNaN(daysBetweenKeys('', '2027-01-05')));
  assert.equal(businessDayKey(at('2027-01-05')), '2027-01-05');
  assert.equal(businessDayKey('not a date'), '');
});

test('RSS3. readiness: armed, SEND_READY, verified (not invalid), Email 1 on or after the start date with a verification at most 14 days old', () => {
  const config = armed();
  const approved = rsLead({ approved: true });
  assert.equal(reengagementJourneyLeadBlock(approved, { config, step: 1, dayKey: '2027-01-05' }), null);
  assert.match(reengagementJourneyLeadBlock(approved, { config: reengagementStaffingSendConfig({}), step: 1, dayKey: '2027-01-05' }), /not armed/);
  assert.match(reengagementJourneyLeadBlock(rsLead(), { config, step: 1, dayKey: '2027-01-05' }), /SEND_READY approval/);
  assert.match(reengagementJourneyLeadBlock(rsLead({ approved: true, verified: '' }), { config, step: 1, dayKey: '2027-01-05' }), /no email verification record/);
  assert.match(reengagementJourneyLeadBlock(rsLead({ approved: true, verified: '2026-12-28 invalid not catch-all; excluded' }),
    { config, step: 2, dayKey: '2027-01-08' }), /excluded this address/);
  assert.match(reengagementJourneyLeadBlock(approved, { config, step: 1, dayKey: '2027-01-04' }), /Email 1 starts on 2027-01-05/);
  assert.equal(reengagementJourneyLeadBlock(approved, { config: armed({ REENGAGEMENT_STAFFING_START_DATE: '2027-01-04' }), step: 1, dayKey: '2027-01-04' }), null);
  // Verified 2026-12-11 (this run's GetLeads job) is too old for a 2027-01-05 Email 1.
  const stale = rsLead({ approved: true, verified: '2026-12-11 valid not catch-all' });
  assert.match(reengagementJourneyLeadBlock(stale, { config, step: 1, dayKey: '2027-01-05' }), /is 25 days old; Email 1 needs one at most 14 days old/);
  assert.equal(reengagementJourneyLeadBlock(rsLead({ approved: true, verified: '2026-12-22 valid not catch-all' }), { config, step: 1, dayKey: '2027-01-05' }), null, '14 days is allowed');
  assert.match(reengagementJourneyLeadBlock(rsLead({ approved: true, verified: '2026-12-21 valid not catch-all' }), { config, step: 1, dayKey: '2027-01-05' }), /15 days old/);
  assert.equal(reengagementJourneyLeadBlock(stale, { config, step: 2, dayKey: '2027-01-08' }), null, 'freshness is for Email 1 only');
  assert.match(reengagementJourneyLeadBlock(rsLead({ approved: true, verified: '2027-01-06 valid not catch-all' }), { config, step: 1, dayKey: '2027-01-05' }), /not in the past/);
  assert.match(reengagementJourneyLeadBlock(approved, { config, step: 4, dayKey: '2027-01-05' }), /has no Email 4/);
  assert.match(reengagementJourneyLeadBlock({ ...approved, campaign_notes: '{}' }, { config, step: 1, dayKey: '2027-01-05' }), /unreadable/);
});

test('RSS4. render: Email 1 takes the locked subject; Emails 2 and 3 reply in its thread as "Re: <subject>"', () => {
  const lead = rsLead({ approved: true });
  const footer = body => `${body}\n\nFOOTER`;
  const first = renderReengagementStep(lead, 1, { appendFooter: footer });
  assert.equal(first.subject, SUBJECT);
  assert.match(first.body, /FOOTER$/);
  for (const step of [2, 3]) {
    const email = renderReengagementStep(lead, step, { appendFooter: footer, threadSubject: SUBJECT });
    assert.equal(email.subject, `Re: ${SUBJECT}`);
    assert.equal(renderReengagementStep(lead, step, { appendFooter: footer, threadSubject: `Re: ${SUBJECT}` }).subject, `Re: ${SUBJECT}`, 'never "Re: Re:"');
    assert.match(email.body, /FOOTER$/);
    assert.throws(() => renderReengagementStep(lead, step, { appendFooter: footer }), /needs Email 1's subject/);
  }
  assert.throws(() => renderReengagementStep({ ...lead, campaign_notes: 'x' }, 1, { appendFooter: footer }), /unreadable/);
});

test('RSS5. plan: Email 1 in a new thread, Email 2 three business days later and Email 3 four, in Email 1\'s thread and inbox', () => {
  const lead = rsLead({ approved: true });
  const fresh = plan(lead, '2027-01-05');
  assert.equal(fresh.action, 'send');
  assert.equal(fresh.step, 1);
  assert.equal(fresh.freshThread, true);
  assert.equal(fresh.eventId, `seq:CE-${lead.id}:reengagement_staffing_v1:1`);
  assert.equal(enrollmentEventId(lead), `seq-enroll:CE-${lead.id}:reengagement_staffing_v1`);

  const one = [sentRow(lead, 1, '2027-01-05')];
  assert.deepEqual([plan(lead, '2027-01-07', one).action, plan(lead, '2027-01-07', one).dueDayKey], ['wait', '2027-01-08']);
  const second = plan(lead, '2027-01-08', one);
  assert.equal(second.action, 'send');
  assert.equal(second.step, 2);
  assert.equal(second.freshThread, false);
  assert.equal(second.senderInboxId, INBOX);
  assert.deepEqual(second.thread, { threadId: `thr-${lead.id}`, subject: SUBJECT });

  const two = [...one, sentRow(lead, 2, '2027-01-08')];
  assert.deepEqual([plan(lead, '2027-01-13', two).action, plan(lead, '2027-01-13', two).dueDayKey], ['wait', '2027-01-14']);
  assert.equal(plan(lead, '2027-01-14', two).step, 3);
  assert.equal(plan(lead, '2027-01-20', [...two, sentRow(lead, 3, '2027-01-14')]).action, 'done');
});

test('RSS6. plan: the send calendar — nothing on a blackout day, no Email 1 in the freeze, follow-ups continue through it', () => {
  const lead = rsLead({ approved: true });
  assert.match(plan(lead, '2027-01-01').reason, /blackout day \(New Year's Day\)/);
  const frozen = plan(lead, '2026-12-22');
  assert.equal(frozen.action, 'wait');
  assert.match(frozen.reason, /Email 1 freeze/);
  // With an earlier start date: Email 1 on Thu 12-17, Email 2 due Tue 12-22 (inside the freeze).
  const early = armed({ REENGAGEMENT_STAFFING_START_DATE: '2026-12-15' });
  const followUp = planReengagementStep(lead, { activities: [sentRow(lead, 1, '2026-12-17')], config: early, dayKey: '2026-12-22' });
  assert.equal(followUp.action, 'send');
  assert.equal(followUp.step, 2);
  assert.equal(planReengagementStep(lead, { activities: [sentRow(lead, 1, '2026-12-17'), sentRow(lead, 2, '2026-12-22')],
    config: early, dayKey: '2026-12-25' }).action, 'wait', 'Christmas Day is a blackout for every step');
});

test('RSS7. plan: an unresolved delivery reservation holds the step; only a recorded pre-delivery failure releases it', () => {
  const lead = rsLead({ approved: true });
  const reservation = reservedRow(lead, 1, '2027-01-05');
  const held = plan(lead, '2027-01-05', [reservation]);
  assert.equal(held.action, 'hold');
  assert.match(held.reason, /never resend on uncertainty/);
  const released = plan(lead, '2027-01-05', [reservation, failedRow(reservation)]);
  assert.equal(released.action, 'send');
  assert.equal(released.state.reservationsFor(released.eventId).length, 1);
  // Delivered but the step was never recorded: the reservation keeps holding it.
  assert.equal(plan(lead, '2027-01-06', [reservation]).action, 'hold');
});

test('RSS8. plan: a reply, a person, a bounce, a hold or a stage change ends it; before Email 1 the lead is only held', () => {
  const lead = rsLead({ approved: true });
  const one = [sentRow(lead, 1, '2027-01-05')];
  const replyRow = type => ({ eventId: `evt-${type}`, leadId: lead.id, eventType: type, occurredAt: at('2027-01-06').toISOString(), metadata: '{}' });
  for (const type of ['negative_reply', 'question_reply', 'positive_reply', 'human_response_sent', 'email_bounced', 'out_of_office_reply', 'reply_decision_recorded']) {
    const stopped = plan(lead, '2027-01-08', [...one, replyRow(type)]);
    assert.equal(stopped.action, 'stop', type);
    assert.match(stopped.reason, new RegExp(`recorded ${type}`));
    assert.equal(plan(lead, '2027-01-08', [replyRow(type)]).action, 'hold', `${type} before Email 1`);
  }
  assert.match(plan({ ...lead, emailStatus: 'replied' }, '2027-01-08', one).reason, /the prospect replied/);
  assert.match(plan({ ...lead, stage: 'Review' }, '2027-01-08', one).reason, /stage Review is not a re-engagement stage/);
  assert.match(plan({ ...lead, notes: `${lead.notes} [MANUAL HOLD]` }, '2027-01-08', one).reason, /suppressed/);
  assert.equal(plan(lead, '2027-01-08', one, { suppressedEmails: new Set([lead.email]) }).action, 'stop');
  assert.equal(plan(lead, '2027-01-05', [], { suppressedEmails: new Set([lead.email]) }).action, 'hold');
  // Another lead's reply never stops this one.
  assert.equal(plan(lead, '2027-01-08', [...one, { ...replyRow('negative_reply'), leadId: 'someone-else' }]).action, 'send');
  // A recorded stop is final.
  const stop = { eventId: 'stop-1', leadId: journeyLeadId(lead), sourceLeadId: lead.id, eventType: EVENTS.STOPPED,
    occurredAt: at('2027-01-06').toISOString(), metadata: JSON.stringify({ sequenceId: RS_SEQUENCE_ID, reason: 'the prospect replied' }) };
  assert.equal(plan(lead, '2027-01-08', [...one, stop]).action, 'done');
});

test('RSS9. plan: a gapped or incomplete record, or a second inbox, holds the lead for a person', () => {
  const lead = rsLead({ approved: true });
  assert.match(plan(lead, '2027-01-08', [sentRow(lead, 2, '2027-01-05')]).reason, /missing step/);
  for (const [field, reason] of [['providerMessageId', /delivery is not proven/], ['gmailThreadId', /Gmail thread/], ['senderInboxId', /its inbox/]]) {
    assert.match(plan(lead, '2027-01-08', [sentRow(lead, 1, '2027-01-05', { [field]: '' })]).reason, reason, field);
  }
  assert.match(plan(lead, '2027-01-08', [{ ...sentRow(lead, 1, '2027-01-05'), subject: '' }]).reason, /its subject/);
  const mixed = [sentRow(lead, 1, '2027-01-05'), sentRow(lead, 2, '2027-01-08', { senderInboxId: 'other' })];
  assert.match(plan(lead, '2027-01-14', mixed).reason, /more than one inbox/);
  // Another journey's events (V1, stage sequences) never count as this one's.
  const foreign = { ...sentRow(lead, 1, '2027-01-05'), metadata: JSON.stringify({ sequenceId: 'staffing_v1', step: 1 }) };
  assert.equal(plan(lead, '2027-01-05', [foreign]).step, 1);
});

test('RSS10. order: follow-ups first, then Email 1 by verification (valid, catch-all, send last), then id; inbox with the fewest sends', () => {
  const sendLast = rsLead({ approved: true, verified: '2026-12-28 ambiguous not catch-all; send last' });
  const catchAll = rsLead({ approved: true, verified: '2026-12-28 valid catch-all' });
  const valid = rsLead({ approved: true });
  const followUp = rsLead({ approved: true, verified: '2026-12-28 ambiguous; send last' });
  const item = (lead, activities = []) => ({ lead, plan: plan(lead, '2027-01-08', activities) });
  const items = [item(sendLast), item(catchAll), item(followUp, [sentRow(followUp, 1, '2027-01-05')]), item(valid)];
  assert.deepEqual(items.map(entry => [entry.plan.action, entry.plan.step]), [['send', 1], ['send', 1], ['send', 2], ['send', 1]]);
  const ordered = orderReengagementCandidates(items);
  assert.deepEqual(ordered.map(entry => entry.lead.id), [followUp.id, valid.id, catchAll.id, sendLast.id]);

  const senders = [{ id: 'a', sendEligible: true }, { id: 'b', sendEligible: true }, { id: 'c', sendEligible: false }];
  const config = armed({ REENGAGEMENT_STAFFING_INBOXES: 'a,b,c,d' });
  const counts = { a: 5, b: 2 };
  const choice = chooseStep1Inbox({ config, senders, available: () => ({ ok: true }), sentToday: id => counts[id] || 0 });
  assert.equal(choice.sender.id, 'b');
  assert.deepEqual(choice.refused.map(entry => entry.id), ['c', 'd']);
  assert.equal(chooseStep1Inbox({ config, senders, available: sender => ({ ok: sender.id !== 'b', reason: 'window closed' }), sentToday: id => counts[id] || 0 }).sender.id, 'a');
  assert.equal(chooseStep1Inbox({ config: armed({ REENGAGEMENT_STAFFING_INBOXES: 'z' }), senders, available: () => ({ ok: true }) }).sender, null);
  assert.equal(chooseStep1Inbox({ config: reengagementStaffingSendConfig({}), senders }).sender, null, 'no inbox chosen: none');
});

test('RSS11. daily share: its own bucket above Campaign 3/4\'s 170 and Insurance Campaign 1; zero until armed', () => {
  const config = armed({ REENGAGEMENT_STAFFING_DAILY_SENDS: '125' });
  assert.equal(reengagementShare(config, 245, 0).allowance, 75, 'today\'s ScaleLab cap of 245 leaves 75');
  assert.match(reengagementShare(config, 245, 0).reason, /limited to 75/);
  assert.equal(reengagementShare(config, 245, 20).allowance, 55);
  assert.equal(reengagementShare(config, 170, 0).allowance, 0);
  assert.equal(reengagementShare(config, 295, 0).allowance, 125, '125 a day needs a cap of at least 295');
  assert.equal(reengagementShare(reengagementStaffingSendConfig({ ...ARMED_ENV, REENGAGEMENT_STAFFING_LIVE: '' }), 500, 0).allowance, 0);
  assert.equal(capAfterReengagement(245, reengagementShare(config, 245, 0)), 170);
  assert.equal(capAfterReengagement(245, reengagementShare(reengagementStaffingSendConfig({}), 245, 0)), 245, 'off: Campaign 3/4 split unchanged');
  const lead = rsLead({ approved: true });
  const rows = [sentRow(lead, 1, '2027-01-05'), sentRow(lead, 1, '2027-01-05'), sentRow(lead, 2, '2027-01-08'),
    { ...sentRow(lead, 3, '2027-01-05'), metadata: JSON.stringify({ sequenceId: 'staffing_v1' }) }, reservedRow(lead, 3, '2027-01-05')];
  assert.equal(reengagementSendsToday(rows, '2027-01-05'), 1, 'this journey\'s sends today, each event once');
});

test('RSS12. final gate: purpose reengagement_staffing passes only an approved, verified lead from a chosen inbox while armed', () => {
  const now = at('2027-01-05').getTime();
  const lead = rsLead({ approved: true });
  const gate = (row, options = {}) => evaluateFreshSendSafety(row, row, new Set(),
    { purpose: 'reengagement_staffing', env: ARMED_ENV, step: 1, senderInboxId: INBOX, now, ...options });
  assert.equal(gate(lead).allowed, true);
  assert.match(gate(lead, { senderInboxId: 'primary' }).reason, /only from its chosen inboxes/);
  assert.equal(gate(lead, { env: { STAFFING_LAUNCH_ACTIVATED_AT: ARMED_ENV.STAFFING_LAUNCH_ACTIVATED_AT } }).allowed, false, 'not armed');
  assert.equal(gate(lead, { now: at('2027-01-04').getTime() }).allowed, false, 'before the start date');
  assert.equal(gate(rsLead()).allowed, false, 'not approved');
  assert.equal(gate(rsLead({ approved: true, verified: '2026-12-11 valid not catch-all' })).allowed, false, 'verification too old for Email 1');
  assert.equal(gate(rsLead({ approved: true, verified: '2026-12-11 valid not catch-all' }), { step: 2 }).allowed, true, 'follow-ups do not need a fresh one');
  assert.equal(gate({ ...lead, stage: 'Review' }).allowed, false);
  assert.equal(gate({ ...lead, emailStatus: 'replied' }).allowed, false);
  assert.equal(gate(lead, { step: undefined }).allowed, false, 'an unknown step is refused');
  // The same lead on every other purpose.
  for (const purpose of ['cold', 'sequence', 'stage_sequence', undefined]) {
    assert.equal(gate(lead, { purpose }).code, 'reengagement_staffing_held', String(purpose));
  }
  assert.equal(gate(lead, { purpose: 'warm' }).code, 'reengagement_staffing_reply_by_person');
  assert.equal(gate(lead, { purpose: 'human_reply', step: undefined }).allowed, true, 'a person may answer a reply');
  // Exact purposes only: a variant spelling is no purpose of this campaign's (review 2026-12-11).
  for (const purpose of ['HUMAN_REPLY', ' human_reply', 'Reengagement_Staffing', 'reengagement_staffing ']) {
    assert.equal(gate(lead, { purpose }).allowed, false, JSON.stringify(purpose));
  }
  // The purpose belongs to this campaign only.
  const other = { id: 'plain1', email: 'pat@plainstaff.example', company: 'Plain Staff', clientId: 'scalelab', stage: 'Queued',
    emailStatus: 'pending', campaign: 'Industrial Staffing Campaign 3', notes: '' };
  assert.equal(gate(other).code, 'reengagement_purpose_refused');
});

function harness({ leads, activities = [], env = ARMED_ENV, dayKey = '2027-01-05', scalelabDailyCap = 245, insuranceAllowance = 0,
  senders = [{ id: INBOX, email: 'team@scalelab.example', sendEligible: true }], sendImpl, overrides = {} } = {}) {
  const calls = [];
  const sent = [];
  const deps = {
    senderAvailable: () => ({ ok: true }),
    senderSentToday: () => 0,
    globalRoom: () => true,
    verifyThread: async ({ sender, threadId }) => { calls.push(`verifyThread ${sender.id} ${threadId}`); return { ok: true, rfcMessageId: '<rfc-email-1@x>' }; },
    appendFooter: body => `${body}\n\nFOOTER`,
    deliveryGate: async () => ({ allowed: true }),
    finalGate: async ({ lead, step }) => { calls.push(`finalGate ${lead.id} ${step}`); return { allowed: true }; },
    assertGmailProvider: () => {},
    recordActivity: async row => { calls.push(`record ${row.eventType} ${row.eventId}`); },
    messageIdFor: eventId => `<${eventId}@scalelab.example>`,
    ownership: () => ({ owner: 'fixture' }),
    send: async args => {
      calls.push(`send ${args.lead.id}`);
      sent.push(args);
      if (sendImpl) return sendImpl(args);
      return { id: `gm-${args.lead.id}-${sent.length}`, threadId: args.threadId || `thr-${args.lead.id}` };
    },
    isDefinitePreDeliveryFailure: error => error.definite === true,
    onDelivered: sender => calls.push(`delivered ${sender.id}`),
    confirmReservation: async actionId => calls.push(`confirm ${actionId}`),
    now: () => at(dayKey),
    ...overrides,
  };
  return {
    calls, sent, activities,
    run: () => runReengagementStaffingPass({ leads, activities, suppressedEmails: new Set(), dayKey,
      config: reengagementStaffingSendConfig(env), senders, scalelabDailyCap, insuranceAllowance, deps }),
  };
}

test('RSS13. pass: not armed, blackout or no allowance touches nothing', async () => {
  const lead = rsLead({ approved: true });
  for (const setup of [{ env: {} }, { env: { ...ARMED_ENV, REENGAGEMENT_STAFFING_INBOXES: '' } }, { dayKey: '2027-01-01' }, { scalelabDailyCap: 170 }]) {
    const h = harness({ leads: [lead], ...setup });
    const summary = await h.run();
    assert.deepEqual(h.calls, [], JSON.stringify(setup));
    assert.equal(summary.sent, 0);
  }
});

test('RSS14. pass: final gate, then ENROLLED and the reservation, then the provider, then STEP_SENT and confirm', async () => {
  const lead = rsLead({ approved: true });
  const stepId = stepEventId(lead, 1);
  const h = harness({ leads: [lead, { ...lead }, rsLead()] });
  const summary = await h.run();
  assert.equal(summary.sent, 1, 'the duplicate row and the unapproved lead send nothing');
  assert.deepEqual(h.calls, [
    `finalGate ${lead.id} 1`,
    `record ${EVENTS.ENROLLED} ${enrollmentEventId(lead)}`,
    `record ${EVENTS.SEND_RESERVED} ${stepId}:attempt:1`,
    `send ${lead.id}`,
    `delivered ${INBOX}`,
    `record ${EVENTS.STEP_SENT} ${stepId}`,
    `confirm ${stepId}`,
  ]);
  const [args] = h.sent;
  assert.equal(args.subject, SUBJECT);
  assert.equal(args.to, lead.email);
  assert.equal(args.threadId, undefined, 'Email 1 starts a new thread');
  assert.match(args.body, /FOOTER$/);
  assert.deepEqual({ ...args.sendAction, ownership: undefined },
    { actionId: stepId, leadId: lead.id, actionType: 'gmail_reengagement_step', provider: 'gmail', ownership: undefined });
  const step = h.activities.find(row => row.eventType === EVENTS.STEP_SENT);
  const data = JSON.parse(step.metadata);
  assert.equal(step.leadId, `CE-${lead.id}`);
  assert.equal(step.sourceLeadId, lead.id);
  assert.deepEqual([data.sequenceId, data.step, data.senderInboxId, data.gmailThreadId, data.providerMessageId, data.campaignVersion, data.copyVersion],
    [RS_SEQUENCE_ID, 1, INBOX, `thr-${lead.id}`, `gm-${lead.id}-1`, 'reengagement_staffing_campaign_1', 'v1']);
  // The row itself is never written: stage, status, step and sender stay V1's.
  assert.equal(readReengagementStaffingProfile(lead).ok, true);

  // Same day again: nothing is due.
  const again = harness({ leads: [lead], activities: h.activities });
  assert.equal((await again.run()).sent, 0);
  assert.deepEqual(again.calls, []);

  // Email 2 three business days later: Email 1's thread proven, then sent in it from the same inbox.
  const second = harness({ leads: [lead], activities: h.activities, dayKey: '2027-01-08' });
  assert.equal((await second.run()).sent, 1);
  assert.equal(second.calls[0], `verifyThread ${INBOX} thr-${lead.id}`);
  assert.ok(!second.calls.some(call => call.includes(EVENTS.ENROLLED)), 'enrolled once');
  assert.equal(second.sent[0].subject, `Re: ${SUBJECT}`);
  assert.equal(second.sent[0].threadId, `thr-${lead.id}`);
  assert.equal(second.sent[0].inReplyTo, '<rfc-email-1@x>');
  assert.equal(second.sent[0].sendAction.actionId, stepEventId(lead, 2));
});

test('RSS15. pass: an uncertain outcome holds the step; a definite pre-delivery refusal is recorded and retried as a new attempt', async () => {
  const uncertainLead = rsLead({ approved: true });
  const uncertain = harness({ leads: [uncertainLead], sendImpl: () => { throw new Error('socket hang up'); } });
  const summary = await uncertain.run();
  assert.deepEqual([summary.sent, summary.refused.delivery_uncertain], [0, 1]);
  assert.ok(!uncertain.calls.some(call => call.includes(EVENTS.SEND_FAILED)));
  const later = harness({ leads: [uncertainLead], activities: uncertain.activities });
  await later.run();
  assert.ok(!later.calls.some(call => call.startsWith('send ')), 'never resent on uncertainty');

  const definiteLead = rsLead({ approved: true });
  const stepId = stepEventId(definiteLead, 1);
  const definite = harness({ leads: [definiteLead], sendImpl: () => { throw Object.assign(new Error('400 invalid recipient'), { definite: true }); } });
  assert.equal((await definite.run()).refused.refused_before_delivery, 1);
  assert.ok(definite.calls.includes(`record ${EVENTS.SEND_FAILED} ${stepId}:attempt:1:failed`));
  const retry = harness({ leads: [definiteLead], activities: definite.activities });
  assert.equal((await retry.run()).sent, 1);
  assert.ok(retry.calls.includes(`record ${EVENTS.SEND_RESERVED} ${stepId}:attempt:2`));
  assert.ok(!retry.calls.some(call => call.includes(EVENTS.ENROLLED)), 'enrolled once');

  // Delivered, but the provider result could not be checkpointed: still recorded as sent.
  const checkpointLead = rsLead({ approved: true });
  const checkpoint = harness({ leads: [checkpointLead], sendImpl: () => {
    throw Object.assign(new Error('checkpoint'), { code: 'durable_checkpoint_failed', providerResult: { id: 'gm-cp', threadId: 'thr-cp' } });
  } });
  assert.equal((await checkpoint.run()).sent, 1);
  assert.equal(JSON.parse(checkpoint.activities.find(row => row.eventType === EVENTS.STEP_SENT).metadata).providerMessageId, 'gm-cp');
});

test('RSS16. pass: nothing is written before every check passes', async () => {
  const lead = rsLead({ approved: true });
  const cases = [
    { overrides: { finalGate: async () => ({ allowed: false, code: 'gate_closed' }) }, code: 'gate_closed' },
    { overrides: { deliveryGate: async () => ({ allowed: false, code: 'provider_mismatch' }) }, code: 'provider_mismatch' },
    { overrides: { assertGmailProvider: () => { throw new Error('smartlead lead'); } }, code: 'provider_not_gmail' },
    { overrides: { senderAvailable: () => ({ ok: false, reason: 'window closed' }) }, code: 'no_inbox_available' },
    { senders: [{ id: INBOX, email: 'team@scalelab.example', sendEligible: false }], code: 'no_inbox_available' },
  ];
  for (const { code, ...setup } of cases) {
    const h = harness({ leads: [lead], ...setup });
    const summary = await h.run();
    assert.equal(summary.refused[code], 1, code);
    assert.ok(!h.calls.some(call => call.startsWith('record ') || call.startsWith('send ')), code);
  }
  // A follow-up whose thread is not proven, or whose inbox is no longer chosen.
  const one = [sentRow(lead, 1, '2027-01-05')];
  const unproven = harness({ leads: [lead], activities: one.slice(), dayKey: '2027-01-08',
    overrides: { verifyThread: async () => ({ ok: false, reason: 'thread not found' }) } });
  assert.equal((await unproven.run()).refused.thread_not_proven, 1);
  assert.ok(!unproven.calls.some(call => call.startsWith('record ') || call.startsWith('send ')));
  const moved = harness({ leads: [lead], activities: one.slice(), dayKey: '2027-01-08',
    env: { ...ARMED_ENV, REENGAGEMENT_STAFFING_INBOXES: 'other' },
    senders: [{ id: INBOX, email: 'team@scalelab.example', sendEligible: true }, { id: 'other', email: 'o@scalelab.example', sendEligible: true }] });
  assert.equal((await moved.run()).refused.inbox_not_chosen, 1);
  // A reservation that cannot be recorded stops the attempt before the provider.
  const noWrite = harness({ leads: [lead], overrides: { recordActivity: async row => {
    if (row.eventType === EVENTS.SEND_RESERVED) throw new Error('db down');
  } } });
  assert.equal((await noWrite.run()).refused.reservation_not_recorded, 1);
  assert.ok(!noWrite.calls.some(call => call.startsWith('send ')));
});

test('RSS17. pass: the daily allowance caps every step, follow-ups go first, and a stop is recorded once', async () => {
  const leads = [rsLead({ approved: true }), rsLead({ approved: true }), rsLead({ approved: true })];
  const capped = harness({ leads, env: { ...ARMED_ENV, REENGAGEMENT_STAFFING_DAILY_SENDS: '2' } });
  assert.equal((await capped.run()).sent, 2);
  const limited = harness({ leads, env: { ...ARMED_ENV, REENGAGEMENT_STAFFING_DAILY_SENDS: '125' }, scalelabDailyCap: 171 });
  assert.equal((await limited.run()).sent, 1, 'ScaleLab cap 171 leaves one send above the protected 170');
  const global = harness({ leads, overrides: { globalRoom: () => false } });
  assert.equal((await global.run()).sent, 0);

  const [started, fresh] = [rsLead({ approved: true }), rsLead({ approved: true })];
  const followFirst = harness({ leads: [fresh, started], activities: [sentRow(started, 1, '2027-01-05')], dayKey: '2027-01-08',
    env: { ...ARMED_ENV, REENGAGEMENT_STAFFING_DAILY_SENDS: '1' } });
  await followFirst.run();
  assert.deepEqual(followFirst.sent.map(args => [args.lead.id, args.sendAction.actionId]), [[started.id, stepEventId(started, 2)]]);

  const replied = { ...started, emailStatus: 'replied' };
  const stopping = harness({ leads: [replied], activities: [sentRow(started, 1, '2027-01-05')], dayKey: '2027-01-08' });
  const summary = await stopping.run();
  assert.equal(summary.stopped, 1);
  assert.equal(stopping.calls.filter(call => call.startsWith(`record ${EVENTS.STOPPED}`)).length, 1);
  const twice = harness({ leads: [replied], activities: stopping.activities, dayKey: '2027-01-11' });
  await twice.run();
  assert.deepEqual(twice.calls, [], 'the stop is final and written once');
});

test('RSS18. wiring: the agent\'s journey uses its own purpose, action type and bucket, and only when armed and live', () => {
  const agent = read('outreach-agent.js');
  // sendEmail derives the gate purpose and step from the journey's own action.
  assert.match(agent, /sendAction\?\.actionType === 'gmail_reengagement_step'\s*\?\s*\{ purpose: 'reengagement_staffing'/);
  assert.equal((agent.match(/assertStaffingSendAllowed\(lead, process\.env, Date\.now\(\), journeyGate\)/g) || []).length, 2);
  assert.match(agent, /sendAction\.actionType === 'gmail_reengagement_step' \? 'reengagement_staffing'/);
  // Its own split bucket, refused by the Campaign 3/4 slot; Campaign 3/4 split over the cap minus its allowance.
  assert.match(agent, /if \(isReengagementStaffingMarked\(lead\)\) return RS_BUCKET;/);
  assert.match(agent, /capAfterReengagement\(capForCampaignSplit\(scalelabCap, insuranceShare\), reengagement\)/);
  // The journey: once per run, after the stage journeys, never in a scheduled client run, check-only or dry run.
  assert.equal((agent.match(/await runReengagementStaffingJourney\(/g) || []).length, 1);
  const fn = agent.slice(agent.indexOf('async function runReengagementStaffingJourney('), agent.indexOf('// ── STAGE-SPECIFIC FOLLOW-UP PASS'));
  assert.ok(fn.length > 500 && !fn.includes('async function runStageSequencePass'));
  for (const guard of [/if \(!config\.armed\)/, /if \(CHECK_ONLY\)/, /if \(DRY_RUN\)/, /if \(!SENDING_ENABLED\)/]) assert.match(fn, guard);
  assert.match(fn, /guardProviderSend\(lead, \{ \.\.\.freshSendSafetyDeps\(\)/);
  assert.match(fn, /purpose: RS_JOURNEY_PURPOSE, step, senderInboxId: sender\.id/);
  assert.match(fn, /send: args => sendEmail\(args\)/);
  assert.match(fn, /observationBySender\.get\(sender\.id\) !== true/);
  // No inbox is chosen in code: only the environment chooses.
  assert.doesNotMatch(read('integrations/reengagement-staffing-send.js'), /INBOXES[^\n]*=\s*'[a-z]/i);
});
