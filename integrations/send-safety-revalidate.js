'use strict';

const { sendSuppressionReason } = require('./pipeline-state');
const { sendCalendarVerdict } = require('./send-calendar');
const { staffingSendBlockReason } = require('./staffing-launch-gate');
const { insuranceSendBlock } = require('./insurance-campaign');
const { commercialRoofingSendBlock } = require('./commercial-roofing-campaign');
const { securityFirmsSendBlock } = require('./security-firms-campaign');
const { reengagementStaffingSendBlock, isReengagementStaffingMarked, MOVABLE_STAGES } = require('./reengagement-staffing-campaign');
const { NON_COLD_STAGES } = require('./automation-ownership');
const { sendAuthorization } = require('./send-authorization');
const { checkClientConsistency, resolveLeadClient } = require('./clients/ownership');
const { clientSendBlock } = require('./clients/send-policy');
const { evaluateScopedSuppression } = require('./clients/suppression');
const { outreachBlockForLead } = require('./lead-archive');
const { providerVerdict, coldDeliveryVerdict, isProspectingSend, recipientValidityVerdict } = require('./cold-delivery-policy');

const REENGAGEMENT_PURPOSE = 'reengagement_staffing';

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function suppressionCode(reason) {
  if (reason === '[MANUAL HOLD]') return 'manual_hold';
  if (reason === '[REPLY: Unsubscribed]') return 'unsubscribed';
  if (reason === '[REPLY: Not Interested]') return 'not_interested';
  if (String(reason || '').startsWith('[BOUNCED')) return 'bounced';
  if (String(reason || '').startsWith('[ARCHIVED')) return 'archived';
  if (reason === 'suppression-list') return 'suppressed';
  return 'suppressed';
}

function terminalReason(current, { purpose = 'cold' } = {}) {
  if (purpose === 'warm' || purpose === 'human_reply') return null;
  const status = String(current.emailStatus || '').trim().toLowerCase();
  // The Re-engagement Staffing journey mails rows V1 finished with (Done, or
  // Contacted where V1 stopped early). A reply or any other stage ends it.
  if (purpose === REENGAGEMENT_PURPOSE) {
    if (status === 'replied') return { code: 'terminal_state', reason: 'emailStatus is replied' };
    if (!MOVABLE_STAGES.includes(String(current.stage || '').trim())) {
      return { code: 'terminal_state', reason: `stage ${current.stage || '(blank)'} is not a re-engagement stage` };
    }
    return null;
  }
  if (status === 'replied' || status === 'done') {
    return { code: 'terminal_state', reason: `emailStatus is ${status}` };
  }
  const stage = String(current.stage || '').trim().toLowerCase();
  if (purpose === 'sequence') {
    if (stage === 'unsub' || stage === 'unsubscribed' || stage === 'done') {
      return { code: 'terminal_state', reason: `stage ${current.stage} is not sendable` };
    }
    return null;
  }
  if (NON_COLD_STAGES.includes(stage)) {
    return { code: 'terminal_state', reason: `stage ${current.stage} is not sendable` };
  }
  return null;
}

/**
 * Fresh send-safety subset shared with the warm-path last-moment revalidate.
 * PURE against already-loaded durable rows. Does not send.
 *
 * purpose:
 *   cold     — ordinary Gmail / Smartlead enqueue
 *   sequence — stage-sequence follow-up (pipeline stages may be non-cold)
 *   warm     — identity + suppression + staffing only (caller keeps extra hold/booking checks)
 *   human_reply — as warm, but a [MANUAL HOLD] alone does not refuse (owner-initiated
 *              reply-screen Send only; opt-out, bounce, suppression and archive still refuse)
 *   reengagement_staffing — the Re-engagement Staffing journey only
 *              (reengagement-staffing-send.js); every other lead is refused it
 */
function evaluateFreshSendSafety(lead, current, suppressedEmails, {
  purpose = 'cold', env = process.env, senderInboxId = '', senders, clientSuppression, step, now,
} = {}) {
  if (!lead || !lead.id) {
    return { allowed: false, code: 'invalid_identity', reason: 'lead identity is missing' };
  }
  // The journey's purpose belongs to Re-engagement Staffing leads alone.
  if (purpose === REENGAGEMENT_PURPOSE && (!isReengagementStaffingMarked(lead) || (current && !isReengagementStaffingMarked(current)))) {
    return { allowed: false, code: 'reengagement_purpose_refused', reason: 'only a Re-engagement Staffing Campaign lead may be sent for its journey' };
  }
  // Re-engagement Staffing Campaign first (the staffing gate also refuses it, under
  // a staffing code), with its own codes. Only its journey and the owner's
  // reply-screen send pass, each by its own purpose (reengagement-staffing-campaign.js).
  const campaignOptions = { purpose, env, step, senderInboxId, now };
  const reengagementCode = purpose === 'warm' ? 'reengagement_staffing_reply_by_person' : 'reengagement_staffing_held';
  const reengagement = reengagementStaffingSendBlock(lead, campaignOptions);
  if (reengagement) return { allowed: false, code: reengagementCode, reason: reengagement };
  const staffing = staffingSendBlockReason(lead, env, now === undefined ? Date.now() : now, campaignOptions);
  if (staffing) return { allowed: false, code: 'staffing_launch_paused', reason: staffing };
  // Insurance Campaign 1 has its own gate (it is not a staffing lead): no
  // assigned copy, paused or not SEND_READY refuses every purpose.
  const insurance = insuranceSendBlock(lead);
  if (insurance) return { allowed: false, code: 'insurance_campaign_1_held', reason: insurance };
  // Commercial Roofing likewise: awaiting copy or paused refuses every purpose.
  const roofing = commercialRoofingSendBlock(lead);
  if (roofing) return { allowed: false, code: 'commercial_roofing_held', reason: roofing };
  // Security Firms Campaign likewise: awaiting copy or paused refuses every purpose.
  const security = securityFirmsSendBlock(lead);
  if (security) return { allowed: false, code: 'security_firms_held', reason: security };

  if (!current) {
    return { allowed: false, code: 'identity_changed', reason: 'lead is no longer in durable state' };
  }
  if (normalizeEmail(current.email) !== normalizeEmail(lead.email)) {
    return { allowed: false, code: 'identity_changed', reason: 'lead email changed since selection' };
  }

  const reengagementNow = reengagementStaffingSendBlock(current, campaignOptions);
  if (reengagementNow) return { allowed: false, code: reengagementCode, reason: reengagementNow };
  const staffingNow = staffingSendBlockReason(current, env, now === undefined ? Date.now() : now, campaignOptions);
  if (staffingNow) return { allowed: false, code: 'staffing_launch_paused', reason: staffingNow };
  const insuranceNow = insuranceSendBlock(current);
  if (insuranceNow) return { allowed: false, code: 'insurance_campaign_1_held', reason: insuranceNow };
  const roofingNow = commercialRoofingSendBlock(current);
  if (roofingNow) return { allowed: false, code: 'commercial_roofing_held', reason: roofingNow };
  const securityNow = securityFirmsSendBlock(current);
  if (securityNow) return { allowed: false, code: 'security_firms_held', reason: securityNow };

  // Client isolation on the row as it is NOW, plus the sender about to send:
  // lead == campaign == template == sender, or no send. Never repaired here.
  let owner;
  try {
    owner = checkClientConsistency({ lead: current, senderInboxId, senders });
  } catch (error) {
    return { allowed: false, code: 'client_ownership_unavailable', reason: error.message || 'client ownership could not be resolved' };
  }
  if (!owner.ok) return { allowed: false, code: owner.code, reason: owner.reason };
  const clientBlocked = clientSendBlock(owner.clientId, env);
  if (clientBlocked) return { allowed: false, code: clientBlocked.code, reason: clientBlocked.reason, clientId: owner.clientId };

  // Global suppression first — the existing verdict, codes unchanged — then
  // the client's own exclusions.
  // human_reply: the owner pressing Send on the reply screen. The routing hold
  // ([MANUAL HOLD]) exists precisely so a human owns this conversation, so it
  // is the ONE reason that does not refuse: suppression is evaluated on the
  // row with only that tag removed, so opt-out, bounce, the Suppression list
  // and archive still refuse. Nothing automated may use this purpose.
  const gated = purpose === 'human_reply'
    ? { ...current, notes: String(current.notes || '').split('[MANUAL HOLD]').join('') } : current;
  const suppressed = sendSuppressionReason(gated, {
    suppressedEmails: suppressedEmails instanceof Set ? suppressedEmails : new Set(),
  });
  if (suppressed) {
    return { allowed: false, code: suppressionCode(suppressed), reason: suppressed };
  }
  const scoped = evaluateScopedSuppression(gated, { clientId: owner.clientId, suppressedEmails: new Set(), clientEntries: clientSuppression });
  if (scoped) return { allowed: false, code: scoped.code, reason: scoped.reason, clientId: owner.clientId };

  const terminal = terminalReason(current, { purpose });
  if (terminal) return { allowed: false, ...terminal };

  // Archived leads and retired offers, for EVERY purpose — cold, sequence and
  // warm alike — as the last word before an allow. Asked of the row as it is
  // now and of the selected snapshot, so neither a stale selection nor a
  // restore that raced this send can pass. (An archive marker is already a
  // suppression above, coded 'archived'; this also covers the archived stage
  // on a warm send, which skips the terminal check.) A retired offer stays
  // blocked after a restore: this never reads the archive to decide the offer.
  const blocked = outreachBlockForLead(current, campaignOptions) || outreachBlockForLead(lead, campaignOptions);
  if (blocked) return { allowed: false, code: blocked.code, reason: blocked.reason };

  return { allowed: true, code: '', reason: '', current, clientId: owner.clientId };
}

async function loadFreshSendState(lead, deps) {
  if (typeof deps.loadFreshState === 'function') {
    const state = await deps.loadFreshState(lead.id);
    return {
      current: state && state.current,
      suppressedEmails: state && state.suppressedEmails,
    };
  }
  if (typeof deps.loadFreshLead !== 'function' || typeof deps.loadSuppressedEmails !== 'function') {
    throw new Error('fresh send revalidation is not configured');
  }
  const [current, suppressedEmails] = await Promise.all([
    deps.loadFreshLead(lead.id),
    deps.loadSuppressedEmails(),
  ]);
  return { current, suppressedEmails };
}

/**
 * Last-moment durable revalidation. Fail closed if the read fails.
 * Uses freshly loaded Sheets/Supabase state, never the run-start snapshot.
 */
async function revalidateFreshSendSafety(lead, deps = {}, options = {}) {
  const env = deps.env || options.env || process.env;
  try {
    const { current, suppressedEmails } = await loadFreshSendState(lead, deps);
    // The client's exclusions for the fresh row. A loader that fails reports
    // { available: false, error }, which refuses the send.
    let clientSuppression;
    const owner = current ? resolveLeadClient(current) : null;
    if (owner?.ok && typeof deps.loadClientSuppression === 'function') {
      clientSuppression = await deps.loadClientSuppression(owner.clientId, current);
    }
    return evaluateFreshSendSafety(lead, current, suppressedEmails, {
      ...options, env, senders: deps.senders || options.senders, clientSuppression,
    });
  } catch (error) {
    return {
      allowed: false,
      code: 'revalidation_unavailable',
      reason: error.message || 'fresh send revalidation failed',
    };
  }
}

/**
 * Process authorization + staffing + last-moment durable safety, in that order.
 * Call immediately before a provider send/enqueue. Does not itself send.
 */
async function guardProviderSend(lead, deps = {}, options = {}) {
  const env = deps.env || options.env || process.env;
  const auth = sendAuthorization(env);
  if (!auth.allowed) return auth;
  // Holiday send calendar (send-calendar.js): no prospecting send on a blackout
  // day, and no new Email 1 during the Email 1 freeze. Warm replies pass.
  const calendar = sendCalendarVerdict(typeof deps.now === 'function' ? deps.now() : Date.now(), options, env);
  if (!calendar.allowed) return calendar;
  const safety = await revalidateFreshSendSafety(lead, { ...deps, env }, options);
  // Prospecting (cold + stage-sequence + unknown purpose) gets the recipient-
  // provider / sender-pool gate. Warm replies to an existing conversation do
  // not. The purpose string is 'sequence' for stage sequences, so a 'cold'
  // equality check here would let them bypass google_only.
  if (!safety.allowed || !isProspectingSend(options.purpose)) return safety;
  return coldDeliveryGate(lead, deps, options, env, safety);
}

/**
 * Temporary recipient-provider policy (cold-delivery-policy.js) as the last
 * word on every prospecting send or enqueue (ordinary cold, stage-sequence,
 * Smartlead). The classification comes from the caller's classifier (normally
 * a cache read); none, or a failure, is UNKNOWN and refuses under google_only.
 * When the Gmail sender is named it must also be send-eligible and in the
 * Gmail-healthy pool.
 */
async function coldDeliveryGate(lead, deps, options, env, safety) {
  let classification = null;
  try {
    classification = typeof deps.classifyRecipient === 'function' ? await deps.classifyRecipient(lead.email) : null;
  } catch (_) { classification = null; }
  const validity = recipientValidityVerdict(lead.email, classification);
  if (!validity.allowed) {
    return { allowed: false, code: validity.code, reason: validity.reason, layer: 'recipient', domain: classification?.domain || '' };
  }
  const verdict = options.coldSender
    ? coldDeliveryVerdict({ sender: options.coldSender, classification, env })
    : providerVerdict(classification, env);
  if (!verdict.allowed) {
    return { allowed: false, code: verdict.code, reason: verdict.reason, layer: verdict.layer || 'recipient',
      provider: verdict.provider, domain: classification?.domain || '' };
  }
  return safety;
}

module.exports = {
  evaluateFreshSendSafety,
  revalidateFreshSendSafety,
  guardProviderSend,
};
