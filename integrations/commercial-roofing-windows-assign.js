'use strict';

/**
 * Commercial Roofing send-window assignment (owner brief 2026-12-08): seal each
 * lead's window group (MORNING / EVENING, 50/50) and IANA timezone into its
 * profile, worked out from the profile itself, so the same request always gives
 * the same answer:
 *   - timezone from state / HQ state / city (resolveLeadTimezone);
 *   - group by assignWindowGroups over EVERY readable Commercial Roofing lead,
 *     stratified by state + opener rule, with the request's seed.
 *
 *   { schema: 'commercial_roofing_windows_v1', seed: 'cr-send-window-test-2026-12-08', assigned_by: 'owner' }
 *
 * Pure planning plus one apply call: the caller commits each patch through
 * applyLeadChanges (compare-and-set per lead, then the Sheets mirror). The only
 * field patched is campaign_notes, re-sealed with the same imported fields,
 * assignment and copy values; commercialRoofingCampaignNotesRefusal allows it
 * only on a never-contacted Import lead and never as SEND_READY. A window is
 * never changed once a lead has been contacted. Never touches stage, sender or
 * step, never queues, routes or sends. An address on the Suppression list is
 * left as it is.
 */

const { COMMERCIAL_ROOFING, isCommercialRoofingMarked, commercialRoofingCampaignNotesRefusal } = require('./commercial-roofing-campaign');
const { WINDOW_FIELDS, readCommercialRoofingProfile, serializeCommercialRoofingProfile } = require('./commercial-roofing-profile');
const { leadStateKey, resolveLeadTimezone, assignWindowGroups } = require('./commercial-roofing-send-windows');

const CR_WINDOWS_SCHEMA = 'commercial_roofing_windows_v1';
const text = value => (value === null || value === undefined ? '' : String(value).trim());
const normalizeEmail = value => text(value).toLowerCase();
const neverContacted = lead => !text(lead.lastEmailedAt) && !text(lead.emailStatus) && !(Number(lead.emailStep) > 0);

function validateWindowsPayload(payload = {}) {
  const fail = message => { throw Object.assign(new Error(message), { code: 'invalid_payload' }); };
  if (!payload || typeof payload !== 'object') fail('payload must be an object');
  if (payload.schema !== CR_WINDOWS_SCHEMA) fail(`schema must be ${CR_WINDOWS_SCHEMA}`);
  if (payload.owner_approved_send_ready !== undefined) fail('this path never marks a lead SEND_READY');
  if (!/^[A-Za-z0-9._:-]{8,80}$/.test(text(payload.seed))) fail('seed is required (8-80 letters, digits, . _ : -)');
  if (!text(payload.assigned_by)) fail('assigned_by is required');
  return { seed: text(payload.seed), assignedBy: text(payload.assigned_by).slice(0, 80) };
}

const tally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});

/** Pure: every lead's window, the patch for each lead that would change, and why the rest are refused or left alone. */
function planCommercialRoofingWindows(payload, { leads = [], suppressedEmails = new Set() } = {}) {
  const request = validateWindowsPayload(payload);
  const roofing = new Map();
  for (const lead of leads) {
    if (isCommercialRoofingMarked(lead) && text(lead.id) && !roofing.has(text(lead.id))) roofing.set(text(lead.id), lead);
  }
  const refusals = [];
  const readable = [];
  for (const [leadId, lead] of roofing) {
    const read = readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id });
    if (!read.ok) { refusals.push({ leadId, code: 'profile_unreadable', reason: read.detail || read.reason }); continue; }
    readable.push({ leadId, lead, read });
  }
  const groups = assignWindowGroups(readable.map(({ leadId, read }) => ({
    leadId, state: leadStateKey(read.profile), openerRule: read.vars ? read.vars.opener_rule : '',
  })), request.seed);
  const assignments = [];
  const changes = [];
  let unchanged = 0;
  for (const { leadId, lead, read } of readable) {
    const tz = resolveLeadTimezone(read.profile);
    const next = { ...read.profile, send_window_group: groups.get(leadId), send_timezone: tz.timezone, send_window_seed: request.seed };
    delete next.profile_digest;
    assignments.push({ leadId, group: next.send_window_group, timezone: tz.timezone, timezoneSource: tz.source,
      state: leadStateKey(read.profile) || '(none)', openerRule: read.vars ? read.vars.opener_rule : '' });
    if (WINDOW_FIELDS.every(field => next[field] === read.profile[field])) { unchanged += 1; continue; }
    if (suppressedEmails.has(normalizeEmail(lead.email))) { refusals.push({ leadId, code: 'suppressed', reason: 'the address is on the Suppression list' }); continue; }
    if (!neverContacted(lead) || text(lead.stage) !== 'Import') {
      refusals.push({ leadId, code: 'lead_not_editable', reason: 'a window is set only on a never-contacted Import-stage lead' });
      continue;
    }
    let campaignNotes;
    try { campaignNotes = serializeCommercialRoofingProfile(next); } catch (error) { refusals.push({ leadId, code: 'profile_invalid', reason: error.message }); continue; }
    const notesRefusal = commercialRoofingCampaignNotesRefusal(lead, campaignNotes);
    if (notesRefusal) { refusals.push({ leadId, code: 'notes_refused', reason: notesRefusal }); continue; }
    changes.push({
      leadId, to: { group: next.send_window_group, timezone: next.send_timezone },
      expectedState: {
        campaign: String(lead.campaign || ''), campaign_notes: String(lead.campaign_notes || ''), stage: String(lead.stage || ''),
        emailStep: String(lead.emailStep || ''), senderInboxId: String(lead.senderInboxId || ''),
      },
      patch: { campaign_notes: campaignNotes },
    });
  }
  return { request, assignments, changes, unchanged, refusals, roofingLeads: roofing.size };
}

/** The assignment. `dryRun` (the default) writes nothing. */
async function assignCommercialRoofingWindows({ payload, dryRun = true, readCorpus, applyChanges } = {}) {
  if (!readCorpus || !applyChanges) throw new Error('Commercial Roofing window assignment requires readCorpus and applyChanges');
  validateWindowsPayload(payload);
  const corpus = await readCorpus();
  const plan = planCommercialRoofingWindows(payload, corpus);
  let outcomes = [];
  if (!dryRun && plan.changes.length) {
    outcomes = await applyChanges(plan.changes.map(item => ({ leadId: item.leadId, patch: item.patch, expectedState: item.expectedState })));
  }
  return {
    dryRun: Boolean(dryRun), campaignId: COMMERCIAL_ROOFING.id, campaign: COMMERCIAL_ROOFING.name,
    seed: plan.request.seed, assignedBy: plan.request.assignedBy, roofingLeads: plan.roofingLeads,
    planned: plan.changes.length, unchanged: plan.unchanged, refused: plan.refusals.length,
    written: outcomes.filter(outcome => outcome.status === 'succeeded').length,
    byGroup: tally(plan.assignments, item => item.group),
    byTimezone: tally(plan.assignments, item => item.timezone),
    byTimezoneSource: tally(plan.assignments, item => item.timezoneSource),
    refusalsByCode: tally(plan.refusals, item => item.code),
    assignments: plan.assignments, refusals: plan.refusals,
    outcomes: outcomes.map(outcome => ({ leadId: outcome.leadId, status: outcome.status, code: outcome.code || null })),
  };
}

module.exports = { CR_WINDOWS_SCHEMA, validateWindowsPayload, planCommercialRoofingWindows, assignCommercialRoofingWindows };
