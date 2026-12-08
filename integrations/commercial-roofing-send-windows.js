'use strict';

/**
 * Commercial Roofing local-time send windows (owner brief 2026-12-08): a 50/50
 * test of MORNING (06:30-08:30 lead-local) against EVENING (17:00-19:00
 * lead-local), Monday to Friday only.
 *
 * Every lead carries its group and IANA timezone in its sealed profile
 * (send_window_group, send_timezone, send_window_seed; commercial-roofing-profile.js).
 * All three emails of a lead use the same group. A lead may send only when:
 *   - its group and timezone are known (no assignment = no send, fail closed),
 *   - the lead-local weekday AND the Pacific (business clock) weekday are Mon-Fri,
 *   - lead-local time is at or after the window start, and
 *   - lead-local time plus the run's deadline is at or before the window end
 *     (the final per-send check uses no deadline: it refuses at or after the end,
 *     so a Friday EVENING send can never cross 19:00, and nothing rolls into Saturday).
 *
 * Scheduling (owner, risk 2): Commercial Roofing's own ticks fire at :05 and :35
 * Pacific outside the ScaleLab window. Inside 07:00-11:59 Pacific the ScaleLab
 * run itself carries the Commercial Roofing leads whose window is open, with
 * Commercial Roofing's own budget (commercial-roofing-share.js); Campaign 3 and
 * Campaign 4 are worked out before any Commercial Roofing lead is looked at.
 * While the campaign is paused a tick does nothing: no read and no run.
 *
 * Pure: no I/O. Timezone arithmetic uses Intl only.
 */

const crypto = require('node:crypto');
const { BUSINESS_TIMEZONE } = require('./business-clock');

const WINDOW_GROUPS = Object.freeze(['MORNING', 'EVENING']);
const SEND_WINDOWS = Object.freeze({
  MORNING: Object.freeze({ start: [6, 30], end: [8, 30] }),
  EVENING: Object.freeze({ start: [17, 0], end: [19, 0] }),
});
const FALLBACK_TIMEZONE = 'America/Chicago';
// A Commercial Roofing run ends 9 minutes after its tick: before the :15/:45
// check-only pass and the :00/:30 ScaleLab sends.
const CR_RUN_DEADLINE_MINUTES = 9;
const COMMERCIAL_ROOFING_WINDOW_CRON = '5,35 3-19 * * 1-5';
// The ScaleLab send cron's hours (sequence-timing.js SEND_WINDOWS): these ticks
// are the ScaleLab run's, which carries Commercial Roofing itself.
const SCALELAB_RUN_HOURS = Object.freeze({ first: 7, last: 11 });
const WINDOW_SEED = 'cr-send-window-test-2026-12-08';
const WEEKDAYS = Object.freeze({ Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 });

const text = value => (value === null || value === undefined ? '' : String(value).trim());

// ── Timezone per lead ────────────────────────────────────────────────────────
const STATE_TIMEZONE = Object.freeze({
  ...Object.fromEntries('CT DE DC GA ME MD MA NH NJ NY NC OH PA RI SC VT VA WV MARYLAND FL'.split(' ').map(s => [s, 'America/New_York'])),
  ...Object.fromEntries('AL AR IL IA LA MN MS MO OK WI KS NE ND SD TX TN KY'.split(' ').map(s => [s, 'America/Chicago'])),
  ...Object.fromEntries('CO MT NM UT WY'.split(' ').map(s => [s, 'America/Denver'])),
  ...Object.fromEntries('CA NV OR WA'.split(' ').map(s => [s, 'America/Los_Angeles'])),
  MI: 'America/Detroit', IN: 'America/Indiana/Indianapolis', AZ: 'America/Phoenix', ID: 'America/Boise',
  AK: 'America/Anchorage', HI: 'Pacific/Honolulu',
});
// States split across zones: the cities known to sit outside the state's main zone.
const SPLIT_STATES = Object.freeze(['TX', 'FL', 'IN', 'TN', 'KY', 'MI', 'SD', 'ND', 'NE', 'KS', 'OR', 'ID']);
const CITY_TIMEZONE = Object.freeze({
  'TX|el paso': 'America/Denver', 'TX|horizon city': 'America/Denver', 'TX|socorro': 'America/Denver',
  // Florida panhandle west of the Apalachicola.
  'FL|pensacola': 'America/Chicago', 'FL|ensley': 'America/Chicago', 'FL|santa rosa beach': 'America/Chicago',
  'FL|freeport': 'America/Chicago', 'FL|destin': 'America/Chicago', 'FL|fort walton beach': 'America/Chicago',
  'FL|crestview': 'America/Chicago', 'FL|panama city': 'America/Chicago', 'FL|milton': 'America/Chicago',
  // Indiana's Chicago-area and Evansville-area counties.
  'IN|crown point': 'America/Chicago', 'IN|gary': 'America/Chicago', 'IN|hammond': 'America/Chicago',
  'IN|valparaiso': 'America/Chicago', 'IN|evansville': 'America/Chicago',
  // East Tennessee.
  'TN|knoxville': 'America/New_York', 'TN|kingsport': 'America/New_York', 'TN|bristol': 'America/New_York',
  'TN|chattanooga': 'America/New_York', 'TN|johnson city': 'America/New_York',
  // Eastern Kentucky.
  'KY|louisville': 'America/Kentucky/Louisville', 'KY|lexington': 'America/New_York', 'KY|florence': 'America/New_York',
  'KY|corbin': 'America/New_York', 'KY|hillsboro': 'America/New_York',
  'MI|escanaba': 'America/Detroit', 'MI|iron mountain': 'America/Menominee', 'MI|menominee': 'America/Menominee',
  'SD|rapid city': 'America/Denver', 'ID|bonners ferry': 'America/Los_Angeles', "ID|coeur d'alene": 'America/Los_Angeles',
});
const KNOWN_TIMEZONES = Object.freeze([...new Set([...Object.values(STATE_TIMEZONE), ...Object.values(CITY_TIMEZONE), FALLBACK_TIMEZONE])].sort());

/** The lead's state as the stratification and the timezone use it: state, else HQ state; '' when unknown. */
function leadStateKey({ state, hq_state: hqState } = {}) {
  const value = (text(state) || text(hqState)).toUpperCase();
  return value === 'N/A' ? 'N/A' : value;
}

/** { timezone, source } for a profile's state / HQ state / city. No state means America/Chicago, flagged. */
function resolveLeadTimezone(profile = {}) {
  const state = leadStateKey(profile);
  const city = text(profile.city).toLowerCase();
  if (!state || state === 'N/A') return { timezone: FALLBACK_TIMEZONE, source: 'fallback_no_state' };
  if (CITY_TIMEZONE[`${state}|${city}`]) return { timezone: CITY_TIMEZONE[`${state}|${city}`], source: 'split_state_city' };
  if (STATE_TIMEZONE[state]) return { timezone: STATE_TIMEZONE[state], source: SPLIT_STATES.includes(state) ? 'split_state_default' : 'state' };
  return { timezone: FALLBACK_TIMEZONE, source: 'fallback_unknown_state' };
}

// ── Stratified 50/50 assignment ──────────────────────────────────────────────
/**
 * MORNING / EVENING for each row, stratified by state + opener rule with a fixed
 * seed. Within a stratum leads are ordered by sha256(seed:leadId) and alternate;
 * a stratum with an odd count flips which group the next stratum starts with, so
 * the totals differ by at most one. Deterministic: the same rows and seed always
 * give the same groups, in any input order.
 *   rows: [{ leadId, state, openerRule }]  →  Map(leadId → group)
 */
function assignWindowGroups(rows = [], seed = WINDOW_SEED) {
  if (!text(seed)) throw new Error('a window seed is required');
  const strata = new Map();
  for (const row of rows) {
    const key = [text(row.state) || '(none)', text(row.openerRule) || '(none)'];
    const id = key.join('\u0000');
    if (!strata.has(id)) strata.set(id, { key, rows: [] });
    strata.get(id).rows.push(row);
  }
  const hash = leadId => crypto.createHash('sha256').update(`${seed}:${leadId}`).digest('hex');
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const ordered = [...strata.values()].sort((a, b) => compare(a.key[0], b.key[0]) || compare(a.key[1], b.key[1]));
  const groups = new Map();
  let start = 0;
  for (const stratum of ordered) {
    const sorted = stratum.rows.map(row => ({ row, h: hash(text(row.leadId)) })).sort((a, b) => compare(a.h, b.h));
    sorted.forEach(({ row }, index) => groups.set(text(row.leadId), WINDOW_GROUPS[(index + start) % 2]));
    if (sorted.length % 2) start ^= 1;
  }
  return groups;
}

// ── Clock and verdicts ───────────────────────────────────────────────────────
const clockFormats = new Map();
function localClock(now, timezone) {
  const date = new Date(now);
  if (!Number.isFinite(date.getTime())) return null;
  let format = clockFormats.get(timezone);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit',
        year: 'numeric', month: '2-digit', day: '2-digit', hourCycle: 'h23' });
    } catch (_) { return null; }
    clockFormats.set(timezone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(date).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return { weekday: WEEKDAYS[parts.weekday], hour: Number(parts.hour), minute: Number(parts.minute),
    date: `${parts.year}-${parts.month}-${parts.day}` };
}

const isKnownGroup = group => WINDOW_GROUPS.includes(group);
const isKnownTimezone = timezone => KNOWN_TIMEZONES.includes(timezone);

/**
 * Is the group's window open at `now` for a lead in `timezone`? `deadlineMinutes`
 * is how long the run may still go on: selection passes the run's deadline, the
 * final per-send check passes 0.
 */
function sendWindowVerdict({ group, timezone, now = Date.now(), deadlineMinutes = 0 } = {}) {
  if (!isKnownGroup(group)) return { open: false, reason: 'no Commercial Roofing send window assigned' };
  if (!isKnownTimezone(timezone)) return { open: false, reason: `unknown lead timezone ${timezone || '(blank)'}` };
  const local = localClock(now, timezone);
  const pacific = localClock(now, BUSINESS_TIMEZONE);
  if (!local || !pacific) return { open: false, reason: 'clock unavailable' };
  if (pacific.weekday > 5) return { open: false, reason: 'weekend in Pacific time', local };
  if (local.weekday > 5) return { open: false, reason: 'weekend in the lead\'s timezone', local };
  const { start, end } = SEND_WINDOWS[group];
  const minutes = local.hour * 60 + local.minute;
  const startMinutes = start[0] * 60 + start[1];
  const endMinutes = end[0] * 60 + end[1];
  const runEnd = minutes + Math.max(0, Number(deadlineMinutes) || 0);
  if (minutes < startMinutes) return { open: false, reason: `${group} window not open yet (lead-local)`, local };
  if (minutes >= endMinutes || runEnd > endMinutes) return { open: false, reason: `${group} window closed (lead-local)`, local };
  return { open: true, reason: null, local };
}

/** The profile's window assignment, or null. */
function windowOf(profile = {}) {
  if (!profile || !isKnownGroup(profile.send_window_group)) return null;
  return { group: profile.send_window_group, timezone: profile.send_timezone, seed: profile.send_window_seed };
}

// Pacific minute-of-day marks of other scheduled work a Commercial Roofing run
// must never delay (server.js crons). A CR tick is refused when one of them
// falls within PROTECTED_MARGIN_MINUTES after it: a run's send deadline is 9
// minutes, but its reply and observer passes can run longer, and a ScaleLab or
// Jole tick that finds a run active is skipped, never replayed.
const PROTECTED_MARGIN_MINUTES = 25;
const at = (hour, minute) => hour * 60 + minute;
const PROTECTED_PACIFIC_MARKS = Object.freeze({
  scalelab: Object.freeze([
    ...[7, 8, 9, 10, 11].flatMap(hour => [at(hour, 0), at(hour, 30)]), // ScaleLab send ticks
    at(6, 40), at(6, 50),                                              // ScaleLab pre-window sender refill
    at(12, 15),                                                        // daily late-reply check-only pass
  ]),
  jole: Object.freeze([
    at(5, 0), at(5, 30), at(6, 0), at(6, 30),                          // Jole early ticks (07:00-08:30 Chicago)
    at(4, 40), at(4, 50),                                              // Jole pre-window refill
    ...[5, 6, 7, 8, 9].flatMap(hour => [at(hour, 24), at(hour, 54)]),  // Jole between-run refill
  ]),
});

/**
 * Should the Commercial Roofing cron tick start a run? Never while the campaign
 * is paused (no corpus read, no spawn), never on a Pacific weekend, never in the
 * ScaleLab run hours (that run carries Commercial Roofing), and never within
 * PROTECTED_MARGIN_MINUTES before other scheduled work.
 */
function commercialRoofingTickDecision({ now = Date.now(), live = false, joleActive = true } = {}) {
  if (!live) return { spawn: false, reason: 'Commercial Roofing is paused' };
  const pacific = localClock(now, BUSINESS_TIMEZONE);
  if (!pacific || pacific.weekday > 5) return { spawn: false, reason: 'weekend in Pacific time' };
  if (pacific.hour >= SCALELAB_RUN_HOURS.first && pacific.hour <= SCALELAB_RUN_HOURS.last) {
    return { spawn: false, reason: 'the ScaleLab run carries Commercial Roofing in its hours' };
  }
  const minute = at(pacific.hour, pacific.minute);
  const marks = [...PROTECTED_PACIFIC_MARKS.scalelab, ...(joleActive ? PROTECTED_PACIFIC_MARKS.jole : [])];
  const next = marks.find(mark => mark >= minute && mark - minute <= PROTECTED_MARGIN_MINUTES);
  if (next !== undefined) {
    return { spawn: false, reason: `other scheduled work starts at ${String(Math.floor(next / 60)).padStart(2, '0')}:${String(next % 60).padStart(2, '0')} PT` };
  }
  return { spawn: true, reason: null, deadlineMinutes: CR_RUN_DEADLINE_MINUTES };
}

/**
 * Take Commercial Roofing leads out of a run's pools BEFORE anything else is
 * worked out from them (ordering, sender routing, the Campaign 3 / Campaign 4
 * split), so every other lead is handled exactly as if no Commercial Roofing
 * lead existed. In a Commercial Roofing scoped run every other lead leaves the
 * pools instead. Mutates the pools in place (keeping order); returns the
 * Commercial Roofing leads whose window is open and the rest.
 */
function takeCommercialRoofingCandidates(pools, { isCommercialRoofing, windowOfLead, now = Date.now(),
  deadlineMinutes = 0, scope = '' } = {}) {
  if (typeof isCommercialRoofing !== 'function' || typeof windowOfLead !== 'function') {
    throw new Error('takeCommercialRoofingCandidates needs isCommercialRoofing and windowOfLead');
  }
  const open = [];
  const closed = [];
  for (const pool of pools) {
    const keep = [];
    for (const lead of pool) {
      if (!isCommercialRoofing(lead)) {
        if (scope !== 'commercial_roofing') keep.push(lead);
        continue;
      }
      const window = windowOfLead(lead);
      const verdict = sendWindowVerdict({ ...(window || {}), now, deadlineMinutes });
      (verdict.open ? open : closed).push({ lead, group: window?.group || '', reason: verdict.reason });
    }
    pool.splice(0, pool.length, ...keep);
  }
  return { open, closed };
}

/** The fields stamped on a Commercial Roofing send event (crm_events metadata). */
function sendWindowStamp({ group, timezone } = {}, now = Date.now()) {
  const local = isKnownTimezone(timezone) ? localClock(now, timezone) : null;
  return {
    sendWindowGroup: isKnownGroup(group) ? group : '',
    sendTimezone: isKnownTimezone(timezone) ? timezone : '',
    sendLocalHour: local ? local.hour : null,
    sendLocalWeekday: local ? local.weekday : null,
  };
}

module.exports = {
  WINDOW_GROUPS, SEND_WINDOWS, FALLBACK_TIMEZONE, CR_RUN_DEADLINE_MINUTES, COMMERCIAL_ROOFING_WINDOW_CRON,
  SCALELAB_RUN_HOURS, WINDOW_SEED, KNOWN_TIMEZONES, PROTECTED_MARGIN_MINUTES, PROTECTED_PACIFIC_MARKS, STATE_TIMEZONE, CITY_TIMEZONE,
  leadStateKey, resolveLeadTimezone, assignWindowGroups, localClock, sendWindowVerdict, windowOf,
  commercialRoofingTickDecision, takeCommercialRoofingCandidates, sendWindowStamp, isKnownGroup, isKnownTimezone,
};
