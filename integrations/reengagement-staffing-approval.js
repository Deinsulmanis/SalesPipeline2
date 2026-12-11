'use strict';

/**
 * The owner's SEND_READY approval for Re-engagement Staffing Campaign leads
 * (owner request 2026-12-11, "#5"), and its withdrawal.
 *
 *   POST /api/reengagement-staffing/leads/approve
 *   { "schema": "reengagement_staffing_approval_v1", "action": "approve" | "revoke",
 *     "lead_ids": [...], "lead_ids_md5": "<md5 of the sorted, comma-joined ids>",
 *     "approved_by": "owner", "dry_run": true }
 *
 * approve: REVIEW_READY to SEND_READY, adding approved_at and approved_by to the
 * sealed profile. Each lead is re-checked against its canonical row: this
 * campaign's own identity and an intact profile that renders, Contacted or
 * Done, not replied, no opt-out, bounce, archive, hold or Suppression-list
 * entry, and a GetLeads verification record that is neither invalid nor
 * excluded. Approval does not send anything: the journey stays off until it is
 * armed, and its Email 1 also needs a verification at most 14 days old.
 * revoke: SEND_READY back to REVIEW_READY, removing the approval fields. Always
 * allowed for an approved lead whose profile is intact.
 *
 * Writes campaign_notes only, one compare-and-set per lead (applyLeadChanges),
 * refused unless the row is exactly as read. The write guard
 * (reengagementStaffingCampaignNotesRefusal) accepts only these two transitions.
 * dry_run is the default and writes nothing. Planning is pure.
 */

const crypto = require('node:crypto');
const { sendSuppressionReason } = require('./pipeline-state');
const { readEmailVerification } = require('./email-verification-outcomes');
const {
  REENGAGEMENT_STAFFING, MOVABLE_STAGES, TERMINAL_MARKERS,
  isReengagementStaffingMarked, reengagementStaffingIdentityBlock, reengagementStaffingApprovalTransition,
} = require('./reengagement-staffing-campaign');
const { REVIEW_STATUS, readReengagementStaffingProfile, reengagementStaffingReviewedProfile } = require('./reengagement-staffing-profile');

const APPROVAL_SCHEMA = 'reengagement_staffing_approval_v1';
const ACTIONS = Object.freeze(['approve', 'revoke']);
const MAX_RECORDS = 600;
const APPROVER = /^[a-z][a-z0-9_. -]{0,39}$/i;

const text = value => String(value == null ? '' : value).trim();
const invalid = message => Object.assign(new Error(message), { code: 'invalid_payload' });
const idsFingerprint = ids => crypto.createHash('md5').update(ids.slice().sort().join(','), 'utf8').digest('hex');

function validateApprovalPayload(payload = {}) {
  if (!payload || typeof payload !== 'object') throw invalid('payload must be an object');
  if (payload.schema !== APPROVAL_SCHEMA) throw invalid(`schema must be ${APPROVAL_SCHEMA}`);
  const action = text(payload.action).toLowerCase();
  if (!ACTIONS.includes(action)) throw invalid(`action must be one of ${ACTIONS.join(', ')}`);
  if (!Array.isArray(payload.lead_ids) || !payload.lead_ids.length) throw invalid('lead_ids must be a non-empty array');
  if (payload.lead_ids.length > MAX_RECORDS) throw invalid(`at most ${MAX_RECORDS} lead ids per request`);
  const ids = payload.lead_ids.map(text);
  if (ids.some(id => !id)) throw invalid('every lead id must be text');
  if (new Set(ids).size !== ids.length) throw invalid('lead ids repeat');
  if (!/^[0-9a-f]{32}$/.test(text(payload.lead_ids_md5))) throw invalid('lead_ids_md5 is required');
  if (idsFingerprint(ids) !== text(payload.lead_ids_md5)) throw invalid('lead_ids_md5 does not match the lead ids sent');
  const approvedBy = text(payload.approved_by);
  if (action === 'approve' && !APPROVER.test(approvedBy)) throw invalid('approved_by must name who approves (letters, digits, space, . _ -; no email address)');
  return { action, ids, idsMd5: text(payload.lead_ids_md5), approvedBy };
}

/** Pure: the campaign_notes patch for each lead that changes, and why the rest do not. */
function planReengagementStaffingApproval(payload, { leads = [], suppressedEmails = new Set() } = {}, { now = () => new Date() } = {}) {
  const request = validateApprovalPayload(payload);
  const byId = new Map();
  for (const lead of leads) {
    const id = text(lead?.id);
    if (id) byId.set(id, [...(byId.get(id) || []), lead]);
  }
  const approvedAt = now().toISOString();
  const changes = [];
  const unchanged = [];
  const refusals = [];
  for (const id of request.ids) {
    const refuse = (code, reason) => refusals.push({ leadId: id, code, reason });
    const rows = byId.get(id) || [];
    if (rows.length !== 1) { refuse('lead_not_found', 'not exactly one lead has this id'); continue; }
    const lead = rows[0];
    if (!isReengagementStaffingMarked(lead)) { refuse('not_in_campaign', 'the lead is not in the Re-engagement Staffing Campaign'); continue; }
    const identity = reengagementStaffingIdentityBlock(lead);
    if (identity) { refuse('identity', identity); continue; }
    const read = readReengagementStaffingProfile(lead, { campaignId: REENGAGEMENT_STAFFING.id });
    const status = read.profile.review_status;
    if (request.action === 'revoke') {
      if (status !== REVIEW_STATUS.SEND) { unchanged.push({ leadId: id, reason: `already ${status}` }); continue; }
    } else {
      if (status === REVIEW_STATUS.SEND) { unchanged.push({ leadId: id, reason: 'already SEND_READY' }); continue; }
      const notes = String(lead.notes || '');
      const suppressed = sendSuppressionReason(lead, { suppressedEmails });
      if (suppressed || TERMINAL_MARKERS.test(notes) || notes.includes('[MANUAL HOLD]')) {
        refuse('suppressed', `the lead is stopped (${suppressed || 'reply, bounce, archive or hold marker'})`); continue;
      }
      if (text(lead.emailStatus).toLowerCase() === 'replied') { refuse('replied', 'the lead replied'); continue; }
      if (!MOVABLE_STAGES.includes(text(lead.stage))) { refuse('stage', `stage ${text(lead.stage) || '(blank)'} is not Contacted or Done`); continue; }
      const verification = readEmailVerification(lead);
      if (!verification) { refuse('not_verified', 'the lead has no email verification record'); continue; }
      if (verification.result === 'invalid' || verification.excluded) {
        refuse('verification_excluded', `email verification excluded this address (${verification.result})`); continue;
      }
    }
    let next;
    try {
      next = reengagementStaffingReviewedProfile(lead, { action: request.action, approvedBy: request.approvedBy, approvedAt });
    } catch (error) { refuse('profile', error.message); continue; }
    // The same rule the write guard applies to the row it overwrites.
    if (reengagementStaffingApprovalTransition(lead, next) !== request.action) {
      refuse('transition_refused', 'the write guard would refuse this change'); continue;
    }
    const verification = readEmailVerification(lead);
    changes.push({
      leadId: id, from: status, to: request.action === 'approve' ? REVIEW_STATUS.SEND : REVIEW_STATUS.REVIEW,
      verification: verification ? `${verification.result}${verification.catchAll === true ? ' catch-all' : ''}${verification.sendLast ? ' send last' : ''}` : '',
      verifiedOn: verification?.verifiedOn || '',
      expectedState: {
        email: String(lead.email ?? ''), campaign: String(lead.campaign ?? ''), intendedCampaignVersion: String(lead.intendedCampaignVersion ?? ''),
        emailTemplateId: String(lead.emailTemplateId ?? ''), campaign_notes: String(lead.campaign_notes ?? lead.campaignNotes ?? ''),
        stage: String(lead.stage ?? ''), emailStatus: String(lead.emailStatus ?? ''), notes: String(lead.notes ?? ''),
      },
      patch: { campaign_notes: next },
    });
  }
  const refusalsByCode = {};
  for (const refusal of refusals) refusalsByCode[refusal.code] = (refusalsByCode[refusal.code] || 0) + 1;
  return { request, approvedAt, changes, unchanged, refusals, refusalsByCode };
}

const tally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});

/** Apply the approval (or its withdrawal). `dryRun` (the default) writes nothing. */
async function approveReengagementStaffingLeads({ payload, dryRun = true, readCorpus, applyChanges, now } = {}) {
  if (!readCorpus || !applyChanges) throw new Error('Re-engagement Staffing approval requires readCorpus and applyChanges');
  validateApprovalPayload(payload);
  const corpus = await readCorpus();
  const plan = planReengagementStaffingApproval(payload, corpus, { now });
  let outcomes = [];
  if (!dryRun && plan.changes.length) {
    outcomes = await applyChanges(plan.changes.map(change => ({ leadId: change.leadId, patch: change.patch, expectedState: change.expectedState })));
  }
  return {
    dryRun: Boolean(dryRun), campaignId: REENGAGEMENT_STAFFING.id, action: plan.request.action,
    approvedBy: plan.request.action === 'approve' ? plan.request.approvedBy : '', approvedAt: plan.request.action === 'approve' ? plan.approvedAt : '',
    received: plan.request.ids.length, leadIdsMd5: plan.request.idsMd5,
    planned: plan.changes.length, unchanged: plan.unchanged.length, refused: plan.refusals.length,
    written: outcomes.filter(outcome => outcome.status === 'succeeded').length,
    plannedIdsMd5: plan.changes.length ? idsFingerprint(plan.changes.map(change => change.leadId)) : '',
    byVerification: tally(plan.changes, change => change.verification),
    byVerifiedOn: tally(plan.changes, change => change.verifiedOn),
    changes: plan.changes.map(({ leadId, from, to, verification, verifiedOn }) => ({ leadId, from, to, verification, verifiedOn })),
    outcomes, unchangedLeads: plan.unchanged, refusals: plan.refusals, refusalsByCode: plan.refusalsByCode,
  };
}

module.exports = {
  APPROVAL_SCHEMA, ACTIONS, MAX_RECORDS, idsFingerprint,
  validateApprovalPayload, planReengagementStaffingApproval, approveReengagementStaffingLeads,
};
