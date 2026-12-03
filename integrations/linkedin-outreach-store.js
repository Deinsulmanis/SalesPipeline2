'use strict';
/**
 * linkedin-outreach-store.js: Supabase storage for LinkedIn outreach.
 * Tables linkedin_outreach (one row per lead) and linkedin_ledger (one row per
 * day): supabase/migrations/20261201130000_linkedin_outreach.sql. Server-side
 * secret key; RLS denies anon and authenticated. The key is a request header
 * and nothing else.
 *
 * Every change is a compare-and-set. The cap ledger in particular: the day's
 * requests_pushed is raised BEFORE leads go to HeyReach, conditional on the
 * value it was read at, so two runs can never both spend the same quota.
 */
const { mirrorConfig } = require('./supabase-mirror');
const { pushQuota, addDays, WEEK_DAYS } = require('./linkedin-config');

const OUTREACH = 'linkedin_outreach';
const LEDGER = 'linkedin_ledger';
const MAX_CAS_TRIES = 6;
const COUNTERS = Object.freeze(['requests_pushed', 'requests_sent', 'inmail_credits_used', 'inmail_credits_refunded']);
// Everything but the rendered note, which only the push itself writes.
const ROW_COLUMNS = ['lead_id', 'linkedin_url', 'profile_key', 'arm', 'original_arm', 'score', 'title', 'heyreach_campaign_id', 'heyreach_member_id',
  'status', 'note_variant', 'pushed_at', 'request_sent_at', 'accepted_at', 'message_sent_at', 'inmail_recommended_at', 'inmail_sent_at',
  'inmail_refunded_at', 'replied_at', 'not_accepted_at', 'suppressed_at', 'suppressed_reason', 'heyreach_stopped_at',
  'heyreach_stop_attempts', 'heyreach_stop_error', 'manual_stop_alert_at'].join(',');

function createLinkedInStore({ env = process.env, fetchImpl = global.fetch } = {}) {
  const config = mirrorConfig(env);
  if (!config.enabled) throw new Error('LinkedIn outreach storage unavailable: Supabase is not configured');
  const headers = { apikey: config.key, Authorization: 'Bearer ' + config.key, 'Content-Type': 'application/json' };

  async function request(table, method, query, body, prefer) {
    const response = await fetchImpl(`${config.url}/rest/v1/${table}?${new URLSearchParams(query)}`, {
      method, headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) }, signal: AbortSignal.timeout(10000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`LinkedIn outreach storage returned ${response.status} for ${table}`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error(`invalid LinkedIn outreach storage response for ${table}`);
    return rows;
  }
  const stamp = () => new Date().toISOString();
  const getRow = async leadId => (await request(OUTREACH, 'GET', { lead_id: 'eq.' + leadId, limit: '1' }))[0] || null;
  const getDay = async day => (await request(LEDGER, 'GET', { day: 'eq.' + day, limit: '1' }))[0] || null;
  const ensureDay = day => request(LEDGER, 'POST', { on_conflict: 'day' }, { day, client_id: 'scalelab' },
    'resolution=ignore-duplicates,return=representation');

  /** Raise (or lower) one counter of one day by compare-and-set. Returns the new value. */
  async function bump(day, counter, delta) {
    if (!COUNTERS.includes(counter)) throw new Error(`unknown ledger counter ${counter}`);
    await ensureDay(day);
    for (let tries = 0; tries < MAX_CAS_TRIES; tries += 1) {
      const row = await getDay(day);
      if (!row) throw new Error('ledger day not found after insert');
      const current = Number(row[counter]) || 0;
      const next = Math.max(0, current + delta);
      if (next === current) return current;
      const [saved] = await request(LEDGER, 'PATCH', { day: 'eq.' + day, [counter]: 'eq.' + current },
        { [counter]: next, updated_at: stamp() }, 'return=representation');
      if (saved) return next;
    }
    throw new Error(`ledger counter ${counter} kept changing; gave up`);
  }

  return {
    getRow, bump,

    /** Queue leads. A lead already in the table is left exactly as it is. Returns the rows inserted. */
    async insertQueued(rows) {
      if (!rows.length) return [];
      return request(OUTREACH, 'POST', { on_conflict: 'lead_id' }, rows.map(row => ({ client_id: 'scalelab', status: 'queued', original_arm: row.arm, ...row })),
        'resolution=ignore-duplicates,return=representation');
    },

    /** Rows in the given statuses (all rows when none are given), highest score first. */
    async listRows({ statuses = [], limit = 5000 } = {}) {
      return request(OUTREACH, 'GET', { select: ROW_COLUMNS, ...(statuses.length ? { status: `in.(${statuses.join(',')})` } : {}),
        order: 'score.desc', limit: String(limit) });
    },

    /** The arm of every lead pushed at or after `sinceIso` (today's use of each arm's share). */
    async listPushedSince(sinceIso) {
      return request(OUTREACH, 'GET', { select: 'arm,pushed_at', pushed_at: 'gte.' + sinceIso, limit: '2000' });
    },

    /** Lead ids and profile keys already in the table: what a load must not queue twice. */
    async listIdentities() {
      return request(OUTREACH, 'GET', { select: 'lead_id,profile_key', limit: '10000' });
    },

    /** Compare-and-set on one lead's row: applies only while every `expect` value still holds. */
    async transition(leadId, expect, patch) {
      const query = { lead_id: 'eq.' + leadId };
      for (const [column, value] of Object.entries(expect)) query[column] = value === null ? 'is.null' : 'eq.' + value;
      const [row] = await request(OUTREACH, 'PATCH', query, { ...patch, updated_at: stamp() }, 'return=representation');
      return row || null;
    },

    /** Every ledger day, oldest first (one small row per day). */
    async listLedger() {
      return request(LEDGER, 'GET', { select: 'day,requests_pushed,requests_sent,inmail_credits_used,inmail_credits_refunded', order: 'day.asc', limit: '2000' });
    },

    /**
     * Spend push quota for today, before anything is pushed. Grants at most
     * `wanted`, never more than the daily and weekly caps allow as the ledger
     * stands at the moment of the write. { granted, quota }.
     */
    async reservePushes({ todayKey, wanted, config: caps, env: capEnv = env }) {
      await ensureDay(todayKey);
      for (let tries = 0; tries < MAX_CAS_TRIES; tries += 1) {
        const ledger = await request(LEDGER, 'GET', { select: 'day,requests_pushed', order: 'day.asc', limit: '2000' });
        const quota = pushQuota({ config: caps, todayKey, ledger, env: capEnv });
        const granted = Math.max(0, Math.min(Number(wanted) || 0, quota.allowed));
        if (!granted) return { granted: 0, quota };
        const [saved] = await request(LEDGER, 'PATCH', { day: 'eq.' + todayKey, requests_pushed: 'eq.' + quota.pushedToday },
          { requests_pushed: quota.pushedToday + granted, updated_at: stamp() }, 'return=representation');
        if (saved) return { granted, quota };
      }
      throw new Error('the push ledger kept changing; nothing was reserved');
    },

    /** Give back quota for leads HeyReach definitely refused. Never below zero. */
    releasePushes(todayKey, count) {
      return count > 0 ? bump(todayKey, 'requests_pushed', -count) : Promise.resolve(0);
    },
  };
}

module.exports = { createLinkedInStore, OUTREACH, LEDGER, COUNTERS, ROW_COLUMNS, WEEK_DAYS, addDays };
