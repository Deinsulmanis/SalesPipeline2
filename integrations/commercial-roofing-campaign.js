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
 * STATE: imported and paused. COMMERCIAL_ROOFING_LIVE is false. The owner's
 * 3-email sequence exists (commercial-roofing-copy.js, variant sequence_1) and
 * the copy assignment (commercial-roofing-assign.js) may re-seal an
 * uncontacted Import lead's profile with its per-lead copy values, as
 * REVIEW_READY only. commercialRoofingSendBlock still refuses every Commercial
 * Roofing lead in the queue route, in the one lead-write path, in routing and
 * at the final gate, for every purpose: a lead awaiting copy, an assigned lead
 * awaiting the owner's SEND_READY approval, the paused campaign, and finally
 * the missing send path (the agent has no Commercial Roofing render branch or
 * daily share yet). Those are later, reviewed changes
 * (docs/commercial-roofing-campaign.md).
 *
 * Leaf-ish: requires its profile and copy modules (both leaves), so the gates
 * can require it. Rendering with the compliance footer lives in
 * commercial-roofing-render.js.
 */

const {
  CR_SCHEMA_MARKER, CR_PROFILE_INTEGRITY_FAILED, REVIEW_STATUS,
  hasCommercialRoofingProfileMarker, readCommercialRoofingProfile,
  COPY_STATUS, IMPORTED_FIELDS,
} = require('./commercial-roofing-profile');
const { copyVersionText, copyVarsProblem } = require('./commercial-roofing-copy');
const { isSendReadyApprovalReseal } = require('./send-ready-approval-reseal');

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

// Queueing open, sending paused (owner go-ahead 2026-12-10): a SEND_READY lead
// may be queued from the outreach screen, and it still cannot send while the
// campaign is paused (commercialRoofingSendBlock is unchanged). Closing the
// queue again is a reviewed source change.
const COMMERCIAL_ROOFING_QUEUE_OPEN = true;
let queueOpenOverride = null;
function commercialRoofingQueueOpen() {
  return queueOpenOverride === null ? COMMERCIAL_ROOFING_QUEUE_OPEN : queueOpenOverride;
}
/** Tests only: model the queue open (true) or closed (false); null restores the source value. */
function setCommercialRoofingQueueOpenForTests(value) {
  queueOpenOverride = value === null ? null : Boolean(value);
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
  // Queueable (never sendable) while the campaign is paused and its queue is open.
  get queueReady() { return commercialRoofingLive() || commercialRoofingQueueOpen(); },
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
 * Why a Commercial Roofing lead may not be SENT, or null (null for every other
 * lead). In order: complete Commercial Roofing identity, a verified profile for
 * this address, a clean contact status, assigned copy that renders, the
 * owner's SEND_READY approval, and the campaign live. Even then it refuses:
 * there is no send path yet. A refusal is a hold: nothing falls back to
 * another campaign.
 */
function commercialRoofingSendBlock(lead = {}) {
  if (!isCommercialRoofingMarked(lead)) return null;
  const notReady = commercialRoofingReadinessBlock(lead);
  if (notReady) return notReady;
  if (!commercialRoofingLive()) return 'Commercial Roofing campaign is paused';
  // No agent render branch or daily share exists yet: nothing may send.
  return 'Commercial Roofing has no send path yet';
}

/**
 * Why a Commercial Roofing lead may not be QUEUED, or null (null for every
 * other lead): the same checks as commercialRoofingSendBlock up to and
 * including the owner's SEND_READY approval, then the campaign live or its
 * queue open. Queueing is preparation only: delivery still answers to
 * commercialRoofingSendBlock, which refuses every lead today.
 */
function commercialRoofingQueueBlock(lead = {}) {
  if (!isCommercialRoofingMarked(lead)) return null;
  const notReady = commercialRoofingReadinessBlock(lead);
  if (notReady) return notReady;
  if (!commercialRoofingLive() && !commercialRoofingQueueOpen()) return 'Commercial Roofing campaign is paused';
  return null;
}

/** The checks queueing and sending share, in order; null when they all pass. Marked leads only. */
function commercialRoofingReadinessBlock(lead) {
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
  const renderProblem = commercialRoofingRenderProblem(read);
  if (renderProblem) return `Commercial Roofing lead cannot render its copy: ${renderProblem}`;
  if (read.profile.review_status !== REVIEW_STATUS.SEND) return 'Commercial Roofing lead is awaiting the owner\'s SEND_READY approval';
  return null;
}

/** Why a verified profile's assigned copy cannot be rendered, or null. Pure. */
function commercialRoofingRenderProblem(read) {
  if (!read || !read.ok || read.awaitingCopy) return 'no assigned copy';
  if (!copyVersionText(read.copyVersion)) return `copy version ${read.copyVersion || '(blank)'} does not exist`;
  return copyVarsProblem(read.vars || {});
}

/** The dashboard's word for where a Commercial Roofing lead stands, or null for any other lead. */
function commercialRoofingCopyState(lead = {}) {
  if (!isCommercialRoofingMarked(lead)) return null;
  const read = readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id });
  if (!read.ok) return { state: 'Profile unreadable', awaitingCopy: true, focusTag: '', catchAll: false, employeeBand: '', priorityTier: '', adsFocus: '' };
  const p = read.profile;
  const state = read.awaitingCopy || !read.variant ? 'Awaiting copy'
    : p.review_status === REVIEW_STATUS.SEND ? 'Send ready' : 'Copy assigned, awaiting approval';
  return { state, awaitingCopy: state === 'Awaiting copy', focusTag: p.focus_tag, catchAll: p.catch_all === 'true', employeeBand: p.employee_band,
    openerRule: read.vars ? read.vars.opener_rule : '', reviewStatus: p.review_status,
    priorityTier: read.signals ? read.signals.priority_tier : '', adsFocus: read.signals ? read.signals.ads_focus : '' };
}

// ── campaign_notes write guard ───────────────────────────────────────────────
// A Commercial Roofing lead's campaign_notes is its sealed profile, written once
// by the import on a new row. The one later change allowed is a copy
// assignment re-seal on a never-contacted Import lead: every imported field
// unchanged, the same address, the assignment either back to awaiting copy or
// to a renderable variant as REVIEW_READY (never SEND_READY: the owner's
// approval is a separate path). The owner's approval is the other allowed
// re-seal: the same profile with only review_status moved from REVIEW_READY to
// SEND_READY, on a never-contacted Import lead whose copy renders. No writer
// can put a Commercial Roofing profile on any other lead.
const COMMERCIAL_ROOFING_PROFILE_READ_ONLY = 'commercial_roofing_profile_read_only';

const neverContacted = lead => !text(lead.lastEmailedAt) && !text(lead.emailStatus) && !(Number(lead.emailStep) > 0);
const sameImportedFields = (a, b) => IMPORTED_FIELDS.every(field => a[field] === b[field]);

/** Is `next` exactly a copy assignment re-seal of `current`'s profile? Pure. */
function commercialRoofingAssignmentAllowed(current = {}, next) {
  const before = readCommercialRoofingProfile(current, { campaignId: COMMERCIAL_ROOFING.id });
  const after = readCommercialRoofingProfile({ campaign_notes: next }, { campaignId: COMMERCIAL_ROOFING.id });
  if (!before.ok || !after.ok) return false;
  if (!sameImportedFields(before.profile, after.profile)) return false;
  if (normalizedEmail(after.profile.email) !== normalizedEmail(current.email)) return false;
  if (!neverContacted(current) || text(current.stage) !== 'Import') return false;
  if (after.profile.review_status === REVIEW_STATUS.SEND) return false;
  if (after.profile.copy_status === COPY_STATUS.ASSIGNED && commercialRoofingRenderProblem(after)) return false;
  return true;
}

/** Is `next` exactly the owner's SEND_READY approval of `current`'s profile? Pure. */
function commercialRoofingApprovalAllowed(current = {}, next) {
  const before = readCommercialRoofingProfile(current, { campaignId: COMMERCIAL_ROOFING.id });
  const after = readCommercialRoofingProfile({ campaign_notes: next }, { campaignId: COMMERCIAL_ROOFING.id });
  if (!isSendReadyApprovalReseal({ current, before, after, reviewStatus: REVIEW_STATUS })) return false;
  return !commercialRoofingRenderProblem(after);
}

/** Why writing `nextNotes` over `current`'s campaign_notes is refused, or null. Pure. */
function commercialRoofingCampaignNotesRefusal(current = {}, nextNotes) {
  const next = String(nextNotes ?? '');
  if (next === String(current.campaign_notes ?? current.campaignNotes ?? '')) return null;
  if (isCommercialRoofingMarked(current)) {
    return commercialRoofingAssignmentAllowed(current, next) || commercialRoofingApprovalAllowed(current, next) ? null
      : `${COMMERCIAL_ROOFING_PROFILE_READ_ONLY}: a Commercial Roofing lead's campaign_notes is its sealed profile; only the import, a copy assignment, or the owner's SEND_READY approval on an uncontacted Import lead may write it`;
  }
  if (next.includes(CR_SCHEMA_MARKER)) {
    return `${COMMERCIAL_ROOFING_PROFILE_READ_ONLY}: a Commercial Roofing profile is written only by the Commercial Roofing import`;
  }
  return null;
}

// ── queue guard ──────────────────────────────────────────────────────────────
// The hard gate at the one place every lead write passes (outreach-state.js
// applyLeadChange) and at the dashboard's full-row edit: a Commercial Roofing
// lead moves to Queued only when commercialRoofingQueueBlock allows it. Pure.
const COMMERCIAL_ROOFING_QUEUE_REFUSED = 'commercial_roofing_queue_refused';
function commercialRoofingQueueRefusal(current = {}, patch = {}) {
  if (!Object.prototype.hasOwnProperty.call(patch || {}, 'stage') || text(patch.stage) !== 'Queued') return null;
  const after = { ...current, ...patch };
  if (!isCommercialRoofingMarked(current) && !isCommercialRoofingMarked(after)) return null;
  const block = commercialRoofingQueueBlock(after);
  return block ? `${COMMERCIAL_ROOFING_QUEUE_REFUSED}: ${block}` : null;
}

module.exports = {
  COMMERCIAL_ROOFING, COMMERCIAL_ROOFING_IDENTITY_TEXTS, COMMERCIAL_ROOFING_PROFILE_READ_ONLY, COMMERCIAL_ROOFING_QUEUE_REFUSED,
  commercialRoofingLive, setCommercialRoofingLiveForTests, commercialRoofingQueueOpen, setCommercialRoofingQueueOpenForTests,
  isCommercialRoofingMarked, commercialRoofingSendBlock, commercialRoofingQueueBlock, commercialRoofingReadinessBlock, commercialRoofingCopyState, commercialRoofingRenderProblem,
  commercialRoofingAssignmentAllowed, commercialRoofingApprovalAllowed, commercialRoofingCampaignNotesRefusal, commercialRoofingQueueRefusal,
};
