'use strict';

const { LEGACY_REPLY_EVENT_TYPES } = require('./canonical-reply');

// What a ScaleLab reply finally was, for analytics (2026-12-11).
//
// A ScaleLab reply's inbound event records the observer's reading. When the
// reply needed the model, that reading is "needs human, interpretation
// pending" and nothing ever replaced it: the model's answer lived only in the
// routing store, so Analytics showed a "Stop" the model read as a decline, or a
// pricing request routed to the owner, as Needs Human, and 13 replies in 30
// days were corrected by hand. Two sources now settle it:
//   - the routing verdict the observer already wrote on the event
//     (metadata.scalelabReply), when it did not need the model;
//   - a scalelab_verdict_recorded row, written once when the model's answer
//     is final (scalelab-reply-pass.js).
// Read-only here. A human classification override still wins, and a recorded
// reply decision (reply-decision.js) is applied over this.

// No "reply" in the name: several readers treat any event type containing
// "reply" as an inbound message.
const VERDICT_EVENT = 'scalelab_verdict_recorded';
// The reply's analytics state by its final intent. Anything not listed (an
// objection, a referral, a request to talk later, an acknowledgment, unclear)
// is a person waiting on a person: needs_human.
const STATE_FOR_INTENT = Object.freeze({
  interest: 'positive', information_request: 'positive', pricing_request: 'positive',
  meeting_request: 'positive', reschedule_request: 'positive', sample_list_request: 'positive',
  explicit_rejection: 'negative', opt_out: 'negative', reverse_pitch: 'negative',
  automated_acknowledgment: 'automated_reply', out_of_office: 'automated_reply', calendar_notice: 'automated_reply',
  contact_change: 'contact_change_review', delivery_failure: 'unknown',
});
const REASON_FOR_INTENT = Object.freeze({ opt_out: 'unsubscribe_request', explicit_rejection: 'explicit_rejection',
  reverse_pitch: 'reverse_pitch' });

const parse = value => {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}') || {}; } catch (_) { return {}; }
};
const leadKey = value => String(value || '').replace(/^CE-/, '').trim();

/** The analytics state a final ScaleLab verdict stands for, or null while it is unsettled. */
function analyticsStateForVerdict(verdict = {}) {
  const intent = String(verdict?.intent || '');
  if (!intent || verdict.requiresModel) return null;
  return { state: STATE_FOR_INTENT[intent] || 'needs_human', reason: REASON_FOR_INTENT[intent] || null, intent };
}

/**
 * The ledger row for a model verdict that is final, or null. Downgraded
 * verdicts ("unclear", the reply stays with the owner) add nothing the inbound
 * event does not already say, so they are not recorded.
 */
function verdictActivity(candidate = {}, verdict = {}, lead = {}) {
  if (verdict?.source !== 'haiku' || !verdict.intent || verdict.intent === 'unclear') return null;
  if (!candidate.id || !candidate.leadId || !candidate.messageId) return null;
  const settled = analyticsStateForVerdict(verdict);
  return { eventId: `scalelab-verdict:${candidate.id}`, eventType: VERDICT_EVENT,
    leadId: `CE-${candidate.leadId}`, sourceLeadId: candidate.leadId, email: lead.email || '',
    company: lead.company || '', occurredAt: candidate.at, subject: '', content: '',
    metadata: JSON.stringify({ clientId: 'scalelab', routingActionId: candidate.id,
      inboundMessageId: candidate.messageId, sourceEventId: candidate.eventId || null,
      intent: verdict.intent, reason: verdict.reason || null, source: 'haiku',
      modelConfidence: Number.isFinite(verdict.modelConfidence) ? verdict.modelConfidence : null,
      canonicalState: settled?.state || null, autoSendAllowed: false }) };
}

/**
 * Replace the observer's reading on each ScaleLab apply-mode inbound event with
 * the final verdict, where one exists. Rows that are not ScaleLab replies, and
 * replies still waiting for the model, are returned unchanged.
 */
function applyScaleLabVerdictsToReplyEvidence(activities = []) {
  const modelVerdicts = new Map();
  for (const row of activities || []) {
    if (String(row?.eventType || '') !== VERDICT_EVENT) continue;
    const meta = parse(row.metadata);
    const messageId = String(meta.inboundMessageId || '').trim();
    if (meta.clientId === 'scalelab' && messageId) modelVerdicts.set(`${leadKey(row.sourceLeadId || row.leadId)}:${messageId}`, meta);
  }
  let changed = false;
  const next = (activities || []).map(row => {
    if (!row || !LEGACY_REPLY_EVENT_TYPES.includes(String(row.eventType || ''))) return row;
    const meta = parse(row.metadata);
    if (meta.clientId !== 'scalelab' || meta.scalelabMode !== 'apply' || !meta.scalelabReply) return row;
    const messageId = String(meta.gmailMessageId || '').trim();
    const model = messageId && modelVerdicts.get(`${leadKey(row.sourceLeadId || row.leadId)}:${messageId}`);
    const settled = analyticsStateForVerdict(model || meta.scalelabReply);
    if (!settled || settled.state === meta.canonicalState) return row;
    changed = true;
    const merged = { ...meta, canonicalState: settled.state, reason: settled.reason,
      observerCanonicalState: meta.canonicalState || null, canonicalStateSource: model ? 'scalelab_model' : 'scalelab_rules',
      scalelabFinalIntent: settled.intent };
    return { ...row, metadata: typeof row.metadata === 'object' && row.metadata ? merged : JSON.stringify(merged) };
  });
  return changed ? next : activities;
}

module.exports = { VERDICT_EVENT, STATE_FOR_INTENT, analyticsStateForVerdict, verdictActivity,
  applyScaleLabVerdictsToReplyEvidence };
