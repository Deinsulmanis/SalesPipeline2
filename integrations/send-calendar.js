'use strict';

/**
 * Holiday send calendar for every prospecting send, all clients and campaigns
 * (owner decision 2026-11-29).
 *
 *   - Blackout days: no prospecting send at all (no Email 1, no follow-up, no
 *     stage-sequence step, no Smartlead enqueue). A follow-up that falls due on
 *     a blackout day stays due and goes out on the next business day.
 *   - Email 1 freeze: on these days no NEW Email 1 is sent or enqueued;
 *     follow-ups keep going on business days.
 *
 * Warm replies to a prospect's own message are never blocked.
 *
 * Configuration (both optional; absent = the defaults below):
 *   SEND_BLACKOUT_DAYS   comma list. Each entry is MM-DD (every year),
 *                        YYYY-MM-DD (one date) or a named rule:
 *                        thanksgiving, thanksgiving-friday, memorial-day, labor-day.
 *   SEND_EMAIL1_FREEZE   comma list of ranges MM-DD..MM-DD (may wrap the year
 *                        end) or YYYY-MM-DD..YYYY-MM-DD, or single dates.
 * An entry that does not parse fails closed: every day becomes a blackout day,
 * and the reason names the bad entry.
 *
 * Days are calendar days on the business clock (US Pacific, business-clock.js;
 * "Vancouver" in the names below is that clock). Pure: no I/O.
 */

const { BUSINESS_TIMEZONE } = require('./business-clock');
const TIMEZONE = BUSINESS_TIMEZONE;
const DEFAULT_BLACKOUT_DAYS = '12-24,12-25,12-31,01-01,thanksgiving,thanksgiving-friday,memorial-day,07-04,labor-day';
const DEFAULT_EMAIL1_FREEZE = '12-22..01-02';

const NAMES = Object.freeze({
  '12-24': 'Christmas Eve', '12-25': 'Christmas Day', '12-31': "New Year's Eve", '01-01': "New Year's Day",
  '07-04': 'Independence Day',
});

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
/** The Vancouver calendar day of `ms` as 'YYYY-MM-DD'. */
function vancouverDayKey(ms) {
  return dayFormat.format(new Date(ms));
}

const pad = n => String(n).padStart(2, '0');
const key = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const weekdayOf = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
function nthWeekday(y, m, weekday, n) {
  const first = weekdayOf(y, m, 1);
  return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
}
function lastWeekday(y, m, weekday) {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return last - ((weekdayOf(y, m, last) - weekday + 7) % 7);
}
const RULES = Object.freeze({
  thanksgiving: { name: 'Thanksgiving', date: y => key(y, 11, nthWeekday(y, 11, 4, 4)) },
  'thanksgiving-friday': { name: 'Friday after Thanksgiving', date: y => key(y, 11, nthWeekday(y, 11, 4, 4) + 1) },
  'memorial-day': { name: 'Memorial Day', date: y => key(y, 5, lastWeekday(y, 5, 1)) },
  'labor-day': { name: 'Labor Day', date: y => key(y, 9, nthWeekday(y, 9, 1, 1)) },
});

const validMonthDay = text => {
  const m = /^(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const month = Number(m[1]); const day = Number(m[2]);
  return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(2024, month, 0)).getUTCDate();
};
const validDate = text => /^\d{4}-\d{2}-\d{2}$/.test(text) && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text;
const entries = raw => String(raw).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

function parseBlackout(raw) {
  const list = [];
  for (const entry of entries(raw)) {
    if (RULES[entry]) list.push({ kind: 'rule', rule: entry });
    else if (validDate(entry)) list.push({ kind: 'date', date: entry });
    else if (validMonthDay(entry)) list.push({ kind: 'monthDay', monthDay: entry });
    else return { error: `SEND_BLACKOUT_DAYS entry "${entry}" is not MM-DD, YYYY-MM-DD or a known rule` };
  }
  return { list };
}

function parseFreeze(raw) {
  const list = [];
  for (const entry of entries(raw)) {
    const [from, to = from, extra] = entry.split('..').map(s => s.trim());
    const bothDates = validDate(from) && validDate(to) && from <= to;
    const bothMonthDays = validMonthDay(from) && validMonthDay(to);
    if (extra !== undefined || !(bothDates || bothMonthDays)) {
      return { error: `SEND_EMAIL1_FREEZE entry "${entry}" is not a MM-DD..MM-DD or YYYY-MM-DD..YYYY-MM-DD range` };
    }
    list.push({ from, to, fullDates: bothDates });
  }
  return { list };
}

/** The calendar configuration from the environment (or the defaults). */
function sendCalendarConfig(env = process.env) {
  const blackoutRaw = env.SEND_BLACKOUT_DAYS === undefined || String(env.SEND_BLACKOUT_DAYS).trim() === ''
    ? DEFAULT_BLACKOUT_DAYS : env.SEND_BLACKOUT_DAYS;
  const freezeRaw = env.SEND_EMAIL1_FREEZE === undefined || String(env.SEND_EMAIL1_FREEZE).trim() === ''
    ? DEFAULT_EMAIL1_FREEZE : env.SEND_EMAIL1_FREEZE;
  const blackout = parseBlackout(blackoutRaw);
  const freeze = parseFreeze(freezeRaw);
  const error = blackout.error || freeze.error || '';
  return { blackout: blackout.list || [], freeze: freeze.list || [], error,
    source: { blackout: blackoutRaw === DEFAULT_BLACKOUT_DAYS ? 'default' : 'env', freeze: freezeRaw === DEFAULT_EMAIL1_FREEZE ? 'default' : 'env' } };
}

/** Why `dayKey` ('YYYY-MM-DD') is a blackout day, or '' when it is not. */
function blackoutReasonForDay(dayKey, config) {
  if (config.error) return `send calendar misconfigured (${config.error}); all prospecting sends are held`;
  const year = Number(dayKey.slice(0, 4));
  const monthDay = dayKey.slice(5);
  for (const item of config.blackout) {
    if (item.kind === 'date' && item.date === dayKey) return `blackout ${dayKey}`;
    if (item.kind === 'monthDay' && item.monthDay === monthDay) return NAMES[monthDay] || `blackout ${monthDay}`;
    if (item.kind === 'rule' && RULES[item.rule].date(year) === dayKey) return RULES[item.rule].name;
  }
  return '';
}

/** Why no new Email 1 may go out on `dayKey`, or '' when Email 1s may. */
function email1FreezeReasonForDay(dayKey, config) {
  if (config.error) return `send calendar misconfigured (${config.error})`;
  const monthDay = dayKey.slice(5);
  for (const range of config.freeze) {
    const inRange = range.fullDates
      ? dayKey >= range.from && dayKey <= range.to
      : (range.from <= range.to ? monthDay >= range.from && monthDay <= range.to
        : monthDay >= range.from || monthDay <= range.to);
    if (inRange) return `Email 1 freeze ${range.from}..${range.to}`;
  }
  return '';
}

/** Today's calendar verdict. { dayKey, blackout, email1Freeze } (reasons; '' = open). */
function sendCalendarDay(dayKeyOrMs, env = process.env) {
  const config = sendCalendarConfig(env);
  const dayKey = typeof dayKeyOrMs === 'string' ? dayKeyOrMs : vancouverDayKey(dayKeyOrMs);
  return { dayKey, blackout: blackoutReasonForDay(dayKey, config), email1Freeze: email1FreezeReasonForDay(dayKey, config) };
}

/**
 * Per-send verdict. `purpose` is the final gate's purpose; warm and human
 * replies always pass. `step` 1 (or `email1: true`) is a new Email 1.
 */
function sendCalendarVerdict(ms, { purpose = 'cold', step, email1 = false } = {}, env = process.env) {
  if (['warm', 'human_reply'].includes(String(purpose || '').trim().toLowerCase())) return { allowed: true };
  const day = sendCalendarDay(ms, env);
  if (day.blackout) return { allowed: false, code: 'send_blackout_day', reason: `no prospecting sends on ${day.dayKey}: ${day.blackout}` };
  const isEmail1 = email1 === true || Number(step) === 1;
  if (isEmail1 && day.email1Freeze) return { allowed: false, code: 'email1_freeze', reason: `no new Email 1 on ${day.dayKey}: ${day.email1Freeze}` };
  return { allowed: true };
}

/** The step number in a deterministic action id (`gmail-cold:<lead>:step:<n>`), or undefined. */
function stepFromActionId(actionId) {
  const match = /:step:(\d+)\b/.exec(String(actionId || ''));
  return match ? Number(match[1]) : undefined;
}

module.exports = {
  DEFAULT_BLACKOUT_DAYS, DEFAULT_EMAIL1_FREEZE, vancouverDayKey, sendCalendarConfig,
  sendCalendarDay, sendCalendarVerdict, stepFromActionId,
};
