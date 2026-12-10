'use strict';
// Two specific meeting times for a ScaleLab reply draft (booking flow,
// 2026-11-30). The candidates are the next business days at the owner's call
// hours on the owner clock (business-clock.js), skipping weekends, the shared holiday blackout days
// (send-calendar.js) and anything busy on the booking calendar. They are shown
// in the prospect's time zone, from the agency's US state.
//
// READ-ONLY: one Calendar events.list per draft, through the same read-only
// client the warm-reply booking gate uses. Any failure gives the booking link
// alone, never a guessed time and never a broken draft.
const { OWNER_TIMEZONE } = require('./business-clock');
const { sendCalendarDay } = require('./send-calendar');
const { agencyStates } = require('./scalelab-sample-list');

const OWNER_TZ = OWNER_TIMEZONE;
const DEFAULT_HOURS = Object.freeze([10, 13]);   // on the owner clock (business-clock.js)
const SLOT_MS = 30 * 60 * 1000;                  // a 15-minute call plus room either side
const MIN_LEAD_MS = 16 * 60 * 60 * 1000;          // the owner may send the draft hours later
const BUSINESS_DAYS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const STATE_TZ = Object.freeze({
  ...Object.fromEntries(['CT', 'DE', 'DC', 'FL', 'GA', 'IN', 'KY', 'ME', 'MD', 'MA', 'MI', 'NH', 'NJ', 'NY', 'NC', 'OH',
    'PA', 'RI', 'SC', 'VT', 'VA', 'WV'].map(code => [code, 'America/New_York'])),
  ...Object.fromEntries(['AL', 'AR', 'IL', 'IA', 'KS', 'LA', 'MN', 'MS', 'MO', 'NE', 'ND', 'OK', 'SD', 'TN', 'TX', 'WI']
    .map(code => [code, 'America/Chicago'])),
  ...Object.fromEntries(['CO', 'ID', 'MT', 'NM', 'UT', 'WY'].map(code => [code, 'America/Denver'])),
  AZ: 'America/Phoenix',
  ...Object.fromEntries(['CA', 'NV', 'OR', 'WA'].map(code => [code, 'America/Los_Angeles'])),
  AK: 'America/Anchorage', HI: 'Pacific/Honolulu',
});
const TZ_LABEL = Object.freeze({ 'America/New_York': 'ET', 'America/Chicago': 'CT', 'America/Denver': 'MT',
  'America/Phoenix': 'Arizona time', 'America/Los_Angeles': 'PT', 'America/Anchorage': 'Alaska time',
  'Pacific/Honolulu': 'Hawaii time' });
const DEFAULT_TZ = 'America/New_York';

function slotHours(env = process.env) {
  const raw = String(env.SCALELAB_MEETING_SLOT_HOURS_PT || '').trim();
  if (!raw) return [...DEFAULT_HOURS];
  const hours = raw.split(',').map(item => Number(item.trim()));
  // Bad config falls back to the default rather than proposing odd hours.
  if (!hours.length || hours.some(h => !Number.isInteger(h) || h < 7 || h > 16)) return [...DEFAULT_HOURS];
  return [...new Set(hours)].sort((a, b) => a - b);
}

function partsIn(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(new Date(ms));
  const get = type => parts.find(p => p.type === type).value;
  return { year: Number(get('year')), month: Number(get('month')), day: Number(get('day')),
    hour: Number(get('hour')), minute: Number(get('minute')), weekday: get('weekday') };
}

function offsetMs(ms, tz) {
  const p = partsIn(ms, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60000) * 60000;
}

/** A wall-clock time in a zone, as UTC ms (DST-safe). */
function zonedTime({ year, month, day, hour, minute = 0 }, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let at = guess - offsetMs(guess, tz);
  const second = guess - offsetMs(at, tz);
  if (second !== at) at = second;
  return at;
}

function prospectTimeZone(lead = {}) {
  const state = agencyStates(lead)[0];
  return { state: state || null, tz: STATE_TZ[state] || DEFAULT_TZ, known: Boolean(STATE_TZ[state]) };
}

/** Candidate slots, earliest first: business days, owner hours, holiday blackouts skipped. */
function candidateSlots({ now = new Date(), env = process.env } = {}) {
  const nowMs = new Date(now).getTime();
  const hours = slotHours(env);
  const out = [];
  let businessDays = 0;
  for (let i = 0; i < 21 && businessDays < BUSINESS_DAYS; i += 1) {
    const p = partsIn(nowMs + i * DAY_MS, OWNER_TZ);
    if (p.weekday === 'Sat' || p.weekday === 'Sun') continue;
    const dayKey = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
    if (sendCalendarDay(dayKey, env).blackout) continue;
    const slots = hours.map(hour => zonedTime({ year: p.year, month: p.month, day: p.day, hour }, OWNER_TZ))
      .filter(start => start - nowMs >= MIN_LEAD_MS)
      .map(start => ({ start, end: start + SLOT_MS, dayKey }));
    if (slots.length) { out.push(...slots); businessDays += 1; }
  }
  return out;
}

/** Busy intervals from Calendar events (cancelled and "free" events ignored). */
function busyIntervals(events = []) {
  const busy = [];
  for (const event of events) {
    if (!event || event.status === 'cancelled' || event.transparency === 'transparent') continue;
    const start = Date.parse(event.start?.dateTime || '') || (event.start?.date
      ? zonedTime({ ...dateParts(event.start.date), hour: 0 }, OWNER_TZ) : NaN);
    const end = Date.parse(event.end?.dateTime || '') || (event.end?.date
      ? zonedTime({ ...dateParts(event.end.date), hour: 0 }, OWNER_TZ) : NaN);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) busy.push({ start, end });
  }
  return busy;
}

function dateParts(date) {
  const [year, month, day] = String(date).split('-').map(Number);
  return { year, month, day };
}

/** The first free slot, then the first free slot on a later day (or the same day if none). */
function pickTwoSlots(candidates, busy = []) {
  const free = candidates.filter(slot => !busy.some(b => slot.start < b.end && b.start < slot.end));
  if (free.length < 2) return null;
  const first = free[0];
  const second = free.find(slot => slot.dayKey !== first.dayKey) || free[1];
  return [first, second];
}

function formatSlot(ms, tz) {
  const text = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(ms));
  // "Tuesday, Dec 1, 1:00 PM" -> "Tuesday, Dec 1 at 1:00 pm ET"
  const tidy = text.replace(/,\s*(\d{1,2}:\d{2})/, ' at $1').replace(/\s?([AP])M$/i, (_, ap) => ` ${ap.toLowerCase()}m`);
  return `${tidy} ${TZ_LABEL[tz] || tz}`;
}

function timesSentence({ slots, tz, link }) {
  const [a, b] = slots.map(slot => formatSlot(slot.start, tz));
  return `Would ${a} or ${b} work for a quick 15-minute call? If neither suits, you can pick any time that does here: ${link}`;
}

function linkOnlySentence(link) {
  return `You can pick a time that suits you for a quick 15-minute call here: ${link}`;
}

/**
 * proposeTimes({ now, lead }) -> { sentence, slots, tz, source, reason }.
 * listEvents({ calendarId, timeMin, timeMax }) returns Calendar events.
 */
function createMeetingTimes({ listEvents, calendarId = '', link, env = process.env, log = () => {} }) {
  if (!link) throw new Error('meeting times need the booking link');
  return async function proposeTimes({ now = new Date(), lead = {} } = {}) {
    const { tz } = prospectTimeZone(lead);
    const linkOnly = reason => {
      log(`meeting times unavailable (${reason}); booking link only`);
      return { sentence: linkOnlySentence(link), slots: [], tz, source: 'link_only', reason };
    };
    if (!calendarId || typeof listEvents !== 'function') return linkOnly('calendar_unconfigured');
    const candidates = candidateSlots({ now, env });
    if (candidates.length < 2) return linkOnly('no_candidate_slots');
    let events;
    try {
      events = await listEvents({ calendarId, timeMin: new Date(candidates[0].start - DAY_MS).toISOString(),
        timeMax: new Date(candidates[candidates.length - 1].end + DAY_MS).toISOString() });
    } catch (error) {
      return linkOnly(`calendar_unavailable: ${String(error.message || error).slice(0, 80)}`);
    }
    const slots = pickTwoSlots(candidates, busyIntervals(events));
    if (!slots) return linkOnly('no_free_slots');
    return { sentence: timesSentence({ slots, tz, link }), slots, tz, source: 'calendar', reason: '' };
  };
}

/** events.list over a window, every page (read-only). */
function calendarEventLister(calendar) {
  return async ({ calendarId, timeMin, timeMax }) => {
    const items = [];
    let pageToken;
    let pages = 0;
    do {
      const response = await calendar.events.list({ calendarId, timeMin, timeMax, singleEvents: true, showDeleted: false,
        maxResults: 250, ...(pageToken ? { pageToken } : {}) });
      items.push(...(response.data.items || []));
      pageToken = response.data.nextPageToken;
      pages += 1;
    } while (pageToken && pages < 10);
    return items;
  };
}

module.exports = { OWNER_TZ, DEFAULT_HOURS, STATE_TZ, TZ_LABEL, slotHours, zonedTime, prospectTimeZone, candidateSlots,
  busyIntervals, pickTwoSlots, formatSlot, timesSentence, linkOnlySentence, createMeetingTimes, calendarEventLister };
