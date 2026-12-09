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
 *     AWAITING_COPY; the copy assignment (commercial-roofing-assign.js) is the
 *     only path that changes them.
 *   - COPY VARIABLE fields (owner brief 2026-12-08): copy_first_name,
 *     copy_metro, copy_role, copy_opener_rule, copy_condo_keyword. The
 *     per-lead values the owner's sequence is rendered from
 *     (commercial-roofing-copy.js). All or none: an assigned profile carries
 *     all five, a profile awaiting copy carries none. They were added after the
 *     import, so a profile without them is digested exactly as before and the
 *     imported seals stay valid; when present they are appended to the digest.
 *   - SEND WINDOW fields (owner brief 2026-12-08): send_window_group (MORNING or
 *     EVENING), send_timezone (IANA) and send_window_seed. All or none, digested
 *     after the copy variables only when present, the same way, so every earlier
 *     seal stays valid (commercial-roofing-send-windows.js).
 *
 * Leaf module: requires nothing from the rest of the app.
 */

const crypto = require('node:crypto');

const CR_SCHEMA = 'commercial_roofing_profile_v1';
const CR_SCHEMA_MARKER = `"schema":"${CR_SCHEMA}"`;
const CR_PROFILE_INTEGRITY_FAILED = 'commercial_roofing_profile_integrity_failed';
const MAX_CHARS = 20000;

// The owner's 3-email sequence (commercial-roofing-copy.js) is one variant; the
// per-lead opener and merge values live in the copy variable fields.
const COMMERCIAL_ROOFING_VARIANTS = Object.freeze(['sequence_1']);
const OPENER_RULES = Object.freeze(['1', '2', '3', '4', '5', '6', '7', 'none']);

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
const COPY_VAR_FIELDS = Object.freeze(['copy_first_name', 'copy_metro', 'copy_role', 'copy_opener_rule', 'copy_condo_keyword']);
const WINDOW_FIELDS = Object.freeze(['send_window_group', 'send_timezone', 'send_window_seed']);
const WINDOW_GROUP_VALUES = Object.freeze(['MORNING', 'EVENING']);
const DIGESTED = Object.freeze(['schema', ...CR_FIELDS].sort());
const STORED = new Set([...DIGESTED, ...COPY_VAR_FIELDS, ...WINDOW_FIELDS, 'profile_digest']);
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** 'all' when every copy variable field is present, 'none' when none is, else 'partial'. */
function copyVarPresence(profile) {
  const present = COPY_VAR_FIELDS.filter(key => has(profile, key)).length;
  return present === 0 ? 'none' : present === COPY_VAR_FIELDS.length ? 'all' : 'partial';
}

/** 'all' when every send window field is present, 'none' when none is, else 'partial'. */
function windowPresence(profile) {
  const present = WINDOW_FIELDS.filter(key => has(profile, key)).length;
  return present === 0 ? 'none' : present === WINDOW_FIELDS.length ? 'all' : 'partial';
}

/** Why the send window fields are unusable, or null. A valid IANA zone, a known group and a seed. */
function windowProblem(profile) {
  const presence = windowPresence(profile);
  if (presence === 'none') return null;
  if (presence === 'partial') return 'send window fields must be all present or all absent';
  if (WINDOW_FIELDS.some(key => typeof profile[key] !== 'string')) return 'send window fields must be text';
  if (!WINDOW_GROUP_VALUES.includes(profile.send_window_group)) return 'unknown send window group';
  if (!profile.send_window_seed) return 'a send window carries its seed';
  try { new Intl.DateTimeFormat('en-US', { timeZone: profile.send_timezone }); } catch (_) { return 'send timezone is not a valid timezone'; }
  if (!/^[A-Za-z_]+\/[A-Za-z_/]+$/.test(profile.send_timezone)) return 'send timezone is not a valid timezone';
  return null;
}

function commercialRoofingProfileDigest(profile) {
  const pairs = DIGESTED.map(key => {
    if (typeof profile[key] !== 'string') throw new Error(`Commercial Roofing profile is missing ${key}`);
    return [key, profile[key]];
  });
  // Copy variables were added after the import: only a profile that carries them digests them.
  if (copyVarPresence(profile) === 'all') {
    for (const key of COPY_VAR_FIELDS) {
      if (typeof profile[key] !== 'string') throw new Error(`Commercial Roofing profile field ${key} must be text`);
      pairs.push([key, profile[key]]);
    }
  }
  // Send windows were added after the copy variables: digested only when present, after them.
  if (windowPresence(profile) === 'all') {
    for (const key of WINDOW_FIELDS) {
      if (typeof profile[key] !== 'string') throw new Error(`Commercial Roofing profile field ${key} must be text`);
      pairs.push([key, profile[key]]);
    }
  }
  return crypto.createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex');
}

/** Why the assignment fields contradict each other, or null. Pure. */
function assignmentProblem(profile) {
  const window = windowProblem(profile);
  if (window) return window;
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
  if (!COMMERCIAL_ROOFING_VARIANTS.includes(profile.copy_variant)) return 'assigned copy variant is not a known variant';
  if (!/^v\d+$/.test(profile.copy_version)) return 'assigned lead has no pinned copy version';
  if (![REVIEW_STATUS.REVIEW, REVIEW_STATUS.SEND].includes(profile.review_status)) return 'assigned lead has an unknown review status';
  if (!profile.assigned_at || !profile.assigned_by) return 'assignment is not attributed';
  if (vars !== 'all') return 'an assigned lead carries its copy variables';
  if (!OPENER_RULES.includes(profile.copy_opener_rule)) return 'unknown opener rule';
  if (!profile.copy_metro) return 'an assigned lead has a metro ("your area" when none is known)';
  return null;
}

function serializeCommercialRoofingProfile(profile) {
  const ordered = { schema: CR_SCHEMA };
  for (const field of CR_FIELDS) {
    if (typeof profile[field] !== 'string') throw new Error(`Commercial Roofing profile field ${field} must be text`);
    ordered[field] = profile[field];
  }
  const vars = copyVarPresence(profile);
  if (vars === 'partial') throw new Error('Commercial Roofing profile refused: copy variables must be all present or all absent');
  if (vars === 'all') {
    for (const field of COPY_VAR_FIELDS) {
      if (typeof profile[field] !== 'string') throw new Error(`Commercial Roofing profile field ${field} must be text`);
      ordered[field] = profile[field];
    }
  }
  const windows = windowPresence(profile);
  if (windows === 'partial') throw new Error('Commercial Roofing profile refused: send window fields must be all present or all absent');
  if (windows === 'all') for (const field of WINDOW_FIELDS) ordered[field] = profile[field];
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
  const vars = copyVarPresence(parsed) === 'all' ? {
    first_name: parsed.copy_first_name, metro: parsed.copy_metro, role: parsed.copy_role,
    opener_rule: parsed.copy_opener_rule, condo_keyword: parsed.copy_condo_keyword,
  } : null;
  const window = windowPresence(parsed) === 'all'
    ? { group: parsed.send_window_group, timezone: parsed.send_timezone, seed: parsed.send_window_seed } : null;
  return {
    ok: true, profile: parsed, variant: parsed.copy_variant, copyVersion: parsed.copy_version,
    awaitingCopy: parsed.copy_status === COPY_STATUS.AWAITING, vars, window,
  };
}

module.exports = {
  CR_SCHEMA, CR_SCHEMA_MARKER, CR_PROFILE_INTEGRITY_FAILED, COMMERCIAL_ROOFING_VARIANTS, OPENER_RULES,
  LIST_FIELDS, IMPORTED_FIELDS, ASSIGNMENT_FIELDS, COPY_VAR_FIELDS, WINDOW_FIELDS, WINDOW_GROUP_VALUES, CR_FIELDS, COPY_STATUS, REVIEW_STATUS,
  commercialRoofingProfileDigest, serializeCommercialRoofingProfile, hasCommercialRoofingProfileMarker, readCommercialRoofingProfile,
};
