'use strict';

/**
 * Email verification outcomes (owner brief 2026-12-09): record a verifier's
 * result on named leads and act on it, through the `notes` column only.
 *
 * Three actions, each one compare-and-set per lead through applyLeadChanges:
 *   - hold:      exclude the lead from sending. Adds [MANUAL HOLD], the sticky
 *                marker every send path already honours at selection and at
 *                the final gate (sendSuppressionReason), plus the result tag.
 *   - send_last: keep the lead, lowest send priority. Result tag only, ending
 *                "; send last".
 *   - record:    result tag only.
 *
 * The result tag is one bracketed note, kept current (a newer one replaces the
 * older one; nothing else in the notes changes):
 *
 *   [EMAIL VERIFY: getleads 2026-12-09 valid catch-all]
 *   [EMAIL VERIFY: getleads 2026-12-09 ambiguous not catch-all; send last]
 *   [EMAIL VERIFY: getleads 2026-12-09 invalid; excluded]
 *
 * readEmailVerification() parses it back and emailVerificationRank() turns it
 * into the owner's send order (valid not catch-all, then valid catch-all, then
 * send last). Nothing reads the rank yet: wiring it into a campaign's send
 * order is a separate, reviewed change.
 *
 *   { schema: 'email_verification_outcomes_v1', provider: 'getleads',
 *     verified_on: 'YYYY-MM-DD', job_ids: ['...'], applied_by: 'owner',
 *     records: [{ lead_id?, email, campaign_id, result, catch_all, action }] }
 *
 * A record names its lead by email (exactly one lead must have it), must name
 * that lead's campaign, and may add lead_id, which must then name the same
 * lead. An invalid result can only be held: recording it without the hold is
 * refused, so an address known not to exist can never stay sendable through
 * this path.
 *
 * Never touches campaign_notes (the sealed campaign profiles, review_status
 * included, stay exactly as they are), stage, status, step, sender or routing.
 * Never releases a marker, never queues, routes or sends. Pure planning plus
 * one apply call: reads nothing itself.
 */

const { MANUAL_HOLD_TAG, applyHoldToNotes, sendSuppressionReason } = require('./pipeline-state');

const EMAIL_VERIFICATION_SCHEMA = 'email_verification_outcomes_v1';
const PROVIDERS = Object.freeze(['getleads']);
const RESULTS = Object.freeze(['valid', 'invalid', 'ambiguous', 'temp_error', 'greylisted']);
const ACTIONS = Object.freeze(['hold', 'send_last', 'record']);
// The campaigns this path may touch (owner brief 2026-12-09; the Re-engagement
// Staffing Campaign added 2026-12-11, when the owner had its addresses verified).
// Any other lead is refused.
const CAMPAIGNS = Object.freeze([
  'commercial_roofing_campaign_1', 'security_firms_campaign_1', 'insurance_campaign_1',
  'industrial_staffing_campaign_3', 'hold_company_test_campaign_4', 'reengagement_staffing_campaign_1',
]);
const MAX_RECORDS = 1000;
const TAG_PREFIX = '[EMAIL VERIFY: ';
const TAG_PATTERN = /\[EMAIL VERIFY: ([a-z]+) (\d{4}-\d{2}-\d{2}) ([a-z_]+)( catch-all| not catch-all)?(?:; (send last|excluded))?\]/;
const ANY_TAG = /\s*\[EMAIL VERIFY: [^\]]*\]/g;

const text = value => (value === null || value === undefined ? '' : String(value).trim());
const normalizeEmail = value => text(value).toLowerCase();
const invalid = message => Object.assign(new Error(message), { code: 'invalid_payload' });

function catchAllOf(value) {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  if (value === null || value === undefined || value === '') return null;
  throw invalid('catch_all must be true, false or empty');
}

function validateOutcomesPayload(payload = {}) {
  if (!payload || typeof payload !== 'object') throw invalid('payload must be an object');
  if (payload.schema !== EMAIL_VERIFICATION_SCHEMA) throw invalid(`schema must be ${EMAIL_VERIFICATION_SCHEMA}`);
  if (!PROVIDERS.includes(payload.provider)) throw invalid(`provider must be one of ${PROVIDERS.join(', ')}`);
  const verifiedOn = text(payload.verified_on);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(verifiedOn) || Number.isNaN(Date.parse(`${verifiedOn}T00:00:00Z`))) {
    throw invalid('verified_on must be a YYYY-MM-DD date');
  }
  if (!Array.isArray(payload.job_ids) || !payload.job_ids.length || !payload.job_ids.every(id => text(id))) {
    throw invalid('job_ids must name the verification job(s)');
  }
  if (!text(payload.applied_by)) throw invalid('applied_by is required');
  if (!Array.isArray(payload.records) || !payload.records.length) throw invalid('records must be a non-empty array');
  if (payload.records.length > MAX_RECORDS) throw invalid(`at most ${MAX_RECORDS} records per request`);
  return {
    provider: payload.provider, verifiedOn, jobIds: payload.job_ids.map(text),
    appliedBy: text(payload.applied_by).slice(0, 80), records: payload.records,
  };
}

/** The result tag for one outcome. */
function verificationTag({ provider, verifiedOn, result, catchAll, action }) {
  const domain = catchAll === true ? ' catch-all' : catchAll === false ? ' not catch-all' : '';
  const suffix = action === 'hold' ? '; excluded' : action === 'send_last' ? '; send last' : '';
  return `${TAG_PREFIX}${provider} ${verifiedOn} ${result}${domain}${suffix}]`;
}

/** Notes with the current result tag (any older one removed) and, for a hold, [MANUAL HOLD]. */
function notesWithOutcome(notes, tag, { hold = false } = {}) {
  const base = String(notes || '').replace(ANY_TAG, '').trim();
  const tagged = base ? `${base} ${tag}` : tag;
  return hold ? applyHoldToNotes(tagged) : tagged;
}

/** The lead's current verification record from its notes, or null. */
function readEmailVerification(lead = {}) {
  const notes = typeof lead === 'string' ? lead : lead?.notes;
  const match = String(notes || '').match(TAG_PATTERN);
  if (!match) return null;
  const domain = match[4] ? match[4].trim() : '';
  return {
    provider: match[1], verifiedOn: match[2], result: match[3],
    catchAll: domain === 'catch-all' ? true : domain === 'not catch-all' ? false : null,
    sendLast: match[5] === 'send last', excluded: match[5] === 'excluded',
  };
}

/**
 * The owner's send order for verified leads (2026-12-09): 0 valid and not
 * catch-all, 1 valid on a catch-all domain, 2 send last (ambiguous and the
 * like), 3 excluded or invalid. null when the lead carries no record.
 */
function emailVerificationRank(lead = {}) {
  const record = readEmailVerification(lead);
  if (!record) return null;
  if (record.excluded || record.result === 'invalid') return 3;
  if (record.sendLast || record.result !== 'valid') return 2;
  return record.catchAll === true ? 1 : 0;
}

/** Pure: the notes patch for every lead that would change, and why the rest are refused or left alone. */
function planEmailVerificationOutcomes(payload, { leads = [], suppressedEmails = new Set() } = {}) {
  const request = validateOutcomesPayload(payload);
  // One row per lead id (the corpus can hold the same lead from Sheets and from Supabase).
  const byId = new Map();
  for (const lead of leads) if (text(lead.id) && !byId.has(text(lead.id))) byId.set(text(lead.id), lead);
  const byEmail = new Map();
  for (const lead of byId.values()) {
    const email = normalizeEmail(lead.email);
    if (email) byEmail.set(email, [...(byEmail.get(email) || []), lead]);
  }
  const refusals = [];
  const changes = [];
  let unchanged = 0;
  const seen = new Set();
  request.records.forEach((record, index) => {
    const email = normalizeEmail(record?.email);
    const leadIdIn = text(record?.lead_id);
    const refuse = (code, reason) => refusals.push({ index, email, leadId: leadIdIn, code, reason });
    if (!email) return refuse('identity_mismatch', 'every record names its lead by email');
    const result = text(record.result).toLowerCase();
    const action = text(record.action).toLowerCase();
    const campaignId = text(record.campaign_id);
    if (!RESULTS.includes(result)) return refuse('invalid_record', `result must be one of ${RESULTS.join(', ')}`);
    if (!ACTIONS.includes(action)) return refuse('invalid_record', `action must be one of ${ACTIONS.join(', ')}`);
    if (!CAMPAIGNS.includes(campaignId)) return refuse('campaign_not_allowed', 'this path only touches the campaigns the owner named (2026-12-09, 2026-12-11)');
    if (result === 'invalid' && action !== 'hold') return refuse('invalid_must_be_held', 'an invalid address can only be held, never left sendable');
    let catchAll;
    try { catchAll = catchAllOf(record.catch_all); } catch (error) { return refuse('invalid_record', error.message); }
    const matches = byEmail.get(email) || [];
    if (matches.length !== 1) return refuse('lead_not_found', 'not exactly one lead has this address');
    const lead = matches[0];
    const leadId = text(lead.id);
    if (leadIdIn && leadIdIn !== leadId) return refuse('identity_mismatch', 'lead_id and email name different leads');
    if (text(lead.intendedCampaignVersion) !== campaignId) return refuse('campaign_mismatch', 'the lead is not in the named campaign');
    if (seen.has(leadId)) return refuse('duplicate_in_request', 'the lead is named twice in this request');
    seen.add(leadId);
    const tag = verificationTag({ provider: request.provider, verifiedOn: request.verifiedOn, result, catchAll, action });
    const before = String(lead.notes || '');
    const notes = notesWithOutcome(before, tag, { hold: action === 'hold' });
    // A hold must actually stop sends. [MANUAL HOLD] beside a past [RESUME: ...]
    // is released, and this path never removes a tag, so that lead is refused
    // for a person to decide rather than reported as held.
    if (action === 'hold' && !sendSuppressionReason({ notes })) {
      return refuse('hold_not_effective', 'the lead carries a past [RESUME: ...] that releases [MANUAL HOLD]; a person must decide');
    }
    if (notes === before) { unchanged += 1; return undefined; }
    changes.push({
      leadId, email, campaignId, result, catchAll, action, tag,
      alreadyHeld: before.includes(MANUAL_HOLD_TAG), suppressed: suppressedEmails.has(email),
      // The write lands only on the notes this plan read, for the same address and campaign.
      expectedState: { notes: before, email: String(lead.email || ''), intendedCampaignVersion: String(lead.intendedCampaignVersion || '') },
      patch: { notes },
    });
    return undefined;
  });
  return { request, changes, unchanged, refusals };
}

const tally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});

/** Apply the outcomes. `dryRun` (the default) writes nothing. */
async function applyEmailVerificationOutcomes({ payload, dryRun = true, readCorpus, applyChanges } = {}) {
  if (!readCorpus || !applyChanges) throw new Error('email verification outcomes require readCorpus and applyChanges');
  validateOutcomesPayload(payload);
  const corpus = await readCorpus();
  const plan = planEmailVerificationOutcomes(payload, corpus);
  let outcomes = [];
  if (!dryRun && plan.changes.length) {
    // No marker is ever released here: a hold, opt-out or bounce stays exactly as it is.
    outcomes = await applyChanges(plan.changes.map(item => ({ leadId: item.leadId, patch: item.patch, expectedState: item.expectedState })));
  }
  return {
    dryRun: Boolean(dryRun), schema: EMAIL_VERIFICATION_SCHEMA, provider: plan.request.provider,
    verifiedOn: plan.request.verifiedOn, jobIds: plan.request.jobIds, appliedBy: plan.request.appliedBy,
    planned: plan.changes.length, unchanged: plan.unchanged, refused: plan.refusals.length,
    written: outcomes.filter(outcome => outcome.status === 'succeeded').length,
    byAction: tally(plan.changes, item => item.action),
    byCampaign: tally(plan.changes, item => `${item.campaignId}: ${item.action}`),
    byResult: tally(plan.changes, item => item.result),
    newHolds: plan.changes.filter(item => item.action === 'hold' && !item.alreadyHeld).length,
    changes: plan.changes.map(({ leadId, email, campaignId, result, catchAll, action, tag }) => ({ leadId, email, campaignId, result, catchAll, action, tag })),
    outcomes, refusals: plan.refusals, refusalsByCode: tally(plan.refusals, item => item.code),
  };
}

module.exports = {
  EMAIL_VERIFICATION_SCHEMA, PROVIDERS, RESULTS, ACTIONS, CAMPAIGNS, MAX_RECORDS,
  validateOutcomesPayload, verificationTag, notesWithOutcome, readEmailVerification, emailVerificationRank,
  planEmailVerificationOutcomes, applyEmailVerificationOutcomes,
};
