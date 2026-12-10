'use strict';

const { BUSINESS_TIMEZONE } = require('./business-clock');
const {
  parseRegistry, withDefaultInboxes, parseRuntimeOverlay, applySenderRuntime, isStaffingOnlySender,
} = require('./gmail-inbox-registry');
const { DEFAULT_INBOX_DAILY_LIMIT, DEFAULT_INBOX_PER_RUN_LIMIT } = require('./gmail-sender-capacity');
const { normalizeNiche } = require('./campaign-routing');
const { STAFFING_CAMPAIGN } = require('./staffing-campaign');
const { getClient } = require('./clients/registry');
const { checkClientConsistency } = require('./clients/ownership');
const { senderServesCampaign } = require('./clients/sender-policy');
const { activityBelongsToLead } = require('./lead-activity');
const { applyColdInboxCap } = require('./cold-delivery-policy');
const { applyExclusiveAssignment } = require('./clients/sender-delegation');
const { clientSendBlock } = require('./clients/send-policy');
const { senderPolicyBlockers, senderPreparationBlockers, cappedDailyLimit } = require('./clients/sender-policy');

function parseMetadata(value) {
  try { return value && typeof value === 'object' ? value : JSON.parse(String(value || '{}')); }
  catch (_) { return {}; }
}

function configuredSenders(env = process.env) {
  const primary = {
    id: 'primary', email: String(env.FROM_EMAIL || '').trim().toLowerCase(),
    tokenEnv: 'GMAIL_TOKEN_JSON', oauthClient: 'primary', status: 'active',
    provider: 'gmail', observerEnabled: true,
    dailyLimit: Number(env.GMAIL_PRIMARY_DAILY_LIMIT || DEFAULT_INBOX_DAILY_LIMIT),
    perRunLimit: Number(env.GMAIL_PRIMARY_PER_RUN_LIMIT || DEFAULT_INBOX_PER_RUN_LIMIT),
    credentialConfigured: Boolean(env.GMAIL_TOKEN_JSON),
  };
  const secondary = withDefaultInboxes(parseRegistry(env.GMAIL_INBOX_REGISTRY_JSON || '[]', env), env).map(entry => ({
    ...entry, oauthClient: 'secondary', provider: 'gmail',
    // A managed client's 0/run is a real zero (a dormant inbox); ScaleLab rows
    // keep the existing "0 or blank means the default" reading.
    perRunLimit: entry.clientId && !getClient(entry.clientId).isDefault
      ? Number(entry.perRunLimit ?? DEFAULT_INBOX_PER_RUN_LIMIT)
      : Number(entry.perRunLimit || DEFAULT_INBOX_PER_RUN_LIMIT),
    observerEnabled: entry.observerEnabled !== false,
    credentialConfigured: Boolean(env[entry.tokenEnv]),
  }));
  const senders = applyExclusiveAssignment([primary, ...secondary], env).map(sender => {
    if (sender.delegatedFromClientId) {
      const policyBlockers = senderPolicyBlockers(sender, env);
      sender = { ...sender, dailyLimit: cappedDailyLimit(sender, sender.dailyLimit), policyBlockers,
        preparationBlockers: senderPreparationBlockers(sender),
        clientAuthorized: !policyBlockers.some(reason => reason.startsWith('client sending is not authorized')) };
    }
    return {
      ...sender,
      sendEligible: sender.status === 'active' && sender.dailyLimit > 0 && sender.credentialConfigured && !sender.policyBlockers?.length,
      ...(sender.preparationBlockers ? {
        preparationReady: sender.status === 'active' && sender.dailyLimit > 0 && sender.credentialConfigured && !sender.preparationBlockers.length,
      } : {}),
    };
  });
  // Temporary per-inbox ceiling (cold-delivery-policy.js): lowers, never raises.
  const runtime = applyColdInboxCap(applySenderRuntime(senders, parseRuntimeOverlay(env.GMAIL_SENDER_RUNTIME_JSON || '[]')), env);
  // A runtime status edit cannot bypass a client pause or restore its capacity.
  return runtime.map(sender => clientSendBlock(sender.clientId || 'scalelab', env)
    ? { ...sender, sendEligible: false } : sender);
}

function observableSenders(senders = []) {
  return (senders || []).filter(sender => sender
    && sender.observerEnabled !== false
    && sender.credentialConfigured);
}

// `preparation` is for assignment, balancing and queueing only: a managed
// client's inbox that is operationally ready but held by the client's final
// send authorization may take leads. The send path never passes it, so
// delivery still requires sendEligible.
function allowedForLead(sender, lead = {}, { preparation = false } = {}) {
  // Client isolation before anything else, for pinned, assigned and dynamic
  // choices alike: a sender serves only its own client's leads, and there is
  // no cross-client fallback. The lead's stored senderInboxId is set aside
  // here because THIS sender is the one being judged.
  const owner = checkClientConsistency({ lead: { ...lead, senderInboxId: '' }, sender });
  if (!owner.ok) return false;
  // A managed client's lead is routed by its campaign registry
  // (routedLeadReady / validateRoute); the legacy niche rules below are
  // ScaleLab's and never admit or refuse it.
  // A managed client's sender also serves only the campaigns its client's
  // senderPolicy allows it; a lead on any other campaign gets no sender.
  if (!getClient(owner.clientId).isDefault) {
    const ready = sender.sendEligible === true || (preparation && sender.preparationReady === true);
    return ready && senderServesCampaign(sender, lead.intendedCampaignVersion || lead.campaign);
  }
  // A staffing-only mailbox serves the staffing campaign's canonical niche and
  // nothing else: not dental, roofing, blank, or a lookalike "*staffing" niche.
  // This one check covers dynamic balancing, assigned and pinned leads alike.
  if (isStaffingOnlySender(sender)) {
    return normalizeNiche(lead.leadNiche || lead.tradeType) === STAFFING_CAMPAIGN.niche && sender.sendEligible;
  }
  // Owner decision 2026-12-10: a ScaleLab lead of any type may use any active
  // ScaleLab inbox. This replaced the rule that sent every lead other than
  // staffing and dental to the primary inbox only (from when primary was the
  // only inbox). What still narrows the choice: client isolation and the
  // staffing-only reservation above, sendEligible (active, credentialed, a
  // daily limit), and the cold sender pool and holds the balancer applies.
  return sender.sendEligible;
}

// The canonical activity events that carry immutable sender attribution. Named
// so the read-only visibility layer reads the SAME list this resolver does and
// the two cannot drift; the membership itself is unchanged.
const SENDER_ATTRIBUTED_EVENTS = Object.freeze([
  'sender_evidence_reconciled',
  'initial_email_sent', 'follow_up_sent', 'sequence_step_sent',
  'booking_link_sent', 'human_response_sent',
]);

function senderEvidence(lead = {}, activities = []) {
  const ids = new Set();
  if (lead.senderInboxId && (Number(lead.emailStep || 0) > 0 || String(lead.emailStatus || '').trim())) ids.add(String(lead.senderInboxId).trim());
  for (const row of activities) {
    if (!SENDER_ATTRIBUTED_EVENTS.includes(String(row.eventType || ''))) continue;
    if (!activityBelongsToLead(row, lead)) continue;
    const id = String(parseMetadata(row.metadata).senderInboxId || '').trim();
    if (id) ids.add(id);
  }
  return [...ids];
}

/**
 * The sender ids proven by an actual delivered message, as opposed to the
 * assignment persisted on the lead row before anything was sent.
 *
 * Read-only, and deliberately separate from senderEvidence(): the send path's
 * behaviour depends on the union, while the UI needs to tell an operator
 * whether a sender is a recorded fact or still only an intention.
 */
function sentSenderEvidence(lead = {}, activities = []) {
  const ids = new Set();
  for (const row of activities) {
    if (!SENDER_ATTRIBUTED_EVENTS.includes(String(row.eventType || ''))) continue;
    if (!activityBelongsToLead(row, lead)) continue;
    const id = String(parseMetadata(row.metadata).senderInboxId || '').trim();
    if (id) ids.add(id);
  }
  return [...ids];
}

function pinnedSenderId(lead, activities) {
  const ids = senderEvidence(lead, activities);
  if (ids.length > 1) throw new Error(`sender ownership conflict for lead ${lead.id}`);
  return ids[0] || '';
}

function chooseSender({
  lead, activities = [], senders = [], sendsToday = new Map(),
  windowRemainingBySender = null, step = 1,
} = {}) {
  const pinned = pinnedSenderId(lead, activities);
  if (pinned) {
    const sender = senders.find(item => item.id === pinned);
    if (!sender) throw new Error(`pinned sender ${pinned} is not configured`);
    if (!allowedForLead(sender, lead)) throw new Error(`pinned sender ${pinned} is not delivery eligible`);
    if ((sendsToday.get(sender.id) || 0) >= sender.dailyLimit) return { sender: null, reason: 'pinned sender daily limit reached', pinned: true };
    if (windowRemainingBySender && (windowRemainingBySender.get(sender.id) || 0) <= 0) {
      return { sender: null, reason: 'pinned sender scheduled-window limit reached', pinned: true };
    }
    return { sender, pinned: true };
  }
  if (Number(step) > 1) throw new Error(`follow-up has no proven sender ownership for lead ${lead.id}`);
  // Queue selection is an instruction, not delivered-message evidence. Honour
  // it for step 1; only a successful send may establish ownership for step 2.
  const assigned = String(lead.senderInboxId || '').trim();
  if (assigned) {
    const sender = senders.find(item => item.id === assigned);
    if (!sender) throw new Error(`assigned sender ${assigned} is not configured`);
    if (!allowedForLead(sender, lead)) throw new Error(`assigned sender ${assigned} is not delivery eligible`);
    if ((sendsToday.get(sender.id) || 0) >= sender.dailyLimit) return { sender: null, reason: 'assigned sender daily limit reached', pinned: false };
    if (windowRemainingBySender && (windowRemainingBySender.get(sender.id) || 0) <= 0) {
      return { sender: null, reason: 'assigned sender scheduled-window limit reached', pinned: false };
    }
    return { sender, pinned: false, assigned: true };
  }
  if (String(lead.routingRequired).toLowerCase() === 'true'
    || String(lead.leadNiche || lead.tradeType || '').toLowerCase().includes('staffing')) {
    throw new Error('required sender assignment is missing');
  }
  const candidates = senders.filter(sender => allowedForLead(sender, lead)
    && (sendsToday.get(sender.id) || 0) < sender.dailyLimit
    && (!windowRemainingBySender || (windowRemainingBySender.get(sender.id) || 0) > 0));
  candidates.sort((a, b) => (sendsToday.get(a.id) || 0) - (sendsToday.get(b.id) || 0) || a.id.localeCompare(b.id));
  return candidates.length ? { sender: candidates[0], pinned: false } : { sender: null, reason: 'no eligible sender capacity', pinned: false };
}

const SUCCESSFUL_SEND_EVENTS = Object.freeze([
  'initial_email_sent', 'follow_up_sent', 'sequence_step_sent', 'booking_link_sent', 'placement_test_sent',
]);

function senderCountsToday(activities = [], dayKey) {
  const counts = new Map();
  const seen = new Set();
  for (const row of activities) {
    if (!SUCCESSFUL_SEND_EVENTS.includes(String(row.eventType || ''))) continue;
    const occurredDay = row.occurredAt ? new Date(row.occurredAt).toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE }) : '';
    if (dayKey && occurredDay !== dayKey) continue;
    const eventKey = String(row.eventId || `${row.leadId}:${row.eventType}:${row.occurredAt}:${row.metadata || ''}`);
    if (seen.has(eventKey)) continue;
    seen.add(eventKey);
    // Historical activity predates multi-inbox attribution. Those sends came
    // from the only mailbox that existed at the time, so count them against the
    // primary sender instead of turning legacy successful sends into free quota.
    const id = String(parseMetadata(row.metadata).senderInboxId || 'primary').trim() || 'primary';
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}

function successfulSendCountToday(activities = [], dayKey) {
  let count = 0;
  const seen = new Set();
  for (const row of activities) {
    if (!SUCCESSFUL_SEND_EVENTS.includes(String(row.eventType || ''))) continue;
    const occurredDay = row.occurredAt
      ? new Date(row.occurredAt).toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE }) : '';
    if (dayKey && occurredDay !== dayKey) continue;
    const eventKey = String(row.eventId || `${row.leadId}:${row.eventType}:${row.occurredAt}:${row.metadata || ''}`);
    if (seen.has(eventKey)) continue;
    seen.add(eventKey);
    count++;
  }
  return count;
}

module.exports = {
  SUCCESSFUL_SEND_EVENTS, configuredSenders, observableSenders, allowedForLead, senderEvidence,
  sentSenderEvidence, SENDER_ATTRIBUTED_EVENTS, pinnedSenderId, chooseSender,
  senderCountsToday, successfulSendCountToday,
};
