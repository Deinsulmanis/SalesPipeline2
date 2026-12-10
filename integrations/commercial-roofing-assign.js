'use strict';

/**
 * Commercial Roofing copy assignment (owner brief 2026-12-08): assign the
 * owner's 3-email sequence (variant sequence_1) to named leads, with each
 * lead's own copy values (first name, metro, role, opener rule, condo
 * keyword), worked out from the lead's data in the reviewed dry run.
 *
 * Pure planning plus one apply call: reads nothing itself, and the caller
 * commits each patch through applyLeadChanges (one compare-and-set per lead,
 * then the Sheets mirror). The only field patched is campaign_notes: the
 * profile is re-sealed with the same imported fields and the new assignment
 * and copy values, the one change commercialRoofingCampaignNotesRefusal allows.
 *
 *   { schema: 'commercial_roofing_assign_v1', assigned_by: 'owner',
 *     records: [{ lead_id, email, copy_first_name, copy_metro, copy_role,
 *                 copy_opener_rule, copy_condo_keyword }] }
 *
 * A record with `unassign: true` returns the lead to awaiting copy.
 *
 * A record may also carry `signals` (owner approval 2026-12-09): the lead's
 * paid-ads check and priority tier, { ads_google_active, ads_meta_active,
 * ads_focus, ads_commercial_term, priority_tier, signals_checked_at }, sealed
 * as the profile's signal fields. A record without `signals` keeps the lead's
 * current ones. When the lead has signals, opener rule 2 ("saw you guys are
 * running ads for commercial work.") needs ads_commercial_term Y.
 *
 * Every assigned lead is REVIEW_READY. This path can never mark a lead
 * SEND_READY (a request asking for it is refused), never touches stage,
 * sender or step, and never queues, routes or sends. Only a never-contacted
 * Import-stage lead can change; an address on the Suppression list is refused
 * and stays as it is.
 */

const { COMMERCIAL_ROOFING, isCommercialRoofingMarked, commercialRoofingCampaignNotesRefusal } = require('./commercial-roofing-campaign');
const { copyVarsProblem, currentCopyVersion } = require('./commercial-roofing-copy');
const {
  ASSIGNMENT_FIELDS, COPY_VAR_FIELDS, SIGNAL_FIELDS, COPY_STATUS, REVIEW_STATUS, COMMERCIAL_ROOFING_VARIANTS,
  readCommercialRoofingProfile, serializeCommercialRoofingProfile, signalProblem,
} = require('./commercial-roofing-profile');

const CR_ASSIGN_SCHEMA = 'commercial_roofing_assign_v1';
const VARIANT = COMMERCIAL_ROOFING_VARIANTS[0];
const MAX_RECORDS = 2000;
const text = value => (value === null || value === undefined ? '' : String(value).trim());
const normalizeEmail = value => text(value).toLowerCase();
const neverContacted = lead => !text(lead.lastEmailedAt) && !text(lead.emailStatus) && !(Number(lead.emailStep) > 0);

function validateAssignPayload(payload = {}) {
  const fail = message => { throw Object.assign(new Error(message), { code: 'invalid_payload' }); };
  if (!payload || typeof payload !== 'object') fail('payload must be an object');
  if (payload.schema !== CR_ASSIGN_SCHEMA) fail(`schema must be ${CR_ASSIGN_SCHEMA}`);
  if (payload.owner_approved_send_ready !== undefined) fail('this path never marks a lead SEND_READY');
  if (!Array.isArray(payload.records) || !payload.records.length) fail('records must be a non-empty array');
  if (payload.records.length > MAX_RECORDS) fail(`at most ${MAX_RECORDS} records per request`);
  if (!text(payload.assigned_by)) fail('assigned_by is required');
  return { records: payload.records, assignedBy: text(payload.assigned_by).slice(0, 80) };
}

const varsOf = record => ({
  first_name: text(record.copy_first_name), metro: text(record.copy_metro), role: text(record.copy_role),
  opener_rule: text(record.copy_opener_rule), condo_keyword: text(record.copy_condo_keyword),
});

/** Pure: the patch for every lead that would change, and why the rest are refused or left alone. */
function planCommercialRoofingAssignment(payload, { leads = [], suppressedEmails = new Set() } = {}, { now = () => new Date().toISOString() } = {}) {
  const request = validateAssignPayload(payload);
  const roofing = new Map();
  for (const lead of leads) {
    if (isCommercialRoofingMarked(lead) && text(lead.id) && !roofing.has(text(lead.id))) roofing.set(text(lead.id), lead);
  }
  const refusals = [];
  const changes = [];
  let unchanged = 0;
  const seen = new Set();
  request.records.forEach((record, index) => {
    const leadId = text(record?.lead_id);
    const email = normalizeEmail(record?.email);
    const refuse = (code, reason) => refusals.push({ index, leadId, code, reason });
    const lead = roofing.get(leadId);
    if (!lead) return refuse('lead_not_found', 'no Commercial Roofing lead has this lead_id');
    if (!email || normalizeEmail(lead.email) !== email) return refuse('identity_mismatch', 'lead_id and email name different leads');
    if (seen.has(leadId)) return refuse('duplicate_in_request', 'the lead is named twice in this request');
    seen.add(leadId);
    if (suppressedEmails.has(email)) return refuse('suppressed', 'the address is on the Suppression list');
    const read = readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id });
    if (!read.ok) return refuse('profile_unreadable', read.detail || read.reason);
    const before = read.profile;
    const next = { ...before };
    if (record.signals !== undefined) {
      const signals = record.signals && typeof record.signals === 'object' && !Array.isArray(record.signals) ? record.signals : null;
      if (!signals || Object.keys(signals).some(key => !SIGNAL_FIELDS.includes(key))) return refuse('invalid_signals', `signals carries exactly ${SIGNAL_FIELDS.join(', ')}`);
      for (const field of SIGNAL_FIELDS) next[field] = text(signals[field]);
      const problem = signalProblem(next);
      if (problem) return refuse('invalid_signals', problem);
    }
    for (const field of COPY_VAR_FIELDS) delete next[field];
    if (record.unassign === true) {
      Object.assign(next, { copy_status: COPY_STATUS.AWAITING, copy_variant: '', copy_version: '', review_status: REVIEW_STATUS.AWAITING, assigned_at: '', assigned_by: '' });
    } else {
      const vars = varsOf(record);
      const problem = copyVarsProblem(vars);
      if (problem) return refuse('cannot_render', problem);
      if (vars.opener_rule === '2' && next.ads_commercial_term !== undefined && next.ads_commercial_term !== 'Y') {
        return refuse('opener_needs_commercial_ads', 'opener rule 2 needs active ads whose text names commercial work');
      }
      const sameVars = read.vars && COPY_VAR_FIELDS.every(field => before[field] === `${record[field] === undefined ? '' : text(record[field])}`);
      const keep = before.copy_status === COPY_STATUS.ASSIGNED && before.copy_variant === VARIANT && sameVars;
      Object.assign(next, {
        copy_status: COPY_STATUS.ASSIGNED, copy_variant: VARIANT,
        copy_version: keep ? before.copy_version : currentCopyVersion(),
        review_status: REVIEW_STATUS.REVIEW,
        assigned_at: keep ? before.assigned_at : String(now()),
        assigned_by: keep ? before.assigned_by : request.assignedBy,
        copy_first_name: vars.first_name, copy_metro: vars.metro, copy_role: vars.role,
        copy_opener_rule: vars.opener_rule, copy_condo_keyword: vars.condo_keyword,
      });
    }
    const fields = [...ASSIGNMENT_FIELDS, ...COPY_VAR_FIELDS, ...SIGNAL_FIELDS];
    if (fields.every(field => next[field] === before[field])) { unchanged += 1; return undefined; }
    if (!neverContacted(lead) || text(lead.stage) !== 'Import') return refuse('lead_not_editable', 'only a never-contacted Import-stage lead can be changed');
    let campaignNotes;
    try { campaignNotes = serializeCommercialRoofingProfile(next); } catch (error) { return refuse('profile_invalid', error.message); }
    const notesRefusal = commercialRoofingCampaignNotesRefusal(lead, campaignNotes);
    if (notesRefusal) return refuse('notes_refused', notesRefusal);
    changes.push({
      leadId, to: { variant: next.copy_variant, copyVersion: next.copy_version, reviewStatus: next.review_status,
        openerRule: next.copy_opener_rule || '', metro: next.copy_metro || '', priorityTier: next.priority_tier || '',
        openerChanged: (next.copy_opener_rule || '') !== (before.copy_opener_rule || '') },
      expectedState: {
        campaign: String(lead.campaign || ''), campaign_notes: String(lead.campaign_notes || ''), stage: String(lead.stage || ''),
        emailStep: String(lead.emailStep || ''), senderInboxId: String(lead.senderInboxId || ''),
      },
      patch: { campaign_notes: campaignNotes },
    });
    return undefined;
  });
  return { request, changes, unchanged, refusals, roofingLeads: roofing.size };
}

const tally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});

/** The assignment. `dryRun` (the default) writes nothing. */
async function assignCommercialRoofingCopy({ payload, dryRun = true, readCorpus, applyChanges, now } = {}) {
  if (!readCorpus || !applyChanges) throw new Error('Commercial Roofing assignment requires readCorpus and applyChanges');
  validateAssignPayload(payload);
  const corpus = await readCorpus();
  const plan = planCommercialRoofingAssignment(payload, corpus, { now });
  let outcomes = [];
  if (!dryRun && plan.changes.length) {
    // No marker is ever released here: a hold, opt-out or bounce stays exactly as it is.
    outcomes = await applyChanges(plan.changes.map(item => ({ leadId: item.leadId, patch: item.patch, expectedState: item.expectedState })));
  }
  return {
    dryRun: Boolean(dryRun), campaignId: COMMERCIAL_ROOFING.id, campaign: COMMERCIAL_ROOFING.name,
    assignedBy: plan.request.assignedBy, roofingLeads: plan.roofingLeads,
    planned: plan.changes.length, unchanged: plan.unchanged, refused: plan.refusals.length,
    written: outcomes.filter(outcome => outcome.status === 'succeeded').length,
    byOpenerRule: tally(plan.changes, item => item.to.openerRule || 'awaiting copy'),
    byReviewStatus: tally(plan.changes, item => item.to.reviewStatus),
    byPriorityTier: tally(plan.changes, item => item.to.priorityTier || 'no signals'),
    openerChanged: plan.changes.filter(item => item.to.openerChanged).length,
    changes: plan.changes.map(({ leadId, to }) => ({ leadId, to })),
    outcomes, refusals: plan.refusals, refusalsByCode: tally(plan.refusals, item => item.code),
  };
}

module.exports = { CR_ASSIGN_SCHEMA, MAX_RECORDS, validateAssignPayload, planCommercialRoofingAssignment, assignCommercialRoofingCopy };
