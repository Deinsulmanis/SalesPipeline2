'use strict';

/**
 * Commercial Roofing lead profile: the sealed record of a commercial roofing
 * contractor lead, stored in `campaign_notes` with its own schema
 * `commercial_roofing_profile_v1` and a SHA-256 digest (as Insurance Campaign 1
 * and Campaign 4 do).
 *
 * Its own schema, so a Commercial Roofing lead can never be read, rendered,
 * attributed or counted as another campaign (and the reverse).
 *
 * Two kinds of field:
 *   - IMPORTED fields: every column of the approved send-ready list
 *     (runs-private/roofing-full-2026-12-05/send_ready.csv): contact, company,
 *     size and revenue band, focus tag, ICP reason, services, verticals, the
 *     demand signals (hiring, ads, multi-location), email status and
 *     provenance. Written once by the import and never changed.
 *   - ASSIGNMENT fields: copy_status, copy_variant, copy_version,
 *     review_status, assigned_at, assigned_by. Every lead is imported
 *     AWAITING_COPY. No copy variant exists yet (COMMERCIAL_ROOFING_VARIANTS is
 *     empty), so a profile that claims an assignment fails its integrity check
 *     and the lead is held. The copy and its assignment path are a later,
 *     reviewed change.
 *
 * Leaf module: requires nothing from the rest of the app.
 */

const crypto = require('node:crypto');

const CR_SCHEMA = 'commercial_roofing_profile_v1';
const CR_SCHEMA_MARKER = `"schema":"${CR_SCHEMA}"`;
const CR_PROFILE_INTEGRITY_FAILED = 'commercial_roofing_profile_integrity_failed';
const MAX_CHARS = 20000;

// No copy has been written yet. The copy change adds its variant ids here.
const COMMERCIAL_ROOFING_VARIANTS = Object.freeze([]);

const COPY_STATUS = Object.freeze({ AWAITING: 'AWAITING_COPY', ASSIGNED: 'ASSIGNED' });
const REVIEW_STATUS = Object.freeze({ AWAITING: 'AWAITING_COPY', REVIEW: 'REVIEW_READY', SEND: 'SEND_READY' });

// The approved list's columns, in its order (campaign is the import's own constant, not a list value).
const LIST_FIELDS = Object.freeze([
  'email', 'first_name', 'last_name', 'title', 'company_name', 'website', 'domain', 'city', 'state', 'employee_band',
  'revenue_band', 'segment', 'focus_tag', 'icp_reason_code', 'source_pool', 'services', 'verticals', 'multi_location',
  'hiring_sales_or_estimator_90d', 'google_ads_last_30d', 'linkedin_url', 'email_status', 'send_priority',
  'email_on_company_domain', 'verified_at', 'jev_model', 'contact_source',
]);
const IMPORTED_FIELDS = Object.freeze([
  'campaign_id', ...LIST_FIELDS, 'catch_all',
  'contact_name', 'company', 'company_domain', 'hq_state', 'var_first_name', 'var_company',
  'contact_status', 'sourcing_run_id', 'imported_at',
]);
const ASSIGNMENT_FIELDS = Object.freeze([
  'copy_status', 'copy_variant', 'copy_version', 'review_status', 'assigned_at', 'assigned_by',
]);
const CR_FIELDS = Object.freeze([...IMPORTED_FIELDS, ...ASSIGNMENT_FIELDS]);
const DIGESTED = Object.freeze(['schema', ...CR_FIELDS].sort());
const STORED = new Set([...DIGESTED, 'profile_digest']);

function commercialRoofingProfileDigest(profile) {
  const pairs = DIGESTED.map(key => {
    if (typeof profile[key] !== 'string') throw new Error(`Commercial Roofing profile is missing ${key}`);
    return [key, profile[key]];
  });
  return crypto.createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex');
}

/** Why the assignment fields contradict each other, or null. Pure. */
function assignmentProblem(profile) {
  if (profile.copy_status === COPY_STATUS.AWAITING) {
    if (profile.copy_variant || profile.copy_version) return 'a lead awaiting copy carries no variant or copy version';
    if (profile.review_status !== REVIEW_STATUS.AWAITING) return 'a lead awaiting copy cannot be review or send ready';
    if (profile.assigned_at || profile.assigned_by) return 'a lead awaiting copy carries no assignment';
    return null;
  }
  if (profile.copy_status !== COPY_STATUS.ASSIGNED) return 'unknown copy status';
  if (!COMMERCIAL_ROOFING_VARIANTS.includes(profile.copy_variant)) return 'assigned copy variant is not a known variant';
  if (!/^v\d+$/.test(profile.copy_version)) return 'assigned lead has no pinned copy version';
  if (![REVIEW_STATUS.REVIEW, REVIEW_STATUS.SEND].includes(profile.review_status)) return 'assigned lead has an unknown review status';
  if (!profile.assigned_at || !profile.assigned_by) return 'assignment is not attributed';
  return null;
}

function serializeCommercialRoofingProfile(profile) {
  const ordered = { schema: CR_SCHEMA };
  for (const field of CR_FIELDS) {
    if (typeof profile[field] !== 'string') throw new Error(`Commercial Roofing profile field ${field} must be text`);
    ordered[field] = profile[field];
  }
  const problem = assignmentProblem(ordered);
  if (problem) throw new Error(`Commercial Roofing profile refused: ${problem}`);
  ordered.profile_digest = commercialRoofingProfileDigest(ordered);
  const json = JSON.stringify(ordered);
  if (json.length > MAX_CHARS) throw new Error(`Commercial Roofing profile is ${json.length} characters; the limit is ${MAX_CHARS}`);
  return json;
}

const notesOf = lead => String(lead?.campaign_notes ?? lead?.campaignNotes ?? '');

function hasCommercialRoofingProfileMarker(lead = {}) {
  return notesOf(lead).includes(CR_SCHEMA_MARKER);
}

/** The lead's verified Commercial Roofing profile, or why it is unusable. Never throws, never repairs. */
function readCommercialRoofingProfile(lead = {}, { campaignId } = {}) {
  const notes = notesOf(lead).trim();
  if (!notes.includes(CR_SCHEMA_MARKER)) return { ok: false, reason: 'no Commercial Roofing profile' };
  const failed = detail => ({ ok: false, reason: CR_PROFILE_INTEGRITY_FAILED, detail });
  if (notes.length > MAX_CHARS) return failed('profile is oversized');
  let parsed;
  try { parsed = JSON.parse(notes); } catch (_) { return failed('profile is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== CR_SCHEMA) return failed('profile has the wrong schema');
  const unexpected = Object.keys(parsed).filter(key => !STORED.has(key));
  if (unexpected.length) return failed(`unexpected field(s): ${unexpected.slice(0, 5).join(', ')}`);
  const mistyped = DIGESTED.filter(key => typeof parsed[key] !== 'string');
  if (mistyped.length) return failed(`missing or wrongly typed field(s): ${mistyped.slice(0, 5).join(', ')}`);
  if (!/^[0-9a-f]{64}$/.test(String(parsed.profile_digest || '')) || commercialRoofingProfileDigest(parsed) !== parsed.profile_digest) {
    return failed('profile digest does not match its contents');
  }
  const problem = assignmentProblem(parsed);
  if (problem) return failed(problem);
  if (campaignId && parsed.campaign_id !== campaignId) return failed('profile names another campaign');
  return {
    ok: true, profile: parsed, variant: parsed.copy_variant, copyVersion: parsed.copy_version,
    awaitingCopy: parsed.copy_status === COPY_STATUS.AWAITING,
  };
}

module.exports = {
  CR_SCHEMA, CR_SCHEMA_MARKER, CR_PROFILE_INTEGRITY_FAILED, COMMERCIAL_ROOFING_VARIANTS,
  LIST_FIELDS, IMPORTED_FIELDS, ASSIGNMENT_FIELDS, CR_FIELDS, COPY_STATUS, REVIEW_STATUS,
  commercialRoofingProfileDigest, serializeCommercialRoofingProfile, hasCommercialRoofingProfileMarker, readCommercialRoofingProfile,
};
