'use strict';

/**
 * Re-engagement Staffing Campaign lead profile: the sealed record stored in
 * `campaign_notes` with its own schema `reengagement_staffing_profile_v1` and a
 * SHA-256 digest (as Commercial Roofing, Security Firms and Campaign 4 do).
 *
 * The campaign re-mails leads of the first staffing campaign (Industrial
 * Staffing Agency, V1). The database holds one row per address, so a lead is
 * MOVED: its own V1 row takes this campaign's identity (owner decision
 * 2026-12-11, option A in docs/reengagement-staffing-campaign.md). The profile
 * is written once, by the move, in the same compare-and-set as the identity
 * change, and carries:
 *
 *   - MOVED fields: the re-engagement provenance the owner asked for
 *     (source_campaign, original_lead_id, original_last_touch_date,
 *     reengagement = "true"), a snapshot of the V1 row exactly as it was
 *     (campaign, template, stage, email status and step, last send, sender and
 *     its V1 campaign_notes text, kept verbatim), the lead's own fields
 *     (first and last name, title, company, domain, city, state, metro) and
 *     the pool run that selected it. Never changed after the move.
 *   - ASSIGNMENT fields: the owner's 3-email copy (reengagement-staffing-copy.js)
 *     with the two per-lead merge values, review status REVIEW_READY. Every
 *     moved lead is assigned in the move itself.
 *   - APPROVAL fields (approved_at, approved_by): present exactly when the
 *     review status is SEND_READY, the owner's approval
 *     (reengagement-staffing-approval.js). They are digested only when present,
 *     so a profile without them keeps the digest the move wrote.
 *
 * verification_status is part of the move's record (NOT_VERIFIED) and never
 * changes: a GetLeads result lives in the lead's notes as an [EMAIL VERIFY: ...]
 * tag (email-verification-outcomes.js), which the send path reads.
 *
 * Leaf module: requires nothing from the rest of the app.
 */

const crypto = require('node:crypto');

const RS_SCHEMA = 'reengagement_staffing_profile_v1';
const RS_SCHEMA_MARKER = `"schema":"${RS_SCHEMA}"`;
const RS_PROFILE_INTEGRITY_FAILED = 'reengagement_staffing_profile_integrity_failed';
const MAX_CHARS = 20000;

const RS_VARIANTS = Object.freeze(['sequence_1']);
const COPY_STATUS = Object.freeze({ ASSIGNED: 'ASSIGNED' });
const REVIEW_STATUS = Object.freeze({ REVIEW: 'REVIEW_READY', SEND: 'SEND_READY' });
// No address is verified in the move: GetLeads verification runs within 14 days of the first send (launch blocker).
const VERIFICATION_STATUS = Object.freeze({ NOT_VERIFIED: 'NOT_VERIFIED' });

const MOVED_FIELDS = Object.freeze([
  'campaign_id', 'reengagement', 'source_campaign', 'original_lead_id', 'original_last_touch_date',
  'original_campaign', 'original_template_id', 'original_stage', 'original_email_status', 'original_email_step',
  'original_last_emailed_at', 'original_sender_inbox_id', 'original_campaign_notes',
  'email', 'first_name', 'last_name', 'title', 'company', 'domain', 'city', 'state', 'metro',
  'verification_status', 'pool_run_id', 'moved_at', 'moved_by',
]);
// The V1 row's own columns, as the move found them. The move's write guard
// compares each with the row it is about to change.
const SNAPSHOT_FIELDS = Object.freeze({
  original_campaign: 'campaign', original_template_id: 'emailTemplateId', original_stage: 'stage',
  original_email_status: 'emailStatus', original_email_step: 'emailStep', original_last_emailed_at: 'lastEmailedAt',
  original_sender_inbox_id: 'senderInboxId', original_campaign_notes: 'campaign_notes',
});
const ASSIGNMENT_FIELDS = Object.freeze([
  'copy_status', 'copy_variant', 'copy_version', 'copy_first_name', 'copy_metro',
  'review_status', 'assigned_at', 'assigned_by',
]);
const RS_FIELDS = Object.freeze([...MOVED_FIELDS, ...ASSIGNMENT_FIELDS]);
// Present together, and only on a SEND_READY profile.
const APPROVAL_FIELDS = Object.freeze(['approved_at', 'approved_by']);
const DIGESTED = Object.freeze(['schema', ...RS_FIELDS].sort());
const DIGESTED_APPROVED = Object.freeze([...DIGESTED, ...APPROVAL_FIELDS].sort());
const STORED = new Set([...DIGESTED_APPROVED, 'profile_digest']);
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** The digested keys: the approval fields only when the profile carries them. */
function digestedKeys(profile) {
  const present = APPROVAL_FIELDS.filter(key => has(profile, key));
  if (!present.length) return DIGESTED;
  if (present.length !== APPROVAL_FIELDS.length) throw new Error('Re-engagement Staffing profile approval fields come together');
  return DIGESTED_APPROVED;
}

function reengagementStaffingProfileDigest(profile) {
  const pairs = digestedKeys(profile).map(key => {
    if (typeof profile[key] !== 'string') throw new Error(`Re-engagement Staffing profile is missing ${key}`);
    return [key, profile[key]];
  });
  return crypto.createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex');
}

/** Why the profile's fields contradict each other, or null. Pure. */
function profileProblem(profile) {
  if (profile.reengagement !== 'true') return 'reengagement must be "true"';
  if (!profile.source_campaign) return 'source_campaign is required';
  if (!profile.original_lead_id) return 'original_lead_id is required';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(profile.original_last_touch_date)) return 'original_last_touch_date must be a date';
  if (!profile.email || !profile.email.includes('@')) return 'email is required';
  if (!Object.values(VERIFICATION_STATUS).includes(profile.verification_status)) return 'unknown verification status';
  if (!profile.pool_run_id || !profile.moved_at || !profile.moved_by) return 'the move is not attributed';
  if (profile.copy_status !== COPY_STATUS.ASSIGNED) return 'unknown copy status';
  if (!RS_VARIANTS.includes(profile.copy_variant)) return 'assigned copy variant is not a known variant';
  if (!/^v\d+$/.test(profile.copy_version)) return 'assigned lead has no pinned copy version';
  if (!Object.values(REVIEW_STATUS).includes(profile.review_status)) return 'unknown review status';
  if (!profile.assigned_at || !profile.assigned_by) return 'assignment is not attributed';
  if (!profile.copy_metro) return 'an assigned lead has a metro ("your area" when none is known)';
  const approved = APPROVAL_FIELDS.some(key => has(profile, key));
  if (profile.review_status === REVIEW_STATUS.SEND) {
    if (!APPROVAL_FIELDS.every(key => typeof profile[key] === 'string' && profile[key].trim())) return 'a SEND_READY profile names who approved it and when';
    if (!Number.isFinite(Date.parse(profile.approved_at))) return 'approved_at must be a time';
  } else if (approved) return 'only a SEND_READY profile carries approval fields';
  return null;
}

function serializeReengagementStaffingProfile(profile) {
  const ordered = { schema: RS_SCHEMA };
  for (const field of RS_FIELDS) {
    if (typeof profile[field] !== 'string') throw new Error(`Re-engagement Staffing profile field ${field} must be text`);
    ordered[field] = profile[field];
  }
  for (const field of APPROVAL_FIELDS) {
    if (!has(profile, field) || profile[field] === undefined) continue;
    if (typeof profile[field] !== 'string') throw new Error(`Re-engagement Staffing profile field ${field} must be text`);
    ordered[field] = profile[field];
  }
  const problem = profileProblem(ordered);
  if (problem) throw new Error(`Re-engagement Staffing profile refused: ${problem}`);
  ordered.profile_digest = reengagementStaffingProfileDigest(ordered);
  const json = JSON.stringify(ordered);
  if (json.length > MAX_CHARS) throw new Error(`Re-engagement Staffing profile is ${json.length} characters; the limit is ${MAX_CHARS}`);
  return json;
}

const notesOf = lead => String(lead?.campaign_notes ?? lead?.campaignNotes ?? '');

function hasReengagementStaffingProfileMarker(lead = {}) {
  return notesOf(lead).includes(RS_SCHEMA_MARKER);
}

/** The lead's verified profile, or why it is unusable. Never throws, never repairs. */
function readReengagementStaffingProfile(lead = {}, { campaignId } = {}) {
  const notes = notesOf(lead).trim();
  if (!notes.includes(RS_SCHEMA_MARKER)) return { ok: false, reason: 'no Re-engagement Staffing profile' };
  const failed = detail => ({ ok: false, reason: RS_PROFILE_INTEGRITY_FAILED, detail });
  if (notes.length > MAX_CHARS) return failed('profile is oversized');
  let parsed;
  try { parsed = JSON.parse(notes); } catch (_) { return failed('profile is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== RS_SCHEMA) return failed('profile has the wrong schema');
  const unexpected = Object.keys(parsed).filter(key => !STORED.has(key));
  if (unexpected.length) return failed(`unexpected field(s): ${unexpected.slice(0, 5).join(', ')}`);
  let keys;
  try { keys = digestedKeys(parsed); } catch (error) { return failed(error.message); }
  const mistyped = keys.filter(key => typeof parsed[key] !== 'string');
  if (mistyped.length) return failed(`missing or wrongly typed field(s): ${mistyped.slice(0, 5).join(', ')}`);
  if (!/^[0-9a-f]{64}$/.test(String(parsed.profile_digest || '')) || reengagementStaffingProfileDigest(parsed) !== parsed.profile_digest) {
    return failed('profile digest does not match its contents');
  }
  const problem = profileProblem(parsed);
  if (problem) return failed(problem);
  if (campaignId && parsed.campaign_id !== campaignId) return failed('profile names another campaign');
  return {
    ok: true, profile: parsed, variant: parsed.copy_variant, copyVersion: parsed.copy_version,
    vars: { first_name: parsed.copy_first_name, metro: parsed.copy_metro },
  };
}

/**
 * The profile JSON after the owner's approval (`approve`, with approvedBy and
 * approvedAt) or its withdrawal (`revoke`): only the review status and the
 * approval fields change. Throws when the profile is unreadable or not in the
 * status the action starts from.
 */
function reengagementStaffingReviewedProfile(lead = {}, { action, approvedBy = '', approvedAt = '' } = {}) {
  const read = readReengagementStaffingProfile(lead);
  if (!read.ok) throw new Error(`Re-engagement Staffing profile is unreadable: ${read.reason}`);
  const base = {};
  for (const field of RS_FIELDS) base[field] = read.profile[field];
  if (action === 'approve') {
    if (read.profile.review_status !== REVIEW_STATUS.REVIEW) throw new Error(`profile is ${read.profile.review_status}, not ${REVIEW_STATUS.REVIEW}`);
    return serializeReengagementStaffingProfile({ ...base, review_status: REVIEW_STATUS.SEND, approved_at: String(approvedAt), approved_by: String(approvedBy) });
  }
  if (action === 'revoke') {
    if (read.profile.review_status !== REVIEW_STATUS.SEND) throw new Error(`profile is ${read.profile.review_status}, not ${REVIEW_STATUS.SEND}`);
    return serializeReengagementStaffingProfile({ ...base, review_status: REVIEW_STATUS.REVIEW });
  }
  throw new Error('action must be approve or revoke');
}

module.exports = {
  RS_SCHEMA, RS_SCHEMA_MARKER, RS_PROFILE_INTEGRITY_FAILED, RS_VARIANTS, COPY_STATUS, REVIEW_STATUS, VERIFICATION_STATUS,
  MOVED_FIELDS, SNAPSHOT_FIELDS, ASSIGNMENT_FIELDS, RS_FIELDS, APPROVAL_FIELDS,
  reengagementStaffingProfileDigest, serializeReengagementStaffingProfile, hasReengagementStaffingProfileMarker,
  readReengagementStaffingProfile, reengagementStaffingReviewedProfile,
};
