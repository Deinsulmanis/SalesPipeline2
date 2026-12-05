'use strict';

/**
 * Commercial Roofing (owner brief 2026-12-05): ScaleLab's own outreach to US
 * commercial roofing contractors (commercial-led firms and mixed
 * commercial/residential firms, tagged per lead). Fully separate from every
 * other campaign: its own id, label, family, lead type, template, sealed
 * profile schema and gate.
 *
 * NOT the retired Roofing offer (lead-archive.js RETIRED_OFFERS, roofing-survey
 * copy, retired 2026-09-30). None of its identifiers is one the retired offer
 * matches: the lead type is `commercial_roofing` (not a ROOFING_NICHES value),
 * the template is not roofing-survey-v1 and the version id does not start with
 * `roofing_`. A Commercial Roofing lead always carries all three, so the
 * retired offer's legacy text rule (the word "roofing" in the campaign name)
 * never applies to it. Pinned by test/commercial-roofing-campaign.test.js.
 *
 * STATE TODAY: imported and paused. COMMERCIAL_ROOFING_LIVE is false, no copy
 * exists (COMMERCIAL_ROOFING_VARIANTS is empty), and every lead is
 * AWAITING_COPY. commercialRoofingSendBlock therefore refuses every
 * Commercial Roofing lead in the queue route, in the one lead-write path, in
 * routing and at the final gate, for every purpose. The agent has no render
 * path for it. Writing the copy, assigning it per lead, the owner's SEND_READY
 * approval, a daily share and the agent render path are later, reviewed
 * changes (docs/commercial-roofing-campaign.md).
 *
 * Leaf-ish: requires only its profile module, so the gates can require it.
 */

const {
  CR_SCHEMA_MARKER, CR_PROFILE_INTEGRITY_FAILED, REVIEW_STATUS,
  hasCommercialRoofingProfileMarker, readCommercialRoofingProfile,
} = require('./commercial-roofing-profile');

// Paused. Turning it on is a reviewed source change.
const COMMERCIAL_ROOFING_LIVE = false;
let liveOverride = null;
function commercialRoofingLive() {
  return liveOverride === null ? COMMERCIAL_ROOFING_LIVE : liveOverride;
}
/** Tests only: model the campaign live (true) or paused (false); null restores the source value. */
function setCommercialRoofingLiveForTests(value) {
  liveOverride = value === null ? null : Boolean(value);
}

const COMMERCIAL_ROOFING = Object.freeze({
  id: 'commercial_roofing_campaign_1',
  name: 'Commercial Roofing',
  family: 'commercial_roofing_campaign_1',
  niche: 'commercial_roofing',
  nicheLabel: 'Commercial Roofing',
  emailTemplateId: 'commercial-roofing-campaign-1',
  personalizationStrategy: 'commercial_roofing_variant_v1',
  offerVersion: 'commercial_roofing_meetings_v1',
  model: null,
  owner: 'scalelab',
  get status() { return commercialRoofingLive() ? 'approved' : 'draft'; },
  get ready() { return commercialRoofingLive(); },
});

// The exact strings (lower-cased) that name this campaign. campaign-versions.js
// familyFromText maps exactly these to the Commercial Roofing family before its
// keyword rules, so the word "roofing" in the label never reads as the retired
// roofing-survey family. Compared whole, never as substrings.
const COMMERCIAL_ROOFING_IDENTITY_TEXTS = Object.freeze([
  COMMERCIAL_ROOFING.name.toLowerCase(), COMMERCIAL_ROOFING.id, COMMERCIAL_ROOFING.niche, COMMERCIAL_ROOFING.emailTemplateId,
]);

const text = value => String(value == null ? '' : value).trim();
const normalizedEmail = value => text(value).toLowerCase();

/**
 * Does anything on this lead name Commercial Roofing: its label, id, version,
 * template, lead type or a Commercial Roofing profile? Such a lead is
 * Commercial Roofing or nothing.
 */
function isCommercialRoofingMarked(lead = {}) {
  return text(lead.campaign) === COMMERCIAL_ROOFING.name
    || [lead.campaign, lead.campaignId, lead.intendedCampaignVersion].some(value => text(value) === COMMERCIAL_ROOFING.id)
    || text(lead.emailTemplateId) === COMMERCIAL_ROOFING.emailTemplateId
    || text(lead.leadNiche).toLowerCase() === COMMERCIAL_ROOFING.niche
    || hasCommercialRoofingProfileMarker(lead);
}

/**
 * Why a Commercial Roofing lead may not be queued or sent, or null (null for
 * every other lead). In order: complete Commercial Roofing identity, a verified
 * profile for this address, a clean contact status, assigned copy, the owner's
 * SEND_READY approval, and the campaign live. Today every lead stops at
 * "awaiting copy". A refusal is a hold: nothing falls back to another campaign.
 */
function commercialRoofingSendBlock(lead = {}) {
  if (!isCommercialRoofingMarked(lead)) return null;
  if (text(lead.campaign) !== COMMERCIAL_ROOFING.name
    || text(lead.emailTemplateId) !== COMMERCIAL_ROOFING.emailTemplateId
    || text(lead.intendedCampaignVersion) !== COMMERCIAL_ROOFING.id
    || text(lead.leadNiche).toLowerCase() !== COMMERCIAL_ROOFING.niche) {
    return 'Commercial Roofing lead requires its explicit campaign, lead type, template and version';
  }
  const read = readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id });
  if (!read.ok) return read.reason === CR_PROFILE_INTEGRITY_FAILED ? CR_PROFILE_INTEGRITY_FAILED : `Commercial Roofing lead is not sendable: ${read.reason}`;
  if (normalizedEmail(read.profile.email) !== normalizedEmail(lead.email)) return 'Commercial Roofing lead profile belongs to another address';
  if (read.profile.contact_status !== 'VALID') return `Commercial Roofing contact status is ${read.profile.contact_status || '(blank)'}`;
  if (read.awaitingCopy || !read.variant) return 'Commercial Roofing lead is awaiting copy: no copy variant is assigned';
  // No copy module exists yet: an assigned lead has nothing to render.
  return 'Commercial Roofing lead is awaiting copy: the campaign has no copy yet';
}

/** The dashboard's word for where a Commercial Roofing lead stands, or null for any other lead. */
function commercialRoofingCopyState(lead = {}) {
  if (!isCommercialRoofingMarked(lead)) return null;
  const read = readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id });
  if (!read.ok) return { state: 'Profile unreadable', awaitingCopy: true, focusTag: '', catchAll: false, employeeBand: '' };
  const p = read.profile;
  const state = read.awaitingCopy || !read.variant ? 'Awaiting copy'
    : p.review_status === REVIEW_STATUS.SEND ? 'Send ready' : 'Copy assigned, awaiting approval';
  return { state, awaitingCopy: state === 'Awaiting copy', focusTag: p.focus_tag, catchAll: p.catch_all === 'true', employeeBand: p.employee_band };
}

// ── campaign_notes write guard ───────────────────────────────────────────────
// A Commercial Roofing lead's campaign_notes is its sealed profile, written once
// by the import on a new row. No later change is allowed yet: the copy
// assignment path that may re-seal it comes with the copy. No writer can put a
// Commercial Roofing profile on any other lead.
const COMMERCIAL_ROOFING_PROFILE_READ_ONLY = 'commercial_roofing_profile_read_only';

/** Why writing `nextNotes` over `current`'s campaign_notes is refused, or null. Pure. */
function commercialRoofingCampaignNotesRefusal(current = {}, nextNotes) {
  const next = String(nextNotes ?? '');
  if (next === String(current.campaign_notes ?? current.campaignNotes ?? '')) return null;
  if (isCommercialRoofingMarked(current)) {
    return `${COMMERCIAL_ROOFING_PROFILE_READ_ONLY}: a Commercial Roofing lead's campaign_notes is its sealed profile; only the Commercial Roofing import writes it`;
  }
  if (next.includes(CR_SCHEMA_MARKER)) {
    return `${COMMERCIAL_ROOFING_PROFILE_READ_ONLY}: a Commercial Roofing profile is written only by the Commercial Roofing import`;
  }
  return null;
}

// ── queue guard ──────────────────────────────────────────────────────────────
// The hard gate at the one place every lead write passes (outreach-state.js
// applyLeadChange) and at the dashboard's full-row edit: a Commercial Roofing
// lead moves to Queued only when commercialRoofingSendBlock allows it. Pure.
const COMMERCIAL_ROOFING_QUEUE_REFUSED = 'commercial_roofing_queue_refused';
function commercialRoofingQueueRefusal(current = {}, patch = {}) {
  if (!Object.prototype.hasOwnProperty.call(patch || {}, 'stage') || text(patch.stage) !== 'Queued') return null;
  const after = { ...current, ...patch };
  if (!isCommercialRoofingMarked(current) && !isCommercialRoofingMarked(after)) return null;
  const block = commercialRoofingSendBlock(after);
  return block ? `${COMMERCIAL_ROOFING_QUEUE_REFUSED}: ${block}` : null;
}

module.exports = {
  COMMERCIAL_ROOFING, COMMERCIAL_ROOFING_IDENTITY_TEXTS, COMMERCIAL_ROOFING_PROFILE_READ_ONLY, COMMERCIAL_ROOFING_QUEUE_REFUSED,
  commercialRoofingLive, setCommercialRoofingLiveForTests,
  isCommercialRoofingMarked, commercialRoofingSendBlock, commercialRoofingCopyState,
  commercialRoofingCampaignNotesRefusal, commercialRoofingQueueRefusal,
};
