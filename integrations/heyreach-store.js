'use strict';
/**
 * heyreach-store.js: Supabase storage for the HeyReach (LinkedIn) channel.
 * Tables heyreach_events and heyreach_leads
 * (supabase/migrations/20261201120000_heyreach_linkedin.sql). Server-side
 * secret key; RLS denies anon and authenticated. Every state change is a
 * compare-and-set on the current value, so two deliveries of one event, or two
 * workers, never both act. The key is used only as a request header.
 */
const { mirrorConfig } = require('./supabase-mirror');

const EVENTS = 'heyreach_events';
const LEADS = 'heyreach_leads';
const MAX_AUTO_ATTEMPTS = 8;

// What a dashboard read needs; reply text is selected only where it is shown.
const EVENT_LIST_COLUMNS = ['event_key', 'event_type', 'occurred_at', 'received_at', 'heyreach_campaign_id', 'heyreach_campaign_name',
  'heyreach_sender', 'profile_key', 'profile_url', 'lead_first_name', 'lead_name', 'lead_company', 'lead_id', 'matched_by',
  'orphan', 'orphan_reason', 'reply_text', 'classification', 'status', 'steps', 'attempts', 'last_error', 'task_status',
  'task_done_at', 'task_done_by', 'alert_status'].join(',');

function createHeyReachStore({ env = process.env, fetchImpl = global.fetch } = {}) {
  const config = mirrorConfig(env);
  if (!config.enabled) throw new Error('HeyReach storage unavailable: Supabase is not configured');
  const headers = { apikey: config.key, Authorization: 'Bearer ' + config.key, 'Content-Type': 'application/json' };

  async function request(table, method, query, body, prefer) {
    const response = await fetchImpl(`${config.url}/rest/v1/${table}?${new URLSearchParams(query)}`, {
      method, headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) }, signal: AbortSignal.timeout(8000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`HeyReach storage returned ${response.status} for ${table}`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error(`invalid HeyReach storage response for ${table}`);
    return rows;
  }

  const filter = value => (value === null ? 'is.null' : Array.isArray(value) ? `in.(${value.join(',')})` : 'eq.' + value);
  const getEvent = async key => (await request(EVENTS, 'GET', { event_key: 'eq.' + key, limit: '1' }))[0] || null;
  const getLeadMap = async profileKey => (await request(LEADS, 'GET', { profile_key: 'eq.' + profileKey, limit: '1' }))[0] || null;

  return {
    getEvent, getLeadMap,

    /** Insert once per event key. An existing row is returned untouched: { row, created }. */
    async insertEvent(row) {
      const [saved] = await request(EVENTS, 'POST', { on_conflict: 'event_key' }, { client_id: 'scalelab', ...row },
        'resolution=ignore-duplicates,return=representation');
      const current = saved || await getEvent(row.event_key);
      if (!current || current.event_key !== row.event_key) throw new Error('HeyReach event commitment not verified');
      return { row: current, created: Boolean(saved) };
    },

    /** Compare-and-set: applies only while every `expect` value still holds. The row, or null. */
    async transition(key, expect, patch) {
      const query = { event_key: 'eq.' + key };
      for (const [column, value] of Object.entries(expect)) query[column] = filter(value);
      const [row] = await request(EVENTS, 'PATCH', query, { ...patch, updated_at: new Date().toISOString() }, 'return=representation');
      return row || null;
    },

    /** Events since a time, newest first. One bounded request. */
    async listEvents({ since, limit = 2000 } = {}) {
      return request(EVENTS, 'GET', { select: EVENT_LIST_COLUMNS, ...(since ? { occurred_at: 'gte.' + since } : {}),
        order: 'occurred_at.desc', limit: String(Math.max(1, Math.min(Number(limit) || 2000, 5000))) });
    },

    /**
     * Events that did not finish: never started or failed, and those abandoned
     * mid-way before `staleBefore`. Two plain filtered reads, oldest first.
     */
    async listUnfinished({ staleBefore, limit = 20, maxAttempts = MAX_AUTO_ATTEMPTS } = {}) {
      const common = { attempts: 'lt.' + maxAttempts, order: 'received_at.asc', limit: String(limit) };
      const [waiting, abandoned] = await Promise.all([
        request(EVENTS, 'GET', { status: 'in.(received,failed)', ...common }),
        request(EVENTS, 'GET', { status: 'eq.processing', updated_at: 'lt.' + new Date(staleBefore).toISOString(), ...common }),
      ]);
      return [...waiting, ...abandoned].sort((a, b) => String(a.received_at).localeCompare(String(b.received_at))).slice(0, limit);
    },

    async countUnfinished() {
      const rows = await request(EVENTS, 'GET', { select: 'event_key,status,attempts', status: 'in.(received,failed,processing)', limit: '500' });
      return { total: rows.length, failed: rows.filter(row => row.status === 'failed').length,
        exhausted: rows.filter(row => row.status === 'failed' && row.attempts >= MAX_AUTO_ATTEMPTS).length };
    },

    async listAlertsDue(now) {
      return request(EVENTS, 'GET', { alert_status: 'in.(pending,queued)',
        or: `(alert_send_after.is.null,alert_send_after.lte.${new Date(now).toISOString()})`, order: 'occurred_at.asc', limit: '50' });
    },

    /** Record lead <-> profile for pushed leads. A later push of the same profile replaces its row. */
    async upsertLeadMap(rows) {
      if (!rows.length) return [];
      const stamp = new Date().toISOString();
      return request(LEADS, 'POST', { on_conflict: 'profile_key' },
        rows.map(row => ({ client_id: 'scalelab', ...row, updated_at: stamp })), 'resolution=merge-duplicates,return=representation');
    },

    /** Learn a profile from an email-matched event. Never replaces an existing mapping. */
    async insertLeadMapIfAbsent(row) {
      const [saved] = await request(LEADS, 'POST', { on_conflict: 'profile_key' }, { client_id: 'scalelab', ...row },
        'resolution=ignore-duplicates,return=representation');
      return saved || null;
    },

    async listLeadMap({ limit = 5000 } = {}) {
      return request(LEADS, 'GET', { select: 'profile_key,lead_id,email,heyreach_campaign_id,heyreach_campaign_name,source,batch_id,created_at,updated_at',
        order: 'updated_at.desc', limit: String(limit) });
    },
  };
}

module.exports = { createHeyReachStore, EVENTS, LEADS, MAX_AUTO_ATTEMPTS, EVENT_LIST_COLUMNS };
