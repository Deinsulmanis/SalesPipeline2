'use strict';
/**
 * inbox-rotation.js — inbox lifetime meter and "buy new inboxes" planner. PURE.
 * ─────────────────────────────────────────────────────────────────────────────
 * Owner rule (2026-12-04): every cold-sending inbox is rotated out after 60
 * days. The clock starts at the inbox's first provider-confirmed cold send
 * (warm-up days do not count), so 60 days after that send is 100%.
 *
 * ALERT ONLY. Nothing here pauses, activates or reroutes an inbox, and no send
 * gate reads it. An inbox past 100% keeps sending until the owner retires it.
 *
 * The planner answers one question: by when must new inboxes be bought so that
 * they finish warming before the live capacity falls below the daily target?
 * It projects capacity day by day:
 *   - a rotating inbox counts until its 60-day date (an overdue one counts for
 *     nothing: it should already be gone);
 *   - an exempt inbox (the owner left primary out of the rule) always counts;
 *   - warming and ready inboxes are the replacement pool. Each is assumed to be
 *     activated on the first day capacity is short and it is warm, and then to
 *     last 60 days from that day. Unused, a ready inbox's clock never starts.
 * A gap that ends before a newly bought inbox could be live (warm-up + setup
 * days) cannot be fixed by buying, so it is reported as a short-term gap, not
 * as a buy alert.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEZONE = 'America/Los_Angeles';
const HORIZON_DAYS = 365;
const THRESHOLDS = Object.freeze([50, 75, 90, 100]);
const DEFAULT_EXEMPT = Object.freeze(['primary']);

// Warm-up start dates of the inboxes still warming (connected dates from the
// registry comments). A date here only estimates when an inbox is warm; the
// owner still marks it ready and activates it. INBOX_ROTATION_DATES_JSON may
// add or override { "<inboxId>": { "warmupStartedAt", "rotationStartedAt" } }.
const KNOWN_DATES = Object.freeze({
  ...Object.fromEntries(['scalelabaigroup_deins', 'scalelabaigroup_deniels', 'scalelabaigroup_ulmanis']
    .map(id => [id, Object.freeze({ warmupStartedAt: '2026-11-25' })])),
  ...Object.fromEntries(['meetscaleawaylabai', 'scalelabaidigital', 'scalelabaipartners']
    .flatMap(domain => ['deins', 'deniels', 'ulmanis'].map(name => [`${domain}_${name}`, Object.freeze({ warmupStartedAt: '2026-11-30' })]))),
});

// Cold sends that start an inbox's clock. A placement test is not a cold send.
const CLOCK_EVENTS = Object.freeze(['initial_email_sent', 'follow_up_sent', 'sequence_step_sent', 'booking_link_sent']);

function int(value, fallback, min = 0) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min ? parsed : fallback;
}

function rotationConfig(env = process.env, { targetDaily = 170 } = {}) {
  const exemptRaw = env.INBOX_ROTATION_EXEMPT;
  const exempt = exemptRaw === undefined ? [...DEFAULT_EXEMPT]
    : String(exemptRaw).split(',').map(value => value.trim()).filter(Boolean);
  let dates = {};
  try { dates = env.INBOX_ROTATION_DATES_JSON ? JSON.parse(env.INBOX_ROTATION_DATES_JSON) : {}; } catch (_) { dates = {}; }
  const lifetimeDays = int(env.INBOX_LIFETIME_DAYS, 60, 1);
  const warmupDays = int(env.INBOX_WARMUP_DAYS, 14);
  const setupDays = int(env.INBOX_SETUP_DAYS, 7);
  return Object.freeze({
    lifetimeDays, warmupDays, setupDays, leadDays: warmupDays + setupDays,
    targetDaily: int(env.INBOX_ROTATION_TARGET_DAILY, targetDaily),
    newInboxDailyLimit: int(env.INBOX_NEW_DAILY_LIMIT, 25, 1),
    exempt: Object.freeze(exempt),
    dates: Object.freeze({ ...KNOWN_DATES, ...(dates && typeof dates === 'object' && !Array.isArray(dates) ? dates : {}) }),
    smsEnabled: env.INBOX_ROTATION_SMS !== 'false',
  });
}

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (_) { return {}; }
}

/** inboxId → earliest cold send (ms). Rows without a sender id predate multi-inbox sending: primary. */
function firstColdSends(activities = []) {
  const first = new Map();
  for (const row of activities || []) {
    if (!CLOCK_EVENTS.includes(String(row?.eventType || ''))) continue;
    const at = Date.parse(row.occurredAt || '');
    if (!Number.isFinite(at)) continue;
    const id = String(parseMetadata(row.metadata).senderInboxId || 'primary').trim() || 'primary';
    if (!first.has(id) || at < first.get(id)) first.set(id, at);
  }
  return first;
}

function dayKey(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: TIMEZONE });
}

// A YYYY-MM-DD date is read as that day in Pacific time (noon avoids DST edges).
function parseDate(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const at = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T12:00:00-08:00` : text);
  return Number.isFinite(at) ? at : null;
}

// "2027-04-28" -> "Apr 28" (same year as today) or "Apr 28, 2027".
function friendly(key, todayKey = '') {
  const [y, m, d] = String(key || '').split('-').map(Number);
  if (!y || !m || !d) return String(key || '');
  const label = `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${d}`;
  return String(todayKey).slice(0, 4) === String(y) ? label : `${label}, ${y}`;
}

function levelFor(percent) {
  if (percent >= 100) return 'overdue';
  if (percent >= 90) return 'due';
  if (percent >= 75) return 'soon';
  if (percent >= 50) return 'watch';
  return 'ok';
}

/**
 * inboxes: the owner's listed ScaleLab senders ({ id, email, status, dailyLimit,
 * sendEligible }). The caller leaves out archived, held and other clients' inboxes.
 */
function planRotation({ inboxes = [], activities = [], firstSends = null, now = Date.now(), config = rotationConfig() } = {}) {
  const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
  const firsts = firstSends || firstColdSends(activities);
  const L = config.lifetimeDays;
  const rows = [];
  const committed = [];   // { cap, untilDay } counted while day < untilDay
  const pool = [];        // { id, cap, readyDay }
  for (const inbox of inboxes) {
    const id = String(inbox.id || '').trim();
    const status = String(inbox.status || '').toLowerCase();
    const cap = Math.max(0, Number(inbox.dailyLimit) || 0);
    const dates = config.dates[id] || {};
    const override = parseDate(dates.rotationStartedAt);
    const startedAt = override ?? (firsts.has(id) ? firsts.get(id) : null);
    const exempt = config.exempt.includes(id);
    const sending = status === 'active' && inbox.sendEligible !== false;
    const base = { id, email: inbox.email, status, dailyLimit: cap, exempt };
    if (startedAt !== null && (sending || status === 'paused')) {
      const daysUsed = Math.max(0, Math.floor((nowMs - startedAt) / DAY_MS));
      const daysLeft = L - daysUsed;
      const percent = Math.round((daysUsed / L) * 100);
      const row = { ...base, kind: exempt ? 'exempt' : status === 'paused' ? 'paused' : 'rotating',
        startedOn: dayKey(startedAt), daysUsed, daysLeft, percent,
        retireOn: dayKey(startedAt + L * DAY_MS), level: exempt ? 'exempt' : levelFor(percent) };
      rows.push(row);
      if (sending && exempt) committed.push({ cap, untilDay: Infinity });
      else if (sending && daysLeft > 0) committed.push({ cap, untilDay: daysLeft });
      continue;
    }
    if (sending) {               // active, clock not started yet: usable from today
      rows.push({ ...base, kind: exempt ? 'exempt' : 'not_started', daysUsed: 0, daysLeft: L, percent: 0, level: exempt ? 'exempt' : 'ok' });
      if (exempt) committed.push({ cap, untilDay: Infinity });
      else pool.push({ id, cap, readyDay: 0 });
      continue;
    }
    if (status === 'ready' || status === 'warming') {
      const warmStart = parseDate(dates.warmupStartedAt);
      const readyDay = status === 'ready' ? 0
        : warmStart === null ? config.warmupDays
        : Math.max(0, config.warmupDays - Math.floor((nowMs - warmStart) / DAY_MS));
      rows.push({ ...base, kind: status, readyOn: dayKey(nowMs + readyDay * DAY_MS), readyDay,
        warmupStartedOn: warmStart === null ? null : dayKey(warmStart), warmupEstimated: status === 'warming' && warmStart === null,
        level: 'pending' });
      if (!exempt) pool.push({ id, cap, readyDay });
      continue;
    }
    rows.push({ ...base, kind: 'inactive', level: 'inactive' });
  }

  // Day-by-day projection with greedy activation of warm replacements.
  pool.sort((a, b) => a.readyDay - b.readyDay || b.cap - a.cap || a.id.localeCompare(b.id));
  const target = config.targetDaily;
  const active = committed.map(item => ({ ...item }));
  const timeline = [];
  const activations = [];
  let next = 0;
  for (let d = 0; d <= HORIZON_DAYS; d++) {
    let cap = active.reduce((sum, item) => sum + (d < item.untilDay ? item.cap : 0), 0);
    while (cap < target && next < pool.length && pool[next].readyDay <= d) {
      const item = pool[next++];
      active.push({ cap: item.cap, untilDay: d + L });
      activations.push({ id: item.id, day: d, on: dayKey(nowMs + d * DAY_MS) });
      cap += item.cap;
    }
    timeline.push(cap);
  }

  // Gap segments: contiguous days below target.
  const segments = [];
  for (let d = 0; d < timeline.length; d++) {
    if (timeline[d] >= target) continue;
    const start = d;
    while (d + 1 < timeline.length && timeline[d + 1] < target) d++;
    segments.push({ start, end: d });
  }
  const shortfallOver = (start, end) => {
    let worst = 0;
    for (let d = start; d <= Math.min(end, start + L - 1); d++) worst = Math.max(worst, target - timeline[d]);
    return worst;
  };
  const lead = config.leadDays;
  const early = segments.find(s => s.start < lead && s.end < lead) || null;
  const buySeg = segments.find(s => s.end >= lead) || null;
  let buy = null;
  if (buySeg) {
    const daysUntil = buySeg.start - lead;
    const shortfall = shortfallOver(buySeg.start, buySeg.end);
    buy = {
      buyBy: dayKey(nowMs + daysUntil * DAY_MS), daysUntil,
      gapStarts: dayKey(nowMs + buySeg.start * DAY_MS), gapStartDay: buySeg.start,
      capacityAtGap: timeline[buySeg.start], shortfall,
      inboxes: Math.ceil(shortfall / config.newInboxDailyLimit),
      readyIfBoughtToday: dayKey(nowMs + lead * DAY_MS),
      status: daysUntil < 0 ? 'late' : daysUntil === 0 ? 'due' : daysUntil <= 7 ? 'heads_up' : 'ok',
    };
  }
  const shortTermGap = early ? {
    from: dayKey(nowMs + early.start * DAY_MS), until: dayKey(nowMs + (early.end + 1) * DAY_MS),
    shortfall: shortfallOver(early.start, early.end),
  } : null;

  const rotating = rows.filter(row => row.kind === 'rotating');
  const overdue = rotating.filter(row => row.percent >= 100);
  const attention = (buy && ['late', 'due'].includes(buy.status)) || overdue.length ? 'action'
    : (buy && buy.status === 'heads_up') || rotating.some(row => row.percent >= 90) || shortTermGap ? 'watch' : 'none';

  return {
    today: dayKey(nowMs),
    config: { lifetimeDays: L, warmupDays: config.warmupDays, setupDays: config.setupDays, leadDays: lead,
      targetDaily: target, newInboxDailyLimit: config.newInboxDailyLimit, exempt: [...config.exempt] },
    inboxes: rows,
    capacity: { today: timeline[0], target, horizonDays: HORIZON_DAYS },
    activations, shortTermGap, buy, attention,
    summary: summaryLines({ rows, buy, shortTermGap, config, today: dayKey(nowMs) }),
  };
}

function summaryLines({ rows, buy, shortTermGap, config, today }) {
  const f = key => friendly(key, today);
  const lines = [];
  for (const row of rows.filter(item => item.kind === 'rotating' && item.percent >= 100)) {
    lines.push(`${row.email} is past its ${config.lifetimeDays}-day life (${row.percent}%) and still sending. Rotate it out.`);
  }
  if (buy && buy.status !== 'ok') {
    const when = buy.status === 'late' ? `now (you are ${-buy.daysUntil} day${buy.daysUntil === -1 ? '' : 's'} late)`
      : buy.status === 'due' ? 'today' : `by ${f(buy.buyBy)}`;
    lines.push(`Buy ${buy.inboxes} new inbox${buy.inboxes === 1 ? '' : 'es'} ${when}: capacity falls to ${buy.capacityAtGap}/day on ${f(buy.gapStarts)} (target ${config.targetDaily}/day).`);
  }
  if (shortTermGap) {
    lines.push(`Counting only inboxes inside their ${config.lifetimeDays} days, capacity is ${shortTermGap.shortfall}/day below target until ${f(shortTermGap.until)}, when the first warm-up inboxes can be activated.`);
  }
  return lines;
}

/**
 * The notices due today (one combined owner SMS). Each fires on the day its
 * condition starts, so a daily run sends it once without stored state:
 *   - a rotating inbox crossing 50 / 75 / 90 / 100%;
 *   - an overdue rotating inbox, weekly on Mondays;
 *   - the buy date 7 days ahead, on the day, and daily once it has passed;
 *   - a warming inbox reaching the end of its 14-day warm-up.
 */
function rotationNotices(plan, { now = Date.now() } = {}) {
  const notices = [];
  const f = key => friendly(key, plan.today);
  const L = plan.config.lifetimeDays;
  const weekday = new Date(now).toLocaleDateString('en-US', { timeZone: TIMEZONE, weekday: 'short' });
  for (const row of plan.inboxes) {
    if (row.kind === 'rotating') {
      const crossed = THRESHOLDS.find(t => row.daysUsed === Math.ceil((t * L) / 100));
      if (crossed === 100) notices.push(`${row.email} reached ${L} days today: rotate it out.`);
      else if (crossed) notices.push(`${row.email} is at ${crossed}% (${row.daysLeft} days left, rotate by ${f(row.retireOn)}).`);
      else if (row.daysUsed > L && weekday === 'Mon') notices.push(`${row.email} is at ${row.percent}%, past its ${L}-day life.`);
    }
    if (row.kind === 'warming' && row.readyDay === 0 && row.warmupStartedOn && !row.warmupEstimated) {
      const warmedDays = Math.floor((now - parseDate(row.warmupStartedOn)) / DAY_MS);
      if (warmedDays === plan.config.warmupDays) notices.push(`${row.email} has warmed ${plan.config.warmupDays} days: mark it ready when you want it.`);
    }
  }
  const buy = plan.buy;
  if (buy) {
    const n = `${buy.inboxes} inbox${buy.inboxes === 1 ? '' : 'es'}`;
    if (buy.daysUntil === 7) notices.push(`In 7 days (${f(buy.buyBy)}) start buying ${n}: capacity falls to ${buy.capacityAtGap}/day on ${f(buy.gapStarts)}.`);
    else if (buy.daysUntil === 0) notices.push(`Start buying ${n} today: capacity falls to ${buy.capacityAtGap}/day on ${f(buy.gapStarts)}.`);
    else if (buy.daysUntil < 0) notices.push(`Buy ${n} now: capacity falls to ${buy.capacityAtGap}/day on ${f(buy.gapStarts)}; inboxes bought today are ready about ${f(buy.readyIfBoughtToday)}.`);
  }
  return notices;
}

function noticeSms(notices, dashboardUrl = '') {
  if (!notices.length) return '';
  const link = dashboardUrl ? `\n${String(dashboardUrl).replace(/\/+$/, '')}/#settings` : '';
  const body = `ScaleLab inbox rotation:\n${notices.map(line => `- ${line}`).join('\n')}`;
  return `${body.slice(0, 600 - link.length)}${link}`;
}

module.exports = {
  DAY_MS, THRESHOLDS, CLOCK_EVENTS, KNOWN_DATES, HORIZON_DAYS,
  rotationConfig, firstColdSends, planRotation, rotationNotices, noticeSms, friendly,
};
