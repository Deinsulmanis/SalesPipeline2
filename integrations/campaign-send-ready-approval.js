'use strict';

/**
 * The owner's SEND_READY approval for Commercial Roofing, Insurance Campaign 1
 * and Security Firms Campaign leads (owner go-ahead 2026-12-10: "get all copy
 * versions assigned to each lead in each vertical and have the capability of
 * me queueing them").
 *
 * Pure planning plus one apply call, like the assign routes: reads nothing
 * itself, and the caller commits each patch through applyLeadChanges (one
 * compare-and-set per lead, then the Sheets mirror). The only field patched is
 * campaign_notes: the sealed profile is re-sealed with review_status moved from
 * REVIEW_READY to SEND_READY and nothing else changed, the one approval re-seal
 * each campaign's write guard allows (send-ready-approval-reseal.js).
 *
 *   { schema: 'campaign_send_ready_approval_v1', campaign_id, approved_by,
 *     all_review_ready: true }            every eligible REVIEW_READY lead
 *   { ..., lead_ids: ['...', ...] }       exactly these leads
 *
 * A lead is approved only when it is a never-contacted Import-stage lead of
 * that campaign with a verified profile at its own address, a VALID contact
 * status, assigned copy that renders, no suppression tag or open [MANUAL HOLD]
 * and an address that is not on the Suppression list. Every refusal is
 * reported with its code and nothing about that lead changes.
 *
 * Approval is not queueing and not sending: it never touches stage, sender,
 * template, version or step, never releases a marker, and the campaign's send
 * block still refuses every lead while the campaign is paused.
 */

const { sendSuppressionReason } = require('./pipeline-state');
const {
  COMMERCIAL_ROOFING, isCommercialRoofingMarked, commercialRoofingReadinessBlock, commercialRoofingCampaignNotesRefusal,
} = require('./commercial-roofing-campaign');
const commercialRoofingProfile = require('./commercial-roofing-profile');
const {
  INSURANCE_CAMPAIGN_1, isInsuranceMarked, insuranceReadinessBlock, insuranceCampaignNotesRefusal,
} = require('./insurance-campaign');
const insuranceProfile = require('./insurance-campaign-1-profile');
const {
  SECURITY_FIRMS, isSecurityFirmsMarked, securityFirmsReadinessBlock, securityFirmsCampaignNotesRefusal,
} = require('./security-firms-campaign');
const securityFirmsProfile = require('./security-firms-profile');

const APPROVAL_SCHEMA = 'campaign_send_ready_approval_v1';
const MAX_LEAD_IDS = 2000;

const text = value => (value === null || value === undefined ? '' : String(value).trim());
const normalizeEmail = value => text(value).toLowerCase();
const neverContacted = lead => !text(lead.lastEmailedAt) && !text(lead.emailStatus) && !(Number(lead.emailStep) > 0);

// One adapter per campaign: how to read and re-seal its profile, its write
// guard, the checks queueing and sending share, and the facets to tally.
const ADAPTERS = Object.freeze({
  [COMMERCIAL_ROOFING.id]: Object.freeze({
    campaign: COMMERCIAL_ROOFING,
    isMarked: isCommercialRoofingMarked,
    read: lead => commercialRoofingProfile.readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id }),
    serialize: commercialRoofingProfile.serializeCommercialRoofingProfile,
    reviewStatus: commercialRoofingProfile.REVIEW_STATUS,
    notesRefusal: commercialRoofingCampaignNotesRefusal,
    readinessBlock: commercialRoofingReadinessBlock,
    facets: read => ({ tier: read.signals ? read.signals.priority_tier : '', opener: read.vars ? read.vars.opener_rule : '' }),
  }),
  [INSURANCE_CAMPAIGN_1.id]: Object.freeze({
    campaign: INSURANCE_CAMPAIGN_1,
    isMarked: isInsuranceMarked,
    read: lead => insuranceProfile.readInsuranceProfile(lead, { campaignId: INSURANCE_CAMPAIGN_1.id }),
    serialize: insuranceProfile.serializeInsuranceProfile,
    reviewStatus: insuranceProfile.REVIEW_STATUS,
    notesRefusal: insuranceCampaignNotesRefusal,
    readinessBlock: insuranceReadinessBlock,
    facets: read => ({ tier: read.sequenceVars ? read.sequenceVars.tier : '', opener: read.sequenceVars ? read.sequenceVars.opener_rule : '' }),
  }),
  [SECURITY_FIRMS.id]: Object.freeze({
    campaign: SECURITY_FIRMS,
    isMarked: isSecurityFirmsMarked,
    read: lead => securityFirmsProfile.readSecurityFirmsProfile(lead, { campaignId: SECURITY_FIRMS.id }),
    serialize: securityFirmsProfile.serializeSecurityFirmsProfile,
    reviewStatus: securityFirmsProfile.REVIEW_STATUS,
    notesRefusal: securityFirmsCampaignNotesRefusal,
    readinessBlock: securityFirmsReadinessBlock,
    facets: read => ({ tier: read.vars ? read.vars.tier : '', opener: read.vars ? read.vars.opener_rule : '' }),
  }),
});
const APPROVABLE_CAMPAIGN_IDS = Object.freeze(Object.keys(ADAPTERS));

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'invalid_payload' });
}

function validateApprovalPayload(payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) invalid('payload must be an object');
  if (payload.schema !== APPROVAL_SCHEMA) invalid(`schema must be ${APPROVAL_SCHEMA}`);
  const adapter = ADAPTERS[text(payload.campaign_id)];
  if (!adapter) invalid(`campaign_id must be one of ${APPROVABLE_CAMPAIGN_IDS.join(', ')}`);
  if (!text(payload.approved_by)) invalid('approved_by is required');
  const all = payload.all_review_ready === true;
  const hasIds = payload.lead_ids !== undefined;
  if (all === hasIds) invalid('give exactly one of all_review_ready: true or lead_ids');
  let leadIds = null;
  if (hasIds) {
    if (!Array.isArray(payload.lead_ids) || !payload.lead_ids.length) invalid('lead_ids must be a non-empty array');
    if (payload.lead_ids.length > MAX_LEAD_IDS) invalid(`at most ${MAX_LEAD_IDS} lead_ids per request`);
    leadIds = payload.lead_ids.map(text);
    if (leadIds.some(id => !id)) invalid('every lead_id must be non-empty');
  }
  return { adapter, approvedBy: text(payload.approved_by).slice(0, 80), leadIds };
}

/** Pure: the patch for every lead that would be approved, and why the rest are refused or unchanged. */
function planSendReadyApproval(payload, { leads = [], suppressedEmails = new Set() } = {}) {
  const request = validateApprovalPayload(payload);
  const { adapter } = request;
  const campaignLeads = new Map();
  const duplicateIds = new Set();
  for (const lead of leads) {
    const id = text(lead.id);
    if (!id || !adapter.isMarked(lead)) continue;
    if (campaignLeads.has(id)) duplicateIds.add(id);
    else campaignLeads.set(id, lead);
  }
  const targets = request.leadIds || [...campaignLeads.keys()];
  const changes = [];
  const refusals = [];
  let unchanged = 0;
  const seen = new Set();
  for (const leadId of targets) {
    const refuse = (code, reason) => refusals.push({ leadId, code, reason });
    if (seen.has(leadId)) { refuse('duplicate_in_request', 'the lead is named twice in this request'); continue; }
    seen.add(leadId);
    const lead = campaignLeads.get(leadId);
    if (!lead) { refuse('lead_not_found', `no ${adapter.campaign.name} lead has this lead_id`); continue; }
    if (duplicateIds.has(leadId)) { refuse('ambiguous_identity', 'more than one row has this lead_id'); continue; }
    const read = adapter.read(lead);
    if (!read.ok) { refuse('profile_unreadable', read.detail || read.reason); continue; }
    const profile = read.profile;
    if (read.awaitingCopy || !read.variant) { refuse('awaiting_copy', 'no copy variant is assigned'); continue; }
    if (profile.review_status === adapter.reviewStatus.SEND) { unchanged += 1; continue; }
    if (profile.review_status !== adapter.reviewStatus.REVIEW) { refuse('not_review_ready', `review status is ${profile.review_status || '(blank)'}`); continue; }
    if (!neverContacted(lead) || text(lead.stage) !== 'Import') { refuse('lead_not_editable', 'only a never-contacted Import-stage lead can be approved'); continue; }
    if (normalizeEmail(profile.email) !== normalizeEmail(lead.email)) { refuse('identity_mismatch', 'the profile belongs to another address'); continue; }
    const suppressed = sendSuppressionReason(lead, { suppressedEmails });
    if (suppressed) { refuse('held_or_suppressed', suppressed); continue; }
    if (profile.contact_status !== 'VALID') { refuse('contact_not_valid', `contact status is ${profile.contact_status || '(blank)'}`); continue; }
    let campaignNotes;
    try { campaignNotes = adapter.serialize({ ...profile, review_status: adapter.reviewStatus.SEND }); }
    catch (error) { refuse('profile_invalid', error.message); continue; }
    const notesRefusal = adapter.notesRefusal(lead, campaignNotes);
    if (notesRefusal) { refuse('notes_refused', notesRefusal); continue; }
    // The approved lead must pass every check queueing and sending share.
    const stillBlocked = adapter.readinessBlock({ ...lead, campaign_notes: campaignNotes });
    if (stillBlocked) { refuse('not_queueable', stillBlocked); continue; }
    const facets = adapter.facets(read);
    changes.push({
      leadId,
      to: { reviewStatus: adapter.reviewStatus.SEND, copyVersion: read.copyVersion, tier: facets.tier || '', openerRule: facets.opener || '',
        catchAll: profile.catch_all === 'true' },
      expectedState: {
        campaign: String(lead.campaign || ''), campaign_notes: String(lead.campaign_notes || ''), stage: String(lead.stage || ''),
        emailStep: String(lead.emailStep || ''), senderInboxId: String(lead.senderInboxId || ''),
      },
      patch: { campaign_notes: campaignNotes },
    });
  }
  return { request, changes, unchanged, refusals, campaignLeads: campaignLeads.size };
}

const tally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});

/** The approval. `dryRun` (the default) writes nothing. Counts and lead ids only: no names or addresses. */
async function approveSendReady({ payload, dryRun = true, readCorpus, applyChanges } = {}) {
  if (!readCorpus || !applyChanges) throw new Error('SEND_READY approval requires readCorpus and applyChanges');
  validateApprovalPayload(payload);
  const corpus = await readCorpus();
  const plan = planSendReadyApproval(payload, corpus);
  let outcomes = [];
  if (!dryRun && plan.changes.length) {
    // No marker is ever released here: a hold, opt-out or bounce stays exactly as it is.
    outcomes = await applyChanges(plan.changes.map(item => ({ leadId: item.leadId, patch: item.patch, expectedState: item.expectedState })));
  }
  const { campaign } = plan.request.adapter;
  return {
    dryRun: Boolean(dryRun), campaignId: campaign.id, campaign: campaign.name, approvedBy: plan.request.approvedBy,
    campaignLeads: plan.campaignLeads,
    planned: plan.changes.length, unchanged: plan.unchanged, refused: plan.refusals.length,
    written: outcomes.filter(outcome => outcome.status === 'succeeded').length,
    notWritten: outcomes.filter(outcome => outcome.status !== 'succeeded').length,
    byTier: tally(plan.changes, item => item.to.tier),
    byOpenerRule: tally(plan.changes, item => item.to.openerRule),
    catchAll: plan.changes.filter(item => item.to.catchAll).length,
    refusalsByCode: tally(plan.refusals, item => item.code),
    refusals: plan.refusals,
    outcomes: outcomes.map(outcome => ({ leadId: outcome.leadId, status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) })),
  };
}

module.exports = { APPROVAL_SCHEMA, APPROVABLE_CAMPAIGN_IDS, MAX_LEAD_IDS, validateApprovalPayload, planSendReadyApproval, approveSendReady };
