'use strict';

/**
 * Send Monitor: what has been sent, what is queued, how many and when.
 *
 * READ-ONLY. Every function here is pure: it takes rows that were already read
 * (crm_events send/bounce/reply rows, the dashboard's lead snapshot and the
 * configured senders) and returns numbers. Nothing here can send, queue,
 * reassign, change a cap or a window, or write anywhere. The send path keeps
 * its own rules; this module only reads the same configuration through the
 * same helpers (sequence-timing, send-calendar, gmail-sender-capacity,
 * campaign-4-share) so its estimate follows them.
 *
 * Counting rules (each number is reproducible with one SQL count):
 *  - A send is one crm_events row of a cold send type, deduplicated by
 *    provider_message_id (metadata gmailMessageId / providerMessageId, then the
 *    event id). It counts under the campaign_version and sequence_step on its
 *    own send event, on the business-clock day it occurred.
 *  - A bounce is one email_bounced / email_delivery_failed row, counted once
 *    per bounced send (metadata originalGmailMessageId, then the notice's own
 *    message id), on the day the notice arrived, and not counted when a valid
 *    email_bounce_retracted row retracts it. It counts under the campaign and
 *    inbox of the send it bounced.
 *  - A human reply is one inbound reply message (deduplicated by
 *    gmailMessageId) of a reply type other than out-of-office. A person's
 *    reply_classification_override on that message wins: automated_reply means
 *    not human; positive means positive; any other state means not positive.
 *  - Jole is excluded everywhere: a row whose campaign_version or
 *    sender_inbox_id starts with "jole", or whose metadata clientId is jole.
 *
 * Days and times use the business clock (business-clock.js: US Pacific).
 */

const { BUSINESS_TIMEZONE, OWNER_TIMEZONE } = require('./business-clock');
const { calendarDay } = require('./day-key');
const {
  SEND_WINDOWS, nextSendWindowAt, nextFollowUp, addVancouverDays, vancouverDayStart, vancouverWeekday,
  SEQUENCE_TIMING,
} = require('./sequence-timing');
const { sendCalendarDay } = require('./send-calendar');
const { capacityFromEnv, MAX_INBOX_PER_RUN_LIMIT, DEFAULT_INBOX_PER_RUN_LIMIT } = require('./gmail-sender-capacity');
const { campaignSplitFromEnv, planDailySplit } = require('./campaign-4-share');
const { NON_COLD_STAGES } = require('./automation-ownership');
const { CAMPAIGN_VERSIONS } = require('./campaign-versions');
const { retractedBounceEventIds } = require('./delivery-status');
// Pure (no requires, no I/O): the one archive / retired-offer / completed-campaign
// question every send path asks.
const { outreachBlockForLead } = require('./lead-archive');
const { isInsuranceMarked, insuranceC1Live } = require('./insurance-campaign');
const { isCommercialRoofingMarked, commercialRoofingLive } = require('./commercial-roofing-campaign');
const { isSecurityFirmsMarked, securityFirmsLive } = require('./security-firms-campaign');

// A queued lead of a campaign that is paused with only its queue open
// (queueing only, sending paused): its send block refuses it on every run, so
// it is no expected send. Read from the campaign marker and live flag, because
// the dashboard snapshot omits the sealed profile.
function sendingPausedCampaign(lead) {
  return (isInsuranceMarked(lead) && !insuranceC1Live())
    || (isCommercialRoofingMarked(lead) && !commercialRoofingLive())
    || (isSecurityFirmsMarked(lead) && !securityFirmsLive());
}

const DAY_MS = 24 * 60 * 60 * 1000;
const COLD_SEND_TYPES = Object.freeze(['initial_email_sent', 'follow_up_sent', 'sequence_step_sent']);
// Sends the daily cap also counts (gmail-sender-routing SUCCESSFUL_SEND_EVENTS).
const OTHER_CAP_SEND_TYPES = Object.freeze(['booking_link_sent', 'placement_test_sent']);
// Recipient-side failures only. sender_auth_delivery_failure is our own
// authentication failing, not the recipient's address, so it is not a bounce.
const BOUNCE_TYPES = Object.freeze(['email_bounced', 'email_delivery_failed']);
const BOUNCE_RETRACTED_TYPE = 'email_bounce_retracted';
const HUMAN_REPLY_TYPES = Object.freeze([
  'positive_reply', 'meeting_requested', 'late_reply', 'question_reply', 'negative_reply',
  'unsubscribe_reply', 'wrong_person_reply', 'needs_human_reply',
]);
const POSITIVE_REPLY_TYPES = Object.freeze(['positive_reply', 'meeting_requested']);
const OOO_REPLY_TYPE = 'out_of_office_reply';
const OVERRIDE_TYPE = 'reply_classification_override';
/** Every crm_events type the monitor reads. Nothing else is requested. */
const MONITOR_EVENT_TYPES = Object.freeze([
  ...COLD_SEND_TYPES, ...OTHER_CAP_SEND_TYPES, ...BOUNCE_TYPES, BOUNCE_RETRACTED_TYPE,
  ...HUMAN_REPLY_TYPES, OOO_REPLY_TYPE, OVERRIDE_TYPE,
]);

const BOUNCE_WARNING_RATE = 0.03;
const HISTORY_DAYS = 14;
const FORECAST_DAYS = 7;
const UNATTRIBUTED = 'unattributed';
const CAMPAIGN_ALIASES = Object.freeze({
  industrial_staffing_campaign_3: 'Campaign 3',
  hold_company_test_campaign_4: 'Campaign 4',
});
const CAMPAIGN_4_VERSION = 'hold_company_test_campaign_4';
const INSURANCE_VERSION = 'insurance_campaign_1';

// ── small helpers ───────────────────────────────────────────────────────────

const text = value => (value === null || value === undefined ? '' : String(value).trim());
const lower = value => text(value).toLowerCase();

function parseMetadata(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(String(value || '{}')) || {}; } catch (_) { return {}; }
}

function dayKeyOf(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  return calendarDay(new Date(ms), BUSINESS_TIMEZONE);
}

function addDays(dayKey, days) {
  const start = vancouverDayStart(dayKey);
  return Number.isFinite(start) ? dayKeyOf(addVancouverDays(start, days) + 12 * 60 * 60 * 1000) : '';
}

function dayRange(fromKey, toKey) {
  const days = [];
  for (let day = fromKey, guard = 0; day && day <= toKey && guard < 400; day = addDays(day, 1), guard++) days.push(day);
  return days;
}

function campaignLabel(id) {
  if (CAMPAIGN_ALIASES[id]) return CAMPAIGN_ALIASES[id];
  const known = (Array.isArray(CAMPAIGN_VERSIONS) ? CAMPAIGN_VERSIONS : Object.values(CAMPAIGN_VERSIONS || {}))
    .find(entry => entry && entry.id === id);
  if (known && known.label) return known.label;
  return id === UNATTRIBUTED ? 'Unattributed' : id;
}

function rate(numerator, denominator) {
  return denominator > 0 ? Math.round((numerator / denominator) * 10000) / 10000 : null;
}

function bounceCell(sends, bounces) {
  const r = rate(bounces, sends);
  return { sends, bounces, rate: r, warning: r !== null && r >= BOUNCE_WARNING_RATE };
}

function bump(map, key, by = 1) { map[key] = (map[key] || 0) + by; return map; }

/** Jole is outside the monitor: its campaigns, its inboxes, its leads. */
function isJoleRow(row = {}) {
  const meta = parseMetadata(row.metadata);
  return lower(row.campaign_version).startsWith('jole')
    || lower(row.sender_inbox_id).startsWith('jole')
    || lower(meta.clientId) === 'jole'
    || lower(meta.senderInboxId).startsWith('jole');
}

function isJoleLead(lead = {}) {
  return lower(lead.clientId) === 'jole'
    || lower(lead.intendedCampaignVersion).startsWith('jole')
    || lower(lead.senderInboxId).startsWith('jole');
}

// ── event rows → canonical facts ────────────────────────────────────────────

function sendKey(row) {
  const meta = parseMetadata(row.metadata);
  return text(row.provider_message_id) || text(meta.gmailMessageId) || text(meta.providerMessageId)
    || `event:${text(row.event_id)}`;
}

function stepOf(row) {
  const column = Number(row.sequence_step);
  if (Number.isInteger(column) && column > 0) return column;
  const meta = parseMetadata(row.metadata);
  const fromMeta = Number(meta.step ?? meta.sequenceStep ?? meta.emailStep);
  if (Number.isInteger(fromMeta) && fromMeta > 0) return fromMeta;
  return row.event_type === 'initial_email_sent' ? 1 : 0;
}

function campaignOfRow(row) {
  const meta = parseMetadata(row.metadata);
  return text(row.campaign_version) || text(meta.campaignVersion) || '';
}

function inboxOfRow(row) {
  const meta = parseMetadata(row.metadata);
  return text(row.sender_inbox_id) || text(meta.senderInboxId) || '';
}

function leadKeyOf(row) {
  return text(row.source_lead_id) || text(row.lead_id).replace(/^CE-/, '');
}

/**
 * Deduplicated sends. The first row seen for a message wins for its
 * attributes; rows arrive ordered by occurred_at, so that is the earliest.
 */
function canonicalSends(rows = []) {
  const seen = new Map();
  for (const row of rows) {
    if (!COLD_SEND_TYPES.includes(row.event_type) || isJoleRow(row)) continue;
    const key = sendKey(row);
    const at = Date.parse(row.occurred_at);
    if (!Number.isFinite(at)) continue;
    const existing = seen.get(key);
    if (existing && existing.at <= at) continue;
    seen.set(key, {
      key, at, day: dayKeyOf(at), leadKey: leadKeyOf(row),
      campaign: campaignOfRow(row) || UNATTRIBUTED, step: stepOf(row), inbox: inboxOfRow(row) || 'primary',
    });
  }
  return [...seen.values()].sort((a, b) => a.at - b.at);
}

/** Other sends the daily cap counts (booking links, placement tests), per inbox and day. */
function otherCapSends(rows = []) {
  const seen = new Map();
  for (const row of rows) {
    if (!OTHER_CAP_SEND_TYPES.includes(row.event_type) || isJoleRow(row)) continue;
    const key = sendKey(row);
    const at = Date.parse(row.occurred_at);
    if (!Number.isFinite(at) || seen.has(key)) continue;
    seen.set(key, { key, at, day: dayKeyOf(at), inbox: inboxOfRow(row) || 'primary' });
  }
  return [...seen.values()];
}

/** Latest send per lead at or before `at`, for attributing bounces and replies. */
function latestSendLookup(sends) {
  const byLead = new Map();
  for (const send of sends) {
    if (!send.leadKey) continue;
    if (!byLead.has(send.leadKey)) byLead.set(send.leadKey, []);
    byLead.get(send.leadKey).push(send);
  }
  return (leadKey, at) => {
    const list = byLead.get(leadKey) || [];
    let best = null;
    for (const send of list) if (send.at <= at && (!best || send.at > best.at)) best = send;
    return best || list[list.length - 1] || null;
  };
}

function toActivityShape(row) {
  return {
    eventId: text(row.event_id), eventType: text(row.event_type), leadId: text(row.lead_id),
    sourceLeadId: text(row.source_lead_id), occurredAt: text(row.occurred_at), metadata: parseMetadata(row.metadata),
  };
}

/** Bounces, once per bounced send, without retracted ones. */
function canonicalBounces(rows = [], sends = []) {
  const retracted = retractedBounceEventIds(rows
    .filter(row => row.event_type === 'email_bounced' || row.event_type === BOUNCE_RETRACTED_TYPE)
    .map(toActivityShape));
  const byMessage = new Map(sends.map(send => [send.key, send]));
  const lookup = latestSendLookup(sends);
  const seen = new Map();
  const ordered = [...rows].sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)));
  for (const row of ordered) {
    if (!BOUNCE_TYPES.includes(row.event_type) || isJoleRow(row)) continue;
    if (retracted.has(text(row.event_id))) continue;
    const at = Date.parse(row.occurred_at);
    if (!Number.isFinite(at)) continue;
    const meta = parseMetadata(row.metadata);
    const original = text(meta.originalGmailMessageId);
    const key = original || text(row.provider_message_id) || text(meta.gmailMessageId) || `event:${text(row.event_id)}`;
    if (seen.has(key)) continue;
    const leadKey = leadKeyOf(row);
    const send = (original && byMessage.get(original)) || (leadKey ? lookup(leadKey, at) : null);
    seen.set(key, {
      key, at, day: dayKeyOf(at), leadKey,
      campaign: send?.campaign || campaignOfRow(row) || UNATTRIBUTED,
      inbox: send?.inbox || inboxOfRow(row) || 'primary',
    });
  }
  return [...seen.values()];
}

/** A person's classification overrides: latest active state per reply message. */
function overrideIndex(rows = []) {
  const byMessage = new Map();
  const reversed = new Set();
  const ordered = rows.filter(row => row.event_type === OVERRIDE_TYPE)
    .sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)));
  for (const row of ordered) {
    const meta = parseMetadata(row.metadata);
    if (lower(meta.status) === 'reversed' && meta.reverses) reversed.add(text(meta.reverses));
  }
  for (const row of ordered) {
    const meta = parseMetadata(row.metadata);
    if (meta.kind && meta.kind !== OVERRIDE_TYPE) continue;
    if (lower(meta.status) !== 'active') continue;
    if (reversed.has(text(meta.overrideId)) || reversed.has(text(row.event_id))) continue;
    const state = lower(meta.next?.state);
    const message = text(meta.providerMessageId);
    if (state && message) byMessage.set(message, state);
  }
  return byMessage;
}

/** Human replies, deduplicated by gmailMessageId, out-of-office excluded. */
function canonicalReplies(rows = [], sends = []) {
  const overrides = overrideIndex(rows);
  const lookup = latestSendLookup(sends);
  const messages = new Map();
  for (const row of rows) {
    if (isJoleRow(row)) continue;
    const isHumanType = HUMAN_REPLY_TYPES.includes(row.event_type);
    if (!isHumanType && row.event_type !== OOO_REPLY_TYPE) continue;
    const at = Date.parse(row.occurred_at);
    if (!Number.isFinite(at)) continue;
    const meta = parseMetadata(row.metadata);
    const messageId = text(meta.gmailMessageId || meta.providerMessageId || row.provider_message_id);
    const key = messageId ? `m:${messageId}` : `e:${text(row.event_id)}`;
    const leadKey = leadKeyOf(row);
    const entry = messages.get(key) || {
      key, messageId, at, day: dayKeyOf(at), leadKey, types: new Set(),
      campaign: campaignOfRow(row), inbox: inboxOfRow(row),
    };
    entry.types.add(row.event_type);
    if (at < entry.at) { entry.at = at; entry.day = dayKeyOf(at); }
    if (!entry.campaign) entry.campaign = campaignOfRow(row);
    if (!entry.inbox) entry.inbox = inboxOfRow(row);
    messages.set(key, entry);
  }
  const replies = [];
  for (const entry of messages.values()) {
    const override = entry.messageId ? overrides.get(entry.messageId) || '' : '';
    const onlyOoo = [...entry.types].every(type => type === OOO_REPLY_TYPE);
    let human = !onlyOoo;
    let positive = [...entry.types].some(type => POSITIVE_REPLY_TYPES.includes(type));
    if (override) {
      if (override === 'automated_reply') { human = false; positive = false; }
      else if (override === 'positive') { human = true; positive = true; }
      else { human = true; positive = false; }
    }
    if (!human) continue;
    const send = lookup(entry.leadKey, entry.at);
    replies.push({
      key: entry.key, at: entry.at, day: entry.day, leadKey: entry.leadKey, positive,
      campaign: entry.campaign || send?.campaign || UNATTRIBUTED,
      inbox: entry.inbox || send?.inbox || 'primary',
    });
  }
  return replies.sort((a, b) => a.at - b.at);
}

// ── senders and capacity ────────────────────────────────────────────────────

function senderStatus(sender) {
  if (sender.sendEligible) return 'active';
  const status = lower(sender.status);
  if (status === 'warming') return 'warming';
  if (status === 'active' && !sender.credentialConfigured) return 'not connected';
  if (status === 'active') return 'held';
  return status || 'paused';
}

function providerLabel(sender) {
  const provider = lower(sender.provider);
  if (provider === 'gmail' || provider === 'google') return 'Google Workspace';
  if (provider === 'microsoft' || provider === 'outlook') return 'Microsoft 365';
  return provider ? provider : 'unknown';
}

/** ScaleLab inboxes the monitor lists: configured, not archived, not another client's. */
function scalelabSenders(senders = [], { isArchived = () => false } = {}) {
  return senders.filter(sender => sender && !isArchived(sender)
    && (text(sender.clientId) || 'scalelab') === 'scalelab' && !lower(sender.id).startsWith('jole'))
    .map(sender => ({
      id: sender.id,
      provider: providerLabel(sender),
      status: senderStatus(sender),
      configuredStatus: lower(sender.status) || 'unknown',
      sendEligible: Boolean(sender.sendEligible),
      dailyLimit: Math.max(0, Math.floor(Number(sender.dailyLimit) || 0)),
      perRunLimit: Math.min(MAX_INBOX_PER_RUN_LIMIT,
        Math.max(0, Math.floor(Number(sender.perRunLimit) || DEFAULT_INBOX_PER_RUN_LIMIT))),
    }));
}

function scalelabCaps(senders = [], env = process.env) {
  const capacity = capacityFromEnv(senders, env);
  const limits = capacity.clientLimits?.scalelab || { daily: 0, perRun: 0 };
  return { daily: Math.max(0, Number(limits.daily) || 0), perRun: Math.max(0, Number(limits.perRun) || 0) };
}

// ── leads → queue facts ─────────────────────────────────────────────────────

function campaignOfLead(lead) {
  return text(lead.intendedCampaignVersion) || UNATTRIBUTED;
}

function bucketOfLead(lead, { isCampaign4 = null } = {}) {
  const campaign = campaignOfLead(lead);
  if (campaign === INSURANCE_VERSION) return 'insurance';
  if (typeof isCampaign4 === 'function' ? isCampaign4(lead) : campaign === CAMPAIGN_4_VERSION) return 'c4';
  if (campaign === CAMPAIGN_4_VERSION) return 'c4';
  return 'c3';
}

function stepNumber(lead) {
  const step = parseInt(text(lead.emailStep) || '0', 10);
  return Number.isFinite(step) ? step : 0;
}

function isQueuedEmail1(lead) {
  return text(lead.stage) === 'Queued' && stepNumber(lead) === 0;
}

function followUpCandidate(lead) {
  if (lower(lead.emailStatus) !== 'emailed') return false;
  if (NON_COLD_STAGES.includes(lower(lead.stage))) return false;
  const step = stepNumber(lead);
  return step >= 1 && step <= SEQUENCE_TIMING.touchCount - 1;
}

/**
 * Review state of a sealed campaign profile. `readers` are the campaign
 * profile readers (read-only; each takes the lead and reads its
 * campaign_notes); the first that recognises the profile wins.
 */
function reviewStatusOf(lead, readers = []) {
  // The lead snapshot carries the sealed profile as campaign_notes (outreach-state FIELD_MAP).
  if (!text(lead.campaign_notes ?? lead.campaignNotes)) return '';
  for (const read of readers) {
    let result = null;
    try { result = read(lead); } catch (_) { result = null; }
    if (!result) continue;
    if (result.ok && result.profile) return text(result.profile.review_status || result.profile.reviewStatus).toUpperCase();
    if (result.ok === false && !/^no /i.test(text(result.reason))) return 'PROFILE_INVALID';
  }
  return '';
}

// ── the schedule ────────────────────────────────────────────────────────────

/** Scheduled send windows from `fromMs` up to (not including) `untilMs`. */
function sendSlots(fromMs, untilMs, env = process.env) {
  const slots = [];
  let at = nextSendWindowAt(fromMs);
  for (let guard = 0; Number.isFinite(at) && at < untilMs && guard < 400; guard++) {
    const day = sendCalendarDay(at, env);
    slots.push({ at, day: day.dayKey, blackout: day.blackout || '', email1Freeze: day.email1Freeze || '' });
    at = nextSendWindowAt(at + 1000);
  }
  return slots;
}

function isSendDay(dayKey, env = process.env) {
  const start = vancouverDayStart(dayKey);
  if (!Number.isFinite(start)) return false;
  const weekday = vancouverWeekday(start + 12 * 60 * 60 * 1000);
  return SEND_WINDOWS.weekdays.includes(weekday) && !sendCalendarDay(dayKey, env).blackout;
}

// ── the forecast ────────────────────────────────────────────────────────────

/**
 * Estimated sends per scheduled run until `untilMs`. Mirrors the send path's
 * rules at the level that decides counts: each inbox's per-window and daily
 * limit, ScaleLab's per-run and daily cap, follow-ups first and pinned to the
 * inbox that sent Touch 1, the Campaign 3 / 4 Email 1 split with rollover
 * (planDailySplit), the holiday calendar and the Email 1 freeze, each inbox's
 * queue oldest lead id first, and the cadence (Touch 2 at +3 days, Touch 3 at
 * MAX(Touch 1 + 7, Touch 2 + 3)). It cannot see per-send gates (suppression,
 * MX, ownership, out-of-office), so it is an estimate.
 */
function simulate({
  nowMs, todayKey, senders, caps, split, sentTodayByInbox = {}, sentTodayByBucket = {},
  email1Queue = [], followUps = [], untilMs, env = process.env,
}) {
  const eligible = senders.filter(sender => sender.sendEligible && sender.dailyLimit > 0);
  const inboxes = new Map(eligible.map(sender => [sender.id, {
    ...sender, sent: 0, queue: email1Queue.filter(item => item.inbox === sender.id)
      .sort((a, b) => String(a.leadId).localeCompare(String(b.leadId))),
  }]));
  const pending = followUps.map(item => ({ ...item }));
  const runs = [];
  const days = new Map();
  let currentDay = '';
  let dayTotal = 0;
  let bucketSent = { c3: { sent: 0, email1Sent: 0 }, c4: { sent: 0, email1Sent: 0 } };
  const inSplit = item => item.bucket === 'c3' || item.bucket === 'c4';
  const dayEntry = day => {
    if (!days.has(day)) days.set(day, { day, byCampaign: {}, total: 0, email1: 0, followUps: 0 });
    return days.get(day);
  };
  const endOfDayMs = day => vancouverDayStart(addDays(day, 1));

  const startDay = day => {
    currentDay = day;
    const isToday = day === todayKey;
    for (const inbox of inboxes.values()) inbox.sent = isToday ? Number(sentTodayByInbox[inbox.id] || 0) : 0;
    dayTotal = isToday ? Object.values(sentTodayByInbox).reduce((sum, n) => sum + Number(n || 0), 0) : 0;
    const from = bucket => (isToday ? sentTodayByBucket[bucket] || {} : {});
    bucketSent = {
      c3: { sent: Number(from('c3').sent || 0), email1Sent: Number(from('c3').email1Sent || 0) },
      c4: { sent: Number(from('c4').sent || 0), email1Sent: Number(from('c4').email1Sent || 0) },
    };
  };

  // The sender re-plans the split at the start of every run from what was
  // sent today, what is still due today and what is queued; so does this.
  const planRun = (day, slot) => {
    if (slot.email1Freeze) return { c3: 0, c4: 0 };
    const end = endOfDayMs(day);
    const dueToday = pending.filter(item => item.dueAt < end && inSplit(item));
    const room = {};
    const dueByInbox = {};
    for (const inbox of inboxes.values()) {
      room[inbox.id] = Math.max(0, inbox.dailyLimit - inbox.sent);
      dueByInbox[inbox.id] = { c3: 0, c4: 0 };
    }
    for (const item of dueToday) if (dueByInbox[item.inbox]) dueByInbox[item.inbox][item.bucket]++;
    const queued = bucket => [...inboxes.values()].reduce((sum, inbox) => sum + inbox.queue.filter(item => item.bucket === bucket).length, 0);
    const plan = planDailySplit(split, {
      c3: { ...bucketSent.c3, followUpsDue: dueToday.filter(item => item.bucket === 'c3').length, queuedEmail1: queued('c3') },
      c4: { ...bucketSent.c4, followUpsDue: dueToday.filter(item => item.bucket === 'c4').length, queuedEmail1: queued('c4') },
    }, { room, followUpsDue: dueByInbox });
    return { c3: plan.email1Allowance.c3, c4: plan.email1Allowance.c4 };
  };

  const record = (slotEntry, item, kind) => {
    bump(slotEntry.byCampaign, item.campaign);
    bump(slotEntry.byInbox, item.inbox);
    slotEntry.total++;
    slotEntry[kind]++;
    const day = dayEntry(currentDay);
    const cell = day.byCampaign[item.campaign] || (day.byCampaign[item.campaign] = { email1: 0, followUps: 0 });
    cell[kind]++;
    day[kind]++;
    day.total++;
    if (inSplit(item)) {
      bucketSent[item.bucket].sent++;
      if (kind === 'email1') bucketSent[item.bucket].email1Sent++;
    }
  };

  for (const slot of sendSlots(nowMs, untilMs, env)) {
    if (slot.blackout) continue;
    if (slot.day !== currentDay) startDay(slot.day);
    const allowance = planRun(slot.day, slot);
    const slotEntry = { at: slot.at, day: slot.day, total: 0, email1: 0, followUps: 0, byCampaign: {}, byInbox: {} };
    let runLeft = caps.perRun;
    const end = endOfDayMs(slot.day);
    const usedThisRun = new Map();
    const roomOf = inbox => Math.min(inbox.perRunLimit - (usedThisRun.get(inbox.id) || 0),
      inbox.dailyLimit - inbox.sent, caps.daily - dayTotal, runLeft);
    const take = inbox => { inbox.sent++; dayTotal++; runLeft--; usedThisRun.set(inbox.id, (usedThisRun.get(inbox.id) || 0) + 1); };
    // Follow-ups first, each from the inbox that sent Email 1.
    for (const inbox of inboxes.values()) {
      const due = pending.filter(item => item.inbox === inbox.id && item.dueAt <= slot.at && inSplit(item))
        .sort((a, b) => a.dueAt - b.dueAt);
      for (const item of due) {
        if (roomOf(inbox) <= 0) break;
        pending.splice(pending.indexOf(item), 1);
        record(slotEntry, item, 'followUps');
        take(inbox);
        if (item.step === 2) {
          const touch1At = Number.isFinite(item.touch1At) ? item.touch1At : slot.at;
          pending.push({ ...item, step: 3, dueAt: Math.max(addVancouverDays(touch1At, SEQUENCE_TIMING.touch3.afterTouch1Days),
            addVancouverDays(slot.at, SEQUENCE_TIMING.touch3.minAfterTouch2Days)) });
        }
      }
    }
    // Then Email 1s, each leaving room for follow-ups still due today: the
    // inbox's own and ScaleLab's (the split throttle's reserve).
    for (const inbox of inboxes.values()) {
      for (let index = 0; index < inbox.queue.length;) {
        const ownPending = pending.filter(item => item.inbox === inbox.id && item.dueAt < end && inSplit(item)).length;
        const allPending = pending.filter(item => item.dueAt < end && inboxes.has(item.inbox) && inSplit(item)).length;
        const room = Math.min(roomOf(inbox), inbox.dailyLimit - inbox.sent - ownPending, caps.daily - dayTotal - allPending);
        if (room <= 0) break;
        const item = inbox.queue[index];
        if (!inSplit(item) || bucketSent[item.bucket].email1Sent >= allowance[item.bucket]) { index++; continue; }
        inbox.queue.splice(index, 1);
        record(slotEntry, item, 'email1');
        take(inbox);
        pending.push({ ...item, step: 2, touch1At: slot.at,
          dueAt: addVancouverDays(slot.at, SEQUENCE_TIMING.touch2.afterTouch1Days) });
      }
    }
    runs.push(slotEntry);
  }
  return { runs, days: [...days.values()] };
}

// ── the model ───────────────────────────────────────────────────────────────

/**
 * Builds everything the page shows from rows already read. Pure.
 *
 * events     crm_events rows (MONITOR_EVENT_TYPES), any order
 * leads      the dashboard's lead snapshot (camelCase fields, not archived)
 * activities the snapshot's activity rows (for Touch 1 times)
 * senders    configuredSenders()
 */
function buildSendMonitorModel({
  events = [], leads = [], activities = [], senders = [], nowMs = Date.now(), env = process.env,
  isArchived = () => false, profileReaders = [], isCampaign4 = null, historyDays = HISTORY_DAYS,
} = {}) {
  const todayKey = dayKeyOf(nowMs);
  const tomorrowKey = addDays(todayKey, 1);
  const sends = canonicalSends(events);
  const otherSends = otherCapSends(events);
  const bounces = canonicalBounces(events, sends);
  const replies = canonicalReplies(events, sends);
  const inboxList = scalelabSenders(senders, { isArchived });
  const caps = scalelabCaps(senders, env);

  // Fine-grained tallies; filters and sections read these.
  const sendCells = {};   // day|campaign|step|inbox → n
  for (const send of sends) bump(sendCells, `${send.day}|${send.campaign}|${send.step}|${send.inbox}`);
  const bounceCells = {}; // day|campaign|inbox → n
  for (const bounce of bounces) bump(bounceCells, `${bounce.day}|${bounce.campaign}|${bounce.inbox}`);
  const replyCells = {};  // day|campaign|inbox → { human, positive }
  for (const reply of replies) {
    const key = `${reply.day}|${reply.campaign}|${reply.inbox}`;
    const cell = replyCells[key] || (replyCells[key] = { human: 0, positive: 0 });
    cell.human++;
    if (reply.positive) cell.positive++;
  }
  const lastSendByInbox = {};
  for (const send of sends) lastSendByInbox[send.inbox] = Math.max(lastSendByInbox[send.inbox] || 0, send.at);

  // Cap usage today, per inbox, as the agent counts it (cold sends + others).
  const sentTodayByInbox = {};
  for (const send of sends) if (send.day === todayKey) bump(sentTodayByInbox, send.inbox);
  for (const send of otherSends) if (send.day === todayKey) bump(sentTodayByInbox, send.inbox);

  // Queue facts from the lead snapshot.
  const scalelabLeads = leads.filter(lead => lead && !isJoleLead(lead));
  const eligibleIds = new Set(inboxList.filter(inbox => inbox.sendEligible).map(inbox => inbox.id));
  const email1Queue = [];
  const followUps = [];
  const blockedFollowUps = [];
  const readiness = {};
  const readinessCell = campaign => readiness[campaign] || (readiness[campaign] = {
    campaign, queuedReady: 0, queuedNoInbox: 0, queuedPaused: 0, onHold: 0, sendReadyUnassigned: 0, reviewReady: 0, profileInvalid: 0,
  });
  for (const lead of scalelabLeads) {
    const campaign = campaignOfLead(lead);
    const bucket = bucketOfLead(lead, { isCampaign4 });
    const inbox = text(lead.senderInboxId);
    // The agent's own gates, read the same way: an archived lead, a retired
    // offer or a completed campaign is never sent (lead-archive), and a
    // MANUAL HOLD blocks cold automation (automation-ownership).
    if (outreachBlockForLead(lead)) continue;
    if (text(lead.notes).includes('[MANUAL HOLD]')) {
      if (isQueuedEmail1(lead) || followUpCandidate(lead)) readinessCell(campaign).onHold++;
      continue;
    }
    if (isQueuedEmail1(lead)) {
      const cell = readinessCell(campaign);
      if (sendingPausedCampaign(lead)) {
        cell.queuedPaused++;
      } else if (inbox && eligibleIds.has(inbox)) {
        cell.queuedReady++;
        email1Queue.push({ leadId: text(lead.id), campaign, bucket, inbox });
      } else {
        cell.queuedNoInbox++;
      }
      continue;
    }
    if (followUpCandidate(lead)) {
      const next = nextFollowUp(lead, { activities });
      if (next && !next.alreadySent && !next.blockedBy && Number.isFinite(next.dueAt)) {
        const item = { leadId: text(lead.id), campaign, bucket, inbox, step: next.nextStep, dueAt: next.dueAt,
          touch1At: Number.isFinite(next.touch1At) ? next.touch1At : null };
        if (inbox && eligibleIds.has(inbox)) followUps.push(item); else blockedFollowUps.push(item);
      }
      continue;
    }
    // Not yet sent, not queued, and not archived / finished / in a person's hands.
    if (stepNumber(lead) === 0 && text(lead.stage) !== 'Queued' && !NON_COLD_STAGES.includes(lower(lead.stage))) {
      const status = reviewStatusOf(lead, profileReaders);
      if (!status) continue;
      const cell = readinessCell(campaign);
      if (status === 'REVIEW_READY') cell.reviewReady++;
      else if (status === 'SEND_READY' && !inbox) cell.sendReadyUnassigned++;
      else if (status === 'PROFILE_INVALID') cell.profileInvalid++;
    }
  }

  // Campaign split inputs for today, from today's sends.
  const sentTodayByBucket = { c3: { sent: 0, email1Sent: 0 }, c4: { sent: 0, email1Sent: 0 } };
  for (const send of sends) {
    if (send.day !== todayKey) continue;
    const bucket = send.campaign === CAMPAIGN_4_VERSION ? 'c4' : send.campaign === INSURANCE_VERSION ? null : 'c3';
    if (!bucket) continue;
    sentTodayByBucket[bucket].sent++;
    if (send.step === 1) sentTodayByBucket[bucket].email1Sent++;
  }
  const split = campaignSplitFromEnv(env, caps.daily);
  const horizonEnd = vancouverDayStart(addDays(todayKey, FORECAST_DAYS));
  const simulation = simulate({
    nowMs, todayKey, senders: inboxList, caps, split, sentTodayByInbox, sentTodayByBucket,
    email1Queue, followUps, untilMs: horizonEnd, env,
  });

  const historyFrom = addDays(todayKey, -(Math.max(1, historyDays) - 1));
  // The calendar the forecast used, read once with the same env.
  const calendar = dayRange(todayKey, addDays(todayKey, FORECAST_DAYS + 7)).map(day => {
    const entry = sendCalendarDay(day, env);
    return { day, sendDay: isSendDay(day, env), blackout: entry.blackout || '', email1Freeze: entry.email1Freeze || '' };
  });
  return {
    generatedAt: new Date(nowMs).toISOString(),
    nowMs, todayKey, tomorrowKey, historyFrom,
    timezone: { id: OWNER_TIMEZONE, label: 'Pacific time (PT)' },
    caps, split: { cap: split.cap, c3: split.c3, c4: split.c4, source: split.source, paused: Boolean(split.paused) },
    inboxes: inboxList, sendCells, bounceCells, replyCells, lastSendByInbox, sentTodayByInbox,
    queue: { email1Queue, followUps, blockedFollowUps, readiness: Object.values(readiness) },
    simulation, calendar,
    counts: { sends: sends.length, bounces: bounces.length, replies: replies.length, otherCapSends: otherSends.length },
  };
}

// ── the view (filters applied) ──────────────────────────────────────────────

function parseCells(cells, keys) {
  return Object.entries(cells).map(([key, value]) => {
    const parts = key.split('|');
    const row = { value };
    keys.forEach((name, index) => { row[name] = name === 'step' ? Number(parts[index]) : parts[index]; });
    return row;
  });
}

function sumBy(rows, keyName, valueOf = row => row.value) {
  const out = {};
  for (const row of rows) bump(out, row[keyName], valueOf(row));
  return out;
}

function sortedEntries(map, labelOf = id => id) {
  return Object.entries(map).map(([id, count]) => ({ id, label: labelOf(id), count }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
}

function validDayKey(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(text(value)) ? text(value) : '';
}

/**
 * The page's sections for one filter. `campaign` and `inbox` filter every
 * section; `from` / `to` set the history range (default: the last 14 days).
 */
function sendMonitorView(model, { campaign = '', inbox = '', from = '', to = '' } = {}) {
  const wantCampaign = text(campaign);
  const wantInbox = text(inbox);
  const keep = row => (!wantCampaign || row.campaign === wantCampaign) && (!wantInbox || row.inbox === wantInbox);
  const sends = parseCells(model.sendCells, ['day', 'campaign', 'step', 'inbox']).filter(keep);
  const bounces = parseCells(model.bounceCells, ['day', 'campaign', 'inbox']).filter(keep);
  const replies = parseCells(model.replyCells, ['day', 'campaign', 'inbox']).filter(keep);
  const today = model.todayKey;
  const weekFrom = addDays(today, -6);

  // 1. Today at a glance.
  const sendsToday = sends.filter(row => row.day === today);
  const bouncesToday = bounces.filter(row => row.day === today);
  const repliesToday = replies.filter(row => row.day === today);
  const inboxRows = model.inboxes.filter(item => !wantInbox || item.id === wantInbox);
  const capacityRows = inboxRows.map(item => {
    const sent = Number(model.sentTodayByInbox[item.id] || 0);
    const cap = item.sendEligible ? item.dailyLimit : 0;
    return { id: item.id, status: item.status, cap, sent, remaining: Math.max(0, cap - sent) };
  });
  const capTotal = wantInbox ? capacityRows.reduce((sum, row) => sum + row.cap, 0) : model.caps.daily;
  const sentCapTotal = wantInbox ? capacityRows.reduce((sum, row) => sum + row.sent, 0)
    : Object.values(model.sentTodayByInbox).reduce((sum, n) => sum + n, 0);
  const sendsTodayByCampaign = sumBy(sendsToday, 'campaign');
  const sendsTodayByInbox = sumBy(sendsToday, 'inbox');
  const bouncesTodayByCampaign = sumBy(bouncesToday, 'campaign');
  const bouncesTodayByInbox = sumBy(bouncesToday, 'inbox');
  const campaignsToday = new Set([...Object.keys(sendsTodayByCampaign), ...Object.keys(bouncesTodayByCampaign),
    ...repliesToday.map(row => row.campaign)]);
  const inboxesToday = new Set([...Object.keys(sendsTodayByInbox), ...Object.keys(bouncesTodayByInbox)]);
  const lastSendAt = Math.max(0, ...Object.entries(model.lastSendByInbox)
    .filter(([id]) => !wantInbox || id === wantInbox).map(([, at]) => at));
  const filteredRuns = model.simulation.runs.map(run => filterRun(run, wantCampaign, wantInbox));
  const nextRun = filteredRuns.find(run => run.at > model.nowMs) || null;

  const todaySection = {
    day: today,
    sends: {
      total: sendsToday.reduce((sum, row) => sum + row.value, 0),
      byCampaign: sortedEntries(sendsTodayByCampaign, campaignLabel),
      byStep: [1, 2, 3].map(step => ({ step, count: sendsToday.filter(row => row.step === step).reduce((s, r) => s + r.value, 0) })),
      byCampaignStep: Object.keys(sendsTodayByCampaign).map(id => {
        const rows = sendsToday.filter(row => row.campaign === id);
        const steps = { 1: 0, 2: 0, 3: 0 };
        for (const row of rows) if (steps[row.step] !== undefined) steps[row.step] += row.value;
        return { id, label: campaignLabel(id), steps, total: rows.reduce((sum, row) => sum + row.value, 0) };
      }).sort((a, b) => b.total - a.total || a.label.localeCompare(b.label)),
      byInbox: sortedEntries(sendsTodayByInbox),
    },
    capacity: {
      total: { cap: capTotal, sent: sentCapTotal, remaining: Math.max(0, capTotal - sentCapTotal) },
      byInbox: capacityRows,
      note: 'Sent counts every send the daily cap counts (cold sends plus booking links and placement tests).',
    },
    bounces: {
      total: bounceCell(sendsToday.reduce((s, r) => s + r.value, 0), bouncesToday.reduce((s, r) => s + r.value, 0)),
      byCampaign: [...campaignsToday].map(id => ({ id, label: campaignLabel(id),
        ...bounceCell(sendsTodayByCampaign[id] || 0, bouncesTodayByCampaign[id] || 0) }))
        .sort((a, b) => b.sends - a.sends || a.id.localeCompare(b.id)),
      byInbox: [...inboxesToday].map(id => ({ id, ...bounceCell(sendsTodayByInbox[id] || 0, bouncesTodayByInbox[id] || 0) }))
        .sort((a, b) => b.sends - a.sends || a.id.localeCompare(b.id)),
    },
    replies: {
      total: { human: repliesToday.reduce((s, r) => s + r.value.human, 0), positive: repliesToday.reduce((s, r) => s + r.value.positive, 0) },
      byCampaign: [...campaignsToday].map(id => {
        const rows = repliesToday.filter(row => row.campaign === id);
        return { id, label: campaignLabel(id), human: rows.reduce((s, r) => s + r.value.human, 0), positive: rows.reduce((s, r) => s + r.value.positive, 0) };
      }).filter(row => row.human > 0).sort((a, b) => b.human - a.human),
    },
    lastSendAt: lastSendAt ? new Date(lastSendAt).toISOString() : null,
    nextRunAt: nextRun ? new Date(nextRun.at).toISOString() : null,
  };

  // 2. Up next.
  const runsSoon = filteredRuns.filter(run => run.day === today || run.day === nextSendDayAfter(model, today))
    .map(run => ({ ...run, at: new Date(run.at).toISOString() }));
  const email1 = model.queue.email1Queue.filter(keep);
  const followUps = model.queue.followUps.filter(keep);
  const blockedFollowUps = model.queue.blockedFollowUps.filter(keep);
  const tomorrow = model.tomorrowKey;
  const email1ByCampaign = {};
  for (const item of email1) {
    const cell = email1ByCampaign[item.campaign] || (email1ByCampaign[item.campaign] = { campaign: item.campaign, label: campaignLabel(item.campaign), queued: 0, byInbox: {} });
    cell.queued++;
    bump(cell.byInbox, item.inbox);
  }
  const forecastDays = model.simulation.days.map(day => filterDay(day, wantCampaign, wantInbox, model.simulation.runs));
  const estFor = (dayKey, campaignId) => {
    const day = forecastDays.find(entry => entry.day === dayKey);
    return day ? (day.byCampaign[campaignId]?.email1 || 0) : 0;
  };
  const nextDay = nextSendDayAfter(model, today);
  for (const cell of Object.values(email1ByCampaign)) {
    cell.estimatedToday = estFor(today, cell.campaign);
    cell.estimatedNextSendDay = estFor(nextDay, cell.campaign);
  }
  const followUpRows = {};
  for (const item of followUps) {
    const key = `${item.campaign}|${item.step}`;
    const row = followUpRows[key] || (followUpRows[key] = { campaign: item.campaign, label: campaignLabel(item.campaign), step: item.step,
      overdue: 0, dueToday: 0, dueTomorrow: 0, later: 0, laterByDay: {} });
    const dueDay = dayKeyOf(item.dueAt);
    if (item.dueAt <= model.nowMs) { row.overdue++; row.dueToday++; }
    else if (dueDay === today) row.dueToday++;
    else if (dueDay === tomorrow) row.dueTomorrow++;
    else { row.later++; bump(row.laterByDay, dueDay); }
  }
  const readiness = model.queue.readiness.filter(row => !wantCampaign || row.campaign === wantCampaign)
    .map(row => ({ ...row, label: campaignLabel(row.campaign) }))
    .filter(row => row.queuedReady || row.queuedNoInbox || row.queuedPaused || row.onHold || row.sendReadyUnassigned || row.reviewReady || row.profileInvalid)
    .sort((a, b) => a.label.localeCompare(b.label));
  const upNext = {
    runs: runsSoon,
    email1: Object.values(email1ByCampaign).sort((a, b) => b.queued - a.queued),
    followUps: Object.values(followUpRows).sort((a, b) => a.label.localeCompare(b.label) || a.step - b.step),
    followUpsBlocked: blockedFollowUps.length,
    readiness,
    nextSendDay: nextDay,
  };

  // 3. Seven-day forecast.
  const forecast = {
    estimate: true,
    days: dayRange(today, addDays(today, FORECAST_DAYS - 1)).map(dayKey => {
      const calendar = model.calendar.find(entry => entry.day === dayKey) || { sendDay: false, blackout: '', email1Freeze: '' };
      const sim = forecastDays.find(entry => entry.day === dayKey);
      const actualToday = dayKey === today ? sendsToday : [];
      const sentByCampaign = sumBy(actualToday, 'campaign');
      const campaigns = new Set([...Object.keys(sim?.byCampaign || {}), ...Object.keys(sentByCampaign)]);
      return {
        day: dayKey,
        sendDay: calendar.sendDay,
        blackout: calendar.blackout || '',
        email1Freeze: calendar.email1Freeze || '',
        sentSoFar: dayKey === today ? actualToday.reduce((s, r) => s + r.value, 0) : 0,
        byCampaign: [...campaigns].map(id => ({
          id, label: campaignLabel(id),
          sent: sentByCampaign[id] || 0,
          email1: sim?.byCampaign[id]?.email1 || 0,
          followUps: sim?.byCampaign[id]?.followUps || 0,
        })).sort((a, b) => a.label.localeCompare(b.label)),
        email1: sim?.email1 || 0,
        followUps: sim?.followUps || 0,
        total: (sim?.total || 0) + (dayKey === today ? actualToday.reduce((s, r) => s + r.value, 0) : 0),
      };
    }),
    assumptions: [
      'Estimate only: per-send checks (suppression, mail server, ownership, out-of-office, bounces) can lower it.',
      `ScaleLab cap ${model.caps.daily}/day and ${model.caps.perRun}/run; each inbox its own daily and per-window limit.`,
      `Campaign 4 Email 1 share ${model.split.c4}/day, the rest Campaign 3, unused share rolling over (as the sender does).`,
      'Follow-ups go first, from the inbox that sent Email 1: Email 2 three days after Email 1, Email 3 seven days after Email 1 and at least three after Email 2.',
      'No sends on weekends or holiday blackout days; no new Email 1 during the Email 1 freeze.',
      'Only the current queue is counted: leads not yet queued are not.',
    ],
  };

  // 4. History.
  const historyFrom = validDayKey(from) || model.historyFrom;
  const historyTo = validDayKey(to) || today;
  const historyDays = dayRange(historyFrom, historyTo).map(dayKey => {
    const daySends = sends.filter(row => row.day === dayKey);
    const dayBounces = bounces.filter(row => row.day === dayKey);
    const dayReplies = replies.filter(row => row.day === dayKey);
    const ids = new Set([...daySends, ...dayBounces, ...dayReplies].map(row => row.campaign));
    const byCampaign = [...ids].map(id => ({
      id, label: campaignLabel(id),
      sends: daySends.filter(r => r.campaign === id).reduce((s, r) => s + r.value, 0),
      bounces: dayBounces.filter(r => r.campaign === id).reduce((s, r) => s + r.value, 0),
      replies: dayReplies.filter(r => r.campaign === id).reduce((s, r) => s + r.value.human, 0),
      positive: dayReplies.filter(r => r.campaign === id).reduce((s, r) => s + r.value.positive, 0),
    })).sort((a, b) => b.sends - a.sends || a.label.localeCompare(b.label));
    const totals = byCampaign.reduce((acc, row) => ({ sends: acc.sends + row.sends, bounces: acc.bounces + row.bounces,
      replies: acc.replies + row.replies, positive: acc.positive + row.positive }), { sends: 0, bounces: 0, replies: 0, positive: 0 });
    return { day: dayKey, byCampaign, totals };
  });

  // 5. Inbox health.
  const inboxIds = new Set([...model.inboxes.map(item => item.id),
    ...sends.filter(row => row.day >= weekFrom).map(row => row.inbox)]);
  const health = [...inboxIds].filter(id => !wantInbox || id === wantInbox).map(id => {
    const config = model.inboxes.find(item => item.id === id);
    const sent7 = sends.filter(row => row.inbox === id && row.day >= weekFrom).reduce((s, r) => s + r.value, 0);
    const bounced7 = bounces.filter(row => row.inbox === id && row.day >= weekFrom).reduce((s, r) => s + r.value, 0);
    const last = model.lastSendByInbox[id];
    return {
      id,
      provider: config ? config.provider : 'unknown',
      status: config ? config.status : 'not configured',
      sentToday: Number(model.sentTodayByInbox[id] || 0),
      cap: config && config.sendEligible ? config.dailyLimit : 0,
      sent7d: sent7,
      bounces7d: bounced7,
      bounceRate7d: rate(bounced7, sent7),
      warning: rate(bounced7, sent7) !== null && rate(bounced7, sent7) >= BOUNCE_WARNING_RATE,
      lastSendAt: last ? new Date(last).toISOString() : null,
    };
  }).sort((a, b) => b.sentToday - a.sentToday || a.id.localeCompare(b.id));

  // Filter options: every campaign and inbox that appears anywhere.
  const campaignIds = new Set([
    ...Object.keys(model.sendCells).map(key => key.split('|')[1]),
    ...model.queue.email1Queue.map(item => item.campaign),
    ...model.queue.followUps.map(item => item.campaign),
    ...model.queue.readiness.map(row => row.campaign),
  ]);
  const inboxOptionIds = new Set([...model.inboxes.map(item => item.id), ...Object.keys(model.sentTodayByInbox),
    ...Object.keys(model.sendCells).map(key => key.split('|')[3])]);

  return {
    generatedAt: model.generatedAt,
    timezone: model.timezone,
    today: model.todayKey,
    filters: {
      campaign: wantCampaign, inbox: wantInbox, from: historyFrom, to: historyTo,
      options: {
        campaigns: [...campaignIds].filter(Boolean).map(id => ({ id, label: campaignLabel(id) })).sort((a, b) => a.label.localeCompare(b.label)),
        inboxes: [...inboxOptionIds].filter(Boolean).sort().map(id => ({ id, label: id })),
      },
    },
    definitions: {
      send: 'One delivered cold email (Email 1, 2 or 3), counted once per Gmail message id, under the campaign and step on its send record.',
      bounce: 'A hard bounce or delivery failure, counted once per bounced email, on the day the bounce arrived, under the campaign and inbox that sent it; retracted bounces are not counted. Rate = bounces ÷ sends for the same period.',
      humanReply: 'An inbound reply message, counted once per Gmail message id, excluding out-of-office and replies a person re-classified as automated.',
      bounceWarningAt: BOUNCE_WARNING_RATE,
    },
    todaySection,
    upNext,
    forecast,
    history: { from: historyFrom, to: historyTo, days: historyDays },
    inboxHealth: health,
  };
}

function filterRun(run, campaign, inbox) {
  if (!campaign && !inbox) return run;
  // Per-run cells are by campaign and by inbox separately; with both filters
  // the inbox filter wins for the total (a run's inbox split is exact).
  const byCampaign = campaign ? { [campaign]: run.byCampaign[campaign] || 0 } : run.byCampaign;
  const byInbox = inbox ? { [inbox]: run.byInbox[inbox] || 0 } : run.byInbox;
  const total = inbox ? (run.byInbox[inbox] || 0) : (run.byCampaign[campaign] || 0);
  return { ...run, byCampaign, byInbox, total };
}

function filterDay(day, campaign, inbox, runs) {
  if (!campaign && !inbox) return day;
  if (inbox) {
    const total = runs.filter(run => run.day === day.day).reduce((sum, run) => sum + (run.byInbox[inbox] || 0), 0);
    const byCampaign = campaign ? { [campaign]: day.byCampaign[campaign] || { email1: 0, followUps: 0 } } : day.byCampaign;
    return { ...day, byCampaign, total, inboxOnly: true };
  }
  const cell = day.byCampaign[campaign] || { email1: 0, followUps: 0 };
  return { ...day, byCampaign: { [campaign]: cell }, email1: cell.email1, followUps: cell.followUps, total: cell.email1 + cell.followUps };
}

function nextSendDayAfter(model, dayKey) {
  const next = model.calendar.find(entry => entry.day > dayKey && entry.sendDay);
  return next ? next.day : addDays(dayKey, 1);
}

module.exports = {
  COLD_SEND_TYPES, OTHER_CAP_SEND_TYPES, BOUNCE_TYPES, HUMAN_REPLY_TYPES, POSITIVE_REPLY_TYPES, MONITOR_EVENT_TYPES,
  BOUNCE_WARNING_RATE, HISTORY_DAYS, FORECAST_DAYS, UNATTRIBUTED,
  dayKeyOf, addDays, dayRange, campaignLabel, isJoleRow, isJoleLead,
  canonicalSends, otherCapSends, canonicalBounces, canonicalReplies, scalelabSenders, scalelabCaps,
  reviewStatusOf, sendSlots, isSendDay, simulate, buildSendMonitorModel, sendMonitorView,
  DAY_MS,
};
