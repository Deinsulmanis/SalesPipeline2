'use strict';

/**
 * The owner's SEND_READY approval as a campaign_notes re-seal, for the
 * campaigns whose sealed profile carries a review_status (Commercial Roofing,
 * Insurance Campaign 1, Security Firms Campaign).
 *
 * An approval is the same sealed profile with exactly one field moved:
 * review_status from REVIEW_READY to SEND_READY. Every other stored field,
 * imported, assignment, copy value or signal, is unchanged, and the lead is a
 * never-contacted Import-stage lead at the profile's own address. Each
 * campaign's write guard adds its own "the assigned copy renders" check.
 *
 * Leaf: pure, requires nothing.
 */

const text = value => String(value == null ? '' : value).trim();
const normalizedEmail = value => text(value).toLowerCase();
const neverContacted = lead => !text(lead.lastEmailedAt) && !text(lead.emailStatus) && !(Number(lead.emailStep) > 0);

// The digest is recomputed by the re-seal, so it is the one stored field that
// differs besides review_status.
const MOVABLE = new Set(['review_status', 'profile_digest']);

/**
 * Is `after` (a verified read of the new notes) exactly the SEND_READY
 * approval of `before` (a verified read of `current`'s notes)? Pure.
 */
function isSendReadyApprovalReseal({ current = {}, before, after, reviewStatus }) {
  if (!before || !before.ok || !after || !after.ok) return false;
  if (!reviewStatus || before.profile.review_status !== reviewStatus.REVIEW || after.profile.review_status !== reviewStatus.SEND) return false;
  const keys = new Set([...Object.keys(before.profile), ...Object.keys(after.profile)]);
  for (const key of keys) {
    if (MOVABLE.has(key)) continue;
    if (before.profile[key] !== after.profile[key]) return false;
  }
  if (normalizedEmail(after.profile.email) !== normalizedEmail(current.email)) return false;
  if (!neverContacted(current) || text(current.stage) !== 'Import') return false;
  if (after.profile.contact_status !== 'VALID') return false;
  if (after.awaitingCopy || !after.variant) return false;
  return true;
}

module.exports = { isSendReadyApprovalReseal };
