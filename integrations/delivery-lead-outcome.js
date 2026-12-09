'use strict';
/**
 * delivery-lead-outcome.js — what a recorded delivery failure does to the LEAD.
 * ─────────────────────────────────────────────────────────────────────────────
 * The Gmail observer (mailbox-observation-events.js) records delivery notices
 * as activity rows and suppresses hard bounces, but it never writes a lead.
 * This module reads those committed rows and plans the lead write that
 * runBounceCheckPass applies:
 *
 *   hard bounce     email_bounced, not retracted          → [BOUNCED]
 *   policy refusal  email_delivery_failed, policy_rejection,
 *                   final (5.7.x and friends)              → [DELIVERY BLOCKED]
 *
 * Either one sets emailStatus done when the lead is still in sequence. Stage
 * moves to Done only from an automation stage (Queued / Contacted) on a lead
 * without MANUAL HOLD; Archived, Done, Review, Unsub and every human-owned lead
 * keep their stage and take the note alone. A lead of an offboarded client
 * takes the note alone.
 *
 * Nothing here suppresses. The observer already suppressed every hard bounce;
 * a policy refusal says nothing about the mailbox and suppresses nothing.
 *
 * PURE: no I/O. Inputs are the cycle's lead corpus and activity ledger.
 */

const { DELIVERY_CLASS, DELIVERY_FAILED_EVENT, retractedBounceEventIds } = require('./delivery-status');

const BOUNCED_TAG = '[BOUNCED]';
const DELIVERY_BLOCKED_TAG = '[DELIVERY BLOCKED]';
const MANUAL_HOLD_TAG = '[MANUAL HOLD]';
const DONE_STAGE = 'Done';
const AUTOMATION_STAGES = new Set(['Queued', 'Contacted']);
// Statuses of a lead the sequence may still mail. A replied, unsubscribed or
// human-set status is a disposition and is never overwritten here.
const IN_SEQUENCE_STATUSES = new Set(['', 'queued', 'emailed']);

const OUTCOME = Object.freeze({ BOUNCED: 'bounced', DELIVERY_BLOCKED: 'delivery_blocked' });

const text = value => String(value ?? '').trim();
const norm = value => text(value).toLowerCase();
const meta = row => {
  if (row && row.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return JSON.parse(text(row && row.metadata) || '{}') || {}; } catch (_) { return {}; }
};
const leadKey = row => text(row.sourceLeadId || row.source_lead_id) || text(row.leadId || row.lead_id).replace(/^CE-/, '');
const timeOf = row => { const at = Date.parse(row.occurredAt || row.occurred_at || ''); return Number.isFinite(at) ? at : 0; };

/** The proven final failure an activity row records for its lead, or null. */
function failureOf(row, retracted) {
  const type = text(row.eventType || row.event_type);
  if (type === 'email_bounced') return retracted.has(text(row.eventId || row.event_id)) ? null : OUTCOME.BOUNCED;
  if (type === DELIVERY_FAILED_EVENT) {
    const m = meta(row);
    if (m.finalFailure === true && m.deliveryClass === DELIVERY_CLASS.POLICY_REJECTION) return OUTCOME.DELIVERY_BLOCKED;
  }
  return null;
}

function prependNote(existing, tag) {
  const notes = String(existing ?? '');
  if (notes.includes(tag)) return notes;
  return notes ? `${tag} ${notes}` : tag;
}

/** True when the lead's notes already record this outcome. */
function alreadyRecorded(notes, outcome) {
  // [BOUNCED] (any variant) records a hard bounce and covers a policy refusal.
  if (notes.includes('[BOUNCED')) return true;
  return outcome === OUTCOME.DELIVERY_BLOCKED && notes.includes(DELIVERY_BLOCKED_TAG);
}

/**
 * Plan the lead writes for every recorded failure not yet on its lead. PURE.
 *
 * @param leads      the cycle's lead corpus ({ id, email, stage, emailStatus, notes })
 * @param activities the cycle's activity ledger, including rows this pass committed
 * @param noteOnly   lead => true when the lead takes the note and nothing else
 * @returns plans, newest failure first:
 *   { leadId, outcome, tag, senderInboxId, deliveryClass, enhancedCode, eventId,
 *     occurredAt, from: { stage, emailStatus }, to: { stage, emailStatus },
 *     patch, expectedState }
 */
function planDeliveryLeadOutcomes({ leads = [], activities = [], noteOnly = () => false } = {}) {
  const retracted = retractedBounceEventIds(activities || []);
  const byId = new Map((leads || []).filter(lead => text(lead && lead.id)).map(lead => [text(lead.id), lead]));
  const found = new Map();
  for (const row of activities || []) {
    const outcome = failureOf(row || {}, retracted);
    if (!outcome) continue;
    const leadId = leadKey(row);
    const lead = byId.get(leadId);
    if (!lead) continue;
    // A notice disproves the address it answered. A lead whose address has
    // changed since is not disproven by it.
    const noticeEmail = norm(row.email);
    if (noticeEmail && noticeEmail !== norm(lead.email)) continue;
    const prior = found.get(leadId);
    // A hard bounce outranks a policy refusal; within a kind the earliest names it.
    if (!prior || (outcome === OUTCOME.BOUNCED && prior.outcome !== OUTCOME.BOUNCED)
      || (outcome === prior.outcome && timeOf(row) < timeOf(prior.row))) found.set(leadId, { outcome, row });
  }

  const plans = [];
  for (const [leadId, { outcome, row }] of found) {
    const lead = byId.get(leadId);
    const notes = String(lead.notes ?? '');
    if (alreadyRecorded(notes, outcome)) continue;
    const tag = outcome === OUTCOME.BOUNCED ? BOUNCED_TAG : DELIVERY_BLOCKED_TAG;
    const stage = text(lead.stage);
    const emailStatus = text(lead.emailStatus);
    const patch = { notes: prependNote(notes, tag) };
    if (!noteOnly(lead)) {
      if (IN_SEQUENCE_STATUSES.has(emailStatus.toLowerCase())) patch.emailStatus = 'done';
      if (AUTOMATION_STAGES.has(stage) && !notes.includes(MANUAL_HOLD_TAG)) patch.stage = DONE_STAGE;
    }
    const m = meta(row);
    plans.push({
      leadId, outcome, tag,
      senderInboxId: text(m.senderInboxId || row.senderInboxId || row.sender_inbox_id),
      deliveryClass: text(m.deliveryClass) || (outcome === OUTCOME.BOUNCED ? 'hard_bounce' : ''),
      enhancedCode: text(m.enhancedCode || m.dsnStatus),
      eventId: text(row.eventId || row.event_id), occurredAt: text(row.occurredAt || row.occurred_at),
      from: { stage, emailStatus },
      to: { stage: patch.stage || stage, emailStatus: patch.emailStatus || emailStatus },
      patch,
      // Compare-and-set against the lead this plan was made from: a lead that
      // moved since is re-planned next pass, never overwritten.
      expectedState: { stage: lead.stage ?? '', emailStatus: lead.emailStatus ?? '', notes: lead.notes ?? '' },
    });
  }
  return plans.sort((a, b) => (Date.parse(b.occurredAt) || 0) - (Date.parse(a.occurredAt) || 0));
}

module.exports = {
  BOUNCED_TAG, DELIVERY_BLOCKED_TAG, OUTCOME, AUTOMATION_STAGES,
  planDeliveryLeadOutcomes,
};
