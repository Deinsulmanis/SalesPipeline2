'use strict';

/**
 * Security Firms Campaign copy assignment (owner brief 2026-12-09): assign the
 * owner's 3-email sequence (variant sequence_1) to named leads, with each
 * lead's own copy values (first name, metro, role, licence state, opener rule)
 * and the owner's new tier, worked out from the signal check in the reviewed
 * dry run. Mirrors commercial-roofing-assign.js.
 *
 * Pure planning plus one apply call: reads nothing itself, and the caller
 * commits each patch through applyLeadChanges (one compare-and-set per lead,
 * then the Sheets mirror). The only field patched is campaign_notes: the
 * profile is re-sealed with the same imported fields and the new assignment
 * and copy values, the one change securityFirmsCampaignNotesRefusal allows.
 *
 *   { schema: 'security_firms_assign_v1', assigned_by: 'owner',
 *     records: [{ lead_id, email, copy_first_name, copy_metro, copy_role,
 *                 copy_licence_state, copy_opener_rule, copy_tier }] }
 *
 * A record with `unassign: true` returns the lead to awaiting copy.
 *
 * Every assigned lead is REVIEW_READY. This path can never mark a lead
 * SEND_READY (a request asking for it is refused), never touches stage,
 * sender or step, and never queues, routes or sends. Only a never-contacted
 * Import-stage lead can change; an address on the Suppression list is refused
 * and stays as it is.
 */

const { SECURITY_FIRMS, isSecurityFirmsMarked, securityFirmsCampaignNotesRefusal } = require('./security-firms-campaign');
const { copyVarsProblem, currentCopyVersion } = require('./security-firms-copy');
const {
  ASSIGNMENT_FIELDS, COPY_VAR_FIELDS, COPY_STATUS, REVIEW_STATUS, SECURITY_FIRMS_VARIANTS,
  readSecurityFirmsProfile, serializeSecurityFirmsProfile,
} = require('./security-firms-profile');

const SF_ASSIGN_SCHEMA = 'security_firms_assign_v1';
const VARIANT = SECURITY_FIRMS_VARIANTS[0];
const MAX_RECORDS = 2000;
const text = value => (value === null || value === undefined ? '' : String(value).trim());
const normalizeEmail = value => text(value).toLowerCase();
const neverContacted = lead => !text(lead.lastEmailedAt) && !text(lead.emailStatus) && !(Number(lead.emailStep) > 0);

function validateAssignPayload(payload = {}) {
  const fail = message => { throw Object.assign(new Error(message), { code: 'invalid_payload' }); };
  if (!payload || typeof payload !== 'object') fail('payload must be an object');
  if (payload.schema !== SF_ASSIGN_SCHEMA) fail(`schema must be ${SF_ASSIGN_SCHEMA}`);
  if (payload.owner_approved_send_ready !== undefined) fail('this path never marks a lead SEND_READY');
  if (!Array.isArray(payload.records) || !payload.records.length) fail('records must be a non-empty array');
  if (payload.records.length > MAX_RECORDS) fail(`at most ${MAX_RECORDS} records per request`);
  if (!text(payload.assigned_by)) fail('assigned_by is required');
  return { records: payload.records, assignedBy: text(payload.assigned_by).slice(0, 80) };
}

const varsOf = record => ({
  first_name: text(record.copy_first_name), metro: text(record.copy_metro), role: text(record.copy_role),
  licence_state: text(record.copy_licence_state), opener_rule: text(record.copy_opener_rule), tier: text(record.copy_tier),
});

/** Pure: the patch for every lead that would change, and why the rest are refused or left alone. */
function planSecurityFirmsAssignment(payload, { leads = [], suppressedEmails = new Set() } = {}, { now = () => new Date().toISOString() } = {}) {
  const request = validateAssignPayload(payload);
  const security = new Map();
  for (const lead of leads) {
    if (isSecurityFirmsMarked(lead) && text(lead.id) && !security.has(text(lead.id))) security.set(text(lead.id), lead);
  }
  const refusals = [];
  const changes = [];
  let unchanged = 0;
  const seen = new Set();
  request.records.forEach((record, index) => {
    const leadId = text(record?.lead_id);
    const email = normalizeEmail(record?.email);
    const refuse = (code, reason) => refusals.push({ index, leadId, code, reason });
    const lead = security.get(leadId);
    if (!lead) return refuse('lead_not_found', 'no Security Firms Campaign lead has this lead_id');
    if (!email || normalizeEmail(lead.email) !== email) return refuse('identity_mismatch', 'lead_id and email name different leads');
    if (seen.has(leadId)) return refuse('duplicate_in_request', 'the lead is named twice in this request');
    seen.add(leadId);
    if (suppressedEmails.has(email)) return refuse('suppressed', 'the address is on the Suppression list');
    const read = readSecurityFirmsProfile(lead, { campaignId: SECURITY_FIRMS.id });
    if (!read.ok) return refuse('profile_unreadable', read.detail || read.reason);
    const before = read.profile;
    const next = { ...before };
    for (const field of COPY_VAR_FIELDS) delete next[field];
    if (record.unassign === true) {
      Object.assign(next, { copy_status: COPY_STATUS.AWAITING, copy_variant: '', copy_version: '', review_status: REVIEW_STATUS.AWAITING, assigned_at: '', assigned_by: '' });
    } else {
      const vars = varsOf(record);
      const problem = copyVarsProblem(vars);
      if (problem) return refuse('cannot_render', problem);
      const sameVars = read.vars && COPY_VAR_FIELDS.every(field => before[field] === `${record[field] === undefined ? '' : text(record[field])}`);
      const keep = before.copy_status === COPY_STATUS.ASSIGNED && before.copy_variant === VARIANT && sameVars;
      Object.assign(next, {
        copy_status: COPY_STATUS.ASSIGNED, copy_variant: VARIANT,
        copy_version: keep ? before.copy_version : currentCopyVersion(),
        review_status: REVIEW_STATUS.REVIEW,
        assigned_at: keep ? before.assigned_at : String(now()),
        assigned_by: keep ? before.assigned_by : request.assignedBy,
        copy_first_name: vars.first_name, copy_metro: vars.metro, copy_role: vars.role,
        copy_licence_state: vars.licence_state, copy_opener_rule: vars.opener_rule, copy_tier: vars.tier,
      });
    }
    const fields = [...ASSIGNMENT_FIELDS, ...COPY_VAR_FIELDS];
    if (fields.every(field => next[field] === before[field])) { unchanged += 1; return undefined; }
    if (!neverContacted(lead) || text(lead.stage) !== 'Import') return refuse('lead_not_editable', 'only a never-contacted Import-stage lead can be changed');
    let campaignNotes;
    try { campaignNotes = serializeSecurityFirmsProfile(next); } catch (error) { return refuse('profile_invalid', error.message); }
    const notesRefusal = securityFirmsCampaignNotesRefusal(lead, campaignNotes);
    if (notesRefusal) return refuse('notes_refused', notesRefusal);
    changes.push({
      leadId, to: { variant: next.copy_variant, copyVersion: next.copy_version, reviewStatus: next.review_status,
        openerRule: next.copy_opener_rule || '', tier: next.copy_tier || '', metro: next.copy_metro || '' },
      expectedState: {
        campaign: String(lead.campaign || ''), campaign_notes: String(lead.campaign_notes || ''), stage: String(lead.stage || ''),
        emailStep: String(lead.emailStep || ''), senderInboxId: String(lead.senderInboxId || ''),
      },
      patch: { campaign_notes: campaignNotes },
    });
    return undefined;
  });
  return { request, changes, unchanged, refusals, securityLeads: security.size };
}

const tally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});

/** The assignment. `dryRun` (the default) writes nothing. */
async function assignSecurityFirmsCopy({ payload, dryRun = true, readCorpus, applyChanges, now } = {}) {
  if (!readCorpus || !applyChanges) throw new Error('Security Firms Campaign assignment requires readCorpus and applyChanges');
  validateAssignPayload(payload);
  const corpus = await readCorpus();
  const plan = planSecurityFirmsAssignment(payload, corpus, { now });
  let outcomes = [];
  if (!dryRun && plan.changes.length) {
    // No marker is ever released here: a hold, opt-out or bounce stays exactly as it is.
    outcomes = await applyChanges(plan.changes.map(item => ({ leadId: item.leadId, patch: item.patch, expectedState: item.expectedState })));
  }
  return {
    dryRun: Boolean(dryRun), campaignId: SECURITY_FIRMS.id, campaign: SECURITY_FIRMS.name,
    assignedBy: plan.request.assignedBy, securityLeads: plan.securityLeads,
    planned: plan.changes.length, unchanged: plan.unchanged, refused: plan.refusals.length,
    written: outcomes.filter(outcome => outcome.status === 'succeeded').length,
    byOpenerRule: tally(plan.changes, item => item.to.openerRule || 'awaiting copy'),
    byTier: tally(plan.changes, item => item.to.tier || 'awaiting copy'),
    byReviewStatus: tally(plan.changes, item => item.to.reviewStatus),
    changes: plan.changes.map(({ leadId, to }) => ({ leadId, to })),
    outcomes, refusals: plan.refusals, refusalsByCode: tally(plan.refusals, item => item.code),
  };
}

module.exports = { SF_ASSIGN_SCHEMA, MAX_RECORDS, validateAssignPayload, planSecurityFirmsAssignment, assignSecurityFirmsCopy };
