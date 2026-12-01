'use strict';
/**
 * A PostgREST stand-in for public.heyreach_events and public.heyreach_leads
 * (supabase/migrations/20261201120000_heyreach_linkedin.sql) and for
 * public.linkedin_outreach and public.linkedin_ledger
 * (20261201130000_linkedin_outreach.sql), used through the stores' own fetch calls.
 *
 * It follows PostgREST's rules for the requests the store makes and answers
 * 400 for anything else, so a filter the store gets wrong fails a test instead
 * of matching every row (see test-support/postgrest-double.js for why):
 *
 *   * a top-level `column=op.value` filter takes the value literally; filters AND
 *   * operators: eq, lt, lte, gt, gte, in.(a,b), is.null; anything else is a 400
 *   * `or=(column.op.value,...)` one level deep; a nested group is a 400
 *   * an unknown column, or a value that does not cast to the column's type, is a 400
 *   * a comparison with NULL selects nothing
 *   * PATCH refuses to run without a filter and returns rows only under
 *     `Prefer: return=representation`
 *   * POST needs `on_conflict` to name the primary key; `resolution=ignore-duplicates`
 *     skips an existing key, `resolution=merge-duplicates` merges the sent columns
 *   * column defaults and CHECK constraints are those of the migration
 *
 * It lives outside test/ so `node --test` does not count it as a test file.
 */

const SECRET = 'sb_secret_TESTONLY_not_a_real_key';
const URL_BASE = 'http://127.0.0.1:54321';

const EVENT_TYPES = ['connection_request_sent', 'connection_request_accepted', 'message_reply_received', 'inmail_reply_received',
  'message_sent', 'inmail_sent'];
const TABLES = {
  heyreach_events: {
    key: 'event_key',
    columns: { event_key: 'text', client_id: 'text', event_type: 'text', occurred_at: 'ts', received_at: 'ts', correlation_id: 'text',
      conversation_id: 'text', heyreach_campaign_id: 'text', heyreach_campaign_name: 'text', heyreach_sender: 'text', profile_key: 'text',
      profile_url: 'text', lead_emails: 'json', lead_first_name: 'text', lead_name: 'text', lead_company: 'text', lead_id: 'text',
      matched_by: 'text', orphan: 'bool', orphan_reason: 'text', reply_text: 'text', classification: 'text', status: 'text', steps: 'json',
      attempts: 'int', last_error: 'text', processed_at: 'ts', task_status: 'text', task_done_at: 'ts', task_done_by: 'text',
      alert_status: 'text', alert_send_after: 'ts', alert_attempts: 'int', alert_detail: 'json', updated_at: 'ts' },
    defaults: now => ({ client_id: 'scalelab', received_at: now, correlation_id: '', conversation_id: '', heyreach_campaign_id: '',
      heyreach_campaign_name: '', heyreach_sender: '', profile_key: '', profile_url: '', lead_emails: [], lead_first_name: '', lead_name: '',
      lead_company: '', lead_id: null, matched_by: null, orphan: false, orphan_reason: null, reply_text: null, classification: null,
      status: 'received', steps: {}, attempts: 0, last_error: null, processed_at: null, task_status: null, task_done_at: null,
      task_done_by: null, alert_status: null, alert_send_after: null, alert_attempts: 0, alert_detail: {}, updated_at: now }),
    check(row) {
      if (!/^[0-9a-f]{64}$/.test(String(row.event_key))) return 'heyreach_events_event_key_check';
      if (row.client_id !== 'scalelab') return 'heyreach_events_client_id_check';
      if (!EVENT_TYPES.includes(row.event_type)) return 'heyreach_events_event_type_check';
      if (!row.occurred_at) return 'occurred_at not null';
      if (!['received', 'processing', 'processed', 'failed'].includes(row.status)) return 'heyreach_events_status_check';
      if (row.matched_by !== null && !['linkedin_url', 'email'].includes(row.matched_by)) return 'heyreach_events_matched_by_check';
      if (row.task_status !== null && !['open', 'done'].includes(row.task_status)) return 'heyreach_events_task_status_check';
      if (row.alert_status !== null && !['pending', 'queued', 'sending', 'sent', 'failed', 'disabled'].includes(row.alert_status)) return 'heyreach_events_alert_status_check';
      if (!(row.alert_attempts >= 0 && row.alert_attempts <= 2)) return 'heyreach_events_alert_attempts_check';
      if (row.attempts < 0) return 'heyreach_events_attempts_check';
      if (row.orphan && row.lead_id !== null) return 'heyreach_events_check';
      return null;
    },
  },
  heyreach_leads: {
    key: 'profile_key',
    columns: { profile_key: 'text', client_id: 'text', lead_id: 'text', email: 'text', heyreach_campaign_id: 'text',
      heyreach_campaign_name: 'text', source: 'text', batch_id: 'text', created_at: 'ts', updated_at: 'ts' },
    defaults: now => ({ client_id: 'scalelab', email: '', heyreach_campaign_id: '', heyreach_campaign_name: '', batch_id: '', created_at: now, updated_at: now }),
    check(row) {
      if (!/^linkedin\.com\/in\/[^/\s]+$/.test(String(row.profile_key))) return 'heyreach_leads_profile_key_check';
      if (row.client_id !== 'scalelab') return 'heyreach_leads_client_id_check';
      if (!row.lead_id) return 'lead_id not null';
      if (!['push', 'webhook_email_match'].includes(row.source)) return 'heyreach_leads_source_check';
      return null;
    },
  },
};
const OUTREACH_STATUSES = ['queued', 'pushed', 'request_sent', 'accepted', 'messaged', 'replied', 'inmail_recommended', 'inmail_sent',
  'inmail_replied', 'not_accepted', 'suppressed', 'withdrawn'];
TABLES.linkedin_outreach = {
  key: 'lead_id',
  columns: { lead_id: 'text', client_id: 'text', linkedin_url: 'text', profile_key: 'text', arm: 'text', original_arm: 'text', arm_moved_at: 'ts', score: 'num', title: 'text',
    heyreach_campaign_id: 'text', heyreach_member_id: 'text', status: 'text', note_variant: 'text', note_text: 'text', pushed_at: 'ts',
    request_sent_at: 'ts', accepted_at: 'ts', message_sent_at: 'ts', inmail_recommended_at: 'ts', inmail_sent_at: 'ts',
    inmail_refunded_at: 'ts', replied_at: 'ts', not_accepted_at: 'ts', suppressed_at: 'ts', suppressed_reason: 'text',
    heyreach_stopped_at: 'ts', heyreach_stop_attempts: 'int', heyreach_stop_error: 'text', manual_stop_alert_at: 'ts', source_batch: 'text', created_at: 'ts', updated_at: 'ts' },
  defaults: now => ({ client_id: 'scalelab', original_arm: null, arm_moved_at: null, score: 0, title: '', heyreach_campaign_id: '', heyreach_member_id: '', status: 'queued',
    note_variant: '', note_text: '', pushed_at: null, request_sent_at: null, accepted_at: null, message_sent_at: null,
    inmail_recommended_at: null, inmail_sent_at: null, inmail_refunded_at: null, replied_at: null, not_accepted_at: null,
    suppressed_at: null, suppressed_reason: null, heyreach_stopped_at: null, heyreach_stop_attempts: 0, heyreach_stop_error: null, manual_stop_alert_at: null,
    source_batch: '', created_at: now, updated_at: now }),
  check(row) {
    if (!row.lead_id) return 'lead_id not null';
    if (row.client_id !== 'scalelab') return 'linkedin_outreach_client_id_check';
    if (!/^https:\/\/www\.linkedin\.com\/in\/[^/\s]+$/.test(String(row.linkedin_url))) return 'linkedin_outreach_linkedin_url_check';
    if (!/^linkedin\.com\/in\/[^/\s]+$/.test(String(row.profile_key))) return 'linkedin_outreach_profile_key_check';
    if (!['side_by_side', 're_engage'].includes(row.arm)) return 'linkedin_outreach_arm_check';
    if (!['side_by_side', 're_engage'].includes(row.original_arm)) return 'linkedin_outreach_original_arm_check';
    if (!OUTREACH_STATUSES.includes(row.status)) return 'linkedin_outreach_status_check';
    if (String(row.note_text || '').length > 300) return 'linkedin_outreach_note_text_check';
    if (row.heyreach_stop_attempts < 0) return 'linkedin_outreach_heyreach_stop_attempts_check';
    return null;
  },
  unique: ['profile_key'],
};
TABLES.linkedin_ledger = {
  key: 'day',
  columns: { day: 'date', client_id: 'text', requests_pushed: 'int', requests_sent: 'int', inmail_credits_used: 'int',
    inmail_credits_refunded: 'int', updated_at: 'ts' },
  defaults: now => ({ client_id: 'scalelab', requests_pushed: 0, requests_sent: 0, inmail_credits_used: 0, inmail_credits_refunded: 0, updated_at: now }),
  check(row) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(row.day))) return 'day is not a date';
    for (const counter of ['requests_pushed', 'requests_sent', 'inmail_credits_used', 'inmail_credits_refunded']) {
      if (!(Number.isInteger(row[counter]) && row[counter] >= 0)) return `linkedin_ledger_${counter}_check`;
    }
    return null;
  },
};
const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'or']);

class BadRequest extends Error {}

function cast(type, literal, column) {
  if (type === 'int') { if (!/^-?\d+$/.test(literal)) throw new BadRequest(`invalid integer for ${column}`); return Number(literal); }
  if (type === 'ts') { const ms = Date.parse(literal); if (!Number.isFinite(ms)) throw new BadRequest(`invalid timestamp for ${column}`); return ms; }
  if (type === 'bool') { if (!['true', 'false'].includes(literal)) throw new BadRequest(`invalid boolean for ${column}`); return literal === 'true'; }
  if (type === 'json') throw new BadRequest(`${column} cannot be filtered`);
  if (type === 'num') { if (!/^-?\d+(\.\d+)?$/.test(literal)) throw new BadRequest(`invalid number for ${column}`); return Number(literal); }
  if (type === 'date') { if (!/^\d{4}-\d{2}-\d{2}$/.test(literal)) throw new BadRequest(`invalid date for ${column}`); return literal; }
  return literal;
}
const cell = (type, value) => (value === null || value === undefined ? null
  : type === 'ts' ? Date.parse(value) : type === 'num' ? Number(value) : type === 'date' ? String(value).slice(0, 10) : value);

function parseCondition(table, column, expression) {
  const type = table.columns[column];
  if (!type) throw new BadRequest(`unknown column ${column}`);
  const dot = expression.indexOf('.');
  const op = dot === -1 ? expression : expression.slice(0, dot);
  const literal = dot === -1 ? '' : expression.slice(dot + 1);
  if (op === 'is') { if (literal !== 'null') throw new BadRequest('only is.null is supported'); return row => row[column] === null || row[column] === undefined; }
  if (op === 'in') {
    const list = literal.match(/^\((.*)\)$/s);
    if (!list) throw new BadRequest('in needs a parenthesised list');
    const values = list[1].split(',').map(item => cast(type, item, column));
    return row => { const value = cell(type, row[column]); return value !== null && values.includes(value); };
  }
  const compare = { eq: (a, b) => a === b, lt: (a, b) => a < b, lte: (a, b) => a <= b, gt: (a, b) => a > b, gte: (a, b) => a >= b }[op];
  if (!compare) throw new BadRequest(`unknown operator ${op}`);
  const wanted = cast(type, literal, column);
  return row => { const value = cell(type, row[column]); return value !== null && compare(value, wanted); };
}

function parseOr(table, expression) {
  const group = expression.match(/^\((.*)\)$/s);
  if (!group) throw new BadRequest('or needs a parenthesised list');
  if (/\b(and|or|not)\(/.test(group[1])) throw new BadRequest('nested logic is not supported by this double');
  // Split on commas outside an in.(...) list.
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of group[1]) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) { parts.push(current); current = ''; } else current += char;
  }
  parts.push(current);
  const tests = parts.map(part => { const dot = part.indexOf('.'); if (dot === -1) throw new BadRequest('malformed or condition'); return parseCondition(table, part.slice(0, dot), part.slice(dot + 1)); });
  return row => tests.some(test => test(row));
}

function createHeyReachPostgrestDouble() {
  const rows = { heyreach_events: new Map(), heyreach_leads: new Map(), linkedin_outreach: new Map(), linkedin_ledger: new Map() };
  const requests = [];
  const respond = (status, body) => ({ ok: status >= 200 && status < 300, status,
    json: async () => { if (body === undefined) throw new SyntaxError('Unexpected end of JSON input'); return body; },
    text: async () => (body === undefined ? '' : JSON.stringify(body)) });
  const copy = row => JSON.parse(JSON.stringify(row));

  function handle(url, options = {}) {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/^\/rest\/v1\/([a-z_]+)$/);
    const method = String(options.method || 'GET').toUpperCase();
    const headers = options.headers || {};
    requests.push({ method, table: match && match[1], query: parsed.search.slice(1), prefer: headers.Prefer || '', body: options.body ? JSON.parse(options.body) : undefined });
    if (headers.apikey !== SECRET || headers.Authorization !== `Bearer ${SECRET}`) return respond(401, { message: 'Invalid API key' });
    const table = match && TABLES[match[1]];
    if (!table) return respond(404, { message: 'relation does not exist' });
    const store = rows[match[1]];
    const prefer = String(headers.Prefer || '').split(',').map(item => item.trim());
    const representation = prefer.includes('return=representation');
    try {
      const tests = [];
      for (const [name, value] of parsed.searchParams) {
        if (name === 'or') tests.push(parseOr(table, value));
        else if (!RESERVED.has(name)) tests.push(parseCondition(table, name, value));
      }
      const matching = () => [...store.values()].filter(row => tests.every(test => test(row)));
      const now = new Date().toISOString();

      if (method === 'GET') {
        let result = matching();
        const order = parsed.searchParams.get('order');
        if (order) {
          const [column, direction = 'asc'] = order.split('.');
          if (!table.columns[column] || !['asc', 'desc'].includes(direction)) throw new BadRequest('bad order');
          result.sort((a, b) => { const x = cell(table.columns[column], a[column]); const y = cell(table.columns[column], b[column]);
            return (x < y ? -1 : x > y ? 1 : 0) * (direction === 'desc' ? -1 : 1); });
        }
        const limit = parsed.searchParams.get('limit');
        if (limit !== null) { if (!/^\d+$/.test(limit)) throw new BadRequest('bad limit'); result = result.slice(0, Number(limit)); }
        const select = parsed.searchParams.get('select');
        if (select && select !== '*') {
          const columns = select.split(',');
          for (const column of columns) if (!table.columns[column]) throw new BadRequest(`unknown column ${column}`);
          result = result.map(row => Object.fromEntries(columns.map(column => [column, row[column]])));
        }
        return respond(200, result.map(copy));
      }

      if (method === 'PATCH') {
        if (!tests.length) throw new BadRequest('UPDATE requires a WHERE clause');
        const patch = JSON.parse(options.body || '{}');
        for (const column of Object.keys(patch)) if (!table.columns[column]) throw new BadRequest(`unknown column ${column}`);
        const changed = [];
        for (const row of matching()) {
          const next = { ...row, ...patch };
          const violated = table.check(next);
          if (violated) throw new BadRequest(`violates check constraint ${violated}`);
          store.set(row[table.key], next);
          changed.push(next);
        }
        return representation ? respond(200, changed.map(copy)) : respond(204, undefined);
      }

      if (method === 'POST') {
        if (parsed.searchParams.get('on_conflict') !== table.key) throw new BadRequest('on_conflict must name the primary key');
        const payload = JSON.parse(options.body || 'null');
        const list = Array.isArray(payload) ? payload : [payload];
        const merge = prefer.includes('resolution=merge-duplicates');
        const ignore = prefer.includes('resolution=ignore-duplicates');
        const written = [];
        for (const object of list) {
          for (const column of Object.keys(object)) if (!table.columns[column]) throw new BadRequest(`unknown column ${column}`);
          const existing = store.get(object[table.key]);
          if (existing && ignore) continue;
          if (existing && !merge) return respond(409, { message: 'duplicate key value violates unique constraint' });
          const next = existing ? { ...existing, ...object } : { ...table.defaults(now), ...object };
          const violated = table.check(next);
          if (violated) throw new BadRequest(`violates check constraint ${violated}`);
          for (const column of table.unique || []) {
            if ([...store.values()].some(other => other[table.key] !== next[table.key] && other[column] === next[column])) {
              return respond(409, { message: `duplicate key value violates unique constraint on ${column}` });
            }
          }
          store.set(next[table.key], next);
          written.push(next);
        }
        return representation ? respond(201, written.map(copy)) : respond(201, undefined);
      }
      return respond(405, { message: 'method not allowed' });
    } catch (error) {
      if (error instanceof BadRequest) return respond(400, { message: error.message });
      throw error;
    }
  }

  return {
    rows, requests, secret: SECRET,
    env: { SUPABASE_URL: URL_BASE, SUPABASE_SECRET_KEY: SECRET },
    fetchImpl: async (url, options) => handle(url, options),
  };
}

module.exports = { createHeyReachPostgrestDouble, SECRET };
