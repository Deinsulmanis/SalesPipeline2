'use strict';

/**
 * Security Firms Campaign (owner brief 2026-12-06): ScaleLab's own outreach to
 * independent US contract security guard and patrol firms that serve commercial
 * clients. Fully separate from every other campaign: its own id, label, family,
 * lead type, template, sealed profile schema and gate. Built paused exactly like
 * Commercial Roofing (commercial-roofing-campaign.js).
 *
 * Its identifiers contain none of the words the family keyword rules match on
 * ("staffing", "roof", "dent"), and campaign-versions.js familyFromText maps
 * exactly these identifiers to this campaign's own family first, so a Security
 * Firms lead never reads as a staffing, roofing or dental lead. Pinned by
 * test/security-firms-campaign.test.js.
 *
 * STATE: imported and paused. SECURITY_FIRMS_LIVE is false. The owner's
 * 3-email sequence exists (security-firms-copy.js, variant sequence_1) and the
 * copy assignment (security-firms-assign.js) may re-seal an uncontacted Import
 * lead's profile with its per-lead copy values and tier, as REVIEW_READY only.
 * securityFirmsSendBlock still refuses every Security Firms lead in the queue
 * route, in the one lead-write path, in routing and at the final gate, for
 * every purpose: a lead awaiting copy, an assigned lead awaiting the owner's
 * SEND_READY approval, the paused campaign, and finally the missing send path
 * (the agent has no Security Firms render branch or daily share yet). Those
 * are later, reviewed changes (docs/security-firms-campaign.md).
 *
 * Leaf-ish: requires its profile and copy modules (both leaves), so the gates
 * can require it. Rendering with the compliance footer lives in
 * security-firms-render.js.
 */

const {
  SF_SCHEMA_MARKER, SF_PROFILE_INTEGRITY_FAILED, REVIEW_STATUS,
  hasSecurityFirmsProfileMarker, readSecurityFirmsProfile,
  COPY_STATUS, IMPORTED_FIELDS,
} = require('./security-firms-profile');
const { copyVersionText, copyVarsProblem } = require('./security-firms-copy');
const { isSendReadyApprovalReseal } = require('./send-ready-approval-reseal');

// Paused. Turning it on is a reviewed source change.
const SECURITY_FIRMS_LIVE = false;
let liveOverride = null;
function securityFirmsLive() {
  return liveOverride === null ? SECURITY_FIRMS_LIVE : liveOverride;
}
/** Tests only: model the campaign live (true) or paused (false); null restores the source value. */
function setSecurityFirmsLiveForTests(value) {
  liveOverride = value === null ? null : Boolean(value);
}

// Queueing open, sending paused (owner go-ahead 2026-12-10): a SEND_READY lead
// may be queued from the outreach screen, and it still cannot send while the
// campaign is paused (securityFirmsSendBlock is unchanged). Closing the queue
// again is a reviewed source change.
const SECURITY_FIRMS_QUEUE_OPEN = true;
let queueOpenOverride = null;
function securityFirmsQueueOpen() {
  return queueOpenOverride === null ? SECURITY_FIRMS_QUEUE_OPEN : queueOpenOverride;
}
/** Tests only: model the queue open (true) or closed (false); null restores the source value. */
function setSecurityFirmsQueueOpenForTests(value) {
  queueOpenOverride = value === null ? null : Boolean(value);
}

const SECURITY_FIRMS = Object.freeze({
  id: 'security_firms_campaign_1',
  name: 'Security Firms Campaign',
  family: 'security_firms_campaign_1',
  niche: 'security_firms',
  nicheLabel: 'Security Firms',
  emailTemplateId: 'security-firms-campaign-1',
  personalizationStrategy: 'security_firms_variant_v1',
  offerVersion: 'security_firms_meetings_v1',
  model: null,
  owner: 'scalelab',
  get status() { return securityFirmsLive() ? 'approved' : 'draft'; },
  get ready() { return securityFirmsLive(); },
  // Queueable (never sendable) while the campaign is paused and its queue is open.
  get queueReady() { return securityFirmsLive() || securityFirmsQueueOpen(); },
});

// The exact strings (lower-cased) that name this campaign. campaign-versions.js
// familyFromText maps exactly these to the Security Firms Campaign family before
// its keyword rules, so the campaign always resolves to its own family. Compared
// whole, never as substrings.
const SECURITY_FIRMS_IDENTITY_TEXTS = Object.freeze([
  SECURITY_FIRMS.name.toLowerCase(), SECURITY_FIRMS.id, SECURITY_FIRMS.niche, SECURITY_FIRMS.emailTemplateId,
]);

const text = value => String(value == null ? '' : value).trim();
const normalizedEmail = value => text(value).toLowerCase();

/**
 * Does anything on this lead name Security Firms Campaign: its label, id, version,
 * template, lead type or a Security Firms Campaign profile? Such a lead is
 * Security Firms Campaign or nothing.
 */
function isSecurityFirmsMarked(lead = {}) {
  return text(lead.campaign) === SECURITY_FIRMS.name
    || [lead.campaign, lead.campaignId, lead.intendedCampaignVersion].some(value => text(value) === SECURITY_FIRMS.id)
    || text(lead.emailTemplateId) === SECURITY_FIRMS.emailTemplateId
    || text(lead.leadNiche).toLowerCase() === SECURITY_FIRMS.niche
    || hasSecurityFirmsProfileMarker(lead);
}

/**
 * Why a Security Firms Campaign lead may not be SENT, or null (null for every
 * other lead). In order: complete Security Firms Campaign identity, a verified
 * profile for this address, a clean contact status, assigned copy that renders,
 * the owner's SEND_READY approval, and the campaign live. Even then it refuses:
 * there is no send path yet. A refusal is a hold: nothing falls back to
 * another campaign.
 */
function securityFirmsSendBlock(lead = {}) {
  if (!isSecurityFirmsMarked(lead)) return null;
  const notReady = securityFirmsReadinessBlock(lead);
  if (notReady) return notReady;
  if (!securityFirmsLive()) return 'Security Firms Campaign is paused';
  // No agent render branch or daily share exists yet: nothing may send.
  return 'Security Firms Campaign has no send path yet';
}

/**
 * Why a Security Firms Campaign lead may not be QUEUED, or null (null for every
 * other lead): the same checks as securityFirmsSendBlock up to and including
 * the owner's SEND_READY approval, then the campaign live or its queue open.
 * Queueing is preparation only: delivery still answers to
 * securityFirmsSendBlock, which refuses every lead today.
 */
function securityFirmsQueueBlock(lead = {}) {
  if (!isSecurityFirmsMarked(lead)) return null;
  const notReady = securityFirmsReadinessBlock(lead);
  if (notReady) return notReady;
  if (!securityFirmsLive() && !securityFirmsQueueOpen()) return 'Security Firms Campaign is paused';
  return null;
}

/** The checks queueing and sending share, in order; null when they all pass. Marked leads only. */
function securityFirmsReadinessBlock(lead) {
  if (text(lead.campaign) !== SECURITY_FIRMS.name
    || text(lead.emailTemplateId) !== SECURITY_FIRMS.emailTemplateId
    || text(lead.intendedCampaignVersion) !== SECURITY_FIRMS.id
    || text(lead.leadNiche).toLowerCase() !== SECURITY_FIRMS.niche) {
    return 'Security Firms Campaign lead requires its explicit campaign, lead type, template and version';
  }
  const read = readSecurityFirmsProfile(lead, { campaignId: SECURITY_FIRMS.id });
  if (!read.ok) return read.reason === SF_PROFILE_INTEGRITY_FAILED ? SF_PROFILE_INTEGRITY_FAILED : `Security Firms Campaign lead is not sendable: ${read.reason}`;
  if (normalizedEmail(read.profile.email) !== normalizedEmail(lead.email)) return 'Security Firms Campaign lead profile belongs to another address';
  if (read.profile.contact_status !== 'VALID') return `Security Firms Campaign contact status is ${read.profile.contact_status || '(blank)'}`;
  if (read.awaitingCopy || !read.variant) return 'Security Firms Campaign lead is awaiting copy: no copy variant is assigned';
  const renderProblem = securityFirmsRenderProblem(read);
  if (renderProblem) return `Security Firms Campaign lead cannot render its copy: ${renderProblem}`;
  if (read.profile.review_status !== REVIEW_STATUS.SEND) return 'Security Firms Campaign lead is awaiting the owner\'s SEND_READY approval';
  return null;
}

/** Why a verified profile's assigned copy cannot be rendered, or null. Pure. */
function securityFirmsRenderProblem(read) {
  if (!read || !read.ok || read.awaitingCopy) return 'no assigned copy';
  if (!copyVersionText(read.copyVersion)) return `copy version ${read.copyVersion || '(blank)'} does not exist`;
  return copyVarsProblem(read.vars || {});
}

/** The dashboard's word for where a Security Firms Campaign lead stands, or null for any other lead. */
function securityFirmsCopyState(lead = {}) {
  if (!isSecurityFirmsMarked(lead)) return null;
  const read = readSecurityFirmsProfile(lead, { campaignId: SECURITY_FIRMS.id });
  if (!read.ok) return { state: 'Profile unreadable', awaitingCopy: true, signalPriority: '', signalTag: '', adClass: '', catchAll: false };
  const p = read.profile;
  const state = read.awaitingCopy || !read.variant ? 'Awaiting copy'
    : p.review_status === REVIEW_STATUS.SEND ? 'Send ready' : 'Copy assigned, awaiting approval';
  return { state, awaitingCopy: state === 'Awaiting copy', signalPriority: p.signal_priority, signalTag: p.signal_tag, adClass: p.ad_class, catchAll: p.catch_all === 'true',
    openerRule: read.vars ? read.vars.opener_rule : '', tier: read.vars ? read.vars.tier : '', reviewStatus: p.review_status };
}

// ── campaign_notes write guard ───────────────────────────────────────────────
// A Security Firms Campaign lead's campaign_notes is its sealed profile, written once
// by the import on a new row. The one later change allowed is a copy
// assignment re-seal on a never-contacted Import lead: every imported field
// unchanged, the same address, the assignment either back to awaiting copy or
// to a renderable variant as REVIEW_READY (never SEND_READY: the owner's
// approval is a separate path). The owner's approval is the other allowed
// re-seal: the same profile with only review_status moved from REVIEW_READY to
// SEND_READY, on a never-contacted Import lead whose copy renders. No writer
// can put a Security Firms Campaign profile on any other lead.
const SECURITY_FIRMS_PROFILE_READ_ONLY = 'security_firms_profile_read_only';

const neverContacted = lead => !text(lead.lastEmailedAt) && !text(lead.emailStatus) && !(Number(lead.emailStep) > 0);
const sameImportedFields = (a, b) => IMPORTED_FIELDS.every(field => a[field] === b[field]);

/** Is `next` exactly a copy assignment re-seal of `current`'s profile? Pure. */
function securityFirmsAssignmentAllowed(current = {}, next) {
  const before = readSecurityFirmsProfile(current, { campaignId: SECURITY_FIRMS.id });
  const after = readSecurityFirmsProfile({ campaign_notes: next }, { campaignId: SECURITY_FIRMS.id });
  if (!before.ok || !after.ok) return false;
  if (!sameImportedFields(before.profile, after.profile)) return false;
  if (normalizedEmail(after.profile.email) !== normalizedEmail(current.email)) return false;
  if (!neverContacted(current) || text(current.stage) !== 'Import') return false;
  if (after.profile.review_status === REVIEW_STATUS.SEND) return false;
  if (after.profile.copy_status === COPY_STATUS.ASSIGNED && securityFirmsRenderProblem(after)) return false;
  return true;
}

/**
 * Is `next` exactly the owner's SEND_READY approval of `current`'s profile:
 * the same sealed profile with only review_status moved from REVIEW_READY to
 * SEND_READY, on a never-contacted Import lead whose copy renders? Pure.
 */
function securityFirmsApprovalAllowed(current = {}, next) {
  const before = readSecurityFirmsProfile(current, { campaignId: SECURITY_FIRMS.id });
  const after = readSecurityFirmsProfile({ campaign_notes: next }, { campaignId: SECURITY_FIRMS.id });
  if (!isSendReadyApprovalReseal({ current, before, after, reviewStatus: REVIEW_STATUS })) return false;
  return !securityFirmsRenderProblem(after);
}

/** Why writing `nextNotes` over `current`'s campaign_notes is refused, or null. Pure. */
function securityFirmsCampaignNotesRefusal(current = {}, nextNotes) {
  const next = String(nextNotes ?? '');
  if (next === String(current.campaign_notes ?? current.campaignNotes ?? '')) return null;
  if (isSecurityFirmsMarked(current)) {
    return securityFirmsAssignmentAllowed(current, next) || securityFirmsApprovalAllowed(current, next) ? null
      : `${SECURITY_FIRMS_PROFILE_READ_ONLY}: a Security Firms Campaign lead's campaign_notes is its sealed profile; only the import, a copy assignment, or the owner's SEND_READY approval on an uncontacted Import lead may write it`;
  }
  if (next.includes(SF_SCHEMA_MARKER)) {
    return `${SECURITY_FIRMS_PROFILE_READ_ONLY}: a Security Firms Campaign profile is written only by the Security Firms Campaign import`;
  }
  return null;
}

// ── queue guard ──────────────────────────────────────────────────────────────
// The hard gate at the one place every lead write passes (outreach-state.js
// applyLeadChange) and at the dashboard's full-row edit: a Security Firms Campaign
// lead moves to Queued only when securityFirmsQueueBlock allows it. Pure.
const SECURITY_FIRMS_QUEUE_REFUSED = 'security_firms_queue_refused';
function securityFirmsQueueRefusal(current = {}, patch = {}) {
  if (!Object.prototype.hasOwnProperty.call(patch || {}, 'stage') || text(patch.stage) !== 'Queued') return null;
  const after = { ...current, ...patch };
  if (!isSecurityFirmsMarked(current) && !isSecurityFirmsMarked(after)) return null;
  const block = securityFirmsQueueBlock(after);
  return block ? `${SECURITY_FIRMS_QUEUE_REFUSED}: ${block}` : null;
}

module.exports = {
  SECURITY_FIRMS, SECURITY_FIRMS_IDENTITY_TEXTS, SECURITY_FIRMS_PROFILE_READ_ONLY, SECURITY_FIRMS_QUEUE_REFUSED,
  securityFirmsLive, setSecurityFirmsLiveForTests, securityFirmsQueueOpen, setSecurityFirmsQueueOpenForTests,
  isSecurityFirmsMarked, securityFirmsSendBlock, securityFirmsQueueBlock, securityFirmsReadinessBlock, securityFirmsCopyState, securityFirmsRenderProblem,
  securityFirmsAssignmentAllowed, securityFirmsApprovalAllowed, securityFirmsCampaignNotesRefusal, securityFirmsQueueRefusal,
};
