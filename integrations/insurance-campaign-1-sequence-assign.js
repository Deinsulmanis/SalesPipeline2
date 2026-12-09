'use strict';

/**
 * Insurance Campaign 1 sequence assignment (owner brief 2026-12-08): assign the
 * owner's 3-email sequence (variant sequence_1) to named leads, with each
 * lead's own copy values (first name, state, role, opener rule, ad platform,
 * mechanism, tier), worked out from the lead's data and the 2026-12-08 signal
 * check in the reviewed dry run. Modelled on commercial-roofing-assign.js.
 *
 * Pure planning plus one apply call: reads nothing itself, and the caller
 * commits each patch through applyLeadChanges (one compare-and-set per lead,
 * then the Sheets mirror). The only field patched is campaign_notes: the
 * profile is re-sealed with the same imported fields, a new assignment and the
 * copy values, the one change insuranceCampaignNotesRefusal allows. A lead
 * that had a per-hook variant gets the sequence instead; its final_hook is
 * kept as it is.
 *
 *   { schema: 'insurance_campaign_1_sequence_assign_v1', assigned_by: 'owner',
 *     records: [{ lead_id?, email, copy_first_name, copy_state, copy_role,
 *                 copy_opener_rule, copy_ad_platform, copy_mechanism, copy_tier }] }
 *
 * A record names its lead by email (exactly one Insurance Campaign 1 lead must
 * have it) and may add lead_id, which must then name the same lead. A record
 * with `unassign: true` returns a sequence lead to awaiting copy.
 *
 * Every assigned lead is REVIEW_READY. This path can never mark a lead
 * SEND_READY (a request asking for it is refused), never touches stage,
 * sender or step, and never queues, routes or sends. Only a never-contacted
 * Import-stage lead can change; an address on the Suppression list is refused
 * and stays as it is.
 */

const { INSURANCE_CAMPAIGN_1, isInsuranceMarked, insuranceCampaignNotesRefusal } = require('./insurance-campaign');
const { SEQUENCE_VARIANT, sequenceVarsProblem, currentSequenceVersion } = require('./insurance-campaign-1-sequence');
const {
  ASSIGNMENT_FIELDS, COPY_VAR_FIELDS, COPY_STATUS, REVIEW_STATUS, readInsuranceProfile, serializeInsuranceProfile,
} = require('./insurance-campaign-1-profile');

const INS_SEQUENCE_ASSIGN_SCHEMA = 'insurance_campaign_1_sequence_assign_v1';
const MAX_RECORDS = 2000;
const text = value => (value === null || value === undefined ? '' : String(value).trim());
const normalizeEmail = value => text(value).toLowerCase();
const neverContacted = lead => !text(lead.lastEmailedAt) && !text(lead.emailStatus) && !(Number(lead.emailStep) > 0);

function validateSequenceAssignPayload(payload = {}) {
  const fail = message => { throw Object.assign(new Error(message), { code: 'invalid_payload' }); };
  if (!payload || typeof payload !== 'object') fail('payload must be an object');
  if (payload.schema !== INS_SEQUENCE_ASSIGN_SCHEMA) fail(`schema must be ${INS_SEQUENCE_ASSIGN_SCHEMA}`);
  if (payload.owner_approved_send_ready !== undefined) fail('this path never marks a lead SEND_READY');
  if (!Array.isArray(payload.records) || !payload.records.length) fail('records must be a non-empty array');
  if (payload.records.length > MAX_RECORDS) fail(`at most ${MAX_RECORDS} records per request`);
  if (!text(payload.assigned_by)) fail('assigned_by is required');
  return { records: payload.records, assignedBy: text(payload.assigned_by).slice(0, 80) };
}

const varsOf = record => ({
  first_name: text(record.copy_first_name), state: text(record.copy_state), role: text(record.copy_role),
  opener_rule: text(record.copy_opener_rule), ad_platform: text(record.copy_ad_platform),
  mechanism: text(record.copy_mechanism), tier: text(record.copy_tier),
});

/** Pure: the patch for every lead that would change, and why the rest are refused or left alone. */
function planInsuranceSequenceAssignment(payload, { leads = [], suppressedEmails = new Set() } = {}, { now = () => new Date().toISOString() } = {}) {
  const request = validateSequenceAssignPayload(payload);
  // One row per lead id (the corpus can hold the same lead from Sheets and from Supabase).
  const insurance = new Map();
  for (const lead of leads) {
    if (isInsuranceMarked(lead) && text(lead.id) && !insurance.has(text(lead.id))) insurance.set(text(lead.id), lead);
  }
  const byEmail = new Map();
  for (const lead of insurance.values()) byEmail.set(normalizeEmail(lead.email), [...(byEmail.get(normalizeEmail(lead.email)) || []), lead]);
  const refusals = [];
  const changes = [];
  let unchanged = 0;
  const seen = new Set();
  request.records.forEach((record, index) => {
    const email = normalizeEmail(record?.email);
    const leadIdIn = text(record?.lead_id);
    const refuse = (code, reason) => refusals.push({ index, email, leadId: leadIdIn, code, reason });
    if (!email) return refuse('identity_mismatch', 'every record names its lead by email');
    const matches = byEmail.get(email) || [];
    if (matches.length !== 1) return refuse('lead_not_found', 'not exactly one Insurance Campaign 1 lead has this address');
    const lead = matches[0];
    const leadId = text(lead.id);
    if (leadIdIn && leadIdIn !== leadId) return refuse('identity_mismatch', 'lead_id and email name different leads');
    if (seen.has(leadId)) return refuse('duplicate_in_request', 'the lead is named twice in this request');
    seen.add(leadId);
    if (suppressedEmails.has(email)) return refuse('suppressed', 'the address is on the Suppression list');
    const read = readInsuranceProfile(lead, { campaignId: INSURANCE_CAMPAIGN_1.id });
    if (!read.ok) return refuse('profile_unreadable', read.detail || read.reason);
    const before = read.profile;
    const next = { ...before };
    for (const field of COPY_VAR_FIELDS) delete next[field];
    if (record.unassign === true) {
      if (!read.isSequence) { unchanged += 1; return undefined; } // only the sequence is unassigned here
      Object.assign(next, { copy_status: COPY_STATUS.AWAITING, copy_variant: '', copy_version: '', review_status: REVIEW_STATUS.AWAITING, assigned_at: '', assigned_by: '' });
    } else {
      const vars = varsOf(record);
      const problem = sequenceVarsProblem(vars);
      if (problem) return refuse('cannot_render', problem);
      const sameVars = read.isSequence && COPY_VAR_FIELDS.every(field => before[field] === text(record[field]));
      const keep = read.isSequence && before.review_status === REVIEW_STATUS.REVIEW && sameVars;
      Object.assign(next, {
        copy_status: COPY_STATUS.ASSIGNED, copy_variant: SEQUENCE_VARIANT,
        copy_version: keep ? before.copy_version : currentSequenceVersion(),
        review_status: REVIEW_STATUS.REVIEW,
        assigned_at: keep ? before.assigned_at : String(now()),
        assigned_by: keep ? before.assigned_by : request.assignedBy,
        copy_first_name: vars.first_name, copy_state: vars.state, copy_role: vars.role, copy_opener_rule: vars.opener_rule,
        copy_ad_platform: vars.ad_platform, copy_mechanism: vars.mechanism, copy_tier: vars.tier,
      });
    }
    const fields = [...ASSIGNMENT_FIELDS, ...COPY_VAR_FIELDS];
    if (fields.every(field => next[field] === before[field])) { unchanged += 1; return undefined; }
    if (!neverContacted(lead) || text(lead.stage) !== 'Import') return refuse('lead_not_editable', 'only a never-contacted Import-stage lead can be changed');
    let campaignNotes;
    try { campaignNotes = serializeInsuranceProfile(next); } catch (error) { return refuse('profile_invalid', error.message); }
    const notesRefusal = insuranceCampaignNotesRefusal(lead, campaignNotes);
    if (notesRefusal) return refuse('notes_refused', notesRefusal);
    changes.push({
      leadId, email,
      from: { variant: before.copy_variant, copyVersion: before.copy_version, reviewStatus: before.review_status },
      to: { variant: next.copy_variant, copyVersion: next.copy_version, reviewStatus: next.review_status,
        openerRule: next.copy_opener_rule || '', mechanism: next.copy_mechanism || '', tier: next.copy_tier || '', state: next.copy_state || '' },
      expectedState: {
        campaign: String(lead.campaign || ''), campaign_notes: String(lead.campaign_notes || ''), stage: String(lead.stage || ''),
        emailStep: String(lead.emailStep || ''), senderInboxId: String(lead.senderInboxId || ''),
      },
      patch: { campaign_notes: campaignNotes },
    });
    return undefined;
  });
  return { request, changes, unchanged, refusals, insuranceLeads: insurance.size };
}

const tally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});

/** The assignment. `dryRun` (the default) writes nothing. */
async function assignInsuranceSequence({ payload, dryRun = true, readCorpus, applyChanges, now } = {}) {
  if (!readCorpus || !applyChanges) throw new Error('Insurance Campaign 1 sequence assignment requires readCorpus and applyChanges');
  validateSequenceAssignPayload(payload);
  const corpus = await readCorpus();
  const plan = planInsuranceSequenceAssignment(payload, corpus, { now });
  let outcomes = [];
  if (!dryRun && plan.changes.length) {
    // No marker is ever released here: a hold, opt-out or bounce stays exactly as it is.
    outcomes = await applyChanges(plan.changes.map(item => ({ leadId: item.leadId, patch: item.patch, expectedState: item.expectedState })));
  }
  return {
    dryRun: Boolean(dryRun), campaignId: INSURANCE_CAMPAIGN_1.id, campaign: INSURANCE_CAMPAIGN_1.name, variant: SEQUENCE_VARIANT,
    assignedBy: plan.request.assignedBy, insuranceLeads: plan.insuranceLeads,
    planned: plan.changes.length, unchanged: plan.unchanged, refused: plan.refusals.length,
    written: outcomes.filter(outcome => outcome.status === 'succeeded').length,
    byOpenerRule: tally(plan.changes, item => item.to.openerRule || 'awaiting copy'),
    byMechanism: tally(plan.changes, item => item.to.mechanism || 'awaiting copy'),
    byTier: tally(plan.changes, item => item.to.tier || 'awaiting copy'),
    byPreviousVariant: tally(plan.changes, item => item.from.variant || 'awaiting copy'),
    byReviewStatus: tally(plan.changes, item => item.to.reviewStatus),
    changes: plan.changes.map(({ leadId, email, from, to }) => ({ leadId, email, from, to })),
    outcomes, refusals: plan.refusals, refusalsByCode: tally(plan.refusals, item => item.code),
  };
}

module.exports = {
  INS_SEQUENCE_ASSIGN_SCHEMA, MAX_RECORDS, validateSequenceAssignPayload, planInsuranceSequenceAssignment, assignInsuranceSequence,
};
