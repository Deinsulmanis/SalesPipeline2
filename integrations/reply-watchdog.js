'use strict';

// Deterministic check over the existing observer/activity ledger. No Gmail IO.
const { LEGACY_REPLY_EVENT_TYPES } = require('./canonical-reply');
const { replyDecisionsByKey } = require('./reply-decision');
const { tenantOf } = require('./clients/email-scope');
const { isArchivedLead } = require('./lead-archive');
const { activeOverrides, OVERRIDE_KIND } = require('./reply-overrides');

const ALERT_EVENT = 'reply_watchdog_alert';
// Named without "reply": several readers treat any event type containing
// "reply" as an inbound message (the agent's replay, the observer's thread
// check), and a resolution is bookkeeping, never a message.
const RESOLVED_EVENT = 'watchdog_alert_resolved';
// The permanent suppression tags (pipeline-state.js SUPPRESSION_NOTE_TAGS). A
// [MANUAL HOLD] is deliberately not one: a held reply still waits for a person.
const SUPPRESSION_NOTE_TAGS = Object.freeze(['[REPLY: Unsubscribed]', '[REPLY: Not Interested]', '[BOUNCED']);
// Why a reply needs no further watching. The last three were added 2026-11-29
// (owner decision): an archived lead, a classification a person corrected, and
// a suppressed lead are each a disposition.
const DISPOSITION = Object.freeze({
  HUMAN_RESPONSE: 'human_response', AUTOMATED_RESPONSE: 'automated_response', HUMAN_REVIEW: 'human_review',
  LATER_THREAD_REVIEW: 'later_thread_review', ARCHIVED: 'lead_archived',
  CLASSIFICATION_CORRECTED: 'classification_corrected', SUPPRESSED: 'lead_suppressed',
});
const DEFAULT_THRESHOLD_MS = 10 * 60 * 1000;
// Start with the audited 2026-10-08 production window; older imported reply
// history predates per-message decisions and is reported by legacy checks.
const DEFAULT_SINCE = '2026-10-08T00:00:00.000Z';
const keyOf = value => String(value || '').replace(/^CE-/, '');
const metadataOf = row => {
  if (row?.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return JSON.parse(row?.metadata || '{}') || {}; } catch (_) { return {}; }
};
const timeOf = row => Date.parse(row?.occurredAt || '') || 0;

// The classification override a person made that is in force for each lead
// (reply-overrides.js: append-only, a reversal retires one). Keyed by bare lead id.
function classificationCorrections(activities = []) {
  const rows = [];
  for (const row of activities) {
    if (String(row.eventType || '') !== OVERRIDE_KIND.CLASSIFICATION) continue;
    const meta = metadataOf(row);
    rows.push({ ...meta, kind: row.eventType, at: meta.at || row.occurredAt, overrideId: row.eventId,
      leadId: keyOf(meta.leadId || row.sourceLeadId || row.leadId) });
  }
  const byLead = new Map();
  for (const leadId of new Set(rows.map(row => row.leadId).filter(Boolean))) {
    const active = activeOverrides(rows, leadId).classification;
    if (!active) continue;
    const record = rows.find(row => row.overrideId === active.overrideId) || {};
    byLead.set(leadId, { at: Date.parse(active.at || '') || 0, messageId: String(record.providerMessageId || '').trim() });
  }
  return byLead;
}

/**
 * Every genuine inbound reply in the watch window, with the reason it needs no
 * more watching (`disposition`) or null when it is an orphan.
 */
function watchedHumanReplies({ leads = [], activities = [], now = new Date(),
  since = DEFAULT_SINCE, thresholdMs = DEFAULT_THRESHOLD_MS, suppressedEmails = new Set() } = {}) {
  const current = new Date(now).getTime();
  const start = since ? Date.parse(since) : 0;
  if (!Number.isFinite(current) || !Number.isFinite(start)) throw new Error('Invalid reply watchdog time');
  const byId = new Map(leads.map(lead => [String(lead.id), lead]));
  const decisions = replyDecisionsByKey(activities);
  const reviewsByLeadThread = new Map();
  for (const decision of decisions.values()) {
    if (decision.executionStatus !== 'routed_to_human'
      || decision.responseDisposition !== 'waiting-for-human'
      || !decision.inboundThreadId || !Date.parse(decision.receivedAt || '')) continue;
    const key = `${decision.leadId}:${decision.inboundThreadId}`;
    if (!reviewsByLeadThread.has(key)) reviewsByLeadThread.set(key, []);
    reviewsByLeadThread.get(key).push(decision);
  }
  const eventIds = new Set(activities.map(row => String(row.eventId || '')));
  const activityByLead = new Map();
  for (const item of activities) {
    const id = keyOf(item.sourceLeadId || item.leadId);
    if (!activityByLead.has(id)) activityByLead.set(id, []);
    activityByLead.get(id).push(item);
  }
  const corrections = classificationCorrections(activities);
  const listed = suppressedEmails instanceof Set ? suppressedEmails : new Set(suppressedEmails || []);
  const seen = new Set();
  const watched = [];
  for (const row of activities) {
    if (!LEGACY_REPLY_EVENT_TYPES.includes(String(row.eventType || ''))) continue;
    const meta = metadataOf(row);
    const messageId = String(meta.gmailMessageId || row.providerMessageId || '').trim();
    const leadId = keyOf(row.sourceLeadId || row.leadId);
    const lead = byId.get(leadId);
    const clientId = lead && tenantOf(lead);
    const receivedAt = timeOf(row);
    if (!lead || !clientId || !messageId || !receivedAt || receivedAt < start
      || current - receivedAt < thresholdMs) continue;
    const key = `${clientId}:${leadId}:${messageId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const state = String(meta.canonicalState || '');
    if (meta.genuineHuman === false || state === 'automated_reply'
      || ['out_of_office_reply', 'negative_reply', 'unsubscribe_reply'].includes(row.eventType)) continue;
    const decision = decisions.get(`${leadId}:${messageId}`);
    const decidedKind = String(decision?.finalClassification || '');
    if (['UNSUBSCRIBE', 'NOT_INTERESTED', 'OUT_OF_OFFICE'].includes(decidedKind)) continue;
    const threadId = String(meta.gmailThreadId || row.providerThreadId || '');
    const responses = (activityByLead.get(leadId) || []).filter(item =>
      timeOf(item) >= receivedAt && item !== row);
    const senderInboxId = String(meta.senderInboxId || row.senderInboxId || lead.senderInboxId || '');
    // A later inbound on this same sender/thread can put the whole conversation
    // into human review. Require both its own inbound event and its durable
    // waiting-for-human decision; an alert or a lead-level Review stage alone
    // cannot dispose of an earlier message.
    const laterThreadReview = Boolean(threadId && (reviewsByLeadThread.get(`${leadId}:${threadId}`) || [])
      .some(review => Date.parse(review.receivedAt) > receivedAt && responses.some(item => {
        if (!LEGACY_REPLY_EVENT_TYPES.includes(String(item.eventType || ''))) return false;
        const replyMeta = metadataOf(item);
        return String(replyMeta.gmailMessageId || item.providerMessageId || '') === review.inboundMessageId
          && String(replyMeta.gmailThreadId || item.providerThreadId || '') === threadId
          && String(replyMeta.senderInboxId || item.senderInboxId || lead.senderInboxId || '') === senderInboxId;
      })));
    const manual = responses.some(item => item.eventType === 'human_response_sent'
      && (!threadId || !String(metadataOf(item).gmailThreadId || item.providerThreadId || '')
        || String(metadataOf(item).gmailThreadId || item.providerThreadId) === threadId));
    const sent = ['sent', 'already_sent'].includes(decision?.executionStatus)
      || responses.some(item => ['booking_link_sent', 'question_auto_answer_sent'].includes(item.eventType)
        && String(metadataOf(item).inboundMessageId || '') === messageId);
    // A recorded route is durable evidence that the review mutation succeeded.
    // The in-memory lead passed by the running observer may still have its old
    // stage immediately after that write; failed or unreported execution alone
    // is never treated as a successful escalation.
    const waiting = Boolean(decision && (decision.executionStatus === 'routed_to_human'
      || (['blocked', 'failed'].includes(decision.executionStatus)
        && decision.fallbackAction === 'HUMAN_REVIEW')));
    // A person corrected how this reply reads: an override made after the
    // message arrived, naming this message or (as the Analytics reply list
    // records it) no message at all.
    const correction = corrections.get(leadId);
    const corrected = Boolean(correction && correction.at >= receivedAt
      && (!correction.messageId || correction.messageId === messageId));
    const notes = String(lead.notes || '');
    const suppressed = SUPPRESSION_NOTE_TAGS.some(tag => notes.includes(tag))
      || listed.has(String(lead.email || '').trim().toLowerCase());
    const disposition = manual ? DISPOSITION.HUMAN_RESPONSE
      : sent ? DISPOSITION.AUTOMATED_RESPONSE
        : waiting ? DISPOSITION.HUMAN_REVIEW
          : laterThreadReview ? DISPOSITION.LATER_THREAD_REVIEW
            : isArchivedLead(lead) ? DISPOSITION.ARCHIVED
              : corrected ? DISPOSITION.CLASSIFICATION_CORRECTED
                : suppressed ? DISPOSITION.SUPPRESSED : null;
    const alertId = `reply-orphan:${clientId}:${senderInboxId || 'unknown'}:${leadId}:${messageId}`;
    watched.push({ leadId, company: lead.company, clientId, senderInboxId,
      messageId, receivedAt: new Date(receivedAt).toISOString(), alertId,
      alreadyAlerted: eventIds.has(alertId), disposition,
      reason: decision ? `decision ended ${decision.executionStatus || 'without execution'} without a recorded response or review`
        : 'genuine inbound has no reply decision, response, or human review' });
  }
  return watched;
}

/** Genuine inbound replies with no disposition after the threshold. */
function orphanedHumanReplies(options = {}) {
  return watchedHumanReplies(options).filter(item => item.disposition === null)
    .map(({ disposition, ...orphan }) => orphan);
}

/**
 * Alerts raised earlier whose reply now has a disposition and no resolution
 * record yet. One resolution per alert, with a stable id, so an alert is marked
 * resolved once and stays marked.
 */
function resolvedWatchdogAlerts(options = {}) {
  const eventIds = new Set((options.activities || []).map(row => String(row.eventId || '')));
  return watchedHumanReplies(options).filter(item => item.disposition !== null && item.alreadyAlerted
    && !eventIds.has(resolutionIdFor(item.alertId)));
}

const resolutionIdFor = alertId => String(alertId).replace(/^reply-orphan:/, 'reply-orphan-resolved:');

function watchdogResolutionEvent(item, at = new Date()) {
  return { eventId: resolutionIdFor(item.alertId), leadId: `CE-${item.leadId}`,
    sourceLeadId: item.leadId, company: item.company, eventType: RESOLVED_EVENT,
    occurredAt: new Date(at).toISOString(), subject: 'Watchdog alert resolved', content: '',
    metadata: JSON.stringify({ clientId: item.clientId, senderInboxId: item.senderInboxId,
      gmailMessageId: item.messageId, receivedAt: item.receivedAt, alertId: item.alertId,
      disposition: item.disposition }) };
}

function watchdogAlertEvent(orphan, at = new Date()) {
  return { eventId: orphan.alertId, leadId: `CE-${orphan.leadId}`,
    sourceLeadId: orphan.leadId, company: orphan.company, eventType: ALERT_EVENT,
    occurredAt: new Date(at).toISOString(), subject: 'Urgent: inbound reply lacks a disposition', content: '',
    metadata: JSON.stringify({ clientId: orphan.clientId, senderInboxId: orphan.senderInboxId,
      gmailMessageId: orphan.messageId, receivedAt: orphan.receivedAt, priority: 'urgent',
      reason: orphan.reason }) };
}

module.exports = { ALERT_EVENT, RESOLVED_EVENT, DISPOSITION, DEFAULT_SINCE, DEFAULT_THRESHOLD_MS,
  watchedHumanReplies, orphanedHumanReplies, resolvedWatchdogAlerts, watchdogAlertEvent, watchdogResolutionEvent };
