'use strict';

/**
 * Daily split of ScaleLab's send cap between Campaign 3 and Campaign 4
 * "HOLD Company Test" (owner decisions 2026-11-27, priority rule 2026-11-29).
 *
 * The cap itself (ScaleLab's daily allocation, 170 today) and every sender,
 * window and per-run limit are unchanged. This module only orders and divides it:
 *
 *   - Follow-ups first, across all ScaleLab campaigns: every follow-up due today
 *     (Campaign 3, Campaign 4 and any earlier ScaleLab campaign still in
 *     sequence) is sent before any new Email 1. Follow-ups use the shared cap
 *     and are never held back for an Email 1.
 *   - Email 1 budget: what the cap leaves after today's follow-ups (sent + still
 *     due) is split between the campaigns' new Email 1s in the configured ratio:
 *     Campaign 4 = CAMPAIGN_4_DAILY_SENDS (default 70) of the cap, Campaign 3 =
 *     the rest (100). With no follow-ups due that is exactly 100 / 70; with 85
 *     follow-ups it is 50 / 35. "Campaign 3" is every ScaleLab lead that is not
 *     Campaign 4. Managed clients are outside the split.
 *   - Follow-ups still due count per inbox (2026-12-07): each inbox's due
 *     follow-ups hold at most the room that inbox has left today, since they
 *     can go from no other inbox. An Email 1 must also leave its own inbox room
 *     for that inbox's due follow-ups.
 *   - Rollover: a campaign's Email 1 demand today is its Email 1s sent so far +
 *     its eligible queued Email 1s. Email 1 share it cannot use goes to the
 *     other campaign, both ways (so once Campaign 3 has no Email 1s left,
 *     Campaign 4 gets the whole Email 1 budget, and vice versa).
 *   - Every count is in successful sends per Vancouver day, re-planned from the
 *     ledger at the start of each run.
 *
 * CAMPAIGN_4_DAILY_SENDS must be a whole number from 0 to the cap. An invalid
 * value pauses Campaign 4 entirely (no Email 1 share, no rollover, no
 * follow-ups) and Campaign 3 keeps the whole cap (fail closed). Each attempt
 * takes a slot synchronously before any Gmail probe or reservation, so
 * parallel sender lanes cannot overshoot. With no throttle initialised a
 * Campaign 3 or Campaign 4 attempt is refused (fail closed).
 */

const { BUSINESS_TIMEZONE } = require('./business-clock');
const { SUCCESSFUL_SEND_EVENTS } = require('./gmail-sender-routing');

const DEFAULT_CAMPAIGN_4_DAILY_SENDS = 70;
const C4_CAMPAIGN_ID = 'hold_company_test_campaign_4';
const C4_CAMPAIGN_NAME = 'HOLD Company Test';
const BUCKETS = Object.freeze(['c3', 'c4']);
const parseMetadata = value => { try { return typeof value === 'string' ? JSON.parse(value || '{}') : (value || {}); } catch (_) { return {}; } };
const bareLeadId = value => String(value || '').trim().replace(/^CE-/, '');
const nonNegative = value => Math.max(0, Number(value) || 0);

/** The configured split of `scalelabDailyCap`. Never exceeds the cap. */
function campaignSplitFromEnv(env = process.env, scalelabDailyCap) {
  const cap = Math.floor(nonNegative(scalelabDailyCap));
  const raw = env.CAMPAIGN_4_DAILY_SENDS;
  if (raw === undefined || String(raw).trim() === '') {
    const c4 = Math.min(DEFAULT_CAMPAIGN_4_DAILY_SENDS, cap);
    return { cap, c3: cap - c4, c4, source: 'default' };
  }
  const text = String(raw).trim();
  const value = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(value) || value > cap) {
    return { cap, c3: cap, c4: 0, source: 'invalid', paused: true,
      reason: `CAMPAIGN_4_DAILY_SENDS must be a whole number from 0 to ${cap}; Campaign 4 is paused` };
  }
  return { cap, c3: cap - value, c4: value, source: 'env' };
}

/**
 * Successful ScaleLab sends today (Vancouver day) per bucket, every step, plus
 * the Email 1s among them (`email1`). `bucketOfLeadId(bareId)` returns 'c3',
 * 'c4', null (not ScaleLab) or 'unknown' (no such lead); an unknown lead's row
 * counts as Campaign 4 when its attribution names it, else as Campaign 3 when
 * it is ScaleLab's (conservative).
 */
function campaignSendsToday(activities = [], dayKey, bucketOfLeadId = () => null) {
  const counts = { c3: 0, c4: 0, email1: { c3: 0, c4: 0 } };
  const seen = new Set();
  for (const row of activities) {
    if (!SUCCESSFUL_SEND_EVENTS.includes(String(row.eventType || ''))) continue;
    const day = row.occurredAt ? new Date(row.occurredAt).toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE }) : '';
    if (dayKey && day !== dayKey) continue;
    const eventKey = String(row.eventId || `${row.leadId}:${row.eventType}:${row.occurredAt}:${row.metadata || ''}`);
    if (seen.has(eventKey)) continue;
    seen.add(eventKey);
    const meta = parseMetadata(row.metadata);
    let bucket = bucketOfLeadId(bareLeadId(row.sourceLeadId || row.leadId));
    if (bucket === undefined || bucket === 'unknown') {
      if (meta.campaignVersion === C4_CAMPAIGN_ID || meta.campaign === C4_CAMPAIGN_NAME) bucket = 'c4';
      else if (!meta.clientId || meta.clientId === 'scalelab') bucket = 'c3';
      else bucket = null;
    }
    if (!BUCKETS.includes(bucket)) continue;
    counts[bucket] += 1;
    if (row.eventType === 'initial_email_sent') counts.email1[bucket] += 1;
  }
  return counts;
}

/**
 * The part of today's due follow-ups that can actually go out, by inbox
 * (owner, 2026-12-07). A follow-up goes only from the inbox that sent its
 * Touch 1, so an inbox's due follow-ups can use at most the room that inbox has
 * left today. Counting the rest against the cap left other inboxes' spare room
 * unused (Dec 2-4: deniels sent 43, 43 and 39 of 45 with "Email 1 share
 * reached (0/0)", because primary and outreachplateau had more follow-ups due
 * than their caps).
 *
 * `inboxes.room[senderId]` = the inbox's remaining room today (0 when it
 * cannot send); `inboxes.followUpsDue[senderId]` = { c3, c4 } of the
 * follow-ups due today and pinned to it. A due follow-up with no listed inbox
 * claims a slot in full, exactly as before. The claim never exceeds the whole
 * due count, so this can only release slots no follow-up could have used.
 */
function followUpInboxReserve(inboxes, followUpsDue, paused) {
  const room = inboxes?.room || {};
  const dueBySender = inboxes?.followUpsDue || {};
  const has = id => Object.prototype.hasOwnProperty.call(room, id);
  const byInbox = {};
  let attributed = 0;
  let claimed = 0;
  for (const [id, counts] of Object.entries(dueBySender)) {
    if (!has(id)) continue;
    const due = nonNegative(counts?.c3) + (paused ? 0 : nonNegative(counts?.c4));
    const left = Math.floor(nonNegative(room[id]));
    byInbox[id] = { due, room: left };
    attributed += due;
    claimed += Math.min(due, left);
  }
  for (const id of Object.keys(room)) {
    if (!byInbox[id]) byInbox[id] = { due: 0, room: Math.floor(nonNegative(room[id])) };
  }
  const unowned = Math.max(0, followUpsDue - attributed);
  return { byInbox, unowned, claimed: Math.min(followUpsDue, claimed + unowned) };
}

/**
 * Today's plan. `today[bucket]` = { sent, email1Sent, followUpsDue,
 * queuedEmail1 }: successful sends so far (every step), the Email 1s among
 * them, follow-ups due by the end of the day and not yet sent, and eligible
 * queued Email 1s. `inboxes` (optional, see followUpInboxReserve) limits each
 * inbox's due follow-ups to its own room; without it every follow-up due
 * claims a slot. Pure.
 */
function planDailySplit(split, today = {}, inboxes = null) {
  const side = bucket => {
    const sent = nonNegative(today[bucket]?.sent);
    const email1Sent = Math.min(sent, nonNegative(today[bucket]?.email1Sent));
    return { sent, email1Sent, followUpsSent: sent - email1Sent,
      followUpsDue: nonNegative(today[bucket]?.followUpsDue), queuedEmail1: nonNegative(today[bucket]?.queuedEmail1) };
  };
  const c3 = side('c3');
  const c4 = side('c4');
  const cap = split.cap;
  // A paused Campaign 4 sends nothing, so its follow-ups claim no cap.
  const followUpsSent = c3.followUpsSent + (split.paused ? 0 : c4.followUpsSent);
  const followUpsDue = c3.followUpsDue + (split.paused ? 0 : c4.followUpsDue);
  const followUpsToday = followUpsSent + followUpsDue;
  const reserve = followUpInboxReserve(inboxes, followUpsDue, split.paused);
  const followUpsClaim = followUpsSent + reserve.claimed;
  const email1Budget = Math.max(0, cap - followUpsClaim);
  const c4Base = split.paused || !(cap > 0) ? 0 : Math.floor((email1Budget * split.c4) / cap);
  const base = { c3: email1Budget - c4Base, c4: c4Base };
  const email1Demand = { c3: c3.email1Sent + c3.queuedEmail1, c4: c4.email1Sent + c4.queuedEmail1 };
  const toC4 = split.paused ? 0 : Math.max(0, base.c3 - email1Demand.c3);
  const toC3 = Math.max(0, base.c4 - email1Demand.c4);
  const email1Allowance = { c3: base.c3 + toC3, c4: split.paused ? 0 : base.c4 + toC4 };
  return { cap, base: { c3: split.c3, c4: split.c4 }, today: { c3, c4 }, followUpsToday,
    followUpsClaim, followUpsBeyondInboxRoom: followUpsDue - reserve.claimed,
    inboxReserve: reserve.byInbox, unownedFollowUpsDue: reserve.unowned, email1Budget,
    email1Base: base, email1Demand, rollover: { toC3, toC4 }, email1Allowance, paused: Boolean(split.paused),
    source: split.source, ...(split.reason ? { reason: split.reason } : {}) };
}

function splitLogLine(plan, dayKey) {
  const t = plan.today;
  const beyond = plan.followUpsBeyondInboxRoom || 0;
  return `[campaign-split] day=${dayKey} scalelabCap=${plan.cap} base c3=${plan.base.c3} c4=${plan.base.c4} (${plan.source})`
    + ` | followUps first: sentToday c3=${t.c3.followUpsSent} c4=${t.c4.followUpsSent} due c3=${t.c3.followUpsDue} c4=${t.c4.followUpsDue}`
    + (beyond ? ` (${beyond} beyond their inbox's room today, not reserved)` : '')
    + ` | email1 budget=${plan.email1Budget} share c3=${plan.email1Base.c3} c4=${plan.email1Base.c4}`
    + ` | email1 sentToday c3=${t.c3.email1Sent} c4=${t.c4.email1Sent} queued c3=${t.c3.queuedEmail1} c4=${t.c4.queuedEmail1}`
    + ` | rollover toC4=${plan.rollover.toC4} toC3=${plan.rollover.toC3}`
    + ` | email1 allowance c3=${plan.email1Allowance.c3} c4=${plan.email1Allowance.c4}${plan.reason ? ` | ${plan.reason}` : ''}`;
}

/**
 * The per-run throttle. reserve(lead, step, senderId) is synchronous. A lead
 * outside the split (bucketOf returns null) always passes. A follow-up of
 * either campaign needs one slot of the shared cap. An Email 1 needs one slot
 * of its campaign's Email 1 allowance and must leave room in the cap for every
 * follow-up of any ScaleLab campaign still due today that its inbox can still
 * send, and room in its own inbox for that inbox's own due follow-ups.
 * Without a senderId, or an inbox the plan does not list, the slot counts
 * against the whole-cap reserve only.
 */
function createCampaignSplitThrottle({ plan, bucketOf = () => null } = {}) {
  let usedTotal = plan.today.c3.sent + plan.today.c4.sent;
  const inboxes = new Map(Object.entries(plan.inboxReserve || {})
    .map(([id, entry]) => [id, { room: nonNegative(entry.room), pending: nonNegative(entry.due) }]));
  let pendingUnowned = plan.inboxReserve ? nonNegative(plan.unownedFollowUpsDue)
    : plan.today.c3.followUpsDue + (plan.paused ? 0 : plan.today.c4.followUpsDue);
  // Follow-ups still due that their inbox can still send today.
  const pendingFollowUps = () => {
    let pending = pendingUnowned;
    for (const inbox of inboxes.values()) pending += Math.min(inbox.pending, inbox.room);
    return pending;
  };
  const email1Used = { c3: plan.today.c3.email1Sent, c4: plan.today.c4.email1Sent };
  const label = bucket => (bucket === 'c4' ? 'Campaign 4' : 'Campaign 3');
  return Object.freeze({
    plan,
    usedTotal: () => usedTotal,
    email1Used: bucket => email1Used[bucket],
    pendingFollowUps,
    inboxRoom: senderId => (inboxes.has(String(senderId || '')) ? { ...inboxes.get(String(senderId || '')) } : null),
    reserve(lead, step = 1, senderId = '') {
      const bucket = bucketOf(lead);
      if (!BUCKETS.includes(bucket)) return { ok: true, bucket: null, release() {} };
      if (bucket === 'c4' && plan.paused) return { ok: false, bucket, reason: `Campaign 4 is paused (${plan.reason || 'invalid split'})` };
      if (usedTotal >= plan.cap) return { ok: false, bucket, reason: `ScaleLab daily cap reached in the campaign split (${usedTotal}/${plan.cap})` };
      const inbox = inboxes.get(String(senderId || ''));
      if (Number(step) > 1) {
        usedTotal += 1;
        if (inbox) {
          inbox.room = Math.max(0, inbox.room - 1);
          inbox.pending = Math.max(0, inbox.pending - 1);
        } else {
          pendingUnowned = Math.max(0, pendingUnowned - 1);
        }
        return { ok: true, bucket, release() {} };
      }
      const allowance = plan.email1Allowance[bucket];
      if (email1Used[bucket] >= allowance) return { ok: false, bucket, reason: `${label(bucket)} Email 1 share reached (${email1Used[bucket]}/${allowance})` };
      if (usedTotal + pendingFollowUps() >= plan.cap) {
        return { ok: false, bucket, reason: `campaign split: remaining ${plan.cap - usedTotal} slot(s) are reserved for follow-ups due today (all ScaleLab campaigns)` };
      }
      if (inbox && inbox.pending > 0 && inbox.room <= inbox.pending) {
        return { ok: false, bucket, reason: `campaign split: ${senderId}'s remaining ${inbox.room} slot(s) today are reserved for its own follow-ups due today` };
      }
      usedTotal += 1;
      email1Used[bucket] += 1;
      if (inbox) inbox.room = Math.max(0, inbox.room - 1);
      return { ok: true, bucket, release() {} };
    },
  });
}

/**
 * Ordering only: Email 1 candidates of the two campaigns are placed through the
 * batch in proportion to the Email 1 room each has left today, so Campaign 3's
 * larger queue cannot take every slot before Campaign 4. Each campaign keeps its
 * own order; leads outside the split keep their place among Campaign 3's.
 */
function interleaveCampaign4Leads(leads = [], c4Fraction = 0, isCampaign4 = () => false) {
  const c4 = leads.filter(isCampaign4);
  if (!c4.length || c4.length === leads.length || !(c4Fraction > 0)) return [...leads];
  const share = Math.min(1, c4Fraction);
  const others = leads.filter(lead => !isCampaign4(lead));
  const out = [];
  let a = 0;
  let b = 0;
  while (a < c4.length || b < others.length) {
    const wantC4 = a < c4.length && (b >= others.length || (a + 1) <= share * (out.length + 1));
    out.push(wantC4 ? c4[a++] : others[b++]);
  }
  return out;
}

/** The fraction of today's remaining Email 1 room that is Campaign 4's (for interleaving). */
function campaign4Email1Fraction(plan) {
  const room = bucket => Math.max(0, plan.email1Allowance[bucket] - plan.today[bucket].email1Sent);
  const total = room('c3') + room('c4');
  return total > 0 ? room('c4') / total : 0;
}

module.exports = {
  DEFAULT_CAMPAIGN_4_DAILY_SENDS, campaignSplitFromEnv, campaignSendsToday, planDailySplit, splitLogLine,
  createCampaignSplitThrottle, interleaveCampaign4Leads, campaign4Email1Fraction, followUpInboxReserve,
};
