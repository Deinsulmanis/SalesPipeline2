'use strict';

/**
 * Insurance Campaign 1 daily share (owner brief 2026-11-29).
 *
 * Insurance Campaign 1 has its OWN bucket. It is never counted as Campaign 3
 * (campaign-4-share.js treats "every ScaleLab lead that is not Campaign 4" as
 * Campaign 3; the agent now takes insurance leads out before that split), so an
 * insurance lead, queued or sent, cannot change Campaign 3's or Campaign 4's
 * demand, allowance or rollover.
 *
 *   INSURANCE_CAMPAIGN_1_DAILY_SENDS   whole number, default 0.
 *
 * Today it is 0: Insurance Campaign 1 gets no slot. The share can never take
 * capacity from Campaign 3 (100 a day) or Campaign 4 (70 a day plus rollover):
 * those 170 sends are PROTECTED. The insurance allowance is the configured
 * share, capped by whatever ScaleLab's daily cap has ABOVE the protected 170:
 *
 *   allowance = min(share, max(0, scalelabDailyCap - 170))
 *
 * With today's cap of 170 the allowance is 0 whatever the variable says. To
 * turn sending on later, ScaleLab's daily cap must first be raised above 170
 * (an owner decision about sender capacity), then the variable set. The
 * Campaign 3 / Campaign 4 split is then computed over the cap minus the
 * insurance allowance, which is still at least 170, so their base split
 * (100 / 70) and their rollover are exactly what they are today.
 *
 * No rollover in either direction: unused insurance share is simply unused, and
 * unused Campaign 3 / Campaign 4 share never moves to Insurance Campaign 1.
 * An invalid value means 0 (fail closed). With no throttle initialised an
 * insurance attempt is refused (fail closed). Pure except for the env read.
 */

const { BUSINESS_TIMEZONE } = require('./business-clock');
const { SUCCESSFUL_SEND_EVENTS } = require('./gmail-sender-routing');

const DEFAULT_INSURANCE_CAMPAIGN_1_DAILY_SENDS = 0;
const C3_C4_PROTECTED_DAILY_SENDS = 170; // Campaign 3's 100 + Campaign 4's 70
const INSURANCE_BUCKET = 'ins';
const nonNegative = value => Math.max(0, Number(value) || 0);
const bareLeadId = value => String(value || '').trim().replace(/^CE-/, '');

/** The configured share and today's allowance for a ScaleLab daily cap. */
function insuranceShareFromEnv(env = process.env, scalelabDailyCap) {
  const cap = Math.floor(nonNegative(scalelabDailyCap));
  const headroom = Math.max(0, cap - C3_C4_PROTECTED_DAILY_SENDS);
  const raw = env.INSURANCE_CAMPAIGN_1_DAILY_SENDS;
  if (raw === undefined || String(raw).trim() === '') {
    return { cap, share: DEFAULT_INSURANCE_CAMPAIGN_1_DAILY_SENDS, allowance: 0, headroom, source: 'default' };
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    return { cap, share: 0, allowance: 0, headroom, source: 'invalid',
      reason: 'INSURANCE_CAMPAIGN_1_DAILY_SENDS must be a whole number; Insurance Campaign 1 gets no share' };
  }
  const share = Number(text);
  const allowance = Math.min(share, headroom);
  return { cap, share, allowance, headroom, source: 'env',
    ...(allowance < share ? { reason: `share ${share} is limited to ${allowance}: Campaign 3 and Campaign 4 keep ${C3_C4_PROTECTED_DAILY_SENDS} of ScaleLab's ${cap}` } : {}) };
}

/** The cap the Campaign 3 / Campaign 4 split is computed over: unchanged while the insurance allowance is 0. */
function capForCampaignSplit(scalelabDailyCap, insuranceShare) {
  return Math.floor(nonNegative(scalelabDailyCap)) - nonNegative(insuranceShare?.allowance);
}

/** Successful Insurance Campaign 1 sends today (Vancouver day), every step. */
function insuranceSendsToday(activities = [], dayKey, isInsuranceLeadId = () => false) {
  const seen = new Set();
  let count = 0;
  for (const row of activities) {
    if (!SUCCESSFUL_SEND_EVENTS.includes(String(row.eventType || ''))) continue;
    const day = row.occurredAt ? new Date(row.occurredAt).toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE }) : '';
    if (dayKey && day !== dayKey) continue;
    const eventKey = String(row.eventId || `${row.leadId}:${row.eventType}:${row.occurredAt}:${row.metadata || ''}`);
    if (seen.has(eventKey)) continue;
    seen.add(eventKey);
    if (isInsuranceLeadId(bareLeadId(row.sourceLeadId || row.leadId))) count += 1;
  }
  return count;
}

function insuranceShareLogLine(share, dayKey, { sent = 0, paused = true } = {}) {
  return `[insurance-share] day=${dayKey} scalelabCap=${share.cap} share=${share.share} (${share.source}) allowance=${share.allowance}`
    + ` | protected c3+c4=${C3_C4_PROTECTED_DAILY_SENDS} | sentToday=${sent} | ${paused ? 'paused' : 'live'}${share.reason ? ` | ${share.reason}` : ''}`;
}

/** The per-run throttle: reserve() is synchronous and refuses once the allowance is used. */
function createInsuranceShareThrottle({ share, sent = 0 } = {}) {
  let used = nonNegative(sent);
  const allowance = nonNegative(share?.allowance);
  return Object.freeze({
    share,
    used: () => used,
    reserve() {
      if (used >= allowance) {
        return { ok: false, bucket: INSURANCE_BUCKET, reason: `Insurance Campaign 1 daily share reached (${used}/${allowance})` };
      }
      used += 1;
      return { ok: true, bucket: INSURANCE_BUCKET, release() {} };
    },
  });
}

module.exports = {
  DEFAULT_INSURANCE_CAMPAIGN_1_DAILY_SENDS, C3_C4_PROTECTED_DAILY_SENDS, INSURANCE_BUCKET,
  insuranceShareFromEnv, capForCampaignSplit, insuranceSendsToday, insuranceShareLogLine, createInsuranceShareThrottle,
};
