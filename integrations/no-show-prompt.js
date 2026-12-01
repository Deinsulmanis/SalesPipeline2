'use strict';
// No-show prompt (booking flow, 2026-11-30). Whether a prospect showed up is a
// person's call: the system still never marks completed, cancelled or no-show
// from elapsed time (pipeline-state.js). What it does now is ask. Fifteen
// minutes after a booked call starts, the owner gets one SMS: if they did not
// show, mark No show on the Pipeline card, which offers the same-day rebook
// email (no_show_recovery_v1).
//
// READ-ONLY Calendar (events on the pinned appointment schedule). The SMS has
// no prospect name, email or company: only the start time and a dashboard link.
const { OWNER_TIMEZONE } = require('./business-clock');
const PROMPT_AFTER_MS = 15 * 60 * 1000;
const PROMPT_UNTIL_MS = 75 * 60 * 1000;   // a later check does not prompt for an old call
const OWNER_TZ = OWNER_TIMEZONE;

function startOf(event) {
  return Date.parse(event?.start?.dateTime || '');
}

/** Bookings whose start is 15 to 75 minutes ago and not yet prompted. */
function dueNoShowPrompts(events = [], { now = new Date(), prompted = new Set() } = {}) {
  const nowMs = new Date(now).getTime();
  return events.filter(event => {
    if (!event || event.status === 'cancelled' || !event.id) return false;
    const start = startOf(event);
    if (!Number.isFinite(start)) return false;   // all-day items are not calls
    const age = nowMs - start;
    return age >= PROMPT_AFTER_MS && age < PROMPT_UNTIL_MS && !prompted.has(promptKey(event));
  });
}

// A rescheduled booking (same id, new time) is prompted again for its new time.
const promptKey = event => `${event.id}:${startOf(event)}`;

function noShowPromptText({ start, dashboardUrl }) {
  const time = new Intl.DateTimeFormat('en-US', { timeZone: OWNER_TZ, hour: 'numeric', minute: '2-digit', hour12: true })
    .format(new Date(start)).replace(/\s?([AP])M$/i, (_, ap) => ` ${ap.toLowerCase()}m`);
  const base = String(dashboardUrl || '').replace(/\/+$/, '');
  return `Booked call at ${time} Vancouver time: did they show? If not, mark No show on the Pipeline card to start the same-day rebook email. ${base}/#pipeline`;
}

/**
 * runNoShowPrompts() -> { checked, prompted }. listEvents({ timeMin, timeMax })
 * reads the pinned schedule's bookings; sendSms(text) -> { sent, reason }.
 * The prompted set lives in memory: a restart inside the window can repeat one SMS.
 */
function createNoShowPrompter({ listEvents, sendSms, dashboardUrl, log = () => {}, maxRemembered = 500 }) {
  const prompted = new Set();
  return async function runNoShowPrompts({ now = new Date() } = {}) {
    const nowMs = new Date(now).getTime();
    const events = await listEvents({ timeMin: new Date(nowMs - PROMPT_UNTIL_MS).toISOString(),
      timeMax: new Date(nowMs - PROMPT_AFTER_MS + 60000).toISOString() });
    const due = dueNoShowPrompts(events, { now, prompted });
    let sent = 0;
    for (const event of due) {
      prompted.add(promptKey(event));   // one attempt per booking, sent or not
      const result = await sendSms(noShowPromptText({ start: startOf(event), dashboardUrl })).catch(error => ({ sent: false, reason: error.message }));
      if (result?.sent) sent += 1;
      else log(`no-show prompt failed: ${result?.reason || 'unknown'}`);
    }
    while (prompted.size > maxRemembered) prompted.delete(prompted.values().next().value);
    return { checked: events.length, prompted: sent };
  };
}

module.exports = { PROMPT_AFTER_MS, PROMPT_UNTIL_MS, dueNoShowPrompts, noShowPromptText, createNoShowPrompter };
