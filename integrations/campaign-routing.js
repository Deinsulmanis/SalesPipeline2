'use strict';

const { CAMPAIGN_VERSIONS, CAMPAIGN_FAMILY, resolveLeadFamily } = require('./campaign-versions');
const { staffingSendBlockReason, isStaffingLead } = require('./staffing-launch-gate');
const { STAFFING_CAMPAIGN, STAFFING_CAMPAIGN_2, STAFFING_CAMPAIGN_V2, STAFFING_CAMPAIGN_V4, STAFFING_CAMPAIGN_C4, isStaffingCampaignVersionId,
  staffingV2SendBlock, staffingV4SendBlock, campaign4SendBlock } = require('./staffing-campaign');
const { hasStaffingHoldMarker } = require('./staffing-hold');
const { isStaffingOnlySender } = require('./gmail-inbox-registry');
const { getClient } = require('./clients/registry');
const { clientCampaign, clientTemplate, clientLeadType, campaignSendable } = require('./clients/campaigns');
const { checkClientConsistency, resolveLeadClient } = require('./clients/ownership');
const { clientSendBlock, clientPreparationBlock } = require('./clients/send-policy');
const { outreachBlockForLead, RETIRED_OFFERS } = require('./lead-archive');
const { INSURANCE_CAMPAIGN_1, insuranceSendBlock, insuranceQueueBlock } = require('./insurance-campaign');
const { COMMERCIAL_ROOFING, commercialRoofingSendBlock, commercialRoofingQueueBlock } = require('./commercial-roofing-campaign');
const { SECURITY_FIRMS, securityFirmsSendBlock, securityFirmsQueueBlock } = require('./security-firms-campaign');
const { reengagementStaffingSendBlock, reengagementStaffingQueueBlock } = require('./reengagement-staffing-campaign');

const EMAIL_TEMPLATES = Object.freeze([
  Object.freeze({ id: STAFFING_CAMPAIGN.emailTemplateId, name: STAFFING_CAMPAIGN.name,
    niche: STAFFING_CAMPAIGN.niche, ready: STAFFING_CAMPAIGN.ready, sequenceSteps: 3,
    reason: '' }),
  // Campaign 2 sends V2's copy from each lead's sealed profile (staffing-campaign.js).
  Object.freeze({ id: STAFFING_CAMPAIGN_2.emailTemplateId, name: STAFFING_CAMPAIGN_2.name,
    niche: STAFFING_CAMPAIGN_2.niche, ready: STAFFING_CAMPAIGN_2.ready, sequenceSteps: 3, reason: '' }),
  // Staffing V2's copy: ready only once V2 is live (staffing-campaign.js).
  Object.freeze({ id: STAFFING_CAMPAIGN_V2.emailTemplateId, name: STAFFING_CAMPAIGN_V2.name,
    niche: STAFFING_CAMPAIGN_V2.niche, sequenceSteps: 3,
    get ready() { return STAFFING_CAMPAIGN_V2.ready; },
    get reason() { return STAFFING_CAMPAIGN_V2.ready ? '' : `${STAFFING_CAMPAIGN_V2.name} is registered but not live yet`; } }),
  // Staffing V4's copy: ready only once V4 is live (staffing-campaign.js).
  Object.freeze({ id: STAFFING_CAMPAIGN_V4.emailTemplateId, name: STAFFING_CAMPAIGN_V4.name,
    niche: STAFFING_CAMPAIGN_V4.niche, sequenceSteps: 3,
    get ready() { return STAFFING_CAMPAIGN_V4.ready; },
    get reason() { return STAFFING_CAMPAIGN_V4.ready ? '' : `${STAFFING_CAMPAIGN_V4.name} is registered but not live yet`; } }),
  // Campaign 4 (HOLD Company Test): ready only while Campaign 4 is live.
  Object.freeze({ id: STAFFING_CAMPAIGN_C4.emailTemplateId, name: STAFFING_CAMPAIGN_C4.name,
    niche: STAFFING_CAMPAIGN_C4.niche, sequenceSteps: 3,
    get ready() { return STAFFING_CAMPAIGN_C4.ready; },
    get reason() { return STAFFING_CAMPAIGN_C4.ready ? '' : `${STAFFING_CAMPAIGN_C4.name} is registered but not live yet`; } }),
  // Insurance Campaign 1 (insurance-campaign.js): its own lead type, not staffing.
  // Not ready while the campaign is paused; a lead still needs its assigned copy.
  // queueReady: queueing open, sending paused (validateRoute preparation only).
  Object.freeze({ id: INSURANCE_CAMPAIGN_1.emailTemplateId, name: INSURANCE_CAMPAIGN_1.name,
    niche: INSURANCE_CAMPAIGN_1.niche, sequenceSteps: 3,
    get ready() { return INSURANCE_CAMPAIGN_1.ready; },
    get queueReady() { return INSURANCE_CAMPAIGN_1.queueReady; },
    get reason() { return INSURANCE_CAMPAIGN_1.ready ? '' : `${INSURANCE_CAMPAIGN_1.name} is paused`; } }),
  // Commercial Roofing (commercial-roofing-campaign.js): its own lead type. Not
  // ready while the campaign is paused; queueable while its queue is open.
  Object.freeze({ id: COMMERCIAL_ROOFING.emailTemplateId, name: COMMERCIAL_ROOFING.name,
    niche: COMMERCIAL_ROOFING.niche, sequenceSteps: 3,
    get ready() { return COMMERCIAL_ROOFING.ready; },
    get queueReady() { return COMMERCIAL_ROOFING.queueReady; },
    get reason() { return COMMERCIAL_ROOFING.ready ? '' : `${COMMERCIAL_ROOFING.name} is paused`; } }),
  // Security Firms Campaign (security-firms-campaign.js): its own lead type.
  // Not ready while the campaign is paused; queueable while its queue is open.
  Object.freeze({ id: SECURITY_FIRMS.emailTemplateId, name: SECURITY_FIRMS.name,
    niche: SECURITY_FIRMS.niche, sequenceSteps: 3,
    get ready() { return SECURITY_FIRMS.ready; },
    get queueReady() { return SECURITY_FIRMS.queueReady; },
    get reason() { return SECURITY_FIRMS.ready ? '' : `${SECURITY_FIRMS.name} is paused`; } }),
  // Retired with the dental offer (lead-archive RETIRED_OFFERS). Kept registered
  // so historical sends still resolve their copy; never ready again.
  Object.freeze({ id: 'dental-guarantee-v1', name: 'Dental guarantee pitch', niche: 'dental', ready: false, sequenceSteps: 3,
    reason: 'The dental offer is retired; dental email copy can no longer be sent' }),
  // Retired with the roofing offer (2026-09-30). Registered for history only;
  // no environment flag can make it ready again.
  Object.freeze({
    id: 'roofing-survey-v1', name: 'Roofing survey — reply first', niche: 'roofing',
    ready: false,
    reason: 'The roofing offer is retired; roofing survey copy can no longer be sent',
    sequenceSteps: 1, profile: 'roofing_survey_reply_first',
  }),
]);

/**
 * The canonical lead types the CRM recognises.
 *
 * One canonical id is stored; aliases exist only so legacy and human-entered
 * spellings normalise onto it. UI labels come from here too, so a lead type
 * cannot be added to one dropdown and forgotten in another.
 */
const LEAD_TYPES = Object.freeze([
  Object.freeze({ id: 'dental', label: 'Dental',
    aliases: Object.freeze(['dentist', 'dentists', 'dental clinic', 'dental']) }),
  Object.freeze({ id: 'roofing', label: 'Roofing',
    aliases: Object.freeze(['roofer', 'roofers', 'roofing company', 'roofing']) }),
  Object.freeze({ id: 'industrial_staffing', label: 'Staffing Agency',
    aliases: Object.freeze(['industrial_staffing', 'industrial staffing', 'staffing',
      'staffing_agency', 'staffing agency']) }),
]);
const LEAD_TYPE_IDS = Object.freeze(LEAD_TYPES.map(type => type.id));

/**
 * The lead types of ScaleLab's own campaigns that are not part of the legacy
 * import's LEAD_TYPES (Insurance Campaign 1, Commercial Roofing, Security
 * Firms Campaign). Each is stored as its campaign's exact niche. Listed for the
 * queue dialog's routing options only, so a version whose queue is open can be
 * chosen there; the import and its dropdowns are unchanged.
 */
const CAMPAIGN_LEAD_TYPES = Object.freeze([INSURANCE_CAMPAIGN_1, COMMERCIAL_ROOFING, SECURITY_FIRMS]
  .map(campaign => Object.freeze({ id: campaign.niche, label: campaign.nicheLabel })));
const ROUTING_LEAD_TYPE_IDS = Object.freeze([...LEAD_TYPE_IDS, ...CAMPAIGN_LEAD_TYPES.map(type => type.id)]);

function normalizeNiche(value) {
  const niche = String(value || '').trim().toLowerCase();
  // Managed-client lead types (clients/campaigns.js) normalise too, but stay
  // out of LEAD_TYPES: the legacy import and its dropdowns remain ScaleLab's.
  const clientType = clientLeadType(niche);
  if (clientType) return clientType.id;
  const match = LEAD_TYPES.find(type => type.id === niche || type.aliases.includes(niche));
  // Unknown values pass through unchanged rather than defaulting to a niche;
  // downstream validation refuses them.
  return match ? match.id : niche;
}

/** Human-facing name for a canonical lead type; unknown ids render as themselves. */
function leadTypeLabel(value) {
  const id = normalizeNiche(value);
  return (LEAD_TYPES.find(type => type.id === id) || {}).label || id;
}

function isKnownLeadType(value) {
  return LEAD_TYPE_IDS.includes(normalizeNiche(value));
}

function templateById(id) {
  return EMAIL_TEMPLATES.find(template => template.id === String(id || '').trim()) || clientTemplate(id) || null;
}

// Every route names one client end to end: the lead's own fields, the sender,
// the template and the campaign. The inbox rows callers pass may omit clientId
// (legacy callers may omit it), so the sender is resolved by id from the
// configured registry in that case, never assumed.
function routeClientVerdict({ lead = null, niche, inbox, emailTemplateId, campaignVersionId }) {
  const hasClient = inbox && Object.prototype.hasOwnProperty.call(inbox, 'clientId');
  return checkClientConsistency({
    lead: { ...(lead || {}), leadNiche: niche, emailTemplateId, senderInboxId: '' },
    ...(hasClient ? { sender: inbox } : { senderInboxId: inbox?.id || '' }),
    templateId: emailTemplateId, campaignId: campaignVersionId || lead?.intendedCampaignVersion || '',
  });
}

// A version that can take queued leads: active; or approved, for staffing (its
// launch gate decides delivery); or a paused campaign whose queue is open
// (queueing only: its send block still refuses every lead).
function versionQueueable(version) {
  return version.status === 'active'
    || (isStaffingCampaignVersionId(version.id) && version.status === 'approved')
    || version.queueOpen === true;
}

function campaignVersionsForRoute({ niche, emailTemplateId = '' } = {}) {
  const normalizedNiche = normalizeNiche(niche);
  return Object.values(CAMPAIGN_VERSIONS).filter(version => versionQueueable(version)
    && version.niche === normalizedNiche
    && (!emailTemplateId || version.emailTemplateId === emailTemplateId));
}

function validateCampaignVersionRoute({ niche, emailTemplateId, campaignVersionId } = {}) {
  const managed = clientCampaign(campaignVersionId);
  if (managed) {
    const sendable = campaignSendable(managed);
    if (!sendable.ok) return { ok: false, reason: sendable.reason };
    if (managed.leadType !== normalizeNiche(niche)) return { ok: false, reason: `${managed.label} cannot be used for ${normalizeNiche(niche)} leads` };
    if (managed.emailTemplateId !== String(emailTemplateId || '').trim()) return { ok: false, reason: `${managed.label} does not use the selected email copy` };
    return { ok: true, version: { id: managed.id, label: managed.label, niche: managed.leadType, emailTemplateId: managed.emailTemplateId, clientId: managed.clientId } };
  }
  const version = CAMPAIGN_VERSIONS[String(campaignVersionId || '').trim()];
  if (!version || !versionQueueable(version)) return { ok: false, reason: 'An approved registered campaign version is required' };
  const normalizedNiche = normalizeNiche(niche);
  if (version.niche !== normalizedNiche) return { ok: false, reason: `${version.label} cannot be used for ${normalizedNiche} leads` };
  if (version.emailTemplateId !== String(emailTemplateId || '').trim()) return { ok: false, reason: `${version.label} does not use the selected email copy` };
  return { ok: true, version };
}

// A lead type whose offer is retired can never be routed, queued or balanced.
function retiredLeadType(niche) {
  return RETIRED_OFFERS.find(offer => offer.leadType === niche) || null;
}

// validateRoute serves queueing and sender balancing, never delivery.
// `preparation` lets a managed client's operationally ready inbox take a route
// while the client's final send authorization is off; delivery re-checks
// sendEligible and the client send gate at send time.
function validateRoute({ niche, senderInboxId, emailTemplateId, inboxes = [], requireReady = true, lead = null, campaignVersionId = '', preparation = false } = {}) {
  const normalizedNiche = normalizeNiche(niche);
  const template = templateById(emailTemplateId);
  const inbox = inboxes.find(item => item.id === senderInboxId);
  if (!normalizedNiche) return { ok: false, reason: 'Lead niche is required' };
  if (!inbox) return { ok: false, reason: 'A registered sending inbox is required' };
  if (!inbox.sendEligible && !(preparation && inbox.preparationReady === true)) return { ok: false, reason: `${inbox.email} is not eligible to send` };
  if (!inbox.deliveryImplemented) return { ok: false, reason: `${inbox.email} is connected but sender routing is not active yet` };
  const owner = routeClientVerdict({ lead, niche: normalizedNiche, inbox, emailTemplateId, campaignVersionId });
  if (!owner.ok) return { ok: false, code: owner.code, reason: owner.reason };
  if (isStaffingOnlySender(inbox) && normalizedNiche !== STAFFING_CAMPAIGN.niche) {
    return { ok: false, reason: `${inbox.email} is reserved for staffing agency leads` };
  }
  // A lead type whose offer is retired, or an archived lead, is never routed.
  const retired = retiredLeadType(normalizedNiche);
  if (retired) return { ok: false, code: 'offer_retired', reason: `The ${retired.label} offer is retired; ${normalizedNiche} leads cannot be routed` };
  const leadBlock = lead ? outreachBlockForLead(lead) : null;
  if (leadBlock) return { ok: false, code: leadBlock.code, reason: leadBlock.reason };
  // An Insurance Campaign 1 lead is routed only as itself, with assigned copy
  // and the owner's SEND_READY approval. This route is queueing, never
  // delivery: the queue block admits a paused campaign whose queue is open,
  // and routedLeadReady (the send path) still applies the send block.
  const routed = lead ? { ...lead, leadNiche: normalizedNiche, emailTemplateId, intendedCampaignVersion: campaignVersionId || lead.intendedCampaignVersion } : null;
  const insuranceBlock = routed ? insuranceQueueBlock(routed) : null;
  if (insuranceBlock) return { ok: false, code: 'insurance_campaign_1_held', reason: insuranceBlock };
  // A Commercial Roofing lead likewise.
  const roofingBlock = routed ? commercialRoofingQueueBlock(routed) : null;
  if (roofingBlock) return { ok: false, code: 'commercial_roofing_held', reason: roofingBlock };
  // A Security Firms Campaign lead likewise.
  const securityBlock = routed ? securityFirmsQueueBlock(routed) : null;
  if (securityBlock) return { ok: false, code: 'security_firms_held', reason: securityBlock };
  // A Re-engagement Staffing Campaign lead likewise (its queue is closed).
  const reengagementBlock = routed ? reengagementStaffingQueueBlock(routed) || reengagementStaffingQueueBlock(lead) : null;
  if (reengagementBlock) return { ok: false, code: 'reengagement_staffing_held', reason: reengagementBlock };
  if (!template) return { ok: false, reason: 'A registered email template is required' };
  if (template.niche !== normalizedNiche) return { ok: false, reason: `${template.name} cannot be used for ${normalizedNiche} leads` };
  // Queueing (preparation) may use a paused campaign's copy whose queue is
  // open; nothing else changes what "ready" means.
  if (requireReady && !template.ready && !(preparation && template.queueReady === true)) {
    return { ok: false, reason: template.reason || `${template.name} is not ready` };
  }
  return { ok: true, niche: normalizedNiche, inbox, template, clientId: owner.clientId };
}

// A managed client's lead is ready only through its own campaign registry;
// the legacy family resolver knows nothing about it and must not decide it.
// `preparation` judges launch readiness: every check except the client's
// final send authorization (CLIENT_SENDING_AUTHORIZED). Send selection never
// passes it.
function managedLeadReady(lead, clientId, env, { preparation = false } = {}) {
  const client = getClient(clientId);
  if (!lead.leadNiche || !lead.senderInboxId || !lead.emailTemplateId || !lead.intendedCampaignVersion) {
    return { ok: false, reason: 'routing assignment is incomplete' };
  }
  const owner = checkClientConsistency({ lead, expectedClientId: client.id });
  if (!owner.ok) return { ok: false, code: owner.code, reason: owner.reason };
  const campaign = clientCampaign(lead.intendedCampaignVersion);
  if (!campaign) return { ok: false, reason: `campaign ${lead.intendedCampaignVersion} is not registered` };
  const sendable = campaignSendable(campaign);
  if (!sendable.ok) return { ok: false, code: sendable.code, reason: sendable.reason };
  const template = clientTemplate(lead.emailTemplateId);
  if (!template || template.id !== campaign.emailTemplateId) return { ok: false, reason: 'email template does not match the campaign' };
  if (template.niche !== normalizeNiche(lead.leadNiche)) return { ok: false, reason: 'email template does not match lead niche' };
  const blocked = preparation ? clientPreparationBlock(client.id) : clientSendBlock(client.id, env);
  if (blocked) return { ok: false, code: blocked.code, reason: blocked.reason };
  return { ok: true, legacy: false, template, clientId: client.id };
}

function routedLeadReady(lead, env = process.env, { preparation = false } = {}) {
  // Archived leads and retired offers first, before ownership and before the
  // legacy bypass below: a legacy dental row has no routing fields at all, and
  // "legacy: true" must never mean "sendable" for an offer that no longer exists.
  const archiveBlock = outreachBlockForLead(lead);
  if (archiveBlock) return { ok: false, code: archiveBlock.code, reason: archiveBlock.reason };
  // Insurance Campaign 1 next, BEFORE the legacy bypass below: it is not a
  // staffing lead, so without this an insurance row that lost its routing flag
  // would count as a legacy "ready" row. Awaiting copy, paused or not
  // SEND_READY: held, never sent as anything else.
  const insuranceBlock = insuranceSendBlock(lead);
  if (insuranceBlock) return { ok: false, code: 'insurance_campaign_1_held', reason: insuranceBlock };
  // Commercial Roofing likewise, before the legacy bypass: awaiting copy or
  // paused, held, never sent as anything else.
  const roofingBlock = commercialRoofingSendBlock(lead);
  if (roofingBlock) return { ok: false, code: 'commercial_roofing_held', reason: roofingBlock };
  // Security Firms Campaign likewise, before the legacy bypass.
  const securityBlock = securityFirmsSendBlock(lead);
  if (securityBlock) return { ok: false, code: 'security_firms_held', reason: securityBlock };
  // Re-engagement Staffing Campaign likewise, before the legacy bypass: no send path yet.
  const reengagementBlock = reengagementStaffingSendBlock(lead);
  if (reengagementBlock) return { ok: false, code: 'reengagement_staffing_held', reason: reengagementBlock };
  // Client ownership first: a lead whose fields name two clients, or that
  // carries another client's sender, is refused before any legacy bypass.
  const ownerOfLead = resolveLeadClient(lead);
  if (!ownerOfLead.ok) return { ok: false, code: ownerOfLead.code, reason: ownerOfLead.reason };
  if (!getClient(ownerOfLead.clientId).isDefault) return managedLeadReady(lead, ownerOfLead.clientId, env, { preparation });
  if (String(lead.senderInboxId || '').trim()) {
    const senderOwner = checkClientConsistency({ lead });
    if (!senderOwner.ok) return { ok: false, code: senderOwner.code, reason: senderOwner.reason };
  }
  // Staffing is a post-routing campaign: it has never had unrouted production
  // rows, so it may not use the legacy bypass that exists for old dental and
  // roofing records. A staffing row without explicit routing is refused.
  const staffing = isStaffingLead(lead);
  if (staffing && hasStaffingHoldMarker(lead)) return { ok: false, reason: 'staffing hold requires explicit reviewed release' };
  if (!staffing && String(lead.routingRequired || '').toLowerCase() !== 'true') return { ok: true, legacy: true };
  if (!lead.leadNiche || !lead.senderInboxId || !lead.emailTemplateId) return { ok: false, reason: 'routing assignment is incomplete' };
  const resolved = resolveLeadFamily(lead);
  if (!resolved.confident || resolved.family === CAMPAIGN_FAMILY.UNROUTED) {
    return { ok: false, reason: resolved.reason || 'unknown or ambiguous niche' };
  }
  const blocked = staffingSendBlockReason(lead, env);
  if (blocked) return { ok: false, reason: blocked };
  const template = templateById(lead.emailTemplateId);
  if (!template?.ready) return { ok: false, reason: template?.reason || 'email template is unavailable' };
  if (template.niche !== normalizeNiche(lead.leadNiche)) return { ok: false, reason: 'email template does not match lead niche' };
  // A V2-marked lead is sent only as a complete, live V2 lead with structured
  // roles + market; anything less is held here, never re-routed to V1.
  const v2Block = staffingV2SendBlock(lead);
  if (v2Block) return { ok: false, reason: v2Block };
  // Likewise V4: a sealed, SEND_READY profile with a selected variant, V4 live.
  const v4Block = staffingV4SendBlock(lead);
  if (v4Block) return { ok: false, reason: v4Block };
  // And Campaign 4: a sealed, SEND_READY Campaign 4 profile, Campaign 4 live.
  const c4Block = campaign4SendBlock(lead);
  if (c4Block) return { ok: false, reason: c4Block };
  return { ok: true, legacy: false, template };
}

module.exports = {
  EMAIL_TEMPLATES, LEAD_TYPES, LEAD_TYPE_IDS, CAMPAIGN_LEAD_TYPES, ROUTING_LEAD_TYPE_IDS, normalizeNiche, leadTypeLabel, isKnownLeadType,
  templateById, campaignVersionsForRoute, versionQueueable,
  validateCampaignVersionRoute, validateRoute, routedLeadReady,
};
