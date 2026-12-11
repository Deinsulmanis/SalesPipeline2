'use strict';

/**
 * Re-engagement Staffing Campaign (owner brief 2026-12-10): ScaleLab re-mails
 * US staffing agencies that the first staffing campaign (Industrial Staffing
 * Agency, V1, Sep–Oct 2026) mailed and that never answered, with the owner's
 * new 3-email copy (reengagement-staffing-copy.js).
 *
 * One row per address (email_normalized is unique), so a lead is MOVED: its own
 * V1 row takes this campaign's label, version and template and a sealed profile
 * (reengagement-staffing-profile.js), in one compare-and-set
 * (reengagement-staffing-move.js; owner decision 2026-12-11, option A). The
 * row's send history is left exactly as V1 left it: stage, email status and
 * step, last send and sender are not written. crm_events is never written.
 *
 * It is a staffing campaign: its label, id and template name staffing, so every
 * family reader resolves it to the staffing family, like V1. It is not one of
 * the staffing versions (staffing-campaign.js STAFFING_CAMPAIGNS), so no
 * staffing copy, cadence or launch rule ever applies to it.
 *
 * STATE: built, not live, no send path. Nothing may queue or send a lead of
 * this campaign, for any purpose:
 *   - reengagementStaffingSendBlock refuses every lead at the final gate
 *     (send-safety-revalidate.js) and the provider call (staffing-launch-gate.js);
 *   - reengagementStaffingHold stops it wherever V1's own completion stop
 *     applied before the move (lead-archive.js outreachBlockForLead: every send
 *     gate, follow-up selector, sender rebalance, ownership verdict and active
 *     analytics), so a moved lead is never less stopped than it was;
 *   - the queue is closed (outreach-state.js, outreach-queue.js, the
 *     dashboard's row edit).
 * Opening any of it is a later, reviewed change (docs/reengagement-staffing-campaign.md).
 *
 * Leaf-ish: requires only its profile and copy modules (both leaves), so the
 * gates and lead-archive.js can require it.
 */

const {
  RS_SCHEMA_MARKER, RS_PROFILE_INTEGRITY_FAILED, REVIEW_STATUS, SNAPSHOT_FIELDS,
  hasReengagementStaffingProfileMarker, readReengagementStaffingProfile,
} = require('./reengagement-staffing-profile');
const { copyVersionText, copyVarsProblem, METRO_FALLBACK } = require('./reengagement-staffing-copy');

const REENGAGEMENT_STAFFING = Object.freeze({
  id: 'reengagement_staffing_campaign_1',
  name: 'Re-engagement Staffing Campaign',
  family: 'industrial_staffing',
  // The moved rows keep their staffing niche; nothing identifies this campaign by niche.
  niche: 'industrial_staffing',
  emailTemplateId: 'reengagement-staffing-campaign-1',
  personalizationStrategy: 'reengagement_staffing_merge_v1',
  offerVersion: 'employer_meetings_15_in_90_refund_v1',
  owner: 'scalelab',
  // The campaign whose leads it re-mails.
  sourceCampaignId: 'industrial_staffing_employer_acquisition_v1',
  sourceCampaignLabels: Object.freeze(['Industrial Staffing Agency', 'Industrial Staffing — Employer Acquisition']),
  status: 'draft',
  ready: false,
  queueReady: false,
});

const text = value => String(value == null ? '' : value).trim();
const normalizedEmail = value => text(value).toLowerCase();

/**
 * Does anything on this lead name the Re-engagement Staffing Campaign: its
 * label, id, version, template or profile? Such a lead is this campaign or
 * nothing. (Not the niche: the moved rows keep V1's staffing niche.)
 */
function isReengagementStaffingMarked(lead = {}) {
  return text(lead.campaign) === REENGAGEMENT_STAFFING.name
    || [lead.campaign, lead.campaignId, lead.intendedCampaignVersion].some(value => text(value) === REENGAGEMENT_STAFFING.id)
    || text(lead.emailTemplateId) === REENGAGEMENT_STAFFING.emailTemplateId
    || hasReengagementStaffingProfileMarker(lead);
}

/** Why a verified profile's copy cannot be rendered, or null. Pure. */
function reengagementStaffingRenderProblem(read) {
  if (!read || !read.ok) return 'no assigned copy';
  if (!copyVersionText(read.copyVersion)) return `copy version ${read.copyVersion || '(blank)'} does not exist`;
  return copyVarsProblem(read.vars || {});
}

/** The checks queueing and sending share, in order; null when they all pass. Marked leads only. */
function reengagementStaffingReadinessBlock(lead) {
  if (text(lead.campaign) !== REENGAGEMENT_STAFFING.name
    || text(lead.emailTemplateId) !== REENGAGEMENT_STAFFING.emailTemplateId
    || text(lead.intendedCampaignVersion) !== REENGAGEMENT_STAFFING.id) {
    return 'Re-engagement Staffing Campaign lead requires its explicit campaign, template and version';
  }
  const read = readReengagementStaffingProfile(lead, { campaignId: REENGAGEMENT_STAFFING.id });
  if (!read.ok) return read.reason === RS_PROFILE_INTEGRITY_FAILED ? RS_PROFILE_INTEGRITY_FAILED : `Re-engagement Staffing Campaign lead is not sendable: ${read.reason}`;
  if (normalizedEmail(read.profile.email) !== normalizedEmail(lead.email)) return 'Re-engagement Staffing Campaign lead profile belongs to another address';
  if (text(lead.id) && read.profile.original_lead_id !== text(lead.id)) return 'Re-engagement Staffing Campaign lead profile belongs to another lead';
  const renderProblem = reengagementStaffingRenderProblem(read);
  if (renderProblem) return `Re-engagement Staffing Campaign lead cannot render its copy: ${renderProblem}`;
  if (read.profile.review_status !== REVIEW_STATUS.SEND) return 'Re-engagement Staffing Campaign lead is awaiting the owner\'s SEND_READY approval';
  return null;
}

/**
 * Why a Re-engagement Staffing Campaign lead may not be SENT, or null (null
 * for every other lead). Never null for one of its leads: after the readiness
 * checks it refuses because the campaign has no send path yet (no render
 * branch, cadence, daily share, inbox choice or reservation namespace). A
 * refusal is a hold: nothing falls back to V1 or another campaign.
 */
function reengagementStaffingSendBlock(lead = {}) {
  if (!isReengagementStaffingMarked(lead)) return null;
  return reengagementStaffingReadinessBlock(lead) || 'Re-engagement Staffing Campaign has no send path yet';
}

/** Why a Re-engagement Staffing Campaign lead may not be QUEUED, or null for every other lead. The queue is closed. */
function reengagementStaffingQueueBlock(lead = {}) {
  if (!isReengagementStaffingMarked(lead)) return null;
  return reengagementStaffingReadinessBlock(lead) || 'Re-engagement Staffing Campaign is not open for queueing';
}

/**
 * The campaign-wide stop read by lead-archive.js outreachBlockForLead, in the
 * shape of a completed campaign's stop: { code, campaignId, reason }, or null
 * for every other lead. Before the move, V1's completion stopped these leads
 * there; this keeps them stopped there after it.
 */
const CAMPAIGN_NOT_LIVE = 'campaign_not_live';
function reengagementStaffingHold(lead) {
  if (!lead || typeof lead !== 'object' || !isReengagementStaffingMarked(lead)) return null;
  return {
    code: CAMPAIGN_NOT_LIVE, offerId: '', campaignId: REENGAGEMENT_STAFFING.id,
    reason: `the ${REENGAGEMENT_STAFFING.name} is not live (${reengagementStaffingSendBlock(lead)}); nothing may be sent for it`,
  };
}

/** The dashboard's word for where a lead of this campaign stands, or null for any other lead. */
function reengagementStaffingCopyState(lead = {}) {
  if (!isReengagementStaffingMarked(lead)) return null;
  const read = readReengagementStaffingProfile(lead, { campaignId: REENGAGEMENT_STAFFING.id });
  if (!read.ok) return { state: 'Profile unreadable', reviewStatus: '', copyVersion: '', metroFallback: false, greetingFallback: false, originalStage: '' };
  const p = read.profile;
  return {
    state: p.review_status === REVIEW_STATUS.SEND ? 'Send ready' : 'Copy assigned, awaiting approval',
    reviewStatus: p.review_status, copyVersion: p.copy_version,
    metroFallback: p.copy_metro === METRO_FALLBACK, greetingFallback: !p.copy_first_name,
    originalStage: p.original_stage, originalLastTouchDate: p.original_last_touch_date,
  };
}

// ── campaign_notes write guard ───────────────────────────────────────────────
// A lead's campaign_notes holds this campaign's profile only through the move:
// one write onto a V1 row that has not moved, is not stopped by a reply,
// bounce, hold or archive, and whose every snapshot field equals the row as it
// is. The profile is then read-only: the owner's SEND_READY approval is a
// later, reviewed path, and no writer can put this profile on any other lead.
const REENGAGEMENT_STAFFING_PROFILE_READ_ONLY = 'reengagement_staffing_profile_read_only';
const TERMINAL_MARKERS = /\[(REPLY:|BOUNCED|ARCHIVED)/i;
const MOVABLE_STAGES = Object.freeze(['Contacted', 'Done']);

/** Is `next` exactly the move's profile for `current`, a V1 lead not yet moved? Pure. */
function reengagementStaffingMoveAllowed(current = {}, next) {
  if (isReengagementStaffingMarked(current)) return false;
  if (!REENGAGEMENT_STAFFING.sourceCampaignLabels.includes(text(current.campaign))) return false;
  if (text(current.intendedCampaignVersion) !== REENGAGEMENT_STAFFING.sourceCampaignId) return false;
  if (!MOVABLE_STAGES.includes(text(current.stage))) return false;
  const notes = String(current.notes || '');
  if (TERMINAL_MARKERS.test(notes) || notes.includes('[MANUAL HOLD]')) return false;
  const after = readReengagementStaffingProfile({ campaign_notes: next }, { campaignId: REENGAGEMENT_STAFFING.id });
  if (!after.ok) return false;
  const p = after.profile;
  if (p.source_campaign !== REENGAGEMENT_STAFFING.sourceCampaignId) return false;
  if (!text(current.id) || p.original_lead_id !== text(current.id)) return false;
  if (normalizedEmail(p.email) !== normalizedEmail(current.email)) return false;
  if (Object.entries(SNAPSHOT_FIELDS).some(([field, column]) => p[field] !== String(current[column] ?? ''))) return false;
  if (p.review_status !== REVIEW_STATUS.REVIEW) return false;
  return !reengagementStaffingRenderProblem(after);
}

/** Why writing `nextNotes` over `current`'s campaign_notes is refused, or null. Pure. */
function reengagementStaffingCampaignNotesRefusal(current = {}, nextNotes) {
  const next = String(nextNotes ?? '');
  if (next === String(current.campaign_notes ?? current.campaignNotes ?? '')) return null;
  if (isReengagementStaffingMarked(current)) {
    return `${REENGAGEMENT_STAFFING_PROFILE_READ_ONLY}: a Re-engagement Staffing Campaign lead's campaign_notes is its sealed profile; it is written once, by the move`;
  }
  if (next.includes(RS_SCHEMA_MARKER) && !reengagementStaffingMoveAllowed(current, next)) {
    return `${REENGAGEMENT_STAFFING_PROFILE_READ_ONLY}: a Re-engagement Staffing Campaign profile is written only by the move, onto the V1 lead it describes`;
  }
  return null;
}

// ── queue guard ──────────────────────────────────────────────────────────────
// At the one place every lead write passes (outreach-state.js applyLeadChange)
// and the dashboard's full-row edit: a lead of this campaign never moves to
// Queued while reengagementStaffingQueueBlock refuses it (always, today). Pure.
const REENGAGEMENT_STAFFING_QUEUE_REFUSED = 'reengagement_staffing_queue_refused';
function reengagementStaffingQueueRefusal(current = {}, patch = {}) {
  if (!Object.prototype.hasOwnProperty.call(patch || {}, 'stage') || text(patch.stage) !== 'Queued') return null;
  const after = { ...current, ...patch };
  if (!isReengagementStaffingMarked(current) && !isReengagementStaffingMarked(after)) return null;
  const block = reengagementStaffingQueueBlock(after) || reengagementStaffingQueueBlock({ ...after, campaign: REENGAGEMENT_STAFFING.name });
  return `${REENGAGEMENT_STAFFING_QUEUE_REFUSED}: ${block || 'Re-engagement Staffing Campaign is not open for queueing'}`;
}

module.exports = {
  REENGAGEMENT_STAFFING, CAMPAIGN_NOT_LIVE, REENGAGEMENT_STAFFING_PROFILE_READ_ONLY, REENGAGEMENT_STAFFING_QUEUE_REFUSED,
  MOVABLE_STAGES, TERMINAL_MARKERS,
  isReengagementStaffingMarked, reengagementStaffingSendBlock, reengagementStaffingQueueBlock,
  reengagementStaffingReadinessBlock, reengagementStaffingRenderProblem, reengagementStaffingHold,
  reengagementStaffingCopyState, reengagementStaffingMoveAllowed, reengagementStaffingCampaignNotesRefusal,
  reengagementStaffingQueueRefusal,
};
