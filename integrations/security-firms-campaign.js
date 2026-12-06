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
 * STATE TODAY: imported and paused. SECURITY_FIRMS_LIVE is false, no copy
 * exists (SECURITY_FIRMS_VARIANTS is empty), and every lead is AWAITING_COPY.
 * securityFirmsSendBlock therefore refuses every Security Firms lead in the
 * queue route, in the one lead-write path, in routing and at the final gate,
 * for every purpose. The agent has no render path for it. The owner assigns
 * copy per buying signal later; writing that copy, assigning it per lead, the
 * owner's SEND_READY approval, a daily share and the agent render path are
 * later, reviewed changes (docs/security-firms-campaign.md).
 *
 * Leaf-ish: requires only its profile module, so the gates can require it.
 */

const {
  SF_SCHEMA_MARKER, SF_PROFILE_INTEGRITY_FAILED, REVIEW_STATUS,
  hasSecurityFirmsProfileMarker, readSecurityFirmsProfile,
} = require('./security-firms-profile');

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
 * Why a Security Firms Campaign lead may not be queued or sent, or null (null for
 * every other lead). In order: complete Security Firms Campaign identity, a verified
 * profile for this address, a clean contact status, assigned copy, the owner's
 * SEND_READY approval, and the campaign live. Today every lead stops at
 * "awaiting copy". A refusal is a hold: nothing falls back to another campaign.
 */
function securityFirmsSendBlock(lead = {}) {
  if (!isSecurityFirmsMarked(lead)) return null;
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
  // No copy module exists yet: an assigned lead has nothing to render.
  return 'Security Firms Campaign lead is awaiting copy: the campaign has no copy yet';
}

/** The dashboard's word for where a Security Firms Campaign lead stands, or null for any other lead. */
function securityFirmsCopyState(lead = {}) {
  if (!isSecurityFirmsMarked(lead)) return null;
  const read = readSecurityFirmsProfile(lead, { campaignId: SECURITY_FIRMS.id });
  if (!read.ok) return { state: 'Profile unreadable', awaitingCopy: true, signalPriority: '', signalTag: '', adClass: '', catchAll: false };
  const p = read.profile;
  const state = read.awaitingCopy || !read.variant ? 'Awaiting copy'
    : p.review_status === REVIEW_STATUS.SEND ? 'Send ready' : 'Copy assigned, awaiting approval';
  return { state, awaitingCopy: state === 'Awaiting copy', signalPriority: p.signal_priority, signalTag: p.signal_tag, adClass: p.ad_class, catchAll: p.catch_all === 'true' };
}

// ── campaign_notes write guard ───────────────────────────────────────────────
// A Security Firms Campaign lead's campaign_notes is its sealed profile, written once
// by the import on a new row. No later change is allowed yet: the copy
// assignment path that may re-seal it comes with the copy. No writer can put a
// Security Firms Campaign profile on any other lead.
const SECURITY_FIRMS_PROFILE_READ_ONLY = 'security_firms_profile_read_only';

/** Why writing `nextNotes` over `current`'s campaign_notes is refused, or null. Pure. */
function securityFirmsCampaignNotesRefusal(current = {}, nextNotes) {
  const next = String(nextNotes ?? '');
  if (next === String(current.campaign_notes ?? current.campaignNotes ?? '')) return null;
  if (isSecurityFirmsMarked(current)) {
    return `${SECURITY_FIRMS_PROFILE_READ_ONLY}: a Security Firms Campaign lead's campaign_notes is its sealed profile; only the Security Firms Campaign import writes it`;
  }
  if (next.includes(SF_SCHEMA_MARKER)) {
    return `${SECURITY_FIRMS_PROFILE_READ_ONLY}: a Security Firms Campaign profile is written only by the Security Firms Campaign import`;
  }
  return null;
}

// ── queue guard ──────────────────────────────────────────────────────────────
// The hard gate at the one place every lead write passes (outreach-state.js
// applyLeadChange) and at the dashboard's full-row edit: a Security Firms Campaign
// lead moves to Queued only when securityFirmsSendBlock allows it. Pure.
const SECURITY_FIRMS_QUEUE_REFUSED = 'security_firms_queue_refused';
function securityFirmsQueueRefusal(current = {}, patch = {}) {
  if (!Object.prototype.hasOwnProperty.call(patch || {}, 'stage') || text(patch.stage) !== 'Queued') return null;
  const after = { ...current, ...patch };
  if (!isSecurityFirmsMarked(current) && !isSecurityFirmsMarked(after)) return null;
  const block = securityFirmsSendBlock(after);
  return block ? `${SECURITY_FIRMS_QUEUE_REFUSED}: ${block}` : null;
}

module.exports = {
  SECURITY_FIRMS, SECURITY_FIRMS_IDENTITY_TEXTS, SECURITY_FIRMS_PROFILE_READ_ONLY, SECURITY_FIRMS_QUEUE_REFUSED,
  securityFirmsLive, setSecurityFirmsLiveForTests,
  isSecurityFirmsMarked, securityFirmsSendBlock, securityFirmsCopyState,
  securityFirmsCampaignNotesRefusal, securityFirmsQueueRefusal,
};
