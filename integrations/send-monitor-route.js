'use strict';

/**
 * DASHBOARD (authenticated, READ-ONLY)
 *   GET /api/send-monitor   what has been sent, what is queued, how many, when
 *
 * Query: campaign=<campaign_version>, inbox=<sender id>, from/to=YYYY-MM-DD
 * (history range, business-clock days; at most MAX_LOOKBACK_DAYS back).
 *
 * This route only reads. It registers one GET handler, issues only HTTP GET
 * requests to Supabase (PostgREST) and never calls a send, queue, cap, window,
 * lead or inbox function: the lead snapshot comes from the dashboard's own
 * 30-second cache (getDataset) and the inbox list from configuredSenders().
 *
 * Supabase load: one narrow query per minute at most. It selects only the
 * columns and metadata keys the counts need (no email, company, subject or
 * message body), filtered by event_type and occurred_at (both indexed), paged
 * 1,000 rows at a time. The built model is cached CACHE_MS; filters are applied
 * to the cached model, so changing a filter costs no read.
 */

const { mirrorConfig } = require('./supabase-mirror');
const {
  MONITOR_EVENT_TYPES, HISTORY_DAYS, buildSendMonitorModel, sendMonitorView, dayKeyOf, addDays,
} = require('./send-monitor');
const { vancouverDayStart } = require('./sequence-timing');

const CACHE_MS = 60 * 1000;
const PAGE_SIZE = 1000;
const MAX_ROWS = 25000;
const TIMEOUT_MS = 10000;
const DEFAULT_LOOKBACK_DAYS = HISTORY_DAYS + 1;
const MAX_LOOKBACK_DAYS = 92;

// Columns, plus single metadata keys as flat aliases (PostgREST JSON paths).
const METADATA_KEYS = Object.freeze([
  'gmailMessageId', 'providerMessageId', 'originalGmailMessageId', 'clientId', 'senderInboxId',
  'campaignVersion', 'step', 'retractsEventId', 'decision', 'retractedBy', 'deliveryClass',
  'kind', 'status', 'reverses', 'overrideId',
]);
const SELECT = [
  'event_id', 'event_type', 'lead_id', 'source_lead_id', 'occurred_at', 'campaign_version',
  'sequence_step', 'sender_inbox_id', 'provider_message_id',
  ...METADATA_KEYS.map(key => `m_${key}:metadata->>${key}`),
  'm_nextState:metadata->next->>state',
].join(',');

function eventQuery(sinceIso) {
  return `select=${SELECT}`
    + `&event_type=in.(${MONITOR_EVENT_TYPES.join(',')})`
    + `&occurred_at=gte.${encodeURIComponent(sinceIso)}`
    + '&order=occurred_at.asc,event_id.asc';
}

/** Flat PostgREST row → the shape send-monitor.js reads (metadata as an object). */
function toEventRow(row = {}) {
  const metadata = {};
  for (const key of METADATA_KEYS) {
    const value = row[`m_${key}`];
    if (value !== null && value !== undefined && value !== '') metadata[key] = value;
  }
  if (row.m_nextState) metadata.next = { state: row.m_nextState };
  return {
    event_id: row.event_id, event_type: row.event_type, lead_id: row.lead_id, source_lead_id: row.source_lead_id,
    occurred_at: row.occurred_at, campaign_version: row.campaign_version, sequence_step: row.sequence_step,
    sender_inbox_id: row.sender_inbox_id, provider_message_id: row.provider_message_id, metadata,
  };
}

/** Pages through crm_events with GET only. Never writes. */
async function readMonitorEvents({ sinceIso, env = process.env, fetchImpl = globalThis.fetch, maxRows = MAX_ROWS, timeoutMs = TIMEOUT_MS } = {}) {
  const config = mirrorConfig(env);
  if (!config.enabled) return { ok: false, error: 'supabase not configured' };
  const rows = [];
  const query = eventQuery(sinceIso);
  for (let offset = 0; offset < maxRows; offset += PAGE_SIZE) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${config.url}/rest/v1/crm_events?${query}&limit=${PAGE_SIZE}&offset=${offset}`, {
        method: 'GET',
        headers: { apikey: config.key, Authorization: `Bearer ${config.key}`, Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
      const page = await response.json();
      if (!Array.isArray(page)) return { ok: false, error: 'unexpected response' };
      rows.push(...page.map(toEventRow));
      if (page.length < PAGE_SIZE) return { ok: true, rows, truncated: false };
    } catch (error) {
      return { ok: false, error: error?.name === 'AbortError' ? 'timeout' : 'request failed' };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: true, rows, truncated: true };
}

const validDay = value => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : '');

function lookbackStartDay(todayKey, from) {
  const earliest = addDays(todayKey, -(MAX_LOOKBACK_DAYS - 1));
  const fallback = addDays(todayKey, -(DEFAULT_LOOKBACK_DAYS - 1));
  const wanted = validDay(from);
  if (!wanted || wanted >= fallback) return fallback;
  return wanted < earliest ? earliest : wanted;
}

function createSendMonitorService({
  getDataset, getSenders, env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now(),
  isArchived = () => false, profileReaders = [], isCampaign4 = null, cacheMs = CACHE_MS, readEvents = readMonitorEvents,
} = {}) {
  const cache = new Map(); // sinceDay → { at, promise }

  async function buildModel(sinceDay) {
    const nowMs = now();
    const sinceMs = vancouverDayStart(sinceDay);
    const [events, dataset] = await Promise.all([
      readEvents({ sinceIso: new Date(sinceMs).toISOString(), env, fetchImpl }),
      Promise.resolve().then(() => (getDataset ? getDataset() : null)).catch(() => null),
    ]);
    if (!events.ok) throw Object.assign(new Error('send events unavailable'), { publicReason: events.error });
    const senders = (getSenders ? getSenders() : []) || [];
    const model = buildSendMonitorModel({
      events: events.rows, leads: dataset?.leads || [], activities: dataset?.activities || [], senders,
      nowMs, env, isArchived, profileReaders, isCampaign4,
    });
    model.source = {
      eventRows: events.rows.length, truncated: Boolean(events.truncated), since: sinceDay,
      leadSnapshot: Boolean(dataset && Array.isArray(dataset.leads)),
    };
    return model;
  }

  async function model({ from = '' } = {}) {
    const todayKey = dayKeyOf(now());
    const sinceDay = lookbackStartDay(todayKey, from);
    const hit = cache.get(sinceDay);
    if (hit && now() - hit.at < cacheMs) return hit.promise;
    const promise = buildModel(sinceDay);
    cache.set(sinceDay, { at: now(), promise });
    promise.catch(() => { if (cache.get(sinceDay)?.promise === promise) cache.delete(sinceDay); });
    for (const [key, entry] of cache) if (now() - entry.at >= cacheMs && key !== sinceDay) cache.delete(key);
    return promise;
  }

  async function view(query = {}) {
    const built = await model({ from: query.from });
    const result = sendMonitorView(built, {
      campaign: query.campaign, inbox: query.inbox, from: query.from, to: query.to,
    });
    return {
      ...result,
      source: { ...built.source, cachedForSeconds: Math.round(cacheMs / 1000), maxLookbackDays: MAX_LOOKBACK_DAYS },
    };
  }

  return { model, view };
}

function registerSendMonitorRoutes(app, requireAuth, options = {}) {
  const logger = options.logger || console;
  const service = options.service || createSendMonitorService(options);
  app.get('/api/send-monitor', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const q = req.query || {};
      const pick = value => (typeof value === 'string' ? value.slice(0, 120) : '');
      return res.json(await service.view({ campaign: pick(q.campaign), inbox: pick(q.inbox), from: pick(q.from), to: pick(q.to) }));
    } catch (error) {
      logger.warn(`[send-monitor] unavailable (${error?.publicReason || error?.message || 'unknown'})`);
      return res.status(503).json({ error: 'Send Monitor data is unavailable right now.' });
    }
  });
  return service;
}

module.exports = {
  CACHE_MS, MAX_LOOKBACK_DAYS, METADATA_KEYS, eventQuery, toEventRow, readMonitorEvents, lookbackStartDay,
  createSendMonitorService, registerSendMonitorRoutes,
};
