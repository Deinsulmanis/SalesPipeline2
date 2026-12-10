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
 *     AWAITING_COPY; the copy assignment (security-firms-assign.js) is the
 *     only path that changes them.
 *   - COPY VARIABLE fields (owner brief 2026-12-09): copy_first_name,
 *     copy_metro, copy_role, copy_licence_state, copy_opener_rule, copy_tier.
 *     The per-lead values the owner's sequence is rendered from
 *     (security-firms-copy.js), plus the owner's new tier (the imported
 *     buyer_tier and signal_priority stay untouched beside it). All or none:
 *     an assigned profile carries all six, a profile awaiting copy carries
 *     none. They were added after the import, so a profile without them is
 *     digested exactly as before and the imported seals stay valid; when
 *     present they are appended to the digest.
 *
 * Leaf module: requires nothing from the rest of the app.
 */

const crypto = require('node:crypto');

const SF_SCHEMA = 'security_firms_profile_v1';
const SF_SCHEMA_MARKER = `"schema":"${SF_SCHEMA}"`;
const SF_PROFILE_INTEGRITY_FAILED = 'security_firms_profile_integrity_failed';
const MAX_CHARS = 20000;

// The owner's 3-email sequence (security-firms-copy.js) is one variant; the
// per-lead opener and merge values live in the copy variable fields.
const SECURITY_FIRMS_VARIANTS = Object.freeze(['sequence_1']);
const OPENER_RULES = Object.freeze(['1', '2', '3', '4', '5', '6', '7', '8', 'none']);
const TIERS = Object.freeze(['T1', 'T2', 'T3']);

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
const COPY_VAR_FIELDS = Object.freeze(['copy_first_name', 'copy_metro', 'copy_role', 'copy_licence_state', 'copy_opener_rule', 'copy_tier']);
const DIGESTED = Object.freeze(['schema', ...SF_FIELDS].sort());
const STORED = new Set([...DIGESTED, ...COPY_VAR_FIELDS, 'profile_digest']);
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** 'all' when every copy variable field is present, 'none' when none is, else 'partial'. */
function copyVarPresence(profile) {
  const present = COPY_VAR_FIELDS.filter(key => has(profile, key)).length;
  return present === 0 ? 'none' : present === COPY_VAR_FIELDS.length ? 'all' : 'partial';
}

function securityFirmsProfileDigest(profile) {
  const pairs = DIGESTED.map(key => {
    if (typeof profile[key] !== 'string') throw new Error(`Security Firms Campaign profile is missing ${key}`);
    return [key, profile[key]];
  });
  // Copy variables were added after the import: only a profile that carries them digests them.
  if (copyVarPresence(profile) === 'all') {
    for (const key of COPY_VAR_FIELDS) {
      if (typeof profile[key] !== 'string') throw new Error(`Security Firms Campaign profile field ${key} must be text`);
      pairs.push([key, profile[key]]);
    }
  }
  return crypto.createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex');
}

/** Why the assignment fields contradict each other, or null. Pure. */
function assignmentProblem(profile) {
  const vars = copyVarPresence(profile);
  if (vars === 'partial') return 'copy variables must be all present or all absent';
  if (vars === 'all' && COPY_VAR_FIELDS.some(key => typeof profile[key] !== 'string')) return 'copy variables must be text';
  if (profile.copy_status === COPY_STATUS.AWAITING) {
    if (vars !== 'none') return 'a lead awaiting copy carries no copy variables';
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
  if (vars !== 'all') return 'an assigned lead carries its copy variables';
  if (!OPENER_RULES.includes(profile.copy_opener_rule)) return 'unknown opener rule';
  if (!TIERS.includes(profile.copy_tier)) return 'unknown tier';
  if (!profile.copy_metro) return 'an assigned lead has a metro ("your area" when none is known)';
  return null;
}

function serializeSecurityFirmsProfile(profile) {
  const ordered = { schema: SF_SCHEMA };
  for (const field of SF_FIELDS) {
    if (typeof profile[field] !== 'string') throw new Error(`Security Firms Campaign profile field ${field} must be text`);
    ordered[field] = profile[field];
  }
  const vars = copyVarPresence(profile);
  if (vars === 'partial') throw new Error('Security Firms Campaign profile refused: copy variables must be all present or all absent');
  if (vars === 'all') {
    for (const field of COPY_VAR_FIELDS) {
      if (typeof profile[field] !== 'string') throw new Error(`Security Firms Campaign profile field ${field} must be text`);
      ordered[field] = profile[field];
    }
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
  const vars = copyVarPresence(parsed) === 'all' ? {
    first_name: parsed.copy_first_name, metro: parsed.copy_metro, role: parsed.copy_role,
    licence_state: parsed.copy_licence_state, opener_rule: parsed.copy_opener_rule, tier: parsed.copy_tier,
  } : null;
  return {
    ok: true, profile: parsed, variant: parsed.copy_variant, copyVersion: parsed.copy_version,
    awaitingCopy: parsed.copy_status === COPY_STATUS.AWAITING, vars,
  };
}

module.exports = {
  SF_SCHEMA, SF_SCHEMA_MARKER, SF_PROFILE_INTEGRITY_FAILED, SECURITY_FIRMS_VARIANTS, OPENER_RULES, TIERS,
  LIST_FIELDS, IMPORTED_FIELDS, ASSIGNMENT_FIELDS, COPY_VAR_FIELDS, SF_FIELDS, COPY_STATUS, REVIEW_STATUS,
  securityFirmsProfileDigest, serializeSecurityFirmsProfile, hasSecurityFirmsProfileMarker, readSecurityFirmsProfile,
};
