'use strict';

/**
 * Quiet period before each scheduled send run (2026-12-01).
 *
 * The scheduler skips a send window when another agent pass is still running
 * at :00 or :30 ("send_tick_skipped", prior_run_active) and never replays it.
 * The fast-reply probe starts check-only passes on new inbound mail every two
 * minutes, and a pass takes up to about three minutes, so a pass started just
 * before a window cost that whole window (20 sends) on 2026-11-27 (three
 * windows) and 2026-12-01 (8:00).
 *
 * upcomingSendTick(now) names the send run that starts within the next
 * `withinMinutes` (default 5) on the business clock, or null. The probe holds
 * its check-only pass while one is coming; the send run checks replies itself,
 * and the probe picks the same messages up again afterwards. Pure.
 */

const { SEND_WINDOWS } = require('./sequence-timing');
const { BUSINESS_TIMEZONE } = require('./business-clock');

const PRE_TICK_QUIET_MINUTES = 5;
const WEEKDAY = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 });
const wallClock = new Intl.DateTimeFormat('en-US', {
  timeZone: BUSINESS_TIMEZONE, weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function upcomingSendTick(now = new Date(), { withinMinutes = PRE_TICK_QUIET_MINUTES, windows = SEND_WINDOWS } = {}) {
  const date = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = Object.fromEntries(wallClock.formatToParts(date)
    .filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  if (!windows.weekdays.includes(WEEKDAY[parts.weekday])) return null;
  const nowSeconds = Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second);
  for (let hour = windows.firstHour; hour <= windows.lastHour; hour += 1) {
    for (const minute of windows.minutes) {
      const secondsAhead = hour * 3600 + minute * 60 - nowSeconds;
      if (secondsAhead > 0 && secondsAhead <= withinMinutes * 60) {
        return { hour, minute, secondsAhead, label: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
      }
    }
  }
  return null;
}

module.exports = { upcomingSendTick, PRE_TICK_QUIET_MINUTES };
