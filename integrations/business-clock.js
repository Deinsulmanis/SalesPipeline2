'use strict';

/**
 * The business clock (owner decision 2026-12-01, docs/business-clock-decision.md).
 *
 * Send windows, the cadence, the holiday send calendar, daily caps and every
 * reporting day follow US Pacific time. The zone is America/Los_Angeles, not
 * America/Vancouver. British Columbia has been on UTC-7 all year since
 * 2026-03-09 (tz release 2026b), so on current timezone data Vancouver is an
 * hour ahead of US Pacific from early November to mid March. On data older
 * than that release the two zones are identical, which is how production ran
 * on US Pacific while the code still said Vancouver. Naming the US zone keeps
 * that schedule whichever timezone data the runtime carries.
 *
 * Older names in the code (addVancouverDays, vancouverDayKey, vanDay) mean
 * this clock.
 *
 * OWNER_TIMEZONE is the clock for the times that are about the owner's day,
 * not the prospect's: the quiet hours for reply alerts, the meeting times
 * offered in reply drafts, the time quoted in the no-show text and the hour of
 * the daily digest. The owner chose US Pacific for these too (2026-12-01), so
 * it is the business clock. It stays a separate name so that choice can change
 * in one line.
 *
 * Pure, no requires: every module may read this.
 */
const BUSINESS_TIMEZONE = 'America/Los_Angeles';
const OWNER_TIMEZONE = BUSINESS_TIMEZONE;

function offsetLabel(timeZone, now) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
      .formatToParts(now).find(part => part.type === 'timeZoneName').value;
  } catch (_) {
    return 'unknown';
  }
}

/**
 * One line for the boot log: the Node, ICU and timezone-data versions this
 * process runs on, and what the clocks read under that data. America/Vancouver
 * is printed for comparison only; nothing schedules on it. Never throws.
 */
function runtimeClockLine(now = new Date()) {
  const versions = process.versions || {};
  return `[runtime] node=${process.version} icu=${versions.icu || 'unknown'} tz=${versions.tz || 'unknown'}`
    + ` business_clock=${BUSINESS_TIMEZONE} (${offsetLabel(BUSINESS_TIMEZONE, now)})`
    + ` owner_clock=${OWNER_TIMEZONE} (${offsetLabel(OWNER_TIMEZONE, now)})`
    + ` America/Vancouver=${offsetLabel('America/Vancouver', now)}`;
}

module.exports = { BUSINESS_TIMEZONE, OWNER_TIMEZONE, runtimeClockLine };
