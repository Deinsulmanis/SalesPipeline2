'use strict';

/**
 * Commercial Roofing daily budget (owner decision 2026-12-08, Phase 2 risk 2).
 *
 * Commercial Roofing has its OWN bucket ('cr') and its own counter, like
 * Insurance Campaign 1. It is never counted as Campaign 3 (campaign-4-share.js
 * treats "every ScaleLab lead that is not Campaign 4" as Campaign 3; the agent
 * takes Commercial Roofing leads out before that split), so a Commercial Roofing
 * lead, queued or sent, cannot change Campaign 3's or Campaign 4's demand,
 * allowance or rollover.
 *
 *   COMMERCIAL_ROOFING_DAILY_SENDS   whole number, default 0.
 *
 * The budget is split between the two send-window groups so the MORNING group
 * cannot use the whole day before EVENING opens: MORNING gets ceil(S/2),
 * EVENING floor(S/2). No rollover between groups or campaigns.
 *
 * Campaign 3 and Campaign 4 keep their protected 170 sends and Insurance
 * Campaign 1 keeps its allowance; Commercial Roofing only gets what ScaleLab's
 * daily cap has above both:
 *
 *   allowance = min(share, max(0, scalelabDailyCap - 170 - insuranceAllowance))
 *
 * With today's cap of 170 the allowance is 0 whatever the variable says, and
 * the campaign is paused besides. An invalid value means 0 (fail closed); with
 * no throttle initialised a Commercial Roofing attempt is refused (fail closed).
 * Pure except for the env read.
 */

const { BUSINESS_TIMEZONE } = require('./business-clock');
const { SUCCESSFUL_SEND_EVENTS } = require('./gmail-sender-routing');
const { C3_C4_PROTECTED_DAILY_SENDS } = require('./insurance-campaign-1-share');
const { WINDOW_GROUPS } = require('./commercial-roofing-send-windows');

const DEFAULT_COMMERCIAL_ROOFING_DAILY_SENDS = 0;
const COMMERCIAL_ROOFING_BUCKET = 'cr';
const nonNegative = value => Math.max(0, Number(value) || 0);
const bareLeadId = value => String(value || '').trim().replace(/^CE-/, '');

const splitByGroup = total => ({ MORNING: Math.ceil(total / 2), EVENING: Math.floor(total / 2) });

/** The configured share and today's allowance, per window group. */
function commercialRoofingShareFromEnv(env = process.env, scalelabDailyCap, insuranceShare = null) {
  const cap = Math.floor(nonNegative(scalelabDailyCap));
  const headroom = Math.max(0, cap - C3_C4_PROTECTED_DAILY_SENDS - nonNegative(insuranceShare?.allowance));
  const raw = env.COMMERCIAL_ROOFING_DAILY_SENDS;
  const result = (share, source, reason) => {
    const allowance = Math.min(share, headroom);
    return { cap, share, allowance, headroom, source, byGroup: splitByGroup(allowance),
      ...(reason ? { reason } : (allowance < share ? { reason: `share ${share} is limited to ${allowance}: Campaign 3 and Campaign 4 keep ${C3_C4_PROTECTED_DAILY_SENDS} and Insurance Campaign 1 keeps ${nonNegative(insuranceShare?.allowance)} of ScaleLab's ${cap}` } : {})) };
  };
  if (raw === undefined || String(raw).trim() === '') return result(DEFAULT_COMMERCIAL_ROOFING_DAILY_SENDS, 'default');
  const value = String(raw).trim();
  if (!/^\d+$/.test(value)) {
    return { ...result(0, 'invalid', 'COMMERCIAL_ROOFING_DAILY_SENDS must be a whole number; Commercial Roofing gets no share') };
  }
  return result(Number(value), 'env');
}

/** Successful Commercial Roofing sends today (Pacific business day), per window group from the send stamp. */
function commercialRoofingSendsToday(activities = [], dayKey, groupOfLeadId = () => null) {
  const counts = { total: 0, MORNING: 0, EVENING: 0, unknownGroup: 0 };
  const seen = new Set();
  for (const row of activities) {
    if (!SUCCESSFUL_SEND_EVENTS.includes(String(row.eventType || ''))) continue;
    const day = row.occurredAt ? new Date(row.occurredAt).toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE }) : '';
    if (dayKey && day !== dayKey) continue;
    const eventKey = String(row.eventId || `${row.leadId}:${row.eventType}:${row.occurredAt}:${row.metadata || ''}`);
    if (seen.has(eventKey)) continue;
    seen.add(eventKey);
    const group = groupOfLeadId(bareLeadId(row.sourceLeadId || row.leadId));
    if (group === null || group === undefined) continue; // not a Commercial Roofing lead
    counts.total += 1;
    if (WINDOW_GROUPS.includes(group)) counts[group] += 1;
    else counts.unknownGroup += 1;
  }
  return counts;
}

function commercialRoofingShareLogLine(share, dayKey, { sent = { total: 0, MORNING: 0, EVENING: 0 }, paused = true } = {}) {
  return `[commercial-roofing-share] day=${dayKey} scalelabCap=${share.cap} share=${share.share} (${share.source}) allowance=${share.allowance}`
    + ` (MORNING ${share.byGroup.MORNING}, EVENING ${share.byGroup.EVENING}) | sentToday=${sent.total} (MORNING ${sent.MORNING}, EVENING ${sent.EVENING})`
    + ` | ${paused ? 'paused' : 'live'}${share.reason ? ` | ${share.reason}` : ''}`;
}

/**
 * The per-run throttle. reserve({ group, windowOpen }) is synchronous: it refuses
 * a lead whose window is not open, a lead with no known group, and a group whose
 * budget is used. A send whose group cannot be read counts against BOTH groups
 * (fail closed: it may have been either).
 */
function createCommercialRoofingShareThrottle({ share, sent = { MORNING: 0, EVENING: 0, unknownGroup: 0 } } = {}) {
  const budget = { MORNING: nonNegative(share?.byGroup?.MORNING), EVENING: nonNegative(share?.byGroup?.EVENING) };
  const unknown = nonNegative(sent.unknownGroup);
  const used = { MORNING: nonNegative(sent.MORNING) + unknown, EVENING: nonNegative(sent.EVENING) + unknown };
  return Object.freeze({
    share,
    used: group => used[group],
    reserve({ group, windowOpen } = {}) {
      if (!WINDOW_GROUPS.includes(group)) {
        return { ok: false, bucket: COMMERCIAL_ROOFING_BUCKET, reason: 'Commercial Roofing lead has no send-window group' };
      }
      if (windowOpen !== true) {
        return { ok: false, bucket: COMMERCIAL_ROOFING_BUCKET, reason: `Commercial Roofing ${group} window is not open for this lead` };
      }
      if (used[group] >= budget[group]) {
        return { ok: false, bucket: COMMERCIAL_ROOFING_BUCKET, reason: `Commercial Roofing ${group} daily share reached (${used[group]}/${budget[group]})` };
      }
      used[group] += 1;
      return { ok: true, bucket: COMMERCIAL_ROOFING_BUCKET, group, release() {} };
    },
  });
}

module.exports = {
  DEFAULT_COMMERCIAL_ROOFING_DAILY_SENDS, COMMERCIAL_ROOFING_BUCKET,
  commercialRoofingShareFromEnv, commercialRoofingSendsToday, commercialRoofingShareLogLine, createCommercialRoofingShareThrottle,
};
