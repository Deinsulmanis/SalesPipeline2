'use strict';

/**
 * Re-engagement Staffing Campaign send path: the journey `reengagement_staffing_v1`
 * (owner request 2026-12-11, "#2": render, cadence, daily share, own reservation
 * namespace; inboxes NOT chosen).
 *
 * A moved lead is a V1 row that V1 finished with (Done, or Contacted when V1
 * stopped before Email 3). Its row is never re-queued and its V1 sequence is
 * never resumed: the V1 cold selectors, the stage journeys and every other
 * purpose stay held by reengagementStaffingHold (lead-archive.js). This journey
 * is the ONLY way one of its leads can be mailed, and only through the final
 * gate's own purpose `reengagement_staffing`.
 *
 * Three emails, the owner's locked copy (reengagement-staffing-copy.js):
 *   Email 1  on or after the start date, a NEW Gmail thread, subject from the copy;
 *   Email 2  3 business days after Email 1, in Email 1's thread, same inbox, "Re: <subject>";
 *   Email 3  4 business days after Email 2, in Email 1's thread, same inbox, "Re: <subject>".
 * The ScaleLab compliance footer (no website line) ends every email.
 *
 * State lives only in activity events (the stage-sequence vocabulary, tagged
 * with this journey's id): ENROLLED and SEND_RESERVED before Email 1, STEP_SENT
 * after each delivery, SEND_FAILED only for a definite pre-delivery refusal,
 * STOPPED when a reply, hold or stage change ends it. The row's stage, email
 * status and step, last send and sender stay exactly as V1 left them.
 * Reservation namespace: step event `seq:<lead>:reengagement_staffing_v1:<n>`
 * (also the send-lock action id), delivery reservation `<step event>:attempt:<k>`.
 *
 * NOTHING SENDS until every one of these is set (all default off):
 *   REENGAGEMENT_STAFFING_LIVE          "true" arms the journey;
 *   REENGAGEMENT_STAFFING_INBOXES       comma-separated sender ids (empty: none chosen);
 *   REENGAGEMENT_STAFFING_DAILY_SENDS   whole number, default 0 (its own bucket);
 *   REENGAGEMENT_STAFFING_START_DATE    YYYY-MM-DD business day, default 2027-01-05;
 * and each lead is SEND_READY (the owner's approval, reengagement-staffing-approval.js)
 * with a GetLeads verification record that is not invalid or excluded, made at
 * most 14 days before its Email 1. Invalid configuration fails closed.
 *
 * Daily share: its own bucket, like Insurance Campaign 1. Campaign 3 and
 * Campaign 4 keep their protected 170, and Insurance Campaign 1's allowance
 * comes before it:
 *   allowance = min(share, max(0, scalelabDailyCap - 170 - insuranceAllowance))
 * The Campaign 3 / Campaign 4 split is computed over the cap minus both. Every
 * step counts; follow-ups (Emails 2 and 3) are attempted before any Email 1.
 *
 * Send calendar (send-calendar.js): nothing on a blackout day; no Email 1 during
 * the Email 1 freeze (the stage passes do not read the calendar, so this does).
 *
 * Pure except for the env read in reengagementStaffingSendConfig.
 */

const { BUSINESS_TIMEZONE } = require('./business-clock');
const { sendCalendarDay } = require('./send-calendar');
const { SUCCESSFUL_SEND_EVENTS } = require('./gmail-sender-routing');
const { sendSuppressionReason } = require('./pipeline-state');
const { readEmailVerification, emailVerificationRank } = require('./email-verification-outcomes');
const { REVIEW_STATUS, readReengagementStaffingProfile } = require('./reengagement-staffing-profile');
const { STEPS, CADENCE_BUSINESS_DAYS, renderReengagementStaffingCopy } = require('./reengagement-staffing-copy');

const RS_SEQUENCE_ID = 'reengagement_staffing_v1';
const RS_JOURNEY_PURPOSE = 'reengagement_staffing';
const RS_ACTION_TYPE = 'gmail_reengagement_step';
const RS_BUCKET = 'rs';
const RS_ENV = Object.freeze({
  LIVE: 'REENGAGEMENT_STAFFING_LIVE',
  INBOXES: 'REENGAGEMENT_STAFFING_INBOXES',
  DAILY_SENDS: 'REENGAGEMENT_STAFFING_DAILY_SENDS',
  START_DATE: 'REENGAGEMENT_STAFFING_START_DATE',
});
const DEFAULT_START_DATE = '2027-01-05';
const VERIFICATION_MAX_AGE_DAYS = 14;
const MAX_DAILY_SENDS = 500;
const C3_C4_PROTECTED_DAILY_SENDS = 170;
// The rows a move leaves; any other stage means a person or a reply took the lead.
const JOURNEY_STAGES = Object.freeze(['Contacted', 'Done']);
const EVENTS = Object.freeze({
  ENROLLED: 'sequence_enrolled', SEND_RESERVED: 'sequence_send_reserved', SEND_FAILED: 'sequence_send_failed',
  STEP_SENT: 'sequence_step_sent', STOPPED: 'sequence_stopped',
});
// Anything the prospect or a person did. A moved lead had none of these (the move
// refused every lead with a reply), so ANY of them, whenever recorded, ends the journey.
const STOP_EVENTS = Object.freeze([
  'positive_reply', 'meeting_requested', 'late_reply', 'question_reply', 'negative_reply', 'unsubscribe_reply',
  'wrong_person_reply', 'needs_human_reply', 'out_of_office_reply', 'gmail_reply_evaluated', 'reply_decision_recorded',
  'human_response_sent', 'conversation_note', 'call_booked', 'meeting_rescheduled', 'closed_lost', 'sales_outcome_recorded',
  'pipeline_promoted', 'email_bounced',
]);

const text = value => String(value == null ? '' : value).trim();
const norm = value => text(value).toLowerCase();
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const validDayKey = value => DAY_KEY.test(value) && new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) === value;
const metadataOf = row => {
  if (row?.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return JSON.parse(row?.metadata || '{}'); } catch (_) { return {}; }
};
const bareLeadId = value => text(value).replace(/^CE-/, '');

// ── configuration ────────────────────────────────────────────────────────────
function reengagementStaffingSendConfig(env = process.env) {
  const problems = [];
  const live = text(env[RS_ENV.LIVE]) === 'true';
  const inboxes = [...new Set(text(env[RS_ENV.INBOXES]).split(',').map(text).filter(Boolean))];
  let dailySends = 0;
  const rawDaily = text(env[RS_ENV.DAILY_SENDS]);
  if (rawDaily) {
    if (/^\d+$/.test(rawDaily) && Number(rawDaily) <= MAX_DAILY_SENDS) dailySends = Number(rawDaily);
    else problems.push(`${RS_ENV.DAILY_SENDS} must be a whole number up to ${MAX_DAILY_SENDS}`);
  }
  let startDate = DEFAULT_START_DATE;
  const rawStart = text(env[RS_ENV.START_DATE]);
  if (rawStart) {
    if (validDayKey(rawStart)) startDate = rawStart;
    else { startDate = ''; problems.push(`${RS_ENV.START_DATE} must be a date (YYYY-MM-DD)`); }
  }
  const armed = live && inboxes.length > 0 && dailySends > 0 && Boolean(startDate) && !problems.length;
  let reason = '';
  if (problems.length) reason = problems.join('; ');
  else if (!live) reason = `${RS_ENV.LIVE} is not "true"`;
  else if (!inboxes.length) reason = `no inbox is chosen (${RS_ENV.INBOXES} is empty)`;
  else if (!dailySends) reason = `${RS_ENV.DAILY_SENDS} is 0`;
  return Object.freeze({ live, inboxes: Object.freeze(inboxes), dailySends, startDate, problems: Object.freeze(problems), armed, reason });
}

// ── business days (day keys in the business clock) ───────────────────────────
function businessDayKey(at, timeZone = BUSINESS_TIMEZONE) {
  const date = at instanceof Date ? at : new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleDateString('en-CA', { timeZone });
}
function addBusinessDayKeys(dayKey, days) {
  if (!validDayKey(dayKey)) return '';
  let cursor = Date.parse(`${dayKey}T12:00:00Z`);
  let remaining = Math.max(0, Number(days) || 0);
  while (remaining > 0) {
    cursor += 86400000;
    const weekday = new Date(cursor).getUTCDay();
    if (weekday !== 0 && weekday !== 6) remaining -= 1;
  }
  return new Date(cursor).toISOString().slice(0, 10);
}
function daysBetweenKeys(from, to) {
  if (!validDayKey(from) || !validDayKey(to)) return NaN;
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
}

// ── readiness ────────────────────────────────────────────────────────────────
/**
 * Why this journey may not send `step` to a lead today, or null. The lead's
 * campaign identity and sealed profile are checked by the caller
 * (reengagementStaffingSendBlock); this adds the journey's own rules.
 */
function reengagementJourneyLeadBlock(lead = {}, { config, step, dayKey } = {}) {
  if (!config || !config.armed) return `Re-engagement Staffing journey is not armed: ${config?.reason || 'no configuration'}`;
  const read = readReengagementStaffingProfile(lead);
  if (!read.ok) return `Re-engagement Staffing profile is unreadable: ${read.reason}`;
  if (read.profile.review_status !== REVIEW_STATUS.SEND) return 'Re-engagement Staffing lead is awaiting the owner\'s SEND_READY approval';
  const verification = readEmailVerification(lead);
  if (!verification) return 'Re-engagement Staffing lead has no email verification record';
  if (verification.provider !== 'getleads') return `verification provider ${verification.provider} is not accepted`;
  if (verification.result === 'invalid' || verification.excluded) return `email verification excluded this address (${verification.result})`;
  const n = Number(step);
  if (!STEPS.includes(n)) return `Re-engagement Staffing has no Email ${step}`;
  if (n === 1) {
    if (!validDayKey(dayKey || '')) return 'the business day is unknown';
    if (dayKey < config.startDate) return `Email 1 starts on ${config.startDate}`;
    const age = daysBetweenKeys(verification.verifiedOn, dayKey);
    if (!Number.isFinite(age) || age < 0) return 'email verification date is not in the past';
    if (age > VERIFICATION_MAX_AGE_DAYS) {
      return `email verification of ${verification.verifiedOn} is ${age} days old; Email 1 needs one at most ${VERIFICATION_MAX_AGE_DAYS} days old`;
    }
  }
  return null;
}

// ── render ───────────────────────────────────────────────────────────────────
/**
 * The email for one step: { subject, body, core }. Email 1 takes the copy's
 * subject; Emails 2 and 3 reply in Email 1's thread as "Re: <Email 1 subject>".
 * Throws when the profile cannot render it (the caller holds the lead).
 */
function renderReengagementStep(lead = {}, step, { appendFooter, threadSubject = '' } = {}) {
  const read = readReengagementStaffingProfile(lead);
  if (!read.ok) throw new Error(`Re-engagement Staffing profile is unreadable: ${read.reason}`);
  const rendered = renderReengagementStaffingCopy({ copyVersion: read.copyVersion, step, vars: read.vars, appendFooter });
  if (Number(step) === 1) return rendered;
  const base = text(threadSubject).replace(/^re:\s*/i, '');
  if (!base) throw new Error(`Re-engagement Staffing Email ${step} needs Email 1's subject`);
  return { ...rendered, subject: `Re: ${base}` };
}

// ── ids ──────────────────────────────────────────────────────────────────────
const journeyLeadId = lead => `CE-${bareLeadId(lead.id)}`;
const stepEventId = (lead, step) => `seq:${journeyLeadId(lead)}:${RS_SEQUENCE_ID}:${Number(step)}`;
const enrollmentEventId = lead => `seq-enroll:${journeyLeadId(lead)}:${RS_SEQUENCE_ID}`;
const stopEventId = (lead, reason) => `seq-stop:${journeyLeadId(lead)}:${RS_SEQUENCE_ID}:${text(reason).replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 60)}`;

function activityBelongs(row, lead) {
  const id = bareLeadId(lead.id);
  return Boolean(id) && (bareLeadId(row.sourceLeadId) === id || bareLeadId(row.leadId) === id);
}

// ── journey state ────────────────────────────────────────────────────────────
/** This journey's state for one lead from its own activity rows. Pure. */
function reengagementJourneyState(lead = {}, activities = []) {
  const mine = activities.filter(row => activityBelongs(row, lead));
  const own = mine.filter(row => Object.values(EVENTS).includes(text(row.eventType)) && metadataOf(row).sequenceId === RS_SEQUENCE_ID);
  const sends = new Map();
  for (const row of own.filter(item => item.eventType === EVENTS.STEP_SENT)) {
    const data = metadataOf(row);
    const step = Number(data.step);
    if (!STEPS.includes(step) || sends.has(step)) continue;
    sends.set(step, {
      at: text(row.occurredAt), subject: text(row.subject), senderInboxId: text(data.senderInboxId),
      gmailThreadId: text(data.gmailThreadId), providerMessageId: text(data.providerMessageId), rfcMessageId: text(data.rfcMessageId),
    });
  }
  let step = 0;
  while (sends.has(step + 1)) step += 1;
  const failed = new Set(own.filter(row => row.eventType === EVENTS.SEND_FAILED).map(row => text(metadataOf(row).reservationEventId)).filter(Boolean));
  const reservationsFor = stepId => own.filter(row => row.eventType === EVENTS.SEND_RESERVED && text(metadataOf(row).stepEventId) === stepId);
  const unresolvedFor = stepId => reservationsFor(stepId).find(row => !failed.has(text(row.eventId))) || null;
  const stop = own.find(row => row.eventType === EVENTS.STOPPED) || null;
  const enrolled = own.filter(row => row.eventType === EVENTS.ENROLLED).map(row => text(row.occurredAt)).sort()[0] || '';
  const stopEvent = mine.filter(row => STOP_EVENTS.includes(text(row.eventType))).sort((a, b) => text(a.occurredAt).localeCompare(text(b.occurredAt)))[0] || null;
  return {
    step, sends, enrolledAt: enrolled, complete: step >= STEPS.length, gapped: sends.size !== step,
    stopped: stop ? text(metadataOf(stop).reason) || 'stopped' : '',
    stopEvent: stopEvent ? text(stopEvent.eventType) : '',
    reservationsFor, unresolvedFor,
  };
}

/** Has this journey delivered any email to the lead? Reporting uses it to tell its sends from the earlier campaign's. Pure. */
function reengagementJourneyStarted(lead = {}, activities = []) {
  return reengagementJourneyState(lead, activities).sends.size > 0;
}

/** Why the journey ends for this lead (a reply, a person, a hold, a stage change), or null. Pure. */
function reengagementStopReason(lead = {}, state, { suppressedEmails = new Set() } = {}) {
  const suppressed = sendSuppressionReason(lead, { suppressedEmails });
  if (suppressed) return `suppressed (${suppressed})`;
  if (norm(lead.emailStatus) === 'replied') return 'the prospect replied';
  if (!JOURNEY_STAGES.includes(text(lead.stage))) return `stage ${text(lead.stage) || '(blank)'} is not a re-engagement stage`;
  if (state?.stopEvent) return `recorded ${state.stopEvent}`;
  return null;
}

// ── one step's plan ──────────────────────────────────────────────────────────
/**
 * What this journey would do for one lead today: { action: 'send', step, ... },
 * { action: 'stop', reason }, or { action: 'wait' | 'hold' | 'done', reason }.
 * Pure: no sends, no writes.
 */
function planReengagementStep(lead = {}, { activities = [], suppressedEmails = new Set(), config, dayKey } = {}) {
  const state = reengagementJourneyState(lead, activities);
  if (state.stopped) return { action: 'done', reason: `journey stopped: ${state.stopped}`, state };
  if (state.complete) return { action: 'done', reason: 'all three emails sent', state };
  if (state.gapped) return { action: 'hold', reason: 'journey record has a missing step; a person must review it', state };
  const stop = reengagementStopReason(lead, state, { suppressedEmails });
  if (stop) return state.step > 0 || state.enrolledAt ? { action: 'stop', reason: stop, state } : { action: 'hold', reason: stop, state };
  const step = state.step + 1;
  const calendar = sendCalendarDay(dayKey);
  if (calendar.blackout) return { action: 'wait', reason: `blackout day (${calendar.blackout})`, state };
  if (step === 1 && calendar.email1Freeze) return { action: 'wait', reason: `Email 1 freeze (${calendar.email1Freeze})`, state };
  const block = reengagementJourneyLeadBlock(lead, { config, step, dayKey });
  if (block) return { action: 'hold', reason: block, state };
  const eventId = stepEventId(lead, step);
  if (state.unresolvedFor(eventId)) {
    return { action: 'hold', reason: 'a delivery reservation for this step exists and is not resolved; never resend on uncertainty', state };
  }
  if (step === 1) {
    return { action: 'send', step, eventId, freshThread: true, senderInboxId: '', thread: null, dueDayKey: config.startDate, state };
  }
  const previous = state.sends.get(step - 1);
  const first = state.sends.get(1);
  const due = addBusinessDayKeys(businessDayKey(previous.at), CADENCE_BUSINESS_DAYS[step]);
  if (!due) return { action: 'hold', reason: `Email ${step - 1}'s send time is unreadable`, state };
  if (dayKey < due) return { action: 'wait', reason: `Email ${step} is due on ${due}`, dueDayKey: due, state };
  if (!first.providerMessageId) return { action: 'hold', reason: 'Email 1 provider delivery is not proven', state };
  if (!first.gmailThreadId) return { action: 'hold', reason: 'Email 1 did not record its Gmail thread', state };
  if (!first.senderInboxId) return { action: 'hold', reason: 'Email 1 did not record its inbox', state };
  if (!first.subject) return { action: 'hold', reason: 'Email 1 did not record its subject', state };
  if ([...state.sends.values()].some(send => send.senderInboxId !== first.senderInboxId)) {
    return { action: 'hold', reason: 'the journey was sent from more than one inbox', state };
  }
  return {
    action: 'send', step, eventId, freshThread: false, senderInboxId: first.senderInboxId, dueDayKey: due,
    thread: { threadId: first.gmailThreadId, subject: first.subject }, state,
  };
}

/**
 * Order the send candidates: follow-ups first (oldest Email 1 first), then
 * Email 1s in the owner's verification send order (valid, valid catch-all,
 * send last), then by lead id. Deterministic.
 */
function orderReengagementCandidates(planned = []) {
  const rank = item => (item.plan.step > 1 ? -1 : (emailVerificationRank(item.lead) ?? 9));
  return planned.slice().sort((a, b) => rank(a) - rank(b)
    || text(a.plan.state?.sends?.get(1)?.at).localeCompare(text(b.plan.state?.sends?.get(1)?.at))
    || text(a.lead.id).localeCompare(text(b.lead.id)));
}

/**
 * The inbox for an Email 1: the chosen inbox (REENGAGEMENT_STAFFING_INBOXES)
 * that is eligible, observed and has room, with the fewest sends today. Steps
 * 2 and 3 never choose: they use Email 1's inbox. Pure.
 */
function chooseStep1Inbox({ config, senders = [], available = () => ({ ok: false }), sentToday = () => 0 } = {}) {
  const candidates = [];
  const refused = [];
  for (const id of config?.inboxes || []) {
    const sender = senders.find(item => item.id === id);
    if (!sender) { refused.push({ id, reason: 'not a configured Gmail sender' }); continue; }
    if (sender.sendEligible !== true) { refused.push({ id, reason: 'not delivery eligible' }); continue; }
    const verdict = available(sender);
    if (!verdict.ok) { refused.push({ id, reason: verdict.reason || 'unavailable' }); continue; }
    candidates.push(sender);
  }
  candidates.sort((a, b) => (sentToday(a.id) - sentToday(b.id)) || (config.inboxes.indexOf(a.id) - config.inboxes.indexOf(b.id)));
  return { sender: candidates[0] || null, refused };
}

// ── daily share ──────────────────────────────────────────────────────────────
/** Today's allowance: its own share, above Campaign 3 and Campaign 4's 170 and Insurance Campaign 1's allowance. */
function reengagementShare(config, scalelabDailyCap, insuranceAllowance = 0) {
  const cap = Math.max(0, Math.floor(Number(scalelabDailyCap) || 0));
  const headroom = Math.max(0, cap - C3_C4_PROTECTED_DAILY_SENDS - Math.max(0, Number(insuranceAllowance) || 0));
  const share = config?.armed ? config.dailySends : 0;
  const allowance = Math.min(share, headroom);
  return Object.freeze({ cap, share, headroom, allowance,
    reason: !config?.armed ? `not armed: ${config?.reason || 'no configuration'}`
      : allowance < share ? `share ${share} is limited to ${allowance}: Campaign 3 and Campaign 4 keep ${C3_C4_PROTECTED_DAILY_SENDS} and Insurance Campaign 1 ${Math.max(0, Number(insuranceAllowance) || 0)} of ScaleLab's ${cap}` : '' });
}

/** Successful sends of this journey today (business day), every step. */
function reengagementSendsToday(activities = [], dayKey) {
  const seen = new Set();
  let count = 0;
  for (const row of activities) {
    if (!SUCCESSFUL_SEND_EVENTS.includes(text(row.eventType)) || metadataOf(row).sequenceId !== RS_SEQUENCE_ID) continue;
    if (dayKey && businessDayKey(row.occurredAt) !== dayKey) continue;
    const key = text(row.eventId) || `${row.leadId}:${row.eventType}:${row.occurredAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    count += 1;
  }
  return count;
}

/** The C3/C4 split cap once Insurance Campaign 1 and this journey have their allowances. */
function capAfterReengagement(splitCap, share) {
  return Math.max(0, Math.floor(Number(splitCap) || 0) - Math.max(0, Number(share?.allowance) || 0));
}

module.exports = {
  RS_SEQUENCE_ID, RS_JOURNEY_PURPOSE, RS_ACTION_TYPE, RS_BUCKET, RS_ENV, DEFAULT_START_DATE, VERIFICATION_MAX_AGE_DAYS,
  MAX_DAILY_SENDS, C3_C4_PROTECTED_DAILY_SENDS, JOURNEY_STAGES, EVENTS, STOP_EVENTS,
  reengagementStaffingSendConfig, businessDayKey, addBusinessDayKeys, daysBetweenKeys,
  reengagementJourneyLeadBlock, renderReengagementStep,
  journeyLeadId, stepEventId, enrollmentEventId, stopEventId, activityBelongs,
  reengagementJourneyState, reengagementJourneyStarted, reengagementStopReason, planReengagementStep, orderReengagementCandidates, chooseStep1Inbox,
  reengagementShare, reengagementSendsToday, capAfterReengagement,
};
