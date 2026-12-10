'use strict';

/**
 * Insurance Campaign 1 lead profile: the sealed record of an insurance-agency
 * lead, stored in `campaign_notes` with its own schema
 * `insurance_campaign_1_profile_v1` and a SHA-256 digest (as Campaign 4 does).
 *
 * Its own schema, so an insurance lead can never be read, rendered, attributed
 * or counted as Campaign 3 or Campaign 4 (and the reverse).
 *
 * Two kinds of field:
 *   - IMPORTED fields: every column of the approved list (email, names, title,
 *     tier, agency, domain, city, state, cohort, hook_segment, the writes_*
 *     tags, specialties, wc_focus, email_status, catch_all, ...). Written once
 *     by the import and never changed.
 *   - ASSIGNMENT fields: final_hook, copy_status, copy_variant, copy_version,
 *     review_status, assigned_at, assigned_by. These stay editable, but only
 *     through the assignment paths (insurance-campaign-1-assign.js for the
 *     per-hook copy, insurance-campaign-1-sequence-assign.js for the sequence),
 *     which re-seal the profile. insurance-campaign.js
 *     insuranceCampaignNotesRefusal refuses every other change.
 *   - COPY VARIABLE fields (owner brief 2026-12-08): copy_first_name,
 *     copy_state, copy_role, copy_opener_rule, copy_ad_platform,
 *     copy_mechanism, copy_tier. The per-lead values the sequence variant
 *     (insurance-campaign-1-sequence.js) is rendered from. All or none: a lead
 *     assigned the sequence carries all seven; a lead awaiting copy or on a
 *     per-hook variant carries none. They were added after the import, so a
 *     profile without them is digested exactly as before and the imported
 *     seals stay valid; when present they are appended to the digest.
 *
 * A new lead is AWAITING_COPY: no variant, no copy version. It becomes ASSIGNED
 * only when a variant whose slot has copy is assigned, which pins that slot's
 * current copy version on the lead.
 *
 * `var_first_name`, `var_company`, `company_domain` and `hq_state` are the names
 * the reply alert and the reply screen already read from campaign_notes.
 */

const crypto = require('node:crypto');
const { INSURANCE_C1_HOOKS } = require('./insurance-campaign-1-copy');
const { SEQUENCE_VARIANT, OPENER_RULES, MECHANISMS, TIERS } = require('./insurance-campaign-1-sequence');

const INS_SCHEMA = 'insurance_campaign_1_profile_v1';
const INS_SCHEMA_MARKER = `"schema":"${INS_SCHEMA}"`;
const INS_PROFILE_INTEGRITY_FAILED = 'insurance_campaign_1_profile_integrity_failed';
const MAX_CHARS = 20000;

const COPY_STATUS = Object.freeze({ AWAITING: 'AWAITING_COPY', ASSIGNED: 'ASSIGNED' });
const REVIEW_STATUS = Object.freeze({ AWAITING: 'AWAITING_COPY', REVIEW: 'REVIEW_READY', SEND: 'SEND_READY' });

// The approved list's columns (runs-private approved_contacts_AB.csv), in its order.
const LIST_FIELDS = Object.freeze([
  'email', 'first_name', 'last_name', 'title', 'tier', 'agency', 'domain', 'city', 'state', 'office_count',
  'specialties', 'wc_focus', 'icp_reason', 'evidence_url', 'email_status', 'cohort', 'source',
  'writes_trucking', 'writes_contractors', 'writes_manufacturing', 'hook_segment',
]);
const IMPORTED_FIELDS = Object.freeze([
  'campaign_id', ...LIST_FIELDS, 'catch_all',
  'contact_name', 'company', 'company_domain', 'hq_state', 'var_first_name', 'var_company',
  'contact_status', 'sourcing_run_id', 'imported_at',
]);
const ASSIGNMENT_FIELDS = Object.freeze([
  'final_hook', 'copy_status', 'copy_variant', 'copy_version', 'review_status', 'assigned_at', 'assigned_by',
]);
const INS_FIELDS = Object.freeze([...IMPORTED_FIELDS, ...ASSIGNMENT_FIELDS]);
const COPY_VAR_FIELDS = Object.freeze([
  'copy_first_name', 'copy_state', 'copy_role', 'copy_opener_rule', 'copy_ad_platform', 'copy_mechanism', 'copy_tier',
]);
const DIGESTED = Object.freeze(['schema', ...INS_FIELDS].sort());
const STORED = new Set([...DIGESTED, ...COPY_VAR_FIELDS, 'profile_digest']);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** 'all' when every copy variable field is present, 'none' when none is, else 'partial'. */
function copyVarPresence(profile) {
  const present = COPY_VAR_FIELDS.filter(key => hasOwn(profile, key)).length;
  return present === 0 ? 'none' : present === COPY_VAR_FIELDS.length ? 'all' : 'partial';
}

function insuranceProfileDigest(profile) {
  const pairs = DIGESTED.map(key => {
    if (typeof profile[key] !== 'string') throw new Error(`Insurance Campaign 1 profile is missing ${key}`);
    return [key, profile[key]];
  });
  // Copy variables were added after the import: only a profile that carries them digests them.
  if (copyVarPresence(profile) === 'all') {
    for (const key of COPY_VAR_FIELDS) {
      if (typeof profile[key] !== 'string') throw new Error(`Insurance Campaign 1 profile field ${key} must be text`);
      pairs.push([key, profile[key]]);
    }
  }
  return crypto.createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex');
}

/** Why the assignment fields contradict each other, or null. Pure. */
function assignmentProblem(profile) {
  if (profile.final_hook && !INSURANCE_C1_HOOKS.includes(profile.final_hook)) return 'final_hook is not a known hook';
  const vars = copyVarPresence(profile);
  if (vars === 'partial') return 'copy variables must be all present or all absent';
  if (vars === 'all' && COPY_VAR_FIELDS.some(key => typeof profile[key] !== 'string')) return 'copy variables must be text';
  if (profile.copy_status === COPY_STATUS.AWAITING) {
    if (vars !== 'none') return 'a lead awaiting copy carries no copy variables';
    if (profile.copy_variant || profile.copy_version) return 'a lead awaiting copy carries no variant or copy version';
    if (profile.review_status !== REVIEW_STATUS.AWAITING) return 'a lead awaiting copy cannot be review or send ready';
    return null;
  }
  if (profile.copy_status !== COPY_STATUS.ASSIGNED) return 'unknown copy status';
  const sequence = profile.copy_variant === SEQUENCE_VARIANT;
  if (!sequence && !INSURANCE_C1_HOOKS.includes(profile.copy_variant)) return 'assigned copy variant is not a known hook';
  if (!/^v\d+$/.test(profile.copy_version)) return 'assigned lead has no pinned copy version';
  if (![REVIEW_STATUS.REVIEW, REVIEW_STATUS.SEND].includes(profile.review_status)) return 'assigned lead has an unknown review status';
  if (!profile.assigned_at || !profile.assigned_by) return 'assignment is not attributed';
  if (!sequence) return vars === 'none' ? null : 'a per-hook variant carries no copy variables';
  if (vars !== 'all') return 'a lead assigned the sequence carries its copy variables';
  if (!OPENER_RULES.includes(profile.copy_opener_rule)) return 'unknown opener rule';
  if (!MECHANISMS.includes(profile.copy_mechanism)) return 'unknown mechanism';
  if (!TIERS.includes(profile.copy_tier)) return 'unknown tier';
  if (!profile.copy_state) return 'a lead assigned the sequence has a state ("your state" when none is known)';
  return null;
}

function serializeInsuranceProfile(profile) {
  const ordered = { schema: INS_SCHEMA };
  for (const field of INS_FIELDS) {
    if (typeof profile[field] !== 'string') throw new Error(`Insurance Campaign 1 profile field ${field} must be text`);
    ordered[field] = profile[field];
  }
  const vars = copyVarPresence(profile);
  if (vars === 'partial') throw new Error('Insurance Campaign 1 profile refused: copy variables must be all present or all absent');
  if (vars === 'all') {
    for (const field of COPY_VAR_FIELDS) {
      if (typeof profile[field] !== 'string') throw new Error(`Insurance Campaign 1 profile field ${field} must be text`);
      ordered[field] = profile[field];
    }
  }
  const problem = assignmentProblem(ordered);
  if (problem) throw new Error(`Insurance Campaign 1 profile refused: ${problem}`);
  ordered.profile_digest = insuranceProfileDigest(ordered);
  const json = JSON.stringify(ordered);
  if (json.length > MAX_CHARS) throw new Error(`Insurance Campaign 1 profile is ${json.length} characters; the limit is ${MAX_CHARS}`);
  return json;
}

const notesOf = lead => String(lead?.campaign_notes ?? lead?.campaignNotes ?? '');

function hasInsuranceProfileMarker(lead = {}) {
  return notesOf(lead).includes(INS_SCHEMA_MARKER);
}

/** The lead's verified Insurance Campaign 1 profile, or why it is unusable. Never throws, never repairs. */
function readInsuranceProfile(lead = {}, { campaignId } = {}) {
  const notes = notesOf(lead).trim();
  if (!notes.includes(INS_SCHEMA_MARKER)) return { ok: false, reason: 'no Insurance Campaign 1 profile' };
  const failed = detail => ({ ok: false, reason: INS_PROFILE_INTEGRITY_FAILED, detail });
  if (notes.length > MAX_CHARS) return failed('profile is oversized');
  let parsed;
  try { parsed = JSON.parse(notes); } catch (_) { return failed('profile is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== INS_SCHEMA) return failed('profile has the wrong schema');
  const unexpected = Object.keys(parsed).filter(key => !STORED.has(key));
  if (unexpected.length) return failed(`unexpected field(s): ${unexpected.slice(0, 5).join(', ')}`);
  const mistyped = DIGESTED.filter(key => typeof parsed[key] !== 'string');
  if (mistyped.length) return failed(`missing or wrongly typed field(s): ${mistyped.slice(0, 5).join(', ')}`);
  if (!/^[0-9a-f]{64}$/.test(String(parsed.profile_digest || '')) || insuranceProfileDigest(parsed) !== parsed.profile_digest) {
    return failed('profile digest does not match its contents');
  }
  const problem = assignmentProblem(parsed);
  if (problem) return failed(problem);
  if (campaignId && parsed.campaign_id !== campaignId) return failed('profile names another campaign');
  // The sequence's own per-lead values (null unless the sequence is assigned).
  const sequenceVars = copyVarPresence(parsed) === 'all' ? {
    first_name: parsed.copy_first_name, state: parsed.copy_state, role: parsed.copy_role, opener_rule: parsed.copy_opener_rule,
    ad_platform: parsed.copy_ad_platform, mechanism: parsed.copy_mechanism, tier: parsed.copy_tier,
  } : null;
  return {
    ok: true, profile: parsed, variant: parsed.copy_variant, copyVersion: parsed.copy_version,
    awaitingCopy: parsed.copy_status === COPY_STATUS.AWAITING,
    isSequence: parsed.copy_status === COPY_STATUS.ASSIGNED && parsed.copy_variant === SEQUENCE_VARIANT,
    vars: { first_name: parsed.var_first_name, agency: parsed.var_company, city: parsed.city, state: parsed.hq_state },
    sequenceVars,
  };
}

/** True when two verified profiles differ only in their assignment fields. Pure. */
function sameImportedFields(a, b) {
  return IMPORTED_FIELDS.every(field => a[field] === b[field]);
}

module.exports = {
  INS_SCHEMA, INS_SCHEMA_MARKER, INS_PROFILE_INTEGRITY_FAILED, LIST_FIELDS, IMPORTED_FIELDS, ASSIGNMENT_FIELDS, INS_FIELDS,
  COPY_VAR_FIELDS, COPY_STATUS, REVIEW_STATUS, SEQUENCE_VARIANT,
  insuranceProfileDigest, serializeInsuranceProfile, hasInsuranceProfileMarker, readInsuranceProfile, sameImportedFields,
};
