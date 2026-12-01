'use strict';

// Test-only clock helpers. Every UTC offset comes from the runtime's own
// timezone data, so a test built on them holds whichever tz release the Node
// binary carries. America/Vancouver is the case that needs it: tz 2026b made
// British Columbia UTC-7 all year, while older data still has it at UTC-8 in
// winter.
//
// The offset is read through Intl's `longOffset` zone name, not through the
// date-field arithmetic the application uses (sequence-timing.js wallAsUtc),
// so a test does not check that code against a copy of itself.

const formatters = new Map();
function formatter(timeZone, kind) {
  const key = `${kind}:${timeZone}`;
  if (!formatters.has(key)) {
    formatters.set(key, new Intl.DateTimeFormat('en-CA', kind === 'offset'
      ? { timeZone, timeZoneName: 'longOffset' }
      : { timeZone, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit' }));
  }
  return formatters.get(key);
}

/** Minutes the zone is ahead of UTC at instant `ms` (America/Vancouver in July: -420). */
function utcOffsetMinutes(timeZone, ms) {
  const name = formatter(timeZone, 'offset').formatToParts(new Date(ms)).find(part => part.type === 'timeZoneName').value;
  const match = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(name);
  if (!match) throw new Error(`unreadable UTC offset "${name}" for ${timeZone}`);
  if (!match[1]) return 0;
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

/** The zone's wall clock at instant `ms`, e.g. "2026-10-05 Mon 07:00". No zone label: labels change between releases. */
function wallClockText(timeZone, ms) {
  const p = Object.fromEntries(formatter(timeZone, 'wall').formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day} ${p.weekday} ${p.hour}:${p.minute}`;
}

/**
 * The instant (epoch ms) at which the zone's wall clock reads `wall`
 * ("YYYY-MM-DDTHH:MM"), or null when that reading never happens (the hour a
 * clock change skips). For a reading that happens twice, one of the two.
 */
function wallClockInstant(timeZone, wall) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(wall));
  if (!match) throw new Error(`wall clock must be YYYY-MM-DDTHH:MM, got "${wall}"`);
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  let instant = asUtc - utcOffsetMinutes(timeZone, asUtc) * 60000;
  instant = asUtc - utcOffsetMinutes(timeZone, instant) * 60000;
  const reads = wallClockText(timeZone, instant);
  return `${reads.slice(0, 10)}T${reads.slice(-5)}` === wall ? instant : null;
}

module.exports = { utcOffsetMinutes, wallClockText, wallClockInstant };
