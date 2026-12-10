'use strict';

/**
 * Insurance Campaign 1 (owner brief 2026-11-29): ScaleLab's own outreach to
 * independent commercial P&C insurance agencies. Fully separate from Industrial
 * Campaign 3 and Campaign 4 "HOLD Company Test": its own id, label, family,
 * lead type, template, sealed profile schema, copy module, daily share and gate.
 *
 * It mirrors Campaign 4's structure: day 0 / +3 / +7 cadence and the weekday
 * 07:00 to 11:30 PT window (the shared ScaleLab schedule), the ScaleLab
 * compliance footer with "Ref: SA-48271" as its final line, the copy version
 * pinned on each lead, and a hold instead of any fallback. The US holiday
 * blackout and the Email 1 freeze are the shared send calendar's
 * (send-calendar.js): it applies to every prospecting send of every campaign,
 * this one included, in the agent run and at the final gate.
 *
 * STATE TODAY: paused. INSURANCE_C1_LIVE is false, no lead carries the owner's
 * SEND_READY approval, and the daily share is 0 (insurance-campaign-1-share.js).
 * The copy module holds final copy for three hooks (2026-12-02); the other
 * three slots are empty. The owner's 3-email sequence (2026-12-08,
 * insurance-campaign-1-sequence.js) is the variant `sequence_1`, with its
 * per-lead values sealed on the profile; a lead assigned it is REVIEW_READY
 * and that assignment can never seal SEND_READY. insuranceSendBlock therefore refuses every insurance
 * lead at queue time, in routing and at the final gate. It is deliberately NOT a staffing campaign:
 * nothing here contains the word the staffing gates match on, so it has its own
 * gate at each of those points instead of borrowing Campaign 3's.
 *
 * Leaf-ish: requires only the insurance modules and the compliance footer, so
 * staffing-campaign.js and the gates can require it.
 */

const {
  INS_SCHEMA_MARKER, INS_PROFILE_INTEGRITY_FAILED, COPY_STATUS, REVIEW_STATUS,
  hasInsuranceProfileMarker, readInsuranceProfile, sameImportedFields,
} = require('./insurance-campaign-1-profile');
const {
  INSURANCE_C1_HOOKS, slotCopy, hookHasCopy, currentCopyVersion, renderInsuranceCopy, insuranceCopyProblem,
  insuranceCopyRenderProblem,
} = require('./insurance-campaign-1-copy');
const {
  SEQUENCE_VARIANT, sequenceCopyVersion, sequenceVarsProblem, sequenceCopyProblem, renderInsuranceSequence,
} = require('./insurance-campaign-1-sequence');
const { appendStaffingComplianceFooter, staffingSenderIdentity, staffingComplianceError } = require('./staffing-compliance');
const { isSendReadyApprovalReseal } = require('./send-ready-approval-reseal');

// Paused. Turning it on is a reviewed source change (docs/insurance-campaign-1.md).
const INSURANCE_C1_LIVE = false;
let liveOverride = null;
function insuranceC1Live() {
  return liveOverride === null ? INSURANCE_C1_LIVE : liveOverride;
}
/** Tests only: model the campaign live (true) or paused (false); null restores the source value. */
function setInsuranceC1LiveForTests(value) {
  liveOverride = value === null ? null : Boolean(value);
}

// Queueing open, sending paused (owner go-ahead 2026-12-10): a SEND_READY lead
// may be queued from the outreach screen, and it still cannot send while the
// campaign is paused (insuranceSendBlock is unchanged). Closing the queue again
// is a reviewed source change.
const INSURANCE_C1_QUEUE_OPEN = true;
let queueOpenOverride = null;
function insuranceC1QueueOpen() {
  return queueOpenOverride === null ? INSURANCE_C1_QUEUE_OPEN : queueOpenOverride;
}
/** Tests only: model the queue open (true) or closed (false); null restores the source value. */
function setInsuranceC1QueueOpenForTests(value) {
  queueOpenOverride = value === null ? null : Boolean(value);
}

const INSURANCE_CAMPAIGN_1 = Object.freeze({
  id: 'insurance_campaign_1',
  name: 'Insurance Campaign 1',
  family: 'insurance_campaign_1',
  niche: 'insurance_agency',
  nicheLabel: 'Insurance Agency',
  // No family keyword of another ScaleLab offer appears in any of these.
  emailTemplateId: 'insurance-campaign-1',
  personalizationStrategy: 'insurance_hook_variant_v1',
  offerVersion: 'insurance_meetings_performance_v1',
  model: null, // locked copy; rendering makes no model call
  owner: 'scalelab',
  get status() { return insuranceC1Live() ? 'approved' : 'draft'; },
  get ready() { return insuranceC1Live(); },
  // Queueable (never sendable) while the campaign is paused and its queue is open.
  get queueReady() { return insuranceC1Live() || insuranceC1QueueOpen(); },
});

const text = value => String(value == null ? '' : value).trim();
const normalizedEmail = value => text(value).toLowerCase();
const neverContacted = lead => !text(lead.lastEmailedAt) && !text(lead.emailStatus) && !(Number(lead.emailStep) > 0);

/**
 * Does anything on this lead name Insurance Campaign 1: its label, id, version,
 * template, lead type or an insurance profile? Such a lead is Insurance
 * Campaign 1 or nothing.
 */
function isInsuranceMarked(lead = {}) {
  return text(lead.campaign) === INSURANCE_CAMPAIGN_1.name
    || [lead.campaign, lead.campaignId, lead.intendedCampaignVersion].some(value => text(value) === INSURANCE_CAMPAIGN_1.id)
    || text(lead.emailTemplateId) === INSURANCE_CAMPAIGN_1.emailTemplateId
    || text(lead.leadNiche).toLowerCase() === INSURANCE_CAMPAIGN_1.niche
    || hasInsuranceProfileMarker(lead);
}

const isInsuranceTemplateId = id => text(id) === INSURANCE_CAMPAIGN_1.emailTemplateId;

// The assigned copy exists: the sequence's pinned version, or the hook slot's.
function assignedCopyExists(variant, copyVersion) {
  return variant === SEQUENCE_VARIANT ? Boolean(sequenceCopyVersion(copyVersion)) : Boolean(slotCopy(variant, copyVersion));
}

// Why a verified, assigned profile's own values cannot fill its assigned copy, or null.
function assignedRenderProblem(read) {
  if (read.variant === SEQUENCE_VARIANT) return sequenceVarsProblem(read.sequenceVars);
  return insuranceCopyRenderProblem({ variant: read.variant, copyVersion: read.copyVersion, vars: read.vars });
}

/**
 * Why an insurance-marked lead may not be queued or sent, or null (null for
 * every other lead). In order: complete Insurance Campaign 1 identity, a
 * verified profile for this address, a clean contact status, AN ASSIGNED COPY
 * VARIANT whose slot still holds the pinned copy version, the owner's SEND_READY
 * approval, and the campaign live. (Holidays are the shared send calendar's job.)
 *
 * A refusal is a hold: nothing falls back to another campaign or copy.
 */
function insuranceSendBlock(lead = {}) {
  if (!isInsuranceMarked(lead)) return null;
  const notReady = insuranceReadinessBlock(lead);
  if (notReady) return notReady;
  if (!insuranceC1Live()) return `${INSURANCE_CAMPAIGN_1.name} is paused`;
  return null;
}

/**
 * Why an insurance-marked lead may not be QUEUED, or null (null for every
 * other lead): the same checks as insuranceSendBlock up to and including the
 * owner's SEND_READY approval, then the campaign live or its queue open.
 * Queueing is preparation only: delivery still answers to insuranceSendBlock,
 * which refuses every lead while the campaign is paused.
 */
function insuranceQueueBlock(lead = {}) {
  if (!isInsuranceMarked(lead)) return null;
  const notReady = insuranceReadinessBlock(lead);
  if (notReady) return notReady;
  if (!insuranceC1Live() && !insuranceC1QueueOpen()) return `${INSURANCE_CAMPAIGN_1.name} is paused`;
  return null;
}

/** The checks queueing and sending share, in order; null when they all pass. Marked leads only. */
function insuranceReadinessBlock(lead) {
  if (text(lead.campaign) !== INSURANCE_CAMPAIGN_1.name
    || text(lead.emailTemplateId) !== INSURANCE_CAMPAIGN_1.emailTemplateId
    || text(lead.intendedCampaignVersion) !== INSURANCE_CAMPAIGN_1.id
    || text(lead.leadNiche).toLowerCase() !== INSURANCE_CAMPAIGN_1.niche) {
    return 'Insurance Campaign 1 lead requires its explicit campaign, lead type, template and version';
  }
  const read = readInsuranceProfile(lead, { campaignId: INSURANCE_CAMPAIGN_1.id });
  if (!read.ok) return read.reason === INS_PROFILE_INTEGRITY_FAILED ? INS_PROFILE_INTEGRITY_FAILED : `Insurance Campaign 1 lead is not sendable: ${read.reason}`;
  if (normalizedEmail(read.profile.email) !== normalizedEmail(lead.email)) return 'Insurance Campaign 1 lead profile belongs to another address';
  if (read.profile.contact_status !== 'VALID') return `Insurance Campaign 1 contact status is ${read.profile.contact_status || '(blank)'}`;
  if (read.awaitingCopy || !read.variant) return 'Insurance Campaign 1 lead is awaiting copy: no copy variant is assigned';
  if (!assignedCopyExists(read.variant, read.copyVersion)) {
    return `Insurance Campaign 1 lead is awaiting copy: ${read.variant} ${read.copyVersion} has no copy`;
  }
  // The assigned copy must be able to carry this lead's own values: a blank
  // city, an address in the city field or a lead outside the hook's state
  // (or, for the sequence, values that cannot fill it) means there is no email
  // to send, whatever else has been approved.
  const renderProblem = assignedRenderProblem(read);
  if (renderProblem) return `Insurance Campaign 1 lead cannot be rendered: ${renderProblem}`;
  if (read.profile.review_status !== REVIEW_STATUS.SEND) return 'Insurance Campaign 1 lead is REVIEW READY, not SEND READY';
  return null;
}

/**
 * The dashboard's word for where an insurance lead stands, or null for any
 * other lead. "Awaiting copy" until a variant is assigned.
 */
function insuranceCopyState(lead = {}) {
  if (!isInsuranceMarked(lead)) return null;
  const read = readInsuranceProfile(lead, { campaignId: INSURANCE_CAMPAIGN_1.id });
  if (!read.ok) return { state: 'Profile unreadable', awaitingCopy: true, finalHook: '', variant: '', copyVersion: '', catchAll: false, cohort: '', hookSegment: '' };
  const p = read.profile;
  const renderProblem = insuranceRenderProblem(lead);
  const state = read.awaitingCopy ? 'Awaiting copy'
    : !assignedCopyExists(read.variant, read.copyVersion) ? 'Awaiting copy'
      : renderProblem ? 'Copy assigned, cannot render'
        : p.review_status === REVIEW_STATUS.SEND ? 'Send ready' : 'Copy assigned, awaiting approval';
  const seq = read.sequenceVars;
  return { state, awaitingCopy: state === 'Awaiting copy', finalHook: p.final_hook, variant: p.copy_variant, copyVersion: p.copy_version,
    catchAll: p.catch_all === 'true', cohort: p.cohort, hookSegment: p.hook_segment, renderProblem: renderProblem || '',
    openerRule: seq ? seq.opener_rule : '', mechanism: seq ? seq.mechanism : '', tier: seq ? seq.tier : '' };
}

/**
 * Why this insurance lead's values cannot fill its copy, or null. For an
 * assigned lead, the copy it was assigned; for a lead awaiting copy, the copy
 * its final_hook would get today (null when that slot is still empty: there is
 * nothing to render yet). Null for any other lead. Pure.
 */
function insuranceRenderProblem(lead = {}) {
  if (!isInsuranceMarked(lead)) return null;
  const read = readInsuranceProfile(lead, { campaignId: INSURANCE_CAMPAIGN_1.id });
  if (!read.ok) return null;
  if (!read.awaitingCopy) return assignedCopyExists(read.variant, read.copyVersion) ? assignedRenderProblem(read) : null;
  const variant = read.profile.final_hook;
  const copyVersion = currentCopyVersion(variant);
  if (!variant || !slotCopy(variant, copyVersion)) return null;
  return insuranceCopyRenderProblem({ variant, copyVersion, vars: read.vars });
}

/** Is this insurance lead a catch-all address (queued last when sending starts)? */
function isInsuranceCatchAll(lead = {}) {
  const read = hasInsuranceProfileMarker(lead) ? readInsuranceProfile(lead) : null;
  return Boolean(read?.ok && read.profile.catch_all === 'true');
}

/**
 * Ordering only: among the insurance leads of a batch, catch-all addresses go
 * last. Every other lead keeps its exact position, and with no insurance lead
 * in the batch the batch is returned unchanged.
 */
function insuranceCatchAllsLast(leads = []) {
  const positions = [];
  leads.forEach((lead, index) => { if (isInsuranceMarked(lead)) positions.push(index); });
  if (positions.length < 2) return [...leads];
  const insurance = positions.map(index => leads[index]);
  const ordered = [...insurance.filter(lead => !isInsuranceCatchAll(lead)), ...insurance.filter(isInsuranceCatchAll)];
  const out = [...leads];
  positions.forEach((index, i) => { out[index] = ordered[i]; });
  return out;
}

// ── campaign_notes write guard ───────────────────────────────────────────────
// An insurance lead's campaign_notes is its sealed profile. It is written once
// by the import on a new row. The ONE later change allowed is a re-seal that
// differs only in the assignment fields (final_hook, copy variant, copy
// version, review status and who assigned it), on a lead that has never been
// contacted and is still in Import. Assigning a variant needs a slot that holds
// copy, and pins that slot's version. Assigning the sequence (sequence_1) needs
// its values to fill it and never seals SEND_READY. The owner's approval of a
// sequence lead is its own re-seal: the same profile with only review_status
// moved from REVIEW_READY to SEND_READY, on a never-contacted Import lead
// whose copy renders. No writer can put an insurance profile on any other lead.
const INSURANCE_PROFILE_READ_ONLY = 'insurance_campaign_1_profile_read_only';

function insuranceAssignmentAllowed(current = {}, next) {
  const before = readInsuranceProfile(current, { campaignId: INSURANCE_CAMPAIGN_1.id });
  const after = readInsuranceProfile({ campaign_notes: next }, { campaignId: INSURANCE_CAMPAIGN_1.id });
  if (!before.ok || !after.ok) return false;
  if (!sameImportedFields(before.profile, after.profile)) return false;
  if (normalizedEmail(after.profile.email) !== normalizedEmail(current.email)) return false;
  if (!neverContacted(current) || text(current.stage) !== 'Import') return false;
  if (after.profile.copy_status === COPY_STATUS.ASSIGNED && !assignedCopyExists(after.variant, after.copyVersion)) return false;
  if (after.isSequence && (after.profile.review_status !== REVIEW_STATUS.REVIEW || sequenceVarsProblem(after.sequenceVars))) return false;
  return true;
}

/** Is `next` exactly the owner's SEND_READY approval of `current`'s profile? Pure. */
function insuranceApprovalAllowed(current = {}, next) {
  const before = readInsuranceProfile(current, { campaignId: INSURANCE_CAMPAIGN_1.id });
  const after = readInsuranceProfile({ campaign_notes: next }, { campaignId: INSURANCE_CAMPAIGN_1.id });
  if (!isSendReadyApprovalReseal({ current, before, after, reviewStatus: REVIEW_STATUS })) return false;
  return assignedCopyExists(after.variant, after.copyVersion) && !assignedRenderProblem(after);
}

/** Why writing `nextNotes` over `current`'s campaign_notes is refused, or null. Pure. */
function insuranceCampaignNotesRefusal(current = {}, nextNotes) {
  const next = String(nextNotes ?? '');
  if (next === String(current.campaign_notes ?? current.campaignNotes ?? '')) return null;
  if (isInsuranceMarked(current)) {
    return insuranceAssignmentAllowed(current, next) || insuranceApprovalAllowed(current, next) ? null
      : `${INSURANCE_PROFILE_READ_ONLY}: an Insurance Campaign 1 lead's campaign_notes is its sealed profile; only a copy assignment or the owner's SEND_READY approval on an uncontacted Import lead may re-seal it`;
  }
  if (next.includes(INS_SCHEMA_MARKER)) {
    return `${INSURANCE_PROFILE_READ_ONLY}: an Insurance Campaign 1 profile is written only by the Insurance Campaign 1 import`;
  }
  return null;
}

// ── queue guard ──────────────────────────────────────────────────────────────
// The hard gate, at the one place every lead write passes (outreach-state.js
// applyLeadChange) and at the dashboard's stage endpoints: an Insurance
// Campaign 1 lead moves to Queued only when insuranceQueueBlock allows it. A
// lead with no assigned copy variant therefore stays where it is, "Awaiting
// copy", whichever path asks. Pure.
const INSURANCE_QUEUE_REFUSED = 'insurance_campaign_1_queue_refused';
function insuranceQueueRefusal(current = {}, patch = {}) {
  if (!Object.prototype.hasOwnProperty.call(patch || {}, 'stage') || text(patch.stage) !== 'Queued') return null;
  const after = { ...current, ...patch };
  if (!isInsuranceMarked(current) && !isInsuranceMarked(after)) return null;
  const block = insuranceQueueBlock(after);
  return block ? `${INSURANCE_QUEUE_REFUSED}: ${block}` : null;
}

// ── render and validate ──────────────────────────────────────────────────────
/**
 * One Insurance Campaign 1 email from the lead's assigned variant and pinned
 * copy version, with the same ScaleLab compliance footer as Campaign 3 and
 * Campaign 4 (no website line; "Ref: SA-48271" last, so Gmail filtering and
 * reply routing hold). Throws for a lead awaiting copy.
 */
function renderInsuranceEmail(lead = {}, step = 1, options = {}) {
  if (!isInsuranceMarked(lead)) throw new Error('Insurance Campaign 1 assignment required');
  const read = readInsuranceProfile(lead, { campaignId: INSURANCE_CAMPAIGN_1.id });
  if (!read.ok) throw new Error(`Insurance Campaign 1 Email ${step} refused: ${read.reason}${read.detail ? ` (${read.detail})` : ''}`);
  if (read.awaitingCopy) throw new Error(`Insurance Campaign 1 Email ${step} refused: the lead is awaiting copy`);
  const identity = staffingSenderIdentity(options.env || process.env, options);
  if (read.isSequence) {
    const sequence = renderInsuranceSequence({
      copyVersion: read.copyVersion, step, vars: read.sequenceVars,
      appendFooter: body => appendStaffingComplianceFooter(body, identity, { includeWebsite: false }),
    });
    return { subject: step === 1 ? sequence.subject : null, approvedSubject: sequence.subject, body: sequence.body, core: sequence.core,
      html: sequence.html, step, campaignId: INSURANCE_CAMPAIGN_1.id, copyVariant: read.variant, copyVersion: read.copyVersion,
      openerRule: read.sequenceVars.opener_rule, tier: read.sequenceVars.tier, copyVersionReason: 'pinned_on_profile' };
  }
  const rendered = renderInsuranceCopy({
    variant: read.variant, copyVersion: read.copyVersion, step, vars: read.vars,
    appendFooter: body => appendStaffingComplianceFooter(body, identity, { includeWebsite: false }),
  });
  return { subject: step === 1 ? rendered.subject : null, approvedSubject: rendered.subject, body: rendered.body, html: rendered.html,
    step, campaignId: INSURANCE_CAMPAIGN_1.id, copyVariant: read.variant, copyVersion: read.copyVersion, copyVersionReason: 'pinned_on_profile' };
}

/**
 * Why an assembled insurance email may not be sent, or null. A sequence email
 * (copyVariant `sequence_1`) is checked against the sequence's rules on its
 * core text plus the compliance footer; any other email against the per-hook
 * copy rules (which a sequence body fails, so a missing copyVariant holds).
 */
function validateInsuranceEmail({ subject, body, core, leadId, step: stepInput, copyVariant } = {}, stepArgument) {
  const step = stepArgument || stepInput || 1;
  if (/staffing agenc|employer accounts|receptionist|missed calls?/i.test(String(body || ''))) {
    return 'insurance body contains another offer\'s language';
  }
  if (copyVariant === SEQUENCE_VARIANT) {
    if (typeof core !== 'string' || !String(body || '').startsWith(core)) return 'a sequence email needs its core text';
    return sequenceCopyProblem({ subject: step === 1 ? subject || '' : subject || 'thread', body: core, step }) || staffingComplianceError(body, { leadId });
  }
  return insuranceCopyProblem({ subject: subject || '', body, step }) || staffingComplianceError(body, { leadId });
}

module.exports = {
  INSURANCE_CAMPAIGN_1, INSURANCE_C1_HOOKS, INSURANCE_PROFILE_READ_ONLY,
  insuranceC1Live, setInsuranceC1LiveForTests, insuranceC1QueueOpen, setInsuranceC1QueueOpenForTests,
  isInsuranceMarked, isInsuranceTemplateId, insuranceSendBlock, insuranceQueueBlock, insuranceReadinessBlock, insuranceCopyState, insuranceRenderProblem,
  isInsuranceCatchAll, insuranceCatchAllsLast,
  insuranceAssignmentAllowed, insuranceApprovalAllowed, insuranceCampaignNotesRefusal, INSURANCE_QUEUE_REFUSED, insuranceQueueRefusal,
  renderInsuranceEmail, validateInsuranceEmail, hookHasCopy,
};
