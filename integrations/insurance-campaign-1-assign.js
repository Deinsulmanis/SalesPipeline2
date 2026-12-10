'use strict';

/**
 * Insurance Campaign 1 copy assignment (owner brief 2026-11-29): change a
 * lead's final_hook and assign its copy variant later, without re-importing.
 *
 * Pure planning: reads nothing, writes nothing. The caller commits each patch
 * through applyLeadChanges (one compare-and-set per lead) and mirrors it. The
 * only field patched is campaign_notes: the profile is re-sealed with the same
 * imported fields and new assignment fields, the one change
 * insuranceCampaignNotesRefusal allows.
 *
 * A request can name leads one by one (`records`) and/or give rules that apply
 * to every Insurance Campaign 1 lead:
 *
 *   records: [{ email | lead_id, final_hook?, copy_variant? }]
 *   rules: {
 *     final_hook_by_hook_segment: { B_FL: 'renewal_list_fl', ... },
 *     final_hook_by_cohort:       { A_TX: 'renewal_list_tx', ... },
 *     assign_variant_from_final_hook: true,     // variant = the lead's final_hook
 *     only_final_hooks: ['renewal_list_tx'],    // limit the rules to these hooks
 *     unassign_unrenderable: true,              // an assigned lead whose values cannot fill
 *   }                                           // its copy goes back to awaiting copy
 *
 * A record's own values win over a rule. `copy_variant: ""` unassigns (back to
 * awaiting copy). A variant can be assigned only when its slot in
 * insurance-campaign-1-copy.js holds copy; the slot's current copy version is
 * then pinned on the lead and kept for as long as the same variant stays
 * assigned. A variant whose slot is empty is refused (`copy_slot_empty`);
 * final_hook can still be edited.
 *
 * A variant is assigned only to a lead whose own values can fill its subject
 * and all three emails (insuranceCopyRenderProblem): a blank city, an address
 * in the city field or a lead outside the hook's state is refused
 * (`cannot_render`) and stays awaiting copy, so a later rule cannot sweep it
 * back in. `unassign_unrenderable` returns leads that were assigned before
 * this check existed to awaiting copy; it never assigns.
 *
 * `owner_approved_send_ready: true` records the owner's approval and seals an
 * assigned lead SEND_READY; without it a newly assigned lead is REVIEW_READY
 * and cannot be queued. Only a lead that was never contacted and is still in
 * Import can be changed. Nothing here queues, routes or sends.
 *
 * A lead assigned the owner's sequence (variant sequence_1, 2026-12-08) is
 * refused here (`sequence_assigned`): it changes only through
 * insurance-campaign-1-sequence-assign.js.
 */

const { INSURANCE_CAMPAIGN_1, isInsuranceMarked, insuranceCampaignNotesRefusal } = require('./insurance-campaign');
const { INSURANCE_C1_HOOKS, currentCopyVersion, hookHasCopy, insuranceCopyRenderProblem } = require('./insurance-campaign-1-copy');
const {
  ASSIGNMENT_FIELDS, COPY_STATUS, REVIEW_STATUS, readInsuranceProfile, serializeInsuranceProfile,
} = require('./insurance-campaign-1-profile');

const INS_ASSIGN_SCHEMA = 'insurance_campaign_1_assign_v1';
const MAX_RECORDS = 2000;
const text = value => (value === null || value === undefined ? '' : String(value).trim());
const normalizeEmail = value => text(value).toLowerCase();
const has = (object, key) => Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);
const neverContacted = lead => !text(lead.lastEmailedAt) && !text(lead.emailStatus) && !(Number(lead.emailStep) > 0);

function validateAssignPayload(payload = {}) {
  const fail = message => { throw Object.assign(new Error(message), { code: 'invalid_payload' }); };
  if (!payload || typeof payload !== 'object') fail('payload must be an object');
  if (payload.schema !== INS_ASSIGN_SCHEMA) fail(`schema must be ${INS_ASSIGN_SCHEMA}`);
  const records = payload.records === undefined ? [] : payload.records;
  if (!Array.isArray(records)) fail('records must be an array');
  if (records.length > MAX_RECORDS) fail(`at most ${MAX_RECORDS} records per request`);
  const rules = payload.rules === undefined ? {} : payload.rules;
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) fail('rules must be an object');
  const knownRules = ['final_hook_by_hook_segment', 'final_hook_by_cohort', 'assign_variant_from_final_hook', 'only_final_hooks', 'unassign_unrenderable'];
  const unknown = Object.keys(rules).filter(key => !knownRules.includes(key));
  if (unknown.length) fail(`unknown rule(s): ${unknown.join(', ')}`);
  for (const key of ['final_hook_by_hook_segment', 'final_hook_by_cohort']) {
    const map = rules[key];
    if (map === undefined) continue;
    if (!map || typeof map !== 'object' || Array.isArray(map)) fail(`${key} must be an object`);
    for (const hook of Object.values(map)) if (!INSURANCE_C1_HOOKS.includes(hook)) fail(`${key} names an unknown hook: ${hook}`);
  }
  if (rules.only_final_hooks !== undefined
    && (!Array.isArray(rules.only_final_hooks) || rules.only_final_hooks.some(hook => !INSURANCE_C1_HOOKS.includes(hook)))) {
    fail('only_final_hooks must list known hooks');
  }
  if (rules.unassign_unrenderable !== undefined && typeof rules.unassign_unrenderable !== 'boolean') fail('unassign_unrenderable must be true or false');
  const hasRule = Boolean(rules.final_hook_by_hook_segment || rules.final_hook_by_cohort || rules.assign_variant_from_final_hook === true
    || rules.unassign_unrenderable === true);
  if (!records.length && !hasRule) fail('give records or at least one rule');
  if (!text(payload.assigned_by)) fail('assigned_by is required');
  return { records, rules, hasRule, assignedBy: text(payload.assigned_by).slice(0, 80), sendReady: payload.owner_approved_send_ready === true };
}

/** Pure: the patch for every lead that would change, and why the rest are refused or left alone. */
function planInsuranceAssignment(payload, { leads = [] } = {}, { now = () => new Date().toISOString() } = {}) {
  const request = validateAssignPayload(payload);
  // One row per lead id (the corpus can hold the same lead from Sheets and from Supabase).
  const insurance = new Map();
  for (const lead of leads) {
    if (isInsuranceMarked(lead) && text(lead.id) && !insurance.has(text(lead.id))) insurance.set(text(lead.id), lead);
  }
  const byEmail = new Map();
  for (const lead of insurance.values()) byEmail.set(normalizeEmail(lead.email), [...(byEmail.get(normalizeEmail(lead.email)) || []), lead]);

  const refusals = [];
  const wanted = new Map(); // lead id -> { lead, record }
  request.records.forEach((record, index) => {
    const email = normalizeEmail(record?.email);
    const refuse = (code, reason) => refusals.push({ index, email, leadId: text(record?.lead_id), code, reason });
    for (const key of ['final_hook', 'copy_variant']) {
      if (has(record, key) && text(record[key]) && !INSURANCE_C1_HOOKS.includes(text(record[key]))) return refuse(`invalid_${key}`, `${key} is not a known hook`);
    }
    if (has(record, 'final_hook') && !text(record.final_hook)) return refuse('invalid_final_hook', 'final_hook cannot be blank');
    const matches = text(record?.lead_id) ? [insurance.get(text(record.lead_id))].filter(Boolean) : (byEmail.get(email) || []);
    if (matches.length !== 1) return refuse('lead_not_found', 'not exactly one Insurance Campaign 1 lead matches');
    const lead = matches[0];
    if (email && normalizeEmail(lead.email) !== email) return refuse('identity_mismatch', 'lead_id and email name different leads');
    if (wanted.has(text(lead.id))) return refuse('duplicate_in_request', 'the lead is named twice in this request');
    wanted.set(text(lead.id), { lead, record, index });
    return undefined;
  });
  if (request.hasRule) {
    for (const lead of insurance.values()) if (!wanted.has(text(lead.id))) wanted.set(text(lead.id), { lead, record: null, index: null });
  }

  const changes = [];
  const unassigned = [];
  let unchanged = 0;
  for (const { lead, record, index } of wanted.values()) {
    const email = normalizeEmail(lead.email);
    const refuse = (code, reason) => refusals.push({ index, email, leadId: text(lead.id), code, reason });
    const read = readInsuranceProfile(lead, { campaignId: INSURANCE_CAMPAIGN_1.id });
    if (!read.ok) { refuse('profile_unreadable', read.detail || read.reason); continue; }
    // A lead on the owner's sequence (sequence_1) changes only through the sequence assignment.
    if (read.isSequence) { refuse('sequence_assigned', 'the lead has the sequence copy; use POST /api/insurance/campaign-1/sequence/assign'); continue; }
    const before = read.profile;
    // final_hook: the record's value, else a rule, else unchanged.
    let finalHook = before.final_hook;
    const ruled = request.rules.final_hook_by_hook_segment?.[before.hook_segment] || request.rules.final_hook_by_cohort?.[before.cohort];
    if (record && has(record, 'final_hook')) finalHook = text(record.final_hook);
    else if (ruled) finalHook = ruled;
    const inRuleScope = !request.rules.only_final_hooks || request.rules.only_final_hooks.includes(finalHook);
    if (!record && !inRuleScope) continue;
    // copy_variant: the record's value, else the rule, else unchanged.
    let variant = before.copy_variant;
    if (record && has(record, 'copy_variant')) variant = text(record.copy_variant);
    else if (request.rules.assign_variant_from_final_hook === true && inRuleScope) variant = finalHook;
    const next = { ...before, final_hook: finalHook };
    // A variant is only for a lead whose own values can fill its copy.
    let unassignReason = '';
    if (variant && hookHasCopy(variant)) {
      const keeps = before.copy_status === COPY_STATUS.ASSIGNED && before.copy_variant === variant;
      const problem = insuranceCopyRenderProblem({ variant, copyVersion: keeps ? before.copy_version : currentCopyVersion(variant), vars: read.vars });
      if (problem) {
        const namedByRecord = Boolean(record && has(record, 'copy_variant'));
        if (keeps && request.rules.unassign_unrenderable === true && inRuleScope && !namedByRecord) {
          unassignReason = problem;
          variant = '';
        } else if (keeps && !namedByRecord && request.rules.assign_variant_from_final_hook !== true && !request.sendReady) {
          // Not asked to assign or approve anything for this lead: leave it as it is.
        } else {
          refuse('cannot_render', problem);
          continue;
        }
      }
    }
    if (!variant) {
      Object.assign(next, { copy_status: COPY_STATUS.AWAITING, copy_variant: '', copy_version: '', review_status: REVIEW_STATUS.AWAITING, assigned_at: '', assigned_by: '' });
    } else {
      if (!hookHasCopy(variant)) { refuse('copy_slot_empty', `${variant} has no copy yet`); continue; }
      const sameVariant = before.copy_status === COPY_STATUS.ASSIGNED && before.copy_variant === variant;
      const review = request.sendReady ? REVIEW_STATUS.SEND
        : (sameVariant && before.review_status === REVIEW_STATUS.SEND ? REVIEW_STATUS.SEND : REVIEW_STATUS.REVIEW);
      const sameAssignment = sameVariant && before.review_status === review;
      Object.assign(next, {
        copy_status: COPY_STATUS.ASSIGNED, copy_variant: variant,
        // The pinned version stays while the same variant stays assigned.
        copy_version: sameVariant ? before.copy_version : currentCopyVersion(variant),
        review_status: review,
        assigned_at: sameAssignment ? before.assigned_at : String(now()),
        assigned_by: sameAssignment ? before.assigned_by : request.assignedBy,
      });
    }
    if (ASSIGNMENT_FIELDS.every(field => next[field] === before[field])) { unchanged += 1; continue; }
    if (!neverContacted(lead) || text(lead.stage) !== 'Import') {
      refuse('lead_not_editable', 'only a never-contacted Import-stage lead can be changed');
      continue;
    }
    let campaignNotes;
    try { campaignNotes = serializeInsuranceProfile(next); } catch (error) { refuse('profile_invalid', error.message); continue; }
    const notesRefusal = insuranceCampaignNotesRefusal(lead, campaignNotes);
    if (notesRefusal) { refuse('notes_refused', notesRefusal); continue; }
    if (unassignReason) unassigned.push({ leadId: text(lead.id), variant: before.copy_variant, reason: unassignReason });
    changes.push({
      leadId: text(lead.id), email, agency: text(lead.company),
      from: { finalHook: before.final_hook, variant: before.copy_variant, copyVersion: before.copy_version, reviewStatus: before.review_status },
      to: { finalHook: next.final_hook, variant: next.copy_variant, copyVersion: next.copy_version, reviewStatus: next.review_status },
      ...(unassignReason ? { unassignedBecause: unassignReason } : {}),
      expectedState: {
        campaign: String(lead.campaign || ''), campaign_notes: String(lead.campaign_notes || ''), stage: String(lead.stage || ''),
        emailStep: String(lead.emailStep || ''), senderInboxId: String(lead.senderInboxId || ''),
      },
      patch: { campaign_notes: campaignNotes },
    });
  }
  const refusalsByCode = {};
  for (const refusal of refusals) refusalsByCode[refusal.code] = (refusalsByCode[refusal.code] || 0) + 1;
  const reasonTally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item); acc[key] = (acc[key] || 0) + 1; return acc; }, {});
  return { request, changes, unchanged, refusals, refusalsByCode, insuranceLeads: insurance.size,
    cannotRenderByReason: reasonTally(refusals.filter(refusal => refusal.code === 'cannot_render'), refusal => refusal.reason),
    unassigned, unassignedByReason: reasonTally(unassigned, item => `${item.variant}: ${item.reason}`) };
}

const tally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});

/** The assignment. `dryRun` (the default) writes nothing. */
async function assignInsuranceCopy({ payload, dryRun = true, readCorpus, applyChanges, now } = {}) {
  if (!readCorpus || !applyChanges) throw new Error('Insurance Campaign 1 assignment requires readCorpus and applyChanges');
  validateAssignPayload(payload);
  const corpus = await readCorpus();
  const plan = planInsuranceAssignment(payload, corpus, { now });
  let outcomes = [];
  if (!dryRun && plan.changes.length) {
    // No marker is ever released here: a hold, opt-out or bounce stays exactly as it is.
    outcomes = await applyChanges(plan.changes.map(item => ({ leadId: item.leadId, patch: item.patch, expectedState: item.expectedState })));
  }
  return {
    dryRun: Boolean(dryRun), campaignId: INSURANCE_CAMPAIGN_1.id, campaign: INSURANCE_CAMPAIGN_1.name,
    assignedBy: plan.request.assignedBy, sendReady: plan.request.sendReady, insuranceLeads: plan.insuranceLeads,
    planned: plan.changes.length, unchanged: plan.unchanged, refused: plan.refusals.length,
    written: outcomes.filter(outcome => outcome.status === 'succeeded').length,
    byFinalHook: tally(plan.changes, item => item.to.finalHook), byVariant: tally(plan.changes, item => item.to.variant || 'awaiting copy'),
    byReviewStatus: tally(plan.changes, item => item.to.reviewStatus),
    cannotRenderByReason: plan.cannotRenderByReason, unassigned: plan.unassigned.length, unassignedByReason: plan.unassignedByReason,
    changes: plan.changes.map(({ leadId, email, agency, from, to, unassignedBecause }) => ({ leadId, email, agency, from, to,
      ...(unassignedBecause ? { unassignedBecause } : {}) })),
    outcomes, refusals: plan.refusals, refusalsByCode: plan.refusalsByCode,
  };
}

module.exports = { INS_ASSIGN_SCHEMA, MAX_RECORDS, validateAssignPayload, planInsuranceAssignment, assignInsuranceCopy };
