'use strict';
/**
 * linkedin-outreach.js: the rules of LinkedIn outreach. PURE: no I/O, no clock
 * of its own. ScaleLab only. Rows are linkedin_outreach rows; leads are
 * canonical ColdEmail leads.
 *
 *   emailStop         why email-side state ends LinkedIn outreach for a lead
 *                     (reply, opt-out, bounce, booking, hold, archive)
 *   pushVerdict       may this queued lead be pushed today, and if not, why
 *   planDailyPush     the day's push list: Arm A (side_by_side) first, then
 *                     Arm B (re_engage), highest score first, inside the quota
 *   eventPatch        what a HeyReach event changes on a lead's row
 *   agingPlan         requests not accepted after 14 days
 *   inmailPlan        who to recommend for an InMail (a flag; nothing is sent)
 *   summarize         the daily summary
 */

const crypto = require('node:crypto');
const { sendSuppressionReason, deriveAutomationState, hasManualHold, manualHoldReleased } = require('./pipeline-state');
const { deriveSequenceState, SEQUENCE_STATUS } = require('./stage-sequences');
const { nextFollowUp, nextSendWindowAt, vancouverDayStart } = require('./sequence-timing');
const { scaleLabOwner } = require('./scalelab-response-classification');
const { isArchivedLead } = require('./lead-archive');
const { leadHasReply } = require('./reply-analytics');
const { isCampaign4Marked } = require('./staffing-campaign');
const { isInsuranceMarked } = require('./insurance-campaign');
const { sendCalendarDay, vancouverDayKey } = require('./send-calendar');
const { ARMS, pushDayBlock, businessDaysBetween, addDays, armAllocation } = require('./linkedin-config');
const { noteFor, NO_NOTE } = require('./linkedin-notes');

const STATUSES = Object.freeze(['queued', 'pushed', 'request_sent', 'accepted', 'messaged', 'replied', 'inmail_recommended',
  'inmail_sent', 'inmail_replied', 'not_accepted', 'suppressed', 'withdrawn']);
// In HeyReach and still moving: an email-side stop must take these out of the campaign.
const ACTIVE_STATUSES = Object.freeze(['pushed', 'request_sent', 'accepted', 'messaged', 'inmail_recommended', 'inmail_sent']);
const SIDE_BY_SIDE_WINDOW_BUSINESS_DAYS = 2;
const NOT_ACCEPTED_AFTER_DAYS = 14;
const INMAIL_AFTER_DAYS = 7;
const INMAIL_TOP_SHARE = 0.25;
const DAY_MS = 86400000;

// ColdEmail stages that mean the lead moved to the Pipeline (a booking promotes
// it there). Not NON_COLD_STAGES as a whole: that list also holds Done, which
// is exactly where a finished sequence leaves a re-engage lead.
const BOOKED_STAGES = Object.freeze(['promoted', 'hot', 'call_booked', 'call_held', 'proposal_sent', 'closed_won', 'closed_lost', 'closed', 'won', 'lost']);
const lower = value => String(value || '').trim().toLowerCase();
const ms = value => { const at = Date.parse(value || ''); return Number.isFinite(at) ? at : null; };
// An out-of-office autoresponder is not the person replying, so it does not end
// LinkedIn outreach. leadHasReply already sets every OOO marker aside; the
// markers are also removed here so this rule holds on its own.
const withoutOutOfOffice = lead => ({ ...lead, notes: String(lead.notes || '').replace(/\[REPLY:\s*OOO[^\]]*\]/gi, '') });

/**
 * Why email-side state ends LinkedIn outreach for this lead, or ''. The same
 * answer decides who is never pushed and who is taken out of HeyReach.
 * `lead` null means the lead is no longer in canonical state.
 */
function emailStop(lead, { suppressedEmails = new Set(), now = Date.now() } = {}) {
  if (!lead) return 'lead_missing';
  if (!scaleLabOwner(lead)) return 'not_scalelab';
  const notes = String(lead.notes || '');
  const stage = lower(lead.stage);
  if (notes.includes('[REPLY: Unsubscribed]') || ['unsub', 'unsubscribed'].includes(stage)) return 'opted_out';
  if (lower(lead.email) && suppressedEmails.has(lower(lead.email))) return 'opted_out';
  if (notes.includes('[BOUNCED')) return 'bounced';
  if (notes.includes('[REPLY: Not Interested]') || leadHasReply(withoutOutOfOffice(lead)) || stage === 'replied') return 'email_reply';
  if (isArchivedLead(lead)) return 'archived';
  // Promoted to the Pipeline: a positive reply or a booked call put a person in charge.
  if (BOOKED_STAGES.includes(stage)) return 'booked';
  if (stage === 'review' || (hasManualHold(notes) && !manualHoldReleased(notes, now))) return 'human_hold';
  // Belt and braces: anything else the send gates would refuse as suppressed.
  if (sendSuppressionReason(lead, { suppressedEmails })) return 'opted_out';
  return '';
}

/** A campaign whose leads are never pushed to LinkedIn, or ''. */
function excludedCampaign(lead) {
  if (isCampaign4Marked(lead)) return 'hold_company_test';
  if (isInsuranceMarked(lead)) return 'insurance_campaign_1';
  return '';
}

/**
 * The business day (US Pacific) the lead's next follow-up email will go out, or null when
 * none is scheduled. Computed from what was really sent and the real send
 * schedule, never from a list's own date column:
 *
 *   due time     the shared cadence (sequence-timing.js) applied to the lead's
 *                actual sends: Email 2 = Email 1 + 3 days, Email 3 = the later of
 *                Email 1 + 7 days and Email 2 + 3 days
 *   send window  the first real window at or after that time (weekdays 07:00 to
 *                11:30 Pacific), so an email due after the last window of a day
 *                goes the next morning
 *   calendar     moved past blackout days (send-calendar.js)
 *
 * A lead still waiting for Email 1 has no date: Email 1 goes when its inbox has
 * room, which the queue does not fix in advance. It returns null here, and the
 * lead is pushed once Email 1 has gone and Email 2 is close.
 */
function nextEmailDay(lead, { activities = [], now = Date.now(), env = process.env } = {}) {
  if (lower(lead.emailStatus) !== 'emailed') return null;
  const next = nextFollowUp(lead, { activities });
  if (!next || next.alreadySent || next.blockedBy) return null;
  let at = nextSendWindowAt(Math.max(next.dueAt, now));
  for (let guard = 0; guard < 30 && Number.isFinite(at); guard += 1) {
    const day = vancouverDayKey(at);
    if (!sendCalendarDay(day, env).blackout) return { dayKey: day, step: next.nextStep, dueAt: next.dueAt, basis: next.basis };
    at = nextSendWindowAt(vancouverDayStart(addDays(day, 1)));
  }
  return null;
}

/** True for a lead that is queued for Email 1 and has not had it yet. */
const awaitingEmailOne = lead => lower(lead.emailStatus) === '' && ['queued', 'import'].includes(lower(lead.stage));

/**
 * May this queued row be pushed today? { ok: true, emailStep?, moveTo? } or
 * { ok: false, reason, final }. `final` means the lead should leave the queue
 * (status suppressed); otherwise it simply waits for another day. `moveTo` is
 * set for a side_by_side lead whose email sequence ended before it was pushed:
 * it is eligible in the re_engage pool from now on.
 */
function pushVerdict(row, lead, { suppressedEmails, activities = [], now = Date.now(), env = process.env, todayKey } = {}) {
  if (row.status !== 'queued') return { ok: false, reason: `status_${row.status}`, final: false };
  if (!ARMS.includes(row.arm)) return { ok: false, reason: 'unknown_arm', final: false };
  const stop = emailStop(lead, { suppressedEmails, now });
  if (stop) return { ok: false, reason: stop, final: true };
  const excluded = excludedCampaign(lead);
  if (excluded) return { ok: false, reason: excluded, final: true };
  const automation = deriveAutomationState(lead, now);
  if (automation.state === 'unknown') return { ok: false, reason: 'state_unknown', final: false, detail: automation.reason };
  const sequence = deriveSequenceState(activities);
  const emailStillWorking = ['active', 'scheduled'].includes(automation.state) || sequence.status === SEQUENCE_STATUS.ACTIVE;
  const today = todayKey || vancouverDayKey(now);
  if (row.arm === 'side_by_side') {
    // Lands beside an email: only when the next one is at most two business days away.
    const next = nextEmailDay(lead, { activities, now, env });
    if (next) {
      const away = businessDaysBetween(today, next.dayKey, env);
      if (away > SIDE_BY_SIDE_WINDOW_BUSINESS_DAYS) return { ok: false, reason: 'email_not_due_yet', final: false, detail: `Email ${next.step} on ${next.dayKey}` };
      return { ok: true, emailStep: next.step, emailDay: next.dayKey, emailDueAt: next.dueAt, emailBasis: next.basis, businessDaysAway: away };
    }
    if (awaitingEmailOne(lead)) return { ok: false, reason: 'email_1_not_sent_yet', final: false };
    // No email is coming. Once the sequence is over and the lead was never pushed, it joins
    // the re_engage pool (its row keeps the arm it came from). While email still owns it, it waits.
    if (emailStillWorking) return { ok: false, reason: 'no_email_due', final: false };
    return { ok: true, moveTo: 're_engage' };
  }
  // re_engage: a lead email is still working on waits until that sequence ends.
  if (['active', 'scheduled'].includes(automation.state)) return { ok: false, reason: 'active_sequence', final: false, detail: automation.reason };
  if (sequence.status === SEQUENCE_STATUS.ACTIVE) return { ok: false, reason: 'active_sequence', final: false, detail: 'stage sequence active' };
  return { ok: true };
}

// Highest score first. Scores tie often (a list may hold only a few distinct
// values), so the tie-break is part of the rule. Arm A: the lead whose email
// day is soonest, then the one whose email has been due longest. That is the
// order the sender itself works through follow-ups (oldest due first), so on a
// day with more follow-ups due than can be sent, the request goes to the leads
// who are emailed first. Then lead id, so the same state gives the same list.
// Arm B has no email day and falls through to lead id.
// HeyReach adds leads only to a running campaign: a paused, draft or finished one
// answers "OK, 0 added". 'unverified' is the dry-run placeholder while the
// integration is off (a real push refuses before it gets here).
const CAMPAIGN_RUNNING = 'IN_PROGRESS';
const campaignAcceptsLeads = campaign => Boolean(campaign) && [CAMPAIGN_RUNNING, 'unverified'].includes(String(campaign.status || ''));

const byScore = (a, b) => (Number(b.row.score) || 0) - (Number(a.row.score) || 0)
  || String((a.verdict && a.verdict.emailDay) || '').localeCompare(String((b.verdict && b.verdict.emailDay) || ''))
  || (Number(a.verdict && a.verdict.emailDueAt) || 0) - (Number(b.verdict && b.verdict.emailDueAt) || 0)
  || String(a.row.lead_id).localeCompare(String(b.row.lead_id));

/**
 * The day's plan. Nothing here pushes. rows: queued linkedin_outreach rows.
 * campaigns: { side_by_side, re_engage } -> { id, name, status } or null when
 * that arm has no usable HeyReach campaign. quota: linkedin-config pushQuota().
 * pushedToday: leads already pushed today, per arm.
 *
 * push      the leads to push, at most quota.allowed. Each arm has a reserved
 *           share of the day (quota.shares); an arm with fewer eligible leads
 *           than its share gives the unused slots to the other. Within an arm:
 *           highest score first. Each lead carries the note it gets.
 * move      side_by_side leads whose email sequence ended without a push: they
 *           are in the re_engage pool from now on (whether or not pushed today)
 * suppress  queued leads that may never be pushed (reply, opt-out, bounce,
 *           booking, an excluded campaign): they leave the queue
 * waiting   queued leads that are not pushed today, each with its reason
 */
function planDailyPush({ rows, leadsById, activitiesByLead = new Map(), suppressedEmails, quota, config, campaigns = {},
  noteConfig, pushedToday = {}, now = Date.now(), env = process.env }) {
  if (!(suppressedEmails instanceof Set)) throw new Error('the Suppression list is required to plan a push');
  const todayKey = quota.todayKey;
  const ready = { side_by_side: [], re_engage: [] };
  const suppress = [];
  const waiting = [];
  const move = [];
  for (const row of rows) {
    const lead = leadsById.get(String(row.lead_id)) || null;
    const verdict = pushVerdict(row, lead, { suppressedEmails, activities: activitiesByLead.get(String(row.lead_id)) || [], now, env, todayKey });
    if (verdict.ok) {
      const arm = verdict.moveTo || row.arm;
      if (verdict.moveTo) move.push({ leadId: String(row.lead_id), from: row.arm, to: verdict.moveTo });
      ready[arm].push({ row, lead, verdict, arm });
    } else if (verdict.final) suppress.push({ leadId: row.lead_id, reason: verdict.reason });
    else if (row.status === 'queued') waiting.push({ leadId: row.lead_id, arm: row.arm, reason: verdict.reason, detail: verdict.detail || '' });
  }
  // Who could be pushed today in each arm: a campaign to push to, and a note that renders.
  const candidates = { side_by_side: [], re_engage: [] };
  for (const arm of ARMS) {
    for (const item of ready[arm].sort(byScore)) {
      const { row, lead } = item;
      const campaign = campaigns[arm];
      if (!campaign) { waiting.push({ leadId: row.lead_id, arm, reason: 'campaign_not_configured', detail: '' }); continue; }
      if (!campaignAcceptsLeads(campaign)) { waiting.push({ leadId: row.lead_id, arm, reason: 'campaign_not_active', detail: String(campaign.status || '') }); continue; }
      const note = noteFor({ leadId: row.lead_id, arm, contactName: lead.contactName, company: lead.company }, { enabled: config.notesEnabled, config: noteConfig });
      if (note.problem) { waiting.push({ leadId: row.lead_id, arm, reason: note.problem, detail: note.variant || '' }); continue; }
      const [contactFirst = '', ...contactRest] = String(lead.contactName || '').trim().split(/\s+/);
      candidates[arm].push({ leadId: String(row.lead_id), arm, originalArm: row.original_arm || row.arm, moved: arm !== row.arm, score: Number(row.score) || 0,
        profileKey: row.profile_key, profileUrl: row.linkedin_url, campaignId: String(campaign.id), campaignName: campaign.name,
        firstName: contactFirst, lastName: contactRest.join(' '), company: String(lead.company || ''), email: lower(lead.email),
        noteVariant: note.variant, noteText: note.text, emailStep: item.verdict.emailStep || null, emailDay: item.verdict.emailDay || null });
    }
  }
  const eligible = { side_by_side: candidates.side_by_side.length, re_engage: candidates.re_engage.length };
  const allocation = armAllocation({ allowed: quota.allowed, shares: quota.shares || { side_by_side: quota.allowed, re_engage: 0 }, used: pushedToday, eligible });
  const push = [];
  for (const arm of ARMS) {
    push.push(...candidates[arm].slice(0, allocation.take[arm]));
    for (const item of candidates[arm].slice(allocation.take[arm])) {
      waiting.push({ leadId: item.leadId, arm, reason: quota.block ? 'not_a_push_day' : 'over_quota', detail: '' });
    }
  }
  const reasons = {};
  for (const item of waiting) reasons[item.reason] = (reasons[item.reason] || 0) + 1;
  const suppressReasons = {};
  for (const item of suppress) suppressReasons[item.reason] = (suppressReasons[item.reason] || 0) + 1;
  const count = arm => push.filter(item => item.arm === arm).length;
  return {
    push, move, suppress, waiting,
    summary: { queued: rows.length, toPush: push.length, byArm: { side_by_side: count('side_by_side'), re_engage: count('re_engage') },
      split: { shares: allocation.shares, eligible, usedToday: { side_by_side: pushedToday.side_by_side || 0, re_engage: pushedToday.re_engage || 0 } },
      movedToReEngage: move.length, movedPushedToday: push.filter(item => item.moved).length,
      waiting: waiting.length, waitingReasons: reasons, toSuppress: suppress.length, suppressReasons, notes: config.notesEnabled ? 'on' : 'off' },
    digest: crypto.createHash('sha256').update(JSON.stringify([todayKey, push.map(i => [i.leadId, i.arm, i.campaignId, i.noteVariant])])).digest('hex'),
  };
}

/** The HeyReach lead for one planned push: profile URL, name, company, email, and the note as a custom field. */
function heyreachLead(item, noteField) {
  const field = (name, value) => (value ? [{ name, value: String(value) }] : []);
  return {
    profileUrl: item.profileUrl,
    ...(item.firstName ? { firstName: item.firstName } : {}), ...(item.lastName ? { lastName: item.lastName } : {}),
    ...(item.company ? { companyName: item.company } : {}), ...(item.email ? { emailAddress: item.email } : {}),
    customUserFields: [...field('first_name', item.firstName), ...field('last_name', item.lastName), ...field('company', item.company),
      ...field('email', item.email), ...(item.noteVariant !== NO_NOTE ? field(noteField, item.noteText) : [])],
  };
}

/**
 * What one HeyReach event changes on a lead's row. { patch, effects } where
 * effects name the ledger counters to raise ({ sent, inmailUsed, inmailRefunded },
 * each a business-clock day or absent), or null when the event changes nothing.
 * A status never moves backwards: an event that arrives late fills its
 * timestamp and leaves a later status alone. A reply always shows as a reply.
 */
function eventPatch(row, { type, at, memberId = '' }) {
  const when = new Date(at).toISOString();
  const day = vancouverDayKey(Date.parse(when));
  const patch = {};
  const effects = {};
  const status = row.status;
  const to = (next, from) => { if (from.includes(status)) patch.status = next; };
  if (memberId && !row.heyreach_member_id) patch.heyreach_member_id = String(memberId);
  if (type === 'connection_request_sent') {
    if (!row.request_sent_at) { patch.request_sent_at = when; effects.sent = day; }
    to('request_sent', ['queued', 'pushed']);
  } else if (type === 'connection_request_accepted') {
    if (!row.accepted_at) patch.accepted_at = when;
    to('accepted', ['queued', 'pushed', 'request_sent', 'inmail_recommended', 'not_accepted', 'withdrawn']);
  } else if (type === 'message_sent') {
    if (!row.message_sent_at) patch.message_sent_at = when;
    to('messaged', ['queued', 'pushed', 'request_sent', 'accepted']);
  } else if (type === 'inmail_sent') {
    if (!row.inmail_sent_at) { patch.inmail_sent_at = when; effects.inmailUsed = day; }
    to('inmail_sent', ['queued', 'pushed', 'request_sent', 'inmail_recommended', 'not_accepted', 'withdrawn']);
  } else if (type === 'message_reply_received') {
    if (!row.replied_at) patch.replied_at = when;
    if (status !== 'inmail_replied') patch.status = 'replied';
  } else if (type === 'inmail_reply_received') {
    if (!row.replied_at) patch.replied_at = when;
    patch.status = 'inmail_replied';
    // LinkedIn returns the credit when an InMail is answered: counted once.
    if (row.inmail_sent_at && !row.inmail_refunded_at) { patch.inmail_refunded_at = when; effects.inmailRefunded = day; }
  } else return null;
  if (patch.status === status) delete patch.status;
  return Object.keys(patch).length ? { patch, effects } : null;
}

/** Requests still not accepted after 14 days: these become not_accepted. */
function agingPlan({ rows, now = Date.now() }) {
  return rows.filter(row => ['request_sent', 'inmail_recommended'].includes(row.status) && !row.accepted_at
    && ms(row.request_sent_at) !== null && now - ms(row.request_sent_at) >= NOT_ACCEPTED_AFTER_DAYS * DAY_MS)
    .map(row => ({ leadId: row.lead_id, status: row.status }));
}

/** The score a lead needs to be in the top quarter of every scored lead in LinkedIn outreach. */
function topQuarterScore(rows) {
  const scores = rows.map(row => Number(row.score)).filter(Number.isFinite).sort((a, b) => b - a);
  if (!scores.length) return Infinity;
  return scores[Math.max(0, Math.ceil(scores.length * INMAIL_TOP_SHARE) - 1)];
}

/**
 * Who to recommend for an InMail. A flag only: nothing is sent. A lead
 * qualifies when its request has gone unanswered for 7 days, its score is in
 * the top quarter, email shows no reply or other stop, and it is not
 * suppressed. Ranked by score; the leads already recommended and the new ones
 * together never exceed the InMail credits left this month.
 */
function inmailPlan({ rows, population = rows, leadsById, suppressedEmails = new Set(), creditsRemaining, now = Date.now() }) {
  // The top quarter is measured over every lead in LinkedIn outreach (`population`),
  // not only the ones still eligible, so the bar does not move as leads drop out.
  const threshold = topQuarterScore(population);
  const pending = rows.filter(row => row.status === 'inmail_recommended').length;
  const room = Math.max(0, creditsRemaining - pending);
  const eligible = rows.filter(row => row.status === 'request_sent' && !row.accepted_at
    && ms(row.request_sent_at) !== null && now - ms(row.request_sent_at) >= INMAIL_AFTER_DAYS * DAY_MS
    && now - ms(row.request_sent_at) < NOT_ACCEPTED_AFTER_DAYS * DAY_MS
    && Number(row.score) >= threshold
    && !emailStop(leadsById.get(String(row.lead_id)) || null, { suppressedEmails, now }))
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0) || ms(a.request_sent_at) - ms(b.request_sent_at)
      || String(a.lead_id).localeCompare(String(b.lead_id)));
  return { threshold, pending, room, recommend: eligible.slice(0, room).map(row => ({ leadId: row.lead_id, score: Number(row.score) || 0 })),
    overCredits: Math.max(0, eligible.length - room) };
}

// Tries before a HeyReach stop is given up and handed to the owner.
const MAX_STOP_ATTEMPTS = 5;
const STOP_REASON_LABEL = Object.freeze({ email_reply: 'replied by email', opted_out: 'opted out', bounced: 'email bounced', booked: 'booked',
  human_hold: 'on hold', archived: 'archived', lead_missing: 'no longer a lead', not_scalelab: 'not a ScaleLab lead' });

/** Pushed to HeyReach, suppressed here, and HeyReach never confirmed the stop. */
const stopOwed = row => row.status === 'suppressed' && Boolean(row.pushed_at) && !row.heyreach_stopped_at;
/** The API could not stop the lead: the owner has to do it in HeyReach. */
const needsManualStop = row => stopOwed(row) && (row.heyreach_stop_attempts || 0) >= MAX_STOP_ATTEMPTS;

/**
 * The owner SMS for a lead HeyReach could not stop: the person's name and
 * company, why, and what to do. Never an address, a URL of theirs or their words.
 */
function manualStopText({ name, company, reason, link }) {
  const clean = value => String(value || '').replace(/\S+@\S+/g, '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const who = clean(name) || 'A lead';
  const at = clean(company);
  return `Stop ${who}${at ? ` at ${at}` : ''} in HeyReach by hand (${STOP_REASON_LABEL[reason] || 'email-side stop'}). HeyReach could not remove them. Open: ${link}`;
}

const rate = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
/** The arm a row is reported under: its arm, or "<arm>_from_<original arm>" when it changed pools. */
const armGroup = row => (row.original_arm && row.original_arm !== row.arm ? `${row.arm}_from_${row.original_arm}` : row.arm);

function groupStats(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, { key, pushed: 0, sent: 0, accepted: 0, replied: 0, inmailSent: 0, inmailReplied: 0 });
    const group = groups.get(key);
    if (row.pushed_at) group.pushed += 1;
    if (row.request_sent_at) group.sent += 1;
    if (row.accepted_at) group.accepted += 1;
    if (row.replied_at) group.replied += 1;
    if (row.inmail_sent_at) group.inmailSent += 1;
    if (row.status === 'inmail_replied') group.inmailReplied += 1;
  }
  return [...groups.values()].map(group => ({ ...group, acceptanceRate: rate(group.accepted, group.sent), replyRate: rate(group.replied, group.sent) }))
    .sort((a, b) => String(a.key).localeCompare(String(b.key)));
}

/**
 * The daily LinkedIn summary. ledger: linkedin_ledger rows. quota and credits:
 * linkedin-config pushQuota() / inmailCredits(). leadsById supplies the
 * candidates' names and email history. Counts only; the candidate list is the
 * one place a person is named.
 */
function summarize({ rows, ledger = [], quota, credits, leadsById = new Map(), todayKey }) {
  const sentOn = new Map(ledger.map(row => [String(row.day).slice(0, 10), Number(row.requests_sent) || 0]));
  let sentLast7 = 0;
  for (let i = 0; i < 7; i += 1) sentLast7 += sentOn.get(addDays(todayKey, -i)) || 0;
  const count = predicate => rows.filter(predicate).length;
  const sent = count(row => row.request_sent_at);
  const accepted = count(row => row.accepted_at);
  const onDay = (value, day) => value && vancouverDayKey(Date.parse(value)) === day;
  const candidates = rows.filter(row => row.status === 'inmail_recommended')
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0) || String(a.lead_id).localeCompare(String(b.lead_id)))
    .slice(0, credits.remaining)
    .map(row => {
      const lead = leadsById.get(String(row.lead_id)) || {};
      const step = Number.parseInt(lead.emailStep || '0', 10) || 0;
      return { leadId: row.lead_id, name: String(lead.contactName || ''), company: String(lead.company || ''), title: row.title || '',
        linkedinUrl: row.linkedin_url, score: Number(row.score) || 0, arm: row.arm,
        emails: step ? `${step} email${step === 1 ? '' : 's'} sent${lead.campaign ? ` (${lead.campaign})` : ''}${lead.lastEmailedAt ? `, last ${String(lead.lastEmailedAt).slice(0, 10)}` : ''}` : 'no email sent',
        requestSentAt: row.request_sent_at };
    });
  const byStatus = {};
  for (const row of rows) byStatus[row.status] = (byStatus[row.status] || 0) + 1;
  return {
    date: todayKey,
    requests: { pushedToday: quota.pushedToday, dailyCap: quota.dailyCap, pushedLast7: quota.pushedLast7, weeklyCap: quota.weeklyCap,
      sentToday: sentOn.get(todayKey) || 0, sentLast7, remainingToday: quota.allowed, week1: quota.week1, block: quota.block,
      shares: quota.shares || null },
    acceptance: { sent, accepted, rate: rate(accepted, sent) },
    replies: { total: count(row => row.replied_at), today: count(row => onDay(row.replied_at, todayKey)),
      message: count(row => row.status === 'replied'), inmail: count(row => row.status === 'inmail_replied') },
    inmail: { ...credits, recommended: count(row => row.status === 'inmail_recommended'), candidates },
    byStatus,
    // A lead that joined the re_engage pool from side_by_side is reported as its own group, so neither arm's numbers are mixed.
    byArm: groupStats(rows, armGroup),
    byNoteVariant: groupStats(rows.filter(row => row.pushed_at), row => row.note_variant || NO_NOTE),
    queue: { queued: byStatus.queued || 0, suppressed: byStatus.suppressed || 0, stopsOwed: count(stopOwed), manualStops: count(needsManualStop) },
    // Leads to stop in HeyReach by hand: the API could not. Named, like the InMail candidates.
    manualStops: rows.filter(needsManualStop).map(row => {
      const lead = leadsById.get(String(row.lead_id)) || {};
      return { leadId: row.lead_id, name: String(lead.contactName || ''), company: String(lead.company || ''), linkedinUrl: row.linkedin_url,
        reason: row.suppressed_reason || '', campaignId: row.heyreach_campaign_id || '', alertedAt: row.manual_stop_alert_at || null };
    }),
  };
}

module.exports = {
  STATUSES, ACTIVE_STATUSES, SIDE_BY_SIDE_WINDOW_BUSINESS_DAYS, NOT_ACCEPTED_AFTER_DAYS, INMAIL_AFTER_DAYS, INMAIL_TOP_SHARE,
  MAX_STOP_ATTEMPTS, STOP_REASON_LABEL, stopOwed, needsManualStop, manualStopText, CAMPAIGN_RUNNING, campaignAcceptsLeads,
  armGroup,
  emailStop, excludedCampaign, nextEmailDay, pushVerdict, planDailyPush, heyreachLead, eventPatch, agingPlan,
  topQuarterScore, inmailPlan, summarize,
};
