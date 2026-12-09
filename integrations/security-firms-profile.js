'use strict';

/**
 * Security Firms Campaign lead profile: the sealed record of a contract
 * security firm lead, stored in `campaign_notes` with its own schema
 * `security_firms_profile_v1` and a SHA-256 digest (as Commercial Roofing,
 * Insurance Campaign 1 and Campaign 4 do).
 *
 * Its own schema, so a Security Firms lead can never be read, rendered,
 * attributed or counted as another campaign (and the reverse).
 *
 * Two kinds of field:
 *   - IMPORTED fields: every column of the approved list
 *     (runs-private/security-final-2026-12-05/approved-contacts.csv): contact,
 *     company, buyer tier, the buying-signal tag and bucket, the score, the ad
 *     class and current client-facing ads, in-house sales hiring, the ownership
 *     check, services, verticals, signal hooks with evidence links, email status
 *     and provenance. Written once by the import and never changed. The owner
 *     assigns copy per buying signal from these fields.
 *   - ASSIGNMENT fields: copy_status, copy_variant, copy_version,
 *     review_status, assigned_at, assigned_by. Every lead is imported
 *     AWAITING_COPY. No copy variant exists yet (SECURITY_FIRMS_VARIANTS is
 *     empty), so a profile that claims an assignment fails its integrity check
 *     and the lead is held. The copy and its assignment path are a later,
 *     reviewed change.
 *
 * Leaf module: requires nothing from the rest of the app.
 */

const crypto = require('node:crypto');

const SF_SCHEMA = 'security_firms_profile_v1';
const SF_SCHEMA_MARKER = `"schema":"${SF_SCHEMA}"`;
const SF_PROFILE_INTEGRITY_FAILED = 'security_firms_profile_integrity_failed';
const MAX_CHARS = 20000;

// No copy has been written yet. The copy change adds its variant ids here.
const SECURITY_FIRMS_VARIANTS = Object.freeze([]);

const COPY_STATUS = Object.freeze({ AWAITING: 'AWAITING_COPY', ASSIGNED: 'ASSIGNED' });
const REVIEW_STATUS = Object.freeze({ AWAITING: 'AWAITING_COPY', REVIEW: 'REVIEW_READY', SEND: 'SEND_READY' });

// The approved list's columns, in its order (campaign is the import's own constant, not a list value).
const LIST_FIELDS = Object.freeze([
  'email', 'first_name', 'last_name', 'title', 'company_name', 'website', 'domain', 'buyer_tier',
  'signal_tag', 'signal_priority', 'score_total', 'segment', 'ad_class', 'client_ads_current',
  'inhouse_sales_postings', 'hiring_title', 'ownership_check', 'services', 'verticals', 'signal_hooks',
  'ad_example', 'ad_evidence_url', 'hiring_url', 'linkedin_url', 'email_status', 'lead_source', 'verified_by', 'jev_model',
]);
const IMPORTED_FIELDS = Object.freeze([
  'campaign_id', ...LIST_FIELDS, 'catch_all',
  'contact_name', 'company', 'company_domain', 'var_first_name', 'var_company',
  'contact_status', 'sourcing_run_id', 'imported_at',
]);
const ASSIGNMENT_FIELDS = Object.freeze([
  'copy_status', 'copy_variant', 'copy_version', 'review_status', 'assigned_at', 'assigned_by',
]);
const SF_FIELDS = Object.freeze([...IMPORTED_FIELDS, ...ASSIGNMENT_FIELDS]);
const DIGESTED = Object.freeze(['schema', ...SF_FIELDS].sort());
const STORED = new Set([...DIGESTED, 'profile_digest']);

function securityFirmsProfileDigest(profile) {
  const pairs = DIGESTED.map(key => {
    if (typeof profile[key] !== 'string') throw new Error(`Security Firms Campaign profile is missing ${key}`);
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
  if (!SECURITY_FIRMS_VARIANTS.includes(profile.copy_variant)) return 'assigned copy variant is not a known variant';
  if (!/^v\d+$/.test(profile.copy_version)) return 'assigned lead has no pinned copy version';
  if (![REVIEW_STATUS.REVIEW, REVIEW_STATUS.SEND].includes(profile.review_status)) return 'assigned lead has an unknown review status';
  if (!profile.assigned_at || !profile.assigned_by) return 'assignment is not attributed';
  return null;
}

function serializeSecurityFirmsProfile(profile) {
  const ordered = { schema: SF_SCHEMA };
  for (const field of SF_FIELDS) {
    if (typeof profile[field] !== 'string') throw new Error(`Security Firms Campaign profile field ${field} must be text`);
    ordered[field] = profile[field];
  }
  const problem = assignmentProblem(ordered);
  if (problem) throw new Error(`Security Firms Campaign profile refused: ${problem}`);
  ordered.profile_digest = securityFirmsProfileDigest(ordered);
  const json = JSON.stringify(ordered);
  if (json.length > MAX_CHARS) throw new Error(`Security Firms Campaign profile is ${json.length} characters; the limit is ${MAX_CHARS}`);
  return json;
}

const notesOf = lead => String(lead?.campaign_notes ?? lead?.campaignNotes ?? '');

function hasSecurityFirmsProfileMarker(lead = {}) {
  return notesOf(lead).includes(SF_SCHEMA_MARKER);
}

/** The lead's verified Security Firms Campaign profile, or why it is unusable. Never throws, never repairs. */
function readSecurityFirmsProfile(lead = {}, { campaignId } = {}) {
  const notes = notesOf(lead).trim();
  if (!notes.includes(SF_SCHEMA_MARKER)) return { ok: false, reason: 'no Security Firms Campaign profile' };
  const failed = detail => ({ ok: false, reason: SF_PROFILE_INTEGRITY_FAILED, detail });
  if (notes.length > MAX_CHARS) return failed('profile is oversized');
  let parsed;
  try { parsed = JSON.parse(notes); } catch (_) { return failed('profile is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== SF_SCHEMA) return failed('profile has the wrong schema');
  const unexpected = Object.keys(parsed).filter(key => !STORED.has(key));
  if (unexpected.length) return failed(`unexpected field(s): ${unexpected.slice(0, 5).join(', ')}`);
  const mistyped = DIGESTED.filter(key => typeof parsed[key] !== 'string');
  if (mistyped.length) return failed(`missing or wrongly typed field(s): ${mistyped.slice(0, 5).join(', ')}`);
  if (!/^[0-9a-f]{64}$/.test(String(parsed.profile_digest || '')) || securityFirmsProfileDigest(parsed) !== parsed.profile_digest) {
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
  SF_SCHEMA, SF_SCHEMA_MARKER, SF_PROFILE_INTEGRITY_FAILED, SECURITY_FIRMS_VARIANTS,
  LIST_FIELDS, IMPORTED_FIELDS, ASSIGNMENT_FIELDS, SF_FIELDS, COPY_STATUS, REVIEW_STATUS,
  securityFirmsProfileDigest, serializeSecurityFirmsProfile, hasSecurityFirmsProfileMarker, readSecurityFirmsProfile,
};
