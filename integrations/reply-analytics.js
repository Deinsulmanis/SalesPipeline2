'use strict';

const { deterministicReplyCategory } = require('./reply-classifier');
const { resolveReplyState, EVIDENCE_SOURCE, LEGACY_REPLY_EVENT_TYPES, malformedEmailReason } = require('./canonical-reply');
const { applyReplyDecisionsToReplyEvidence } = require('./reply-decision');
const {
  canonicalSendRows, uniqueCanonicalBounces, flattenActivitiesByLeadId, deliveredLeadIds,
} = require('./canonical-sends');

const ANALYTICS_CATEGORY = Object.freeze({
  POSITIVE: 'positive', NEGATIVE: 'negative', NEEDS_HUMAN: 'needs_human',
  UNCLASSIFIED: 'unclassified', EXCLUDED: 'excluded',
  // Distinct from UNCLASSIFIED. "Unclassified" means a message arrived that we
  // could not categorise; UNKNOWN means we have no trustworthy evidence a reply
  // happened at all. Collapsing the two is what allowed a CRM stage to be read
  // as sentiment.
  UNKNOWN: 'unknown',
  // Canonical non-human states, so a reconciled autoresponder or mailbox
  // migration keeps its meaning instead of collapsing into "excluded".
  AUTOMATED_REPLY: 'automated_reply',
  CONTACT_CHANGE_REVIEW: 'contact_change_review',
});

// Canonical reply state -> analytics category. One mapping, used wherever
// provider-backed evidence exists.
const CANONICAL_STATE_CATEGORY = Object.freeze({
  positive: 'positive', negative: 'negative', needs_human: 'needs_human',
  automated_reply: 'automated_reply', contact_change_review: 'contact_change_review',
  unknown: 'unknown',
});

function normalizedCategoryKey(value) {
  return String(value || '').trim().toUpperCase().replace(/[\s-]+/g, '_').replace(/[^A-Z0-9_]/g, '');
}

// Canonical reply categories and known historical aliases converge here.
// This is analytics normalization only: it never changes suppression or routing.
function analyticsCategoryFor(value) {
  const key = normalizedCategoryKey(value);
  if (!key || ['REPLIED', 'REPLY', 'UNKNOWN', 'UNCLASSIFIED'].includes(key)) return ANALYTICS_CATEGORY.UNCLASSIFIED;
  if (/^(?:INTERESTED|MEETING_REQUEST(?:ED)?|POSITIVE|QUALIFIED|REPLIED_POSITIVE)$/.test(key)) return ANALYTICS_CATEGORY.POSITIVE;
  if (/^(?:NOT_INTERESTED|NEGATIVE|UNSUBSCRIBE(?:D)?|DECLINED?|WRONG_FIT|ALREADY_SOLVED)$/.test(key)) return ANALYTICS_CATEGORY.NEGATIVE;
  if (/^(?:QUESTION|NEEDS_HUMAN|NEUTRAL|AMBIGUOUS|WRONG_PERSON|INFORMATION_REQUEST)$/.test(key)) return ANALYTICS_CATEGORY.NEEDS_HUMAN;
  if (/^(?:OUT_OF_OFFICE|OOO|AUTOMATED|AUTO_REPLY)$/.test(key)) return ANALYTICS_CATEGORY.EXCLUDED;
  return ANALYTICS_CATEGORY.UNCLASSIFIED;
}

// An out-of-office note label is recognised by its first word, not by matching
// the whole label. handleOutOfOffice (outreach-agent.js) writes three forms:
// "OOO — retry in 7d", "OOO — no return date, review" and
// "OOO until 2026-12-10". The dated form has no separator, so it used to reach
// the alias list as OOO_UNTIL_2026_12_10, miss it, and count as an
// unclassified HUMAN reply. canonical-reply's legacy-tag reading already goes
// by the prefix. A label that only begins with the same letters is not an
// out-of-office label and is categorised as before.
const OUT_OF_OFFICE_NOTE_LABEL = /^(?:OOO|OUT[\s_-]+OF[\s_-]+OFFICE)(?![A-Za-z0-9])/i;

function categoryFromNoteLabel(label) {
  const head = String(label || '').split(/[—|]/)[0].trim();
  if (OUT_OF_OFFICE_NOTE_LABEL.test(head)) return ANALYTICS_CATEGORY.EXCLUDED;
  return analyticsCategoryFor(head);
}

function categoriesFromNotes(notes) {
  const values = [];
  for (const match of String(notes || '').matchAll(/\[(?:REPLY|ROOFING_SURVEY):\s*([^\]]+)\]/gi)) {
    values.push(categoryFromNoteLabel(match[1]));
  }
  return values;
}

// Preserves the existing Outreach definition: one ColdEmail row counts once
// when emailStatus is replied or it carries a human-reply tag. OOO alone does
// not count as a reply.
function leadHasReply(lead = {}) {
  const labels = [...String(lead.notes || '').matchAll(/\[REPLY:\s*([^\]]+)\]/gi)];
  const hasHumanReplyTag = labels.some(match => categoryFromNoteLabel(match[1]) !== ANALYTICS_CATEGORY.EXCLUDED);
  return hasHumanReplyTag || String(lead.emailStatus || '').trim().toLowerCase() === 'replied';
}

function leadHasCanonicalInbound(activities = []) {
  return (activities || []).some(row => REPLY_EVIDENCE_TYPES.has(String(row.eventType || '')));
}

// The managed-client reply pipeline (clients/reply-pipeline.js) records a
// sentiment instead of a canonical state. Same meanings, mapped once.
const MANAGED_REPLY_EVENT = 'client_reply_classified';
const MANAGED_SENTIMENT_STATE = Object.freeze({
  positive: 'positive', negative: 'negative', unsubscribe: 'negative',
  neutral: 'needs_human', automated: 'automated_reply',
});
const DECISIVE_STATES = new Set(['positive', 'negative']);

function parseRowMetadata(row) {
  if (row && typeof row.metadata === 'object' && row.metadata) return row.metadata;
  try { return JSON.parse((row && row.metadata) || '{}'); } catch (_) { return {}; }
}

/**
 * Where a lead's conversation has got to: the latest DECISIVE statement in it.
 *
 * Decisive means a message whose final state is positive or negative, or a
 * human classification override (reply-overrides.js) at the moment it was made.
 * A later needs-human message — a calendar acceptance, a question about forms,
 * "sounds good, talk Thursday" read as unclear — does not undo interest the
 * prospect already expressed; a later rejection or unsubscribe does.
 *
 * This used to be "the latest genuine message", and the human override was
 * never passed in, so a prospect who asked for a call and then accepted the
 * invite counted as Needs Human, and a reply a human had re-labelled Positive
 * still counted as whatever its next message said. Returns null when nothing
 * decisive exists; the caller then falls back to the latest-message reading.
 */
/**
 * The human classification override in force for a lead, or null. Overrides
 * are append-only activity rows (reply-overrides.js); a reversal retires one.
 * Made from the lead panel (board lead CE-<id>) or the Analytics reply list
 * (outreach lead <id>), they resolve to the same lead.
 */
function activeClassificationOverride(leadId, activities = []) {
  const { activeOverrides, OVERRIDE_KIND } = require('./reply-overrides');
  const id = String(leadId || '').replace(/^CE-/, '').trim();
  if (!id) return null;
  const rows = (activities || []).flatMap(row => {
    if (String(row.eventType || '') !== OVERRIDE_KIND.CLASSIFICATION) return [];
    const meta = parseRowMetadata(row);
    return [{ ...meta, kind: row.eventType, at: meta.at || row.occurredAt, overrideId: row.eventId,
      leadId: String(meta.leadId || '').replace(/^CE-/, '') }];
  });
  return activeOverrides(rows, id).classification;
}

function conversationOutcome(lead = {}, decidedActivities = []) {
  const leadId = String(lead.id || '').replace(/^CE-/, '').trim();
  const statements = [];
  for (const row of decidedActivities || []) {
    const type = String(row.eventType || '');
    const meta = parseRowMetadata(row);
    let state = '';
    let reason = '';
    if (LEGACY_REPLY_EVENT_TYPES.includes(type)) { state = meta.canonicalState || ''; reason = meta.reason || ''; }
    else if (type === MANAGED_REPLY_EVENT) {
      state = MANAGED_SENTIMENT_STATE[String(meta.sentiment || '')] || '';
      if (meta.sentiment === 'unsubscribe') reason = 'unsubscribe_request';
    }
    if (DECISIVE_STATES.has(state)) statements.push({ state, reason, at: String(row.occurredAt || '') });
  }
  const override = activeClassificationOverride(leadId, decidedActivities);
  if (override && override.state) {
    // An opt-out correction carries its subtype so the unsubscribe count follows it.
    statements.push({ state: override.state, reason: override.subtype || override.reason || '',
      at: String(override.at || ''), override: true });
  }
  // A human override is a decision even when it says needs_human or automated.
  const decisive = statements.filter(item => item.override || DECISIVE_STATES.has(item.state));
  if (!decisive.length) return null;
  decisive.sort((a, b) => a.at.localeCompare(b.at));
  return decisive[decisive.length - 1];
}

/**
 * A lead's reply category, from EVIDENCE ONLY.
 *
 * A reply tag and a stored classification are both records of a real inbound
 * message. A CRM stage is not: it records what someone did to a spreadsheet
 * row. This function used to fall back to `stage === 'Unsubscribed'` and return
 * NEGATIVE, which is how two production leads with no tag, no stored
 * classification and no activity are labelled Negative today. That fallback is
 * gone; the honest answer when nothing is known is UNKNOWN.
 */
/**
 * The canonical hierarchy, applied for real.
 *
 * `classificationFromLead` below reads legacy tags and stored classifications.
 * That was the whole story until historical reconciliation started writing
 * provider-backed evidence — at which point reading the tag first would mean
 * the recovered Gmail evidence changed nothing anyone could see. Verified
 * inbound activity therefore outranks a legacy tag here, exactly as
 * canonical-reply documents, and the tag remains the fallback beneath it.
 */
function categoryFromEvidence(lead = {}, activities = [], storedClassifications = []) {
  return replyOutcomeFromEvidence(lead, activities, storedClassifications).category;
}

/** The lead's category plus whether its decisive negative was an unsubscribe. */
function replyOutcomeFromEvidence(lead = {}, activities = [], storedClassifications = []) {
  // A reply production decided is counted as production decided it: the final
  // classification's state, not the rule classifier's first reading. Replies
  // from before decision records existed keep their stored evidence.
  const decided = applyReplyDecisionsToReplyEvidence(activities || []);
  const outcome = !malformedEmailReason(lead.email) ? conversationOutcome(lead, decided) : null;
  if (outcome) {
    return {
      category: CANONICAL_STATE_CATEGORY[outcome.state] || ANALYTICS_CATEGORY.UNKNOWN,
      unsubscribe: outcome.state === 'negative' && outcome.reason === 'unsubscribe_request',
    };
  }
  let category = categoryFromLatestEvidence(lead, decided, storedClassifications);
  // A managed client's non-decisive reply (neutral, automated) carries no
  // canonical state for the resolver to read; its latest sentiment is the answer.
  if (category === ANALYTICS_CATEGORY.UNKNOWN) {
    const managed = decided.filter(row => String(row.eventType || '') === MANAGED_REPLY_EVENT)
      .sort((a, b) => String(a.occurredAt || '').localeCompare(String(b.occurredAt || '')));
    const latest = managed.length ? MANAGED_SENTIMENT_STATE[String(parseRowMetadata(managed[managed.length - 1]).sentiment || 'neutral')] : '';
    if (latest) category = CANONICAL_STATE_CATEGORY[latest] || category;
  }
  const unsubscribe = category === ANALYTICS_CATEGORY.NEGATIVE
    && /\[REPLY:\s*Unsubscribed?\b/i.test(String(lead.notes || ''));
  return { category, unsubscribe };
}

function categoryFromLatestEvidence(lead = {}, decidedActivities = [], storedClassifications = []) {
  const resolved = resolveReplyState(lead, { activities: decidedActivities });
  if (resolved.source === EVIDENCE_SOURCE.CANONICAL_ACTIVITY) {
    return CANONICAL_STATE_CATEGORY[resolved.state] || ANALYTICS_CATEGORY.UNKNOWN;
  }
  return classificationFromLead(lead, storedClassifications);
}

function classificationFromLead(lead = {}, storedClassifications = []) {
  // NOTE: a malformed address is NOT filtered here. A stored tag is still a
  // record that a message was once processed, whatever the address looks like.
  // Malformed identity is enforced where it actually matters — matching new
  // inbound mail — in canonical-reply.resolveReplyState.
  for (const category of categoriesFromNotes(lead.notes)) {
    if (category !== ANALYTICS_CATEGORY.EXCLUDED && category !== ANALYTICS_CATEGORY.UNCLASSIFIED) return category;
  }
  for (const value of storedClassifications || []) {
    const category = analyticsCategoryFor(value);
    if (category !== ANALYTICS_CATEGORY.EXCLUDED && category !== ANALYTICS_CATEGORY.UNCLASSIFIED) return category;
  }
  // The distinction that matters. A tag or stored classification means a real
  // message was processed, even if we cannot categorise it -> UNCLASSIFIED.
  // Nothing at all means we have no evidence a message ever arrived -> UNKNOWN.
  // Only the second case used to be filled in from the lead's CRM stage.
  const sawSomeEvidence = String(lead.notes || '').match(/\[(?:REPLY|ROOFING_SURVEY):/i)
    || (storedClassifications || []).length > 0;
  return sawSomeEvidence ? ANALYTICS_CATEGORY.UNCLASSIFIED : ANALYTICS_CATEGORY.UNKNOWN;
}

// Canonical reply evidence. Reply bodies live in the activity sheet; many
// replies (negatives, unsubscribes) never stored text, so `hasText` is an
// explicit signal rather than an empty string the UI has to guess about.
const REPLY_EVIDENCE_TYPES = new Set([
  'positive_reply', 'meeting_requested', 'late_reply', 'question_reply',
  'negative_reply', 'unsubscribe_reply', 'wrong_person_reply',
  'needs_human_reply', 'out_of_office_reply',
]);

function buildReplyEvidenceMap(activities = []) {
  const byLead = new Map();
  for (const row of applyReplyDecisionsToReplyEvidence(activities || [])) {
    const eventType = String(row.eventType || '');
    if (!REPLY_EVIDENCE_TYPES.has(eventType)) continue;
    const id = String(row.sourceLeadId || row.leadId || '').replace(/^CE-/, '').trim();
    if (!id) continue;
    let metadata = {};
    try { metadata = JSON.parse(row.metadata || '{}'); } catch (_) { metadata = {}; }
    const rows = byLead.get(id) || [];
    rows.push({
      eventId: String(row.eventId || ''),
      eventType,
      occurredAt: String(row.occurredAt || ''),
      subject: String(row.subject || ''),
      text: String(row.content || '').trim(),
      late: eventType === 'late_reply' || metadata.detectedAfterSequence === true,
      classification: String(metadata.classification || ''),
    });
    byLead.set(id, rows);
  }
  for (const rows of byLead.values()) rows.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  return byLead;
}

// One row per replying lead — the same unit `buildReplyMetrics` counts. The
// latest reply represents the lead; `replyCount` reports how many were seen.
// Read-only: this derives display records and mutates nothing.
function buildReplyRecords(leads = [], { classificationsByLeadId = new Map(), evidenceByLeadId = new Map(), activitiesByLeadId = new Map() } = {}) {
  const records = [];
  const seen = new Set();
  for (const lead of leads || []) {
    const id = String(lead.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const inboundActivities = activitiesByLeadId.get(id) || [];
    if (!leadHasReply(lead) && !leadHasCanonicalInbound(inboundActivities)) continue;
    const evidence = evidenceByLeadId.get(id) || [];
    const latest = evidence[0] || null;
    const notes = String(lead.notes || '');
    const outcome = replyOutcomeFromEvidence(lead, inboundActivities, classificationsByLeadId.get(id) || []);
    const correction = activeClassificationOverride(id, inboundActivities);
    records.push({
      leadId: id,
      category: outcome.category,
      // A person corrected this reply's type; the category above already follows it.
      override: correction ? {
        overrideId: correction.overrideId || null, state: correction.state,
        previousState: correction.previousState || null, subtype: correction.subtype || null,
        reason: correction.reason || '', by: correction.by || null, at: correction.at || null,
      } : null,
      // A negative whose decisive statement was an opt-out. Still counted as
      // negative (the canonical taxonomy); reported separately so a DNC is
      // never read as an ordinary "not interested".
      unsubscribe: outcome.unsubscribe,
      company: String(lead.company || ''),
      contactName: String(lead.contactName || ''),
      email: String(lead.email || ''),
      stage: String(lead.stage || ''),
      emailStatus: String(lead.emailStatus || ''),
      replyText: latest ? latest.text : '',
      hasText: Boolean(latest && latest.text),
      replySubject: latest ? latest.subject : '',
      // Falls back to the lead's own send timestamp so a reply without stored
      // activity still sorts sensibly instead of sinking to the bottom.
      occurredAt: (latest && latest.occurredAt) || String(lead.lastEmailedAt || ''),
      replyCount: evidence.length,
      late: evidence.some(row => row.late) || /\[LATE REPLY:/i.test(notes),
      campaign: String(lead.campaign || ''),
    });
  }
  records.sort((a, b) => String(b.occurredAt).localeCompare(String(a.occurredAt)) || a.company.localeCompare(b.company));
  return records;
}

const CATEGORY_METRIC_KEY = Object.freeze({
  [ANALYTICS_CATEGORY.POSITIVE]: 'positive',
  [ANALYTICS_CATEGORY.NEGATIVE]: 'negative',
  [ANALYTICS_CATEGORY.NEEDS_HUMAN]: 'needsHuman',
  [ANALYTICS_CATEGORY.UNCLASSIFIED]: 'unclassified',
  [ANALYTICS_CATEGORY.UNKNOWN]: 'unknown',
  [ANALYTICS_CATEGORY.AUTOMATED_REPLY]: 'automatedReply',
  [ANALYTICS_CATEGORY.CONTACT_CHANGE_REVIEW]: 'contactChangeReview',
});

// The categories that mean a real person wrote back. Defined once, so the
// "Genuine Replies" card and its drill-down cannot describe different sets.
const GENUINE_REPLY_CATEGORIES = Object.freeze([
  ANALYTICS_CATEGORY.POSITIVE, ANALYTICS_CATEGORY.NEGATIVE,
  ANALYTICS_CATEGORY.NEEDS_HUMAN, ANALYTICS_CATEGORY.UNCLASSIFIED,
]);

function filterReplyRecords(records = [], category = '') {
  const key = String(category || '').trim().toLowerCase();
  if (!key || key === 'all') return records.slice();
  if (key === 'genuine') return records.filter(record => GENUINE_REPLY_CATEGORIES.includes(record.category));
  return records.filter(record => record.category === key);
}

// Counts are derived from the same records the drill-down lists, so a card and
// its detail view cannot drift apart.
function buildReplyMetrics(leads = [], { classificationsByLeadId = new Map(), evidenceByLeadId = new Map(), activitiesByLeadId = new Map() } = {}) {
  const metrics = {
    totalReplies: 0, positive: 0, negative: 0, unsubscribed: 0, needsHuman: 0, unclassified: 0, unknown: 0,
    automatedReply: 0, contactChangeReview: 0,
    contacted: 0, delivered: 0, positiveReplyRate: 0,
  };
  const seen = new Set();
  const activities = flattenActivitiesByLeadId(activitiesByLeadId);
  const confirmedSends = canonicalSendRows(activities).confirmed.length;
  const uniqueBounces = uniqueCanonicalBounces({ leads, activities });
  const bouncedLeadSet = new Set(uniqueBounces.map(row => row.leadId).filter(Boolean));
  for (const lead of leads || []) {
    const id = String(lead.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const contacted = Boolean(String(lead.emailStatus || '').trim());
    if (contacted) metrics.contacted++;
    if (confirmedSends === 0 && contacted && !bouncedLeadSet.has(id) && !/\[BOUNCED/i.test(String(lead.notes || ''))) {
      metrics.delivered++;
    }
  }
  // When send activity is present, delivered is LEADS: distinct leads with a
  // provider-confirmed send, minus leads that bounced. It used to be confirmed
  // MESSAGES minus bounces, which divided replying leads by every first email
  // AND every follow-up — a lead-grain numerator over a message-grain
  // denominator, understating every rate that uses it. The message count is
  // still reported, under its own name.
  if (confirmedSends > 0) metrics.delivered = deliveredLeadIds({ leads, activities }).size;
  metrics.deliveredMessages = Math.max(0, confirmedSends - uniqueBounces.length);
  metrics.confirmedSends = confirmedSends;
  metrics.canonicalBounces = uniqueBounces.length;
  // The SAME records the drill-down returns, so a card and its list can never
  // disagree — and the same canonical evidence hierarchy the funnel uses.
  const records = buildReplyRecords(leads, { classificationsByLeadId, evidenceByLeadId, activitiesByLeadId });
  metrics.totalReplies = records.length;
  for (const record of records) {
    metrics[CATEGORY_METRIC_KEY[record.category] || 'unclassified']++;
    if (record.unsubscribe) metrics.unsubscribed++;   // subset of negative, not a partition bucket
  }
  // GENUINE replies: a person wrote back. An autoresponder, a mailbox-migration
  // notice and an evidence-free row are all inbound, but none of them is a
  // human conversation, and letting them inflate reply rate is how a campaign
  // talks itself into believing it is working.
  metrics.inboundMessages = metrics.totalReplies;
  // Counted from the SAME records the drill-down filters, so the card and the
  // list it opens are guaranteed to agree.
  metrics.genuineReplies = filterReplyRecords(records, 'genuine').length;
  // Explicit denominators. Both are useful; they are NOT the same number and
  // must never share a label.
  metrics.genuineReplyRate = metrics.delivered ? metrics.genuineReplies / metrics.delivered * 100 : null;
  metrics.positiveReplyRate = metrics.delivered ? metrics.positive / metrics.delivered * 100 : null;
  metrics.positiveOfReplies = metrics.genuineReplies ? metrics.positive / metrics.genuineReplies * 100 : null;
  // The partition must close exactly, with unknown VISIBLE rather than folded
  // into another bucket to make the percentages look tidy.
  metrics.reconciles = metrics.inboundMessages
    === metrics.positive + metrics.negative + metrics.needsHuman + metrics.unclassified
      + metrics.unknown + metrics.automatedReply + metrics.contactChangeReview;
  return metrics;
}

function addStoredClassification(map, leadId, classification, occurredAt = '') {
  const id = String(leadId || '').replace(/^CE-/, '').trim();
  if (!id || !classification) return;
  const rows = map.get(id) || [];
  rows.push({ classification, occurredAt: String(occurredAt || '') });
  rows.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  map.set(id, rows);
}

function buildStoredClassificationMap({ drafts = [], activities = [], providerMappings = [] } = {}) {
  const withTimes = new Map();
  for (const row of drafts) addStoredClassification(withTimes, row.leadId, row.classification, row.createdAt);
  for (const row of activities) {
    let classification = '';
    if (row.eventType === 'positive_reply') classification = 'INTERESTED';
    else if (row.eventType === 'meeting_requested') classification = 'MEETING_REQUEST';
    else {
      try { classification = JSON.parse(row.metadata || '{}').classification || ''; } catch (_) { classification = ''; }
    }
    addStoredClassification(withTimes, row.sourceLeadId || row.leadId, classification, row.occurredAt);
  }
  for (const row of providerMappings) addStoredClassification(withTimes, row.internalLeadId, row.normalizedStatus, row.lastProviderEventAt);
  return new Map([...withTimes].map(([id, rows]) => [id, rows.map(row => row.classification)]));
}

// Safe historical planner: deterministic rules only, no model/API call and no
// writes. applyBackfillPlan requires an explicit metadata-only writer.
function planReplyBackfill(records = []) {
  const seen = new Set();
  const plan = { ready: [], alreadyClassified: 0, noText: 0, requiresExternalClassification: 0, duplicates: 0 };
  for (const record of records || []) {
    const key = String(record.replyId || record.id || `${record.leadId || ''}|${record.occurredAt || ''}`).trim();
    if (!key || seen.has(key)) { plan.duplicates++; continue; }
    seen.add(key);
    if (analyticsCategoryFor(record.classification) !== ANALYTICS_CATEGORY.UNCLASSIFIED) { plan.alreadyClassified++; continue; }
    const text = String(record.replyText || '').trim();
    if (!text) { plan.noText++; continue; }
    const classification = deterministicReplyCategory(text);
    if (!classification) { plan.requiresExternalClassification++; continue; }
    plan.ready.push({ key, leadId: String(record.leadId || ''), classification, occurredAt: String(record.occurredAt || '') });
  }
  return plan;
}

async function applyBackfillPlan(plan, { existingKeys = new Set(), writeClassification } = {}) {
  if (typeof writeClassification !== 'function') throw new Error('classification metadata writer is required');
  let written = 0;
  for (const item of plan?.ready || []) {
    if (existingKeys.has(item.key)) continue;
    await writeClassification(item);
    existingKeys.add(item.key);
    written++;
  }
  return { written, skipped: (plan?.ready || []).length - written };
}

module.exports = {
  ANALYTICS_CATEGORY, analyticsCategoryFor, categoriesFromNotes, leadHasReply,
  leadHasCanonicalInbound,
  classificationFromLead, buildReplyMetrics, buildStoredClassificationMap,
  buildReplyEvidenceMap, buildReplyRecords, filterReplyRecords, categoryFromEvidence, replyOutcomeFromEvidence,
  activeClassificationOverride,
  GENUINE_REPLY_CATEGORIES,
  CANONICAL_STATE_CATEGORY,
  planReplyBackfill, applyBackfillPlan,
};
