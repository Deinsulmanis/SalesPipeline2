'use strict';
/**
 * linkedin-config.js: LinkedIn outreach caps and switches, from the environment.
 * PURE: no I/O. Days are Vancouver calendar days, as for email.
 *
 *   LINKEDIN_WEEKLY_CAP          leads pushed in any 7 days (default 100)
 *   LINKEDIN_DAILY_CAP           leads pushed per day (default 20)
 *   LINKEDIN_DAILY_CAP_WEEK1     the same for the first seven days (default 15)
 *   LINKEDIN_START_DATE          YYYY-MM-DD, the first day of week 1. Optional:
 *                                without it, week 1 starts on the first day a lead was pushed.
 *   SEND_BLACKOUT_DAYS           shared with email (send-calendar.js): no push on these days
 *   INMAIL_MONTHLY_CREDITS       InMail credits per calendar month (default 50)
 *   LINKEDIN_NOTES_ENABLED       "true" sends a connection note; anything else sends none
 *   LINKEDIN_AUTO_PUSH_ENABLED   "true" lets the weekday job push the day's quota by itself
 *   HEYREACH_CAMPAIGN_ID_SIDE_BY_SIDE / HEYREACH_CAMPAIGN_ID_RE_ENGAGE
 *                                the HeyReach campaign each arm is pushed to
 *   HEYREACH_LINKEDIN_ACCOUNT_ID optional: the HeyReach sender every lead is assigned to
 *
 * A cap that is set but is not a whole number fails closed: it reads as 0, so
 * nothing is pushed, and the error names the variable. Pushes happen on
 * weekdays only, never on a blackout day, and never above either cap.
 */

const { sendCalendarDay, vancouverDayKey } = require('./send-calendar');

const ARMS = Object.freeze(['side_by_side', 're_engage']);
const WEEK_DAYS = 7;
const DEFAULTS = Object.freeze({ weeklyCap: 100, dailyCap: 20, dailyCapWeek1: 15, inmailMonthlyCredits: 50 });

const isDayKey = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/** 'YYYY-MM-DD' plus or minus whole days (calendar arithmetic, no time zone involved). */
function addDays(dayKey, days) {
  return new Date(Date.parse(`${dayKey}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}
/** 1 = Monday ... 7 = Sunday. */
function weekdayOf(dayKey) {
  const day = new Date(`${dayKey}T00:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

function linkedinConfig(env = process.env) {
  const errors = [];
  const cap = (name, fallback) => {
    const raw = env[name];
    if (raw === undefined || String(raw).trim() === '') return fallback;
    if (!/^\d{1,5}$/.test(String(raw).trim())) { errors.push(`${name} is not a whole number`); return 0; }
    return Number(String(raw).trim());
  };
  const id = name => {
    const raw = String(env[name] || '').trim();
    if (!raw) return '';
    if (!/^\d{1,18}$/.test(raw)) { errors.push(`${name} is not a numeric id`); return ''; }
    return raw;
  };
  const startDate = String(env.LINKEDIN_START_DATE || '').trim();
  if (startDate && !isDayKey(startDate)) errors.push('LINKEDIN_START_DATE is not YYYY-MM-DD');
  const dailyCap = cap('LINKEDIN_DAILY_CAP', DEFAULTS.dailyCap);
  return {
    weeklyCap: cap('LINKEDIN_WEEKLY_CAP', DEFAULTS.weeklyCap),
    dailyCap,
    // Week 1 is never looser than the weeks after it.
    dailyCapWeek1: Math.min(cap('LINKEDIN_DAILY_CAP_WEEK1', DEFAULTS.dailyCapWeek1), dailyCap),
    startDate: isDayKey(startDate) ? startDate : '',
    inmailMonthlyCredits: cap('INMAIL_MONTHLY_CREDITS', DEFAULTS.inmailMonthlyCredits),
    notesEnabled: env.LINKEDIN_NOTES_ENABLED === 'true',
    autoPushEnabled: env.LINKEDIN_AUTO_PUSH_ENABLED === 'true',
    campaignIds: { side_by_side: id('HEYREACH_CAMPAIGN_ID_SIDE_BY_SIDE'), re_engage: id('HEYREACH_CAMPAIGN_ID_RE_ENGAGE') },
    linkedInAccountId: id('HEYREACH_LINKEDIN_ACCOUNT_ID'),
    errors,
  };
}

/** Why no lead may be pushed on this day, or ''. Weekdays only; the email blackout days apply. */
function pushDayBlock(dayKey, env = process.env) {
  if (weekdayOf(dayKey) > 5) return 'weekend';
  const blackout = sendCalendarDay(dayKey, env).blackout;
  return blackout ? `blackout day: ${blackout}` : '';
}

/** Business days (weekdays that are not blackout days) after `fromKey`, up to and including `toKey`. */
function businessDaysBetween(fromKey, toKey, env = process.env) {
  let count = 0;
  for (let day = addDays(fromKey, 1), guard = 0; day <= toKey && guard < 400; day = addDays(day, 1), guard += 1) {
    if (!pushDayBlock(day, env)) count += 1;
  }
  return count;
}

/**
 * How many leads may still be pushed today. ledger: linkedin_ledger rows
 * ({ day, requests_pushed }). The weekly cap is the trailing seven days
 * including today, which is how LinkedIn itself counts, so no seven-day stretch
 * can exceed it. A configuration error allows nothing.
 */
function pushQuota({ config, todayKey, ledger = [], env = process.env }) {
  const pushedOn = new Map(ledger.map(row => [String(row.day).slice(0, 10), Number(row.requests_pushed) || 0]));
  const firstPush = [...pushedOn.entries()].filter(([, count]) => count > 0).map(([day]) => day).sort()[0] || '';
  const start = config.startDate || firstPush || todayKey;
  const week1 = todayKey < addDays(start, WEEK_DAYS);
  const dailyCap = week1 ? config.dailyCapWeek1 : config.dailyCap;
  const pushedToday = pushedOn.get(todayKey) || 0;
  let pushedLast7 = 0;
  for (let i = 0; i < WEEK_DAYS; i += 1) pushedLast7 += pushedOn.get(addDays(todayKey, -i)) || 0;
  const block = config.errors.length ? `configuration: ${config.errors.join('; ')}` : pushDayBlock(todayKey, env);
  const remainingToday = Math.max(0, dailyCap - pushedToday);
  const remainingWeek = Math.max(0, config.weeklyCap - pushedLast7);
  return { todayKey, week1, startDate: start, dailyCap, weeklyCap: config.weeklyCap, pushedToday, pushedLast7,
    remainingToday, remainingWeek, block, allowed: block ? 0 : Math.min(remainingToday, remainingWeek) };
}

/** InMail credits left this calendar month: the monthly allowance, minus used, plus refunded. */
function inmailCredits({ config, todayKey, ledger = [] }) {
  const month = todayKey.slice(0, 7);
  let used = 0;
  let refunded = 0;
  for (const row of ledger) {
    if (String(row.day).slice(0, 7) !== month) continue;
    used += Number(row.inmail_credits_used) || 0;
    refunded += Number(row.inmail_credits_refunded) || 0;
  }
  return { month, monthly: config.inmailMonthlyCredits, used, refunded, remaining: Math.max(0, config.inmailMonthlyCredits - used + refunded) };
}

module.exports = { ARMS, WEEK_DAYS, DEFAULTS, linkedinConfig, pushDayBlock, businessDaysBetween, pushQuota, inmailCredits,
  addDays, weekdayOf, isDayKey, dayKeyOf: vancouverDayKey };
