'use strict';
// HeyReach (LinkedIn) integration for ScaleLab: API client, webhook
// authentication, idempotent event handling, the reply path (hold, classify,
// suppress, task, alert), the list push and the dashboard read model.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { createHeyReachClient, heyreachConfig, HeyReachError } = require('../integrations/heyreach-client');
const {
  verifyWebhookAuth, normalizeEventType, profileKey, profileUrlFromKey, ownReplyText, normalizeWebhookEvent, eventKey,
  timelineActivity, replyTaskActivity, alertIntent, TIMELINE_EVENT_TYPES, REPLY_TASK_EVENT, SUPPORTED_EVENTS,
} = require('../integrations/heyreach-events');
const {
  receiveHeyReachEvent, processStoredEvent, retryUnfinishedEvents, dispatchLinkedInAlerts, createLeadActions,
  holdPlan, heldUntilCleared, OPT_OUT_TAG,
} = require('../integrations/heyreach-webhook');
const { parseCsv, rowsFromCsv, planPush, planDigest, toHeyReachLead, executePush, SKIP } = require('../integrations/heyreach-push');
const { registerHeyReachWebhookRoute, registerHeyReachDashboardRoutes, buildOverview } = require('../integrations/heyreach-routes');
const { KeyedLock } = require('../integrations/smartlead-safety');
const { createHeyReachStore, MAX_AUTO_ATTEMPTS } = require('../integrations/heyreach-store');
const { createHeyReachPostgrestDouble } = require('../test-support/heyreach-postgrest-double');
const { classifyReply } = require('../integrations/reply-classifier');
const { sendSuppressionReason } = require('../integrations/pipeline-state');
const { pacificParts, nextAlertTime } = require('../integrations/scalelab-fast-reply');
const { SAFETY_NOTE_MARKERS } = require('../integrations/outreach-state');
const { REPLY_TYPES, normalizeStoredActivity } = require('../integrations/activity-timeline');
const { CONTENT_BEARING_TYPES } = require('../integrations/supabase-timeline');
const { WORKSPACE_IDS, navigationFor } = require('../integrations/clients/navigation');
const { getClient } = require('../integrations/clients/registry');

const root = path.join(__dirname, '..');
const SECRET = 'heyreach-test-secret-0123456789abcdef';
const API_KEY = 'heyreach-test-key-never-logged-0123456789';
const ON = { HEYREACH_ENABLED: 'true', HEYREACH_API_KEY: API_KEY, HEYREACH_WEBHOOK_SECRET: SECRET };
const silent = { warn() {}, log() {}, error() {} };

// ── fixtures ────────────────────────────────────────────────────────────────

const jsonResponse = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: name => headers[name.toLowerCase()] ?? null },
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});

function fakeApi(handler) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url, method: options.method, headers: options.headers, body: options.body ? JSON.parse(options.body) : undefined };
    calls.push(call);
    return handler(call, calls.length);
  };
  return { calls, fetchImpl };
}

const lead = (overrides = {}) => ({
  id: 'L1', company: 'Acme Staffing', contactName: 'Anna Lee', email: 'anna@acme-staffing.example', stage: 'Done',
  emailStatus: 'done', emailStep: '3', lastEmailedAt: '2026-10-01T15:00:00.000Z', notes: '', campaign: 'Industrial Campaign 3',
  campaign_notes: '', clientId: 'scalelab', ...overrides,
});

function payload(type, overrides = {}) {
  return {
    event_type: type, timestamp: '2026-12-01T18:00:05Z', correlation_id: crypto.randomUUID(), conversation_id: 'conv-1',
    campaign: { id: 48213, name: 'LinkedIn Reengage Dec', status: 1 },
    sender: { id: 7606, full_name: 'Owner Person' },
    lead: { id: '724131259', profile_url: 'https://www.linkedin.com/in/Anna-Lee/', first_name: 'Anna', last_name: 'Lee', full_name: 'Anna Lee',
      company_name: 'Acme Staffing', position: 'Owner', email_address: null, custom_email: null, enriched_email: null, lists: [] },
    ...overrides,
  };
}
const replyPayload = (message, overrides = {}) => payload('message_reply_received', {
  recent_messages: [
    { creation_time: '2026-12-01T17:00:00Z', message: 'Hi Anna, quick note. Reply STOP to unsubscribe from these messages.', is_reply: false },
    { creation_time: '2026-12-01T18:00:00Z', message, is_reply: true },
  ], ...overrides });

/** In-memory heyreach_events / heyreach_leads with the store's compare-and-set semantics. */
function fakeStore() {
  const events = new Map();
  const leadMap = new Map();
  const matches = (row, expect) => Object.entries(expect).every(([column, value]) => (value === null ? row[column] == null
    : Array.isArray(value) ? value.includes(row[column]) : String(row[column]) === String(value)));
  const copy = row => (row ? JSON.parse(JSON.stringify(row)) : null);
  return {
    events, leadMap, transitions: 0,
    async insertEvent(row) {
      if (events.has(row.event_key)) return { row: copy(events.get(row.event_key)), created: false };
      events.set(row.event_key, { steps: {}, attempts: 0, orphan: false, lead_id: null, matched_by: null, classification: null,
        task_status: null, alert_status: null, alert_attempts: 0, updated_at: new Date().toISOString(), ...row });
      return { row: copy(events.get(row.event_key)), created: true };
    },
    async getEvent(key) { return copy(events.get(key)); },
    async transition(key, expect, patch) {
      const row = events.get(key);
      if (!row || !matches(row, expect)) return null;
      Object.assign(row, patch, { updated_at: new Date().toISOString() });
      this.transitions += 1;
      return copy(row);
    },
    async getLeadMap(key) { return copy(leadMap.get(key)); },
    async insertLeadMapIfAbsent(row) { if (leadMap.has(row.profile_key)) return null; leadMap.set(row.profile_key, { ...row }); return copy(row); },
    async upsertLeadMap(rows) { for (const row of rows) leadMap.set(row.profile_key, { ...row }); return rows; },
    async listLeadMap() { return [...leadMap.values()].map(copy); },
    async listEvents() { return [...events.values()].map(copy).sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at))); },
    async listUnfinished({ staleBefore }) {
      return [...events.values()].filter(row => ['received', 'failed'].includes(row.status)
        || (row.status === 'processing' && String(row.updated_at) < staleBefore)).map(copy);
    },
    async countUnfinished() {
      const rows = [...events.values()].filter(row => row.status !== 'processed');
      return { total: rows.length, failed: rows.filter(row => row.status === 'failed').length, exhausted: 0 };
    },
    async listAlertsDue(now) {
      return [...events.values()].filter(row => ['pending', 'queued'].includes(row.alert_status)
        && (!row.alert_send_after || Date.parse(row.alert_send_after) <= new Date(now).getTime())).map(copy);
    },
  };
}

/** A CRM double: canonical leads, the Suppression list and the activity ledger, with the real classifier's rules. */
function fakeCrm({ leads = [lead()], at = '2026-12-01T18:00:10Z', env = { SCALELAB_FAST_REPLY_ENABLED: 'true', SCALELAB_REPLY_SMS_ENABLED: 'true' } } = {}) {
  const store = fakeStore();
  const byId = new Map(leads.map(item => [item.id, { ...item }]));
  const log = [];        // ordered record of every side effect
  const crm = { store, byId, log, suppression: new Map(), ledger: [], sms: [], failReads: false, dropWrites: false, classifyCalls: [] };
  const readLead = async id => {
    if (crm.failReads) throw new Error('canonical lead read failed (HTTP 503)');
    return byId.has(id) ? { ...byId.get(id) } : null;
  };
  const writeLead = async (id, patch, options = {}) => {
    log.push({ op: 'writeLead', id, fields: Object.keys(patch).sort(), resumeIntent: options.resumeIntent === true });
    if (!crm.dropWrites) Object.assign(byId.get(id), patch);
  };
  crm.deps = {
    store, locks: new KeyedLock(), env, now: () => new Date(at), log: line => log.push({ op: 'log', line }),
    getLeadById: readLead,
    getLeadByEmail: async email => {
      if (crm.failReads) throw new Error('canonical lead read failed (HTTP 503)');
      const found = [...byId.values()].filter(item => item.email === email);
      return found.length > 1 ? { ambiguous: true } : found.length ? { ...found[0] } : null;
    },
    ...createLeadActions({ readLead, writeLead }),
    addSuppression: async (email, reason, company, source) => { log.push({ op: 'suppress', email, reason, source }); crm.suppression.set(email, { reason, source }); },
    appendTimeline: async (event, { checkExisting = false } = {}) => {
      if (checkExisting && crm.ledger.some(row => row.eventId === event.eventId)) return;
      log.push({ op: 'timeline', eventType: event.eventType, checkExisting });
      crm.ledger.push(event);
    },
    classify: async ({ text, lead: who }) => {
      crm.classifyCalls.push(text);
      return classifyReply({ provider: 'heyreach', lead: who, subject: '', plainTextReply: text, apiKey: '' });
    },
    sendSms: async text => { crm.sms.push(text); return { sent: true, id: 'sms-1' }; },
    notify: async () => ({ sent: false, reason: 'push_unconfigured' }),
  };
  return crm;
}

async function withApp(configure, run) {
  const app = express();
  configure(app);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try { await run(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise(resolve => server.close(resolve)); }
}

// ── API client ──────────────────────────────────────────────────────────────

test('client: the kill switch defaults off and no request leaves the process', async () => {
  assert.equal(heyreachConfig({}).enabled, false);
  assert.equal(heyreachConfig({ HEYREACH_ENABLED: 'TRUE' }).enabled, false, 'only the exact string "true" turns it on');
  assert.equal(heyreachConfig({ HEYREACH_ENABLED: '1' }).enabled, false);
  for (const env of [{ HEYREACH_API_KEY: API_KEY }, { HEYREACH_ENABLED: 'false', HEYREACH_API_KEY: API_KEY }]) {
    const api = fakeApi(() => jsonResponse(200, {}));
    const client = createHeyReachClient({ env, fetchImpl: api.fetchImpl });
    for (const call of [() => client.checkApiKey(), () => client.listCampaigns(), () => client.findCampaignByName('x'),
      () => client.addLeadsToCampaign(1, [{ profileUrl: 'https://www.linkedin.com/in/a' }])]) {
      await assert.rejects(call, error => error instanceof HeyReachError && error.code === 'INTEGRATION_DISABLED');
    }
    assert.equal(api.calls.length, 0);
  }
  const api = fakeApi(() => jsonResponse(200, {}));
  await assert.rejects(() => createHeyReachClient({ env: { HEYREACH_ENABLED: 'true' }, fetchImpl: api.fetchImpl }).checkApiKey(),
    error => error.code === 'CONFIGURATION_ERROR');
  assert.equal(api.calls.length, 0, 'enabled without a key still makes no request');
});

test('client: lists campaigns with the key in X-API-KEY only, and pages until the total is read', async () => {
  const api = fakeApi(call => {
    const { offset, limit } = call.body;
    const items = Array.from({ length: offset === 0 ? 100 : 30 }, (_, i) => ({ id: offset + i + 1, name: `Campaign ${offset + i + 1}`, status: 'IN_PROGRESS', campaignAccountIds: [5] }));
    assert.equal(limit, 100);
    return jsonResponse(200, { totalCount: 130, items });
  });
  const client = createHeyReachClient({ env: ON, fetchImpl: api.fetchImpl });
  const campaigns = await client.listCampaigns();
  assert.equal(campaigns.length, 130);
  assert.deepEqual(campaigns[0], { id: '1', name: 'Campaign 1', status: 'IN_PROGRESS', createdAt: '', accountIds: ['5'], listId: '', listName: '' });
  assert.equal(api.calls.length, 2);
  for (const call of api.calls) {
    assert.equal(call.url, 'https://api.heyreach.io/api/public/campaign/GetAll');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['X-API-KEY'], API_KEY);
    assert.ok(!call.url.includes(API_KEY) && !JSON.stringify(call.body).includes(API_KEY), 'the key is a header, never in the URL or body');
  }
});

test('client: a campaign is found by its exact name; none and several are refused', async () => {
  const items = [{ id: 11, name: 'LinkedIn Reengage Dec' }, { id: 12, name: 'LinkedIn Reengage Dec 2' }, { id: 13, name: 'Dup' }, { id: 14, name: 'dup ' }];
  const api = fakeApi(() => jsonResponse(200, { totalCount: items.length, items }));
  const client = createHeyReachClient({ env: ON, fetchImpl: api.fetchImpl });
  assert.equal((await client.findCampaignByName('  linkedin reengage dec ')).id, '11');
  assert.equal(api.calls[0].body.keyword, 'linkedin reengage dec');
  await assert.rejects(() => client.findCampaignByName('Nothing'), error => error.code === 'CAMPAIGN_NOT_FOUND');
  await assert.rejects(() => client.findCampaignByName('dup'), error => error.code === 'CAMPAIGN_AMBIGUOUS');
});

test('client: 429 and 5xx are retried with backoff, Retry-After is honoured, 4xx is not retried', async () => {
  const sleeps = [];
  const sleep = async ms => { sleeps.push(ms); };
  let api = fakeApi((_call, n) => (n === 1 ? jsonResponse(429, { detail: 'slow down' }, { 'retry-after': '7' }) : n === 2 ? jsonResponse(503, {}) : jsonResponse(200, { totalCount: 0, items: [] })));
  let client = createHeyReachClient({ env: ON, fetchImpl: api.fetchImpl, sleep, baseDelayMs: 100 });
  assert.deepEqual(await client.listCampaigns(), []);
  assert.equal(api.calls.length, 3);
  assert.deepEqual(sleeps, [7000, 200], 'Retry-After for the 429, exponential backoff for the 503');

  api = fakeApi(() => jsonResponse(400, { errorMessage: 'Campaign must be active' }));
  client = createHeyReachClient({ env: ON, fetchImpl: api.fetchImpl, sleep });
  await assert.rejects(() => client.addLeadsToCampaign(5, [{ profileUrl: 'https://www.linkedin.com/in/a' }]),
    error => error.code === 'VALIDATION_ERROR' && error.status === 400 && /Campaign must be active/.test(error.message));
  assert.equal(api.calls.length, 1, 'a validation error is final');

  api = fakeApi(() => jsonResponse(401, { title: 'Unauthorized' }));
  client = createHeyReachClient({ env: ON, fetchImpl: api.fetchImpl, sleep });
  await assert.rejects(() => client.checkApiKey(), error => error.code === 'AUTHENTICATION_ERROR' && !error.message.includes(API_KEY));
  assert.equal(api.calls.length, 1);

  api = fakeApi(() => { throw Object.assign(new Error(`connect failed with key ${API_KEY}`), { name: 'TypeError' }); });
  client = createHeyReachClient({ env: ON, fetchImpl: api.fetchImpl, sleep, maxRetries: 2 });
  await assert.rejects(() => client.checkApiKey(), error => error.code === 'NETWORK_ERROR' && !error.message.includes(API_KEY));
  assert.equal(api.calls.length, 3, 'one attempt plus two retries, then it gives up');
});

test('client: requests are held to the per-minute limit', async () => {
  let clock = 1_000_000;
  const sleeps = [];
  const sleep = async ms => { sleeps.push(ms); clock += ms; };
  const api = fakeApi(() => jsonResponse(200, {}));
  const client = createHeyReachClient({ env: { ...ON, HEYREACH_MAX_REQUESTS_PER_MINUTE: '2' }, fetchImpl: api.fetchImpl, sleep, now: () => clock });
  await Promise.all([client.checkApiKey(), client.checkApiKey(), client.checkApiKey()]);
  assert.equal(api.calls.length, 3);
  assert.deepEqual(sleeps, [60000], 'the third request waits for the window to move');
  assert.equal(heyreachConfig({ HEYREACH_MAX_REQUESTS_PER_MINUTE: '9000' }).requestsPerMinute, 300, 'never above the HeyReach limit');
  assert.equal(heyreachConfig({}).requestsPerMinute, 120);
});

test('client: leads are added by LinkedIn URL in requests of at most 100, never resuming a campaign', async () => {
  const api = fakeApi(call => jsonResponse(200, { addedLeadsCount: call.body.accountLeadPairs.length - 1, updatedLeadsCount: 1, failedLeadsCount: 0 }));
  const client = createHeyReachClient({ env: ON, fetchImpl: api.fetchImpl });
  const leads = Array.from({ length: 230 }, (_, i) => toHeyReachLead({ profileUrl: `https://www.linkedin.com/in/person-${i}`,
    firstName: 'A', lastName: 'B', company: 'Acme', email: `p${i}@acme.example` }));
  const totals = await client.addLeadsToCampaign('48213', leads);
  assert.deepEqual(totals, { added: 227, updated: 3, failed: 0, requests: 3 });
  assert.deepEqual(api.calls.map(call => call.body.accountLeadPairs.length), [100, 100, 30]);
  const body = api.calls[0].body;
  assert.equal(api.calls[0].url, 'https://api.heyreach.io/api/public/campaign/AddLeadsToCampaignV2');
  assert.equal(body.campaignId, 48213);
  assert.equal(body.resumeFinishedCampaign, false);
  assert.equal(body.resumePausedCampaign, false);
  assert.deepEqual(body.accountLeadPairs[0], { lead: { profileUrl: 'https://www.linkedin.com/in/person-0', firstName: 'A', lastName: 'B',
    companyName: 'Acme', emailAddress: 'p0@acme.example',
    customUserFields: [{ name: 'first_name', value: 'A' }, { name: 'last_name', value: 'B' }, { name: 'company', value: 'Acme' }, { name: 'email', value: 'p0@acme.example' }] } });

  const withAccount = fakeApi(() => jsonResponse(200, { addedLeadsCount: 1 }));
  await createHeyReachClient({ env: ON, fetchImpl: withAccount.fetchImpl }).addLeadsToCampaign(5, [leads[0]], { linkedInAccountId: 123 });
  assert.equal(withAccount.calls[0].body.accountLeadPairs[0].linkedInAccountId, 123);

  const refused = fakeApi(() => jsonResponse(200, {}));
  const strict = createHeyReachClient({ env: ON, fetchImpl: refused.fetchImpl });
  await assert.rejects(() => strict.addLeadsToCampaign(5, [{ profileUrl: 'https://example.com/in/x' }]), error => error.code === 'VALIDATION_ERROR');
  await assert.rejects(() => strict.addLeadsToCampaign(5, [{ profileUrl: 'https://www.linkedin.com/in/x', customUserFields: [{ name: 'bad name', value: '1' }] }]),
    error => error.code === 'VALIDATION_ERROR');
  await assert.rejects(() => strict.addLeadsToCampaign('abc', leads.slice(0, 1)), error => error.code === 'VALIDATION_ERROR');
  assert.equal(refused.calls.length, 0, 'an invalid batch is refused before any request');
});

// ── webhook authentication ──────────────────────────────────────────────────

test('webhook auth: token, header, bearer and signature are accepted; anything else is refused', () => {
  const rawBody = Buffer.from('{"event_type":"connection_request_sent"}');
  const signature = crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
  assert.deepEqual(verifyWebhookAuth({ rawBody, query: { token: SECRET }, secret: SECRET }), { ok: true, method: 'token' });
  assert.deepEqual(verifyWebhookAuth({ rawBody, headers: { 'x-heyreach-secret': SECRET }, secret: SECRET }), { ok: true, method: 'header' });
  assert.deepEqual(verifyWebhookAuth({ rawBody, headers: { authorization: `Bearer ${SECRET}` }, secret: SECRET }), { ok: true, method: 'header' });
  assert.deepEqual(verifyWebhookAuth({ rawBody, headers: { 'x-heyreach-signature': `sha256=${signature}` }, secret: SECRET }), { ok: true, method: 'signature' });

  assert.equal(verifyWebhookAuth({ rawBody, secret: SECRET }).ok, false);
  assert.equal(verifyWebhookAuth({ rawBody, query: { token: SECRET.slice(0, -1) }, secret: SECRET }).ok, false);
  assert.equal(verifyWebhookAuth({ rawBody, query: { token: `${SECRET}x` }, secret: SECRET }).ok, false);
  assert.equal(verifyWebhookAuth({ rawBody, headers: { 'x-heyreach-secret': 'wrong' }, secret: SECRET }).ok, false);
  assert.equal(verifyWebhookAuth({ rawBody: Buffer.from('{"tampered":true}'), headers: { 'x-heyreach-signature': signature }, secret: SECRET }).ok, false);
  // A bad signature is not rescued by a good token: the strongest credential presented decides.
  assert.equal(verifyWebhookAuth({ rawBody, headers: { 'x-heyreach-signature': 'deadbeef' }, query: { token: SECRET }, secret: SECRET }).ok, false);
});

test('webhook auth: with no secret configured every delivery is refused', () => {
  for (const secret of [undefined, '', 'short', '   ']) {
    assert.deepEqual(verifyWebhookAuth({ rawBody: Buffer.alloc(0), query: { token: secret || '' }, secret }), { ok: false, reason: 'secret_unconfigured' });
    assert.equal(verifyWebhookAuth({ rawBody: Buffer.alloc(0), headers: { 'x-heyreach-secret': String(secret || '') }, secret }).ok, false);
  }
});

// ── events ──────────────────────────────────────────────────────────────────

test('events: only the four requested event types are handled, in any spelling', () => {
  assert.deepEqual([...SUPPORTED_EVENTS].sort(), ['connection_request_accepted', 'connection_request_sent', 'inmail_reply_received', 'message_reply_received']);
  for (const spelling of ['CONNECTION_REQUEST_SENT', 'Connection Request Sent', 'connection-request-sent', 'connection_request_sent']) {
    assert.equal(normalizeEventType(spelling), 'connection_request_sent');
  }
  for (const [type, activity] of [['Connection Request Accepted', 'linkedin_connection_request_accepted'], ['Message Reply Received', 'linkedin_message_reply'],
    ['InMail Reply Received', 'linkedin_inmail_reply']]) {
    const event = normalizeWebhookEvent(payload(type));
    assert.equal(event.supported, true);
    assert.equal(event.activityType, activity);
  }
  for (const other of ['message_sent', 'every_message_reply_received', 'campaign_completed', 'voice_note_received', '', undefined]) {
    assert.equal(normalizeWebhookEvent(payload(other)).supported, false);
  }
  assert.equal(normalizeWebhookEvent(null).supported, false);
  assert.equal(normalizeWebhookEvent([]).supported, false);
});

test('events: a LinkedIn profile URL reduces to one key whatever its spelling', () => {
  for (const url of ['https://www.linkedin.com/in/Anna-Lee/', 'http://linkedin.com/in/anna-lee', 'linkedin.com/in/anna-lee?utm_source=x#top',
    'https://ca.linkedin.com/in/anna-lee/', 'HTTPS://WWW.LINKEDIN.COM/in/ANNA-LEE']) {
    assert.equal(profileKey(url), 'linkedin.com/in/anna-lee', url);
  }
  for (const url of ['', null, 'https://www.linkedin.com/company/acme', 'https://www.linkedin.com/sales/lead/ACwAA', 'https://evil.example/in/anna-lee',
    'https://linkedin.com.evil.example/in/anna-lee', 'https://www.linkedin.com/in/', 'javascript:alert(1)', 'https://www.linkedin.com/in/a/b']) {
    assert.equal(profileKey(url), '', String(url));
  }
  assert.equal(profileUrlFromKey('linkedin.com/in/anna-lee'), 'https://www.linkedin.com/in/anna-lee');
  assert.equal(profileUrlFromKey('evil.example/in/x'), '');
});

test('events: the reply text is the prospect\'s own words, never ours', () => {
  // Our own message says "unsubscribe"; classifying it would manufacture an opt-out.
  const own = ownReplyText(replyPayload('Sounds good, send details').recent_messages);
  assert.equal(own.text, 'Sounds good, send details');
  assert.equal(own.at, '2026-12-01T18:00:00.000Z');
  // Several messages in a row from the prospect are one reply; an older exchange is not part of it.
  const run = ownReplyText([
    { creation_time: '2026-11-01T10:00:00Z', message: 'old reply: not interested', is_reply: true },
    { creation_time: '2026-11-02T10:00:00Z', message: 'our follow-up', is_reply: false },
    { creation_time: '2026-12-01T10:00:00Z', message: 'Actually yes.', is_reply: true },
    { creation_time: '2026-12-01T10:01:00Z', message: 'Call me Tuesday.', is_reply: true },
  ]);
  assert.equal(run.text, 'Actually yes.\nCall me Tuesday.');
  // Our message is the newest row: the newest reply is still the only text read.
  assert.equal(ownReplyText([{ creation_time: '2026-12-01T10:00:00Z', message: 'Please stop', is_reply: true },
    { creation_time: '2026-12-01T11:00:00Z', message: 'our note with unsubscribe wording', is_reply: false }]).text, 'Please stop');
  assert.equal(ownReplyText([{ message: 'only ours, unsubscribe', is_reply: false }]).text, '');
  assert.equal(ownReplyText(undefined).text, '');
  // A voice note is read from its transcript.
  assert.equal(ownReplyText([{ creation_time: '2026-12-01T10:00:00Z', message: '', is_reply: true, voice_note: { transcript: 'Happy to talk' } }]).text, 'Happy to talk');
});

test('events: one key per real-world event, however it is delivered', () => {
  const first = normalizeWebhookEvent(payload('connection_request_sent'), { receivedAt: new Date('2026-12-01T18:00:10Z') });
  const again = normalizeWebhookEvent(payload('connection_request_sent', { timestamp: '2026-12-01T19:30:00Z' }), { receivedAt: new Date('2026-12-02T00:00:00Z') });
  assert.equal(eventKey(first), eventKey(again), 'a new correlation id, timestamp or receive time is the same connection request');
  assert.match(eventKey(first), /^[0-9a-f]{64}$/);
  const other = payload('connection_request_sent');
  other.lead.profile_url = 'https://www.linkedin.com/in/someone-else';
  assert.notEqual(eventKey(first), eventKey(normalizeWebhookEvent(other)));
  assert.notEqual(eventKey(first), eventKey(normalizeWebhookEvent(payload('connection_request_sent', { campaign: { id: 999, name: 'Other' } }))));
  assert.notEqual(eventKey(first), eventKey(normalizeWebhookEvent(payload('connection_request_accepted'))));

  const reply = normalizeWebhookEvent(replyPayload('Sure'));
  assert.equal(eventKey(reply), eventKey(normalizeWebhookEvent(replyPayload('Sure', { timestamp: '2026-12-01T20:00:00Z' }))), 'a redelivered reply');
  assert.notEqual(eventKey(reply), eventKey(normalizeWebhookEvent(replyPayload('Something else'))), 'a different message');
  // No timestamp anywhere: the key does not depend on when we happened to receive it.
  const bare = () => payload('message_reply_received', { timestamp: undefined, recent_messages: [{ message: 'hello', is_reply: true }] });
  assert.equal(eventKey(normalizeWebhookEvent(bare(), { receivedAt: new Date('2026-12-01T00:00:00Z') })),
    eventKey(normalizeWebhookEvent(bare(), { receivedAt: new Date('2026-12-05T00:00:00Z') })));
});

test('events: emails are read from the lead and its list custom fields, the address this CRM pushed first', () => {
  const event = normalizeWebhookEvent(payload('connection_request_accepted', { lead: { profile_url: 'https://www.linkedin.com/in/anna-lee',
    email_address: ' Anna@Acme-Staffing.example ', custom_email: 'not-an-email', enriched_email: 'found-by-heyreach@elsewhere.example',
    lists: [{ name: 'L', id: 1, custom_fields: { email: 'Pushed@Acme-Staffing.example', company: 'x' } }] } }));
  assert.deepEqual(event.lead.emails, ['pushed@acme-staffing.example', 'anna@acme-staffing.example', 'found-by-heyreach@elsewhere.example']);
  assert.deepEqual(normalizeWebhookEvent(payload('connection_request_sent')).lead.emails, []);
});

// ── webhook pipeline ────────────────────────────────────────────────────────

test('pipeline: a connection event is matched by LinkedIn URL and logged once on the lead timeline (channel linkedin)', async () => {
  const crm = fakeCrm();
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  const before = JSON.stringify(crm.byId.get('L1'));
  const result = await receiveHeyReachEvent(payload('connection_request_sent'), crm.deps);
  assert.equal(result.status, 'processed');
  assert.equal(result.matchedBy, 'linkedin_url');
  assert.equal(crm.ledger.length, 1);
  const [row] = crm.ledger;
  assert.equal(row.eventType, 'linkedin_connection_request_sent');
  assert.equal(row.leadId, 'CE-L1');
  assert.equal(row.sourceLeadId, 'L1');
  assert.equal(row.email, 'anna@acme-staffing.example');
  assert.match(row.eventId, /^heyreach:[0-9a-f]{40}$/);
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.channel, 'linkedin');
  assert.equal(metadata.provider, 'heyreach');
  assert.equal(metadata.clientId, 'scalelab');
  assert.equal(metadata.heyreachCampaignName, 'LinkedIn Reengage Dec');
  assert.equal(metadata.matchedBy, 'linkedin_url');
  assert.equal(JSON.stringify(crm.byId.get('L1')), before, 'a connection event never changes the lead');
  assert.equal(crm.log.filter(item => item.op === 'writeLead' || item.op === 'suppress').length, 0);
  assert.equal(crm.sms.length, 0);

  // Redelivered three more times, with new correlation ids: nothing happens again.
  for (let i = 0; i < 3; i += 1) assert.equal((await receiveHeyReachEvent(payload('connection_request_sent'), crm.deps)).status, 'already_processed');
  assert.equal(crm.ledger.length, 1);
  assert.equal(crm.store.events.size, 1);
  const stored = [...crm.store.events.values()][0];
  assert.equal(stored.status, 'processed');
  assert.equal(stored.lead_id, 'L1');
  assert.equal(stored.attempts, 1);

  // The acceptance is its own event.
  assert.equal((await receiveHeyReachEvent(payload('connection_request_accepted'), crm.deps)).status, 'processed');
  assert.deepEqual(crm.ledger.map(item => item.eventType), ['linkedin_connection_request_sent', 'linkedin_connection_request_accepted']);
});

test('pipeline: with no URL mapping the lead is matched by email, and the profile is remembered', async () => {
  const crm = fakeCrm();
  const body = payload('connection_request_accepted');
  body.lead.email_address = 'Anna@Acme-Staffing.example';
  const result = await receiveHeyReachEvent(body, crm.deps);
  assert.equal(result.matchedBy, 'email');
  assert.equal(JSON.parse(crm.ledger[0].metadata).matchedBy, 'email');
  assert.deepEqual({ ...crm.store.leadMap.get('linkedin.com/in/anna-lee') }, { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1',
    email: 'anna@acme-staffing.example', heyreach_campaign_id: '48213', heyreach_campaign_name: 'LinkedIn Reengage Dec', source: 'webhook_email_match' });
  // The next event carries no address and matches by URL.
  assert.equal((await receiveHeyReachEvent(payload('connection_request_sent'), crm.deps)).matchedBy, 'linkedin_url');
});

test('pipeline: the LinkedIn URL is tried before the email', async () => {
  const crm = fakeCrm({ leads: [lead(), lead({ id: 'L2', email: 'other@acme-staffing.example', contactName: 'Other Person' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  const body = payload('connection_request_sent');
  body.lead.email_address = 'other@acme-staffing.example';
  const result = await receiveHeyReachEvent(body, crm.deps);
  assert.equal(result.leadId, 'L1');
  assert.equal(result.matchedBy, 'linkedin_url');
});

test('pipeline: an unknown lead is stored as an orphan and nothing in the CRM is touched', async () => {
  const crm = fakeCrm();
  const body = payload('connection_request_sent');
  body.lead.profile_url = 'https://www.linkedin.com/in/stranger';
  body.lead.email_address = 'stranger@nowhere.example';
  const result = await receiveHeyReachEvent(body, crm.deps);
  assert.equal(result.status, 'processed');
  assert.equal(result.orphan, 'no_match');
  const stored = [...crm.store.events.values()][0];
  assert.equal(stored.orphan, true);
  assert.equal(stored.orphan_reason, 'no_match');
  assert.equal(stored.lead_id, null);
  assert.equal(stored.status, 'processed');
  assert.equal(crm.ledger.length, 0);
  assert.equal(crm.log.filter(item => item.op !== 'log').length, 0);
  assert.equal((await receiveHeyReachEvent(body, crm.deps)).status, 'already_processed');

  // A reply from an unknown person: still an orphan, no task, no alert, no lead write.
  const reply = replyPayload('Tell me more');
  reply.lead.profile_url = 'https://www.linkedin.com/in/stranger';
  assert.equal((await receiveHeyReachEvent(reply, crm.deps)).orphan, 'no_match');
  const orphanReply = [...crm.store.events.values()].find(row => row.event_type === 'message_reply_received');
  assert.equal(orphanReply.task_status, null);
  assert.equal(orphanReply.alert_status, null);
  assert.equal(crm.sms.length, 0);
});

test('pipeline: another client\'s lead is never matched', async () => {
  const crm = fakeCrm({ leads: [lead({ id: 'J1', clientId: 'jole', email: 'buyer@plant.example' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'J1', source: 'push' });
  const body = replyPayload('unsubscribe');
  body.lead.email_address = 'buyer@plant.example';
  const result = await receiveHeyReachEvent(body, crm.deps);
  assert.equal(result.orphan, 'not_scalelab', 'neither the mapping nor the address may attach a ScaleLab event to another client\'s lead');
  assert.equal(crm.log.filter(item => item.op === 'writeLead').length, 0);
  assert.equal(crm.byId.get('J1').notes, '');
  assert.equal(crm.ledger.length, 0);

  // One address on two leads: nobody is guessed. The opt-out still reaches the global list.
  const shared = fakeCrm({ leads: [lead({ id: 'A', email: 'shared@x.example' }), lead({ id: 'B', email: 'shared@x.example', clientId: 'jole' })] });
  const ambiguous = replyPayload('unsubscribe');
  ambiguous.lead.profile_url = 'https://www.linkedin.com/in/shared-person';
  ambiguous.lead.email_address = 'shared@x.example';
  assert.equal((await receiveHeyReachEvent(ambiguous, shared.deps)).orphan, 'ambiguous_email');
  assert.equal(shared.log.filter(item => item.op === 'writeLead').length, 0);
  assert.equal(shared.suppression.has('shared@x.example'), true);
});

test('pipeline: a reply holds the lead first, then classifies, logs, creates a task and queues one alert', async () => {
  const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', notes: 'met at expo' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  const result = await receiveHeyReachEvent(replyPayload('Sounds good, can you send details?'), crm.deps);
  assert.equal(result.status, 'processed');
  assert.equal(result.reply, true);
  assert.equal(result.classification, 'QUESTION');
  assert.equal(result.optOut, '');

  // Order: the hold is written before anything else happens.
  const ops = crm.log.filter(item => item.op !== 'log').map(item => item.op + (item.eventType ? `:${item.eventType}` : ''));
  assert.deepEqual(ops, ['writeLead', 'timeline:linkedin_message_reply', 'timeline:linkedin_reply_task']);
  assert.deepEqual(crm.log[0], { op: 'writeLead', id: 'L1', fields: ['notes'], resumeIntent: false });

  const after = crm.byId.get('L1');
  assert.equal(after.notes, '[MANUAL HOLD] met at expo');
  assert.equal(after.stage, 'Contacted', 'a reply that is not an opt-out changes notes only');
  assert.equal(after.emailStatus, 'emailed');
  assert.equal(sendSuppressionReason(after, { suppressedEmails: new Set() }), '[MANUAL HOLD]', 'every send gate now refuses this lead');
  assert.equal(crm.suppression.size, 0);

  // Only the prospect's words reached the classifier: our own message mentions "unsubscribe".
  assert.deepEqual(crm.classifyCalls, ['Sounds good, can you send details?']);

  const [replyRow, taskRow] = crm.ledger;
  assert.equal(replyRow.content, 'Sounds good, can you send details?');
  assert.equal(replyRow.occurredAt, '2026-12-01T18:00:00.000Z');
  const replyMeta = JSON.parse(replyRow.metadata);
  assert.equal(replyMeta.channel, 'linkedin');
  assert.equal(replyMeta.classification, 'QUESTION');
  assert.equal(replyMeta.heldOnReply, true);
  assert.equal(replyMeta.optOutApplied, '');
  assert.equal(taskRow.eventType, REPLY_TASK_EVENT);
  assert.match(taskRow.eventId, /^heyreach-task:[0-9a-f]{40}$/);
  const taskMeta = JSON.parse(taskRow.metadata);
  assert.equal(taskMeta.owner, 'human');
  assert.equal(taskMeta.autoSendAllowed, false);
  assert.equal(taskMeta.channel, 'linkedin');
  assert.equal(taskMeta.sourceEventId, replyRow.eventId);

  const stored = [...crm.store.events.values()][0];
  assert.equal(stored.task_status, 'open');
  assert.equal(stored.alert_status, 'pending');
  assert.equal(stored.classification, 'QUESTION');
  assert.deepEqual(stored.steps, { match: 'linkedin_url', hold: 'verified', timeline: 'done', task: 'done', alert: 'queued' });

  // Redelivery: no second hold write, timeline row, task or alert.
  assert.equal((await receiveHeyReachEvent(replyPayload('Sounds good, can you send details?'), crm.deps)).status, 'already_processed');
  assert.equal(crm.ledger.length, 2);
  assert.equal(crm.log.filter(item => item.op === 'writeLead').length, 1);
});

test('pipeline: an unsubscribe on LinkedIn suppresses exactly like an email unsubscribe', async () => {
  const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '2' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  const result = await receiveHeyReachEvent(replyPayload('Please unsubscribe me'), crm.deps);
  assert.equal(result.classification, 'UNSUBSCRIBE');
  assert.equal(result.optOut, 'unsubscribe');
  const after = crm.byId.get('L1');
  assert.ok(after.notes.includes('[REPLY: Unsubscribed]'));
  assert.ok(after.notes.includes('[MANUAL HOLD]'));
  assert.equal(after.stage, 'Unsub');
  assert.equal(after.emailStatus, 'done');
  assert.equal(sendSuppressionReason(after, { suppressedEmails: new Set() }), '[REPLY: Unsubscribed]', 'the permanent tag outranks the hold');
  assert.deepEqual(crm.suppression.get('anna@acme-staffing.example'), { reason: 'unsubscribe', source: 'heyreach-linkedin' });
  // Hold, then the tag, then the list: the order of protection.
  assert.deepEqual(crm.log.filter(item => ['writeLead', 'suppress'].includes(item.op)).map(item => item.op), ['writeLead', 'writeLead', 'suppress']);
  assert.equal(JSON.parse(crm.ledger[0].metadata).optOutApplied, 'unsubscribe');
  assert.equal([...crm.store.events.values()][0].steps.suppression, 'unsubscribe');
});

test('pipeline: a rejection on LinkedIn is recorded as Not Interested and suppressed', async () => {
  const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '2' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  const body = replyPayload('Not interested, thanks');
  body.event_type = 'INMAIL_REPLY_RECEIVED';
  const result = await receiveHeyReachEvent(body, crm.deps);
  assert.equal(result.optOut, 'not_interested');
  const after = crm.byId.get('L1');
  assert.ok(after.notes.includes('[REPLY: Not Interested]'));
  assert.equal(after.stage, 'Done');
  assert.equal(after.emailStatus, 'done');
  assert.equal(crm.suppression.get('anna@acme-staffing.example').reason, 'not_interested');
  assert.equal(crm.ledger[0].eventType, 'linkedin_inmail_reply');
});

test('pipeline: the opt-out tags are the sticky safety markers, so no notes write can remove them', () => {
  assert.deepEqual(Object.values(OPT_OUT_TAG), ['[REPLY: Unsubscribed]', '[REPLY: Not Interested]']);
  for (const tag of [...Object.values(OPT_OUT_TAG), '[MANUAL HOLD]']) assert.ok(SAFETY_NOTE_MARKERS.includes(tag), tag);
});

test('pipeline: an archived lead keeps its stage; only the tag and the list record the opt-out', async () => {
  const crm = fakeCrm({ leads: [lead({ stage: 'Archived', emailStatus: 'done', notes: '[ARCHIVED: campaign_completed]' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  await receiveHeyReachEvent(replyPayload('unsubscribe'), crm.deps);
  const after = crm.byId.get('L1');
  assert.equal(after.stage, 'Archived');
  assert.ok(after.notes.includes('[REPLY: Unsubscribed]') && after.notes.includes('[ARCHIVED: campaign_completed]') && after.notes.includes('[MANUAL HOLD]'));
  assert.deepEqual(crm.log.filter(item => item.op === 'writeLead').map(item => item.fields), [['notes'], ['notes']]);
  assert.equal(crm.suppression.has('anna@acme-staffing.example'), true);
});

test('pipeline: a scheduled resume is cancelled, so the hold lasts until a person releases it', async () => {
  for (const resume of ['2026-06-01T15:00:00.000Z', '2027-06-01T15:00:00.000Z']) {     // already passed, and still ahead
    const notes = `[MANUAL HOLD] [RESUME: ${resume}] earlier note`;
    assert.equal(heldUntilCleared(notes), false);
    const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', notes })] });
    crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
    await receiveHeyReachEvent(replyPayload('Thanks for connecting!'), crm.deps);
    const after = crm.byId.get('L1');
    assert.equal(after.notes, '[MANUAL HOLD] earlier note');
    assert.equal(heldUntilCleared(after.notes), true);
    assert.equal(sendSuppressionReason(after, { suppressedEmails: new Set(), now: Date.parse('2028-01-01') }), '[MANUAL HOLD]');
    assert.deepEqual(crm.log[0], { op: 'writeLead', id: 'L1', fields: ['notes'], resumeIntent: true });
  }
  assert.deepEqual(holdPlan('[MANUAL HOLD] already'), { notes: '[MANUAL HOLD] already', changed: false, resumeCleared: false });
});

test('pipeline: a hold that cannot be verified stops everything, and the event is retried', async () => {
  const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  crm.dropWrites = true;       // the write "succeeds" but canonical state does not change
  await assert.rejects(() => receiveHeyReachEvent(replyPayload('Yes, lets talk next week'), crm.deps), /hold not verified/);
  let stored = [...crm.store.events.values()][0];
  assert.equal(stored.status, 'failed');
  assert.match(stored.last_error, /hold not verified/);
  assert.equal(crm.ledger.length, 0, 'no timeline row, task or alert without a verified hold');
  assert.equal(stored.task_status, null);
  assert.equal(stored.alert_status, null);
  assert.equal(crm.classifyCalls.length, 0);

  crm.dropWrites = false;
  const retried = await retryUnfinishedEvents(crm.deps);
  assert.deepEqual(retried.map(item => item.status), ['processed']);
  stored = [...crm.store.events.values()][0];
  assert.equal(stored.status, 'processed');
  assert.equal(stored.attempts, 2);
  assert.equal(stored.classification, 'MEETING_REQUEST');
  assert.ok(crm.byId.get('L1').notes.includes('[MANUAL HOLD]'));
  assert.equal(crm.ledger.length, 2);
  assert.ok(crm.log.filter(item => item.op === 'timeline').every(item => item.checkExisting === true), 'a retried append goes through the id check');
});

test('pipeline: unreadable canonical state fails closed; it is never read as "no such lead"', async () => {
  const crm = fakeCrm();
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  crm.failReads = true;
  await assert.rejects(() => receiveHeyReachEvent(replyPayload('stop'), crm.deps), /canonical lead read failed/);
  const stored = [...crm.store.events.values()][0];
  assert.equal(stored.status, 'failed');
  assert.equal(stored.orphan, false, 'an outage must not turn a real lead into an orphan');
  assert.equal(crm.ledger.length, 0);

  crm.failReads = false;
  await retryUnfinishedEvents(crm.deps);
  assert.equal([...crm.store.events.values()][0].status, 'processed');
  assert.ok(crm.byId.get('L1').notes.includes('[REPLY: Unsubscribed]'));
});

test('pipeline: a retry resumes after the steps that already happened', async () => {
  const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  const append = crm.deps.appendTimeline;
  let failTask = true;
  crm.deps.appendTimeline = async (event, options) => {
    if (failTask && event.eventType === REPLY_TASK_EVENT) throw new Error('Sheets quota exceeded');
    return append(event, options);
  };
  await assert.rejects(() => receiveHeyReachEvent(replyPayload('Please unsubscribe me'), crm.deps), /quota/);
  assert.deepEqual([...crm.store.events.values()][0].steps, { match: 'linkedin_url', hold: 'verified', suppression: 'unsubscribe', timeline: 'done' });
  const writesBefore = crm.log.filter(item => ['writeLead', 'suppress'].includes(item.op)).length;
  const classifiedBefore = crm.classifyCalls.length;

  failTask = false;
  await retryUnfinishedEvents(crm.deps);
  assert.equal([...crm.store.events.values()][0].status, 'processed');
  assert.equal(crm.log.filter(item => ['writeLead', 'suppress'].includes(item.op)).length, writesBefore, 'the hold and the opt-out are not written again');
  assert.equal(crm.classifyCalls.length, classifiedBefore, 'the reply is not classified again');
  assert.deepEqual(crm.ledger.map(item => item.eventType), ['linkedin_message_reply', REPLY_TASK_EVENT]);
});

test('pipeline: two deliveries of one event at the same time are handled once', async () => {
  const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  const results = await Promise.all([1, 2, 3].map(() => receiveHeyReachEvent(replyPayload('Yes, lets talk next week'), crm.deps)));
  assert.deepEqual(results.map(item => item.status).sort(), ['already_processed', 'already_processed', 'processed']);
  assert.equal(crm.ledger.length, 2);
  assert.equal(crm.log.filter(item => item.op === 'writeLead').length, 1);

  // A second process (no shared lock) cannot take an event that is being worked on.
  const row = [...crm.store.events.values()][0];
  row.status = 'processing';
  row.updated_at = '2026-12-01T18:00:00.000Z';      // claimed ten seconds ago
  assert.equal((await processStoredEvent({ ...row }, crm.deps)).status, 'in_progress');
  // Left in "processing" by a crash: taken over once it is stale.
  row.updated_at = '2026-12-01T17:00:00.000Z';
  assert.equal((await processStoredEvent({ ...row }, crm.deps)).status, 'processed');
  assert.equal(crm.ledger.length, 2, 'the takeover repeats no finished step');
});

test('pipeline: an opt-out from an unknown person still reaches the global Suppression list', async () => {
  const crm = fakeCrm();
  const body = replyPayload('unsubscribe');
  body.lead.profile_url = 'https://www.linkedin.com/in/stranger';
  body.lead.email_address = 'stranger@nowhere.example';
  const result = await receiveHeyReachEvent(body, crm.deps);
  assert.equal(result.orphan, 'no_match');
  assert.deepEqual(crm.suppression.get('stranger@nowhere.example'), { reason: 'unsubscribe', source: 'heyreach-linkedin' });
  assert.equal(crm.log.filter(item => item.op === 'writeLead').length, 0);
  assert.equal(crm.ledger.length, 0);
});

test('lead actions: every write is read back; a lead that vanished is an error', async () => {
  const actions = createLeadActions({ readLead: async () => null, writeLead: async () => { throw new Error('must not write'); } });
  await assert.rejects(() => actions.holdLead('gone'), /no longer in canonical state/);
  await assert.rejects(() => actions.markOptOut('gone', 'unsubscribe'), /no longer in canonical state/);
  await assert.rejects(() => createLeadActions({ readLead: async () => lead(), writeLead: async () => {} }).markOptOut('L1', 'maybe'), /unknown opt-out kind/);
  // Already held and already opted out: no write at all.
  const settled = lead({ stage: 'Unsub', emailStatus: 'done', notes: '[MANUAL HOLD] [REPLY: Unsubscribed]' });
  const idle = createLeadActions({ readLead: async () => ({ ...settled }), writeLead: async () => { throw new Error('must not write'); } });
  assert.equal((await idle.holdLead('L1')).id, 'L1');
  assert.equal((await idle.markOptOut('L1', 'unsubscribe')).stage, 'Unsub');
});

// ── storage, through the store's own HTTP requests ──────────────────────────

const eventKeyOf = letter => letter.repeat(64);
const storedEvent = (letter, overrides = {}) => ({ event_key: eventKeyOf(letter), event_type: 'message_reply_received',
  occurred_at: '2026-12-01T18:00:00.000Z', received_at: '2026-12-01T18:00:10.000Z', lead_emails: ['anna@acme-staffing.example'], ...overrides });

test('store: an event is inserted once, and every state change is a compare-and-set', async () => {
  const db = createHeyReachPostgrestDouble();
  const store = createHeyReachStore({ env: db.env, fetchImpl: db.fetchImpl });
  const first = await store.insertEvent(storedEvent('a', { lead_name: 'Anna Lee' }));
  assert.equal(first.created, true);
  assert.equal(first.row.status, 'received');
  assert.equal(first.row.attempts, 0);
  assert.deepEqual(first.row.lead_emails, ['anna@acme-staffing.example']);
  const again = await store.insertEvent(storedEvent('a', { lead_name: 'Somebody Else', status: 'processed' }));
  assert.equal(again.created, false);
  assert.equal(again.row.lead_name, 'Anna Lee', 'a repeated insert changes nothing');
  assert.equal(again.row.status, 'received');
  assert.equal(db.rows.heyreach_events.size, 1);
  const insert = db.requests.find(request => request.method === 'POST');
  assert.equal(insert.query, 'on_conflict=event_key');
  assert.equal(insert.prefer, 'resolution=ignore-duplicates,return=representation');

  const key = eventKeyOf('a');
  const claimed = await store.transition(key, { status: 'received', attempts: 0 }, { status: 'processing', attempts: 1 });
  assert.equal(claimed.status, 'processing');
  assert.equal(await store.transition(key, { status: 'received', attempts: 0 }, { status: 'processing', attempts: 1 }), null, 'a second claimant loses');
  // A null expectation means "still unset".
  assert.equal((await store.transition(key, { task_status: null }, { task_status: 'open' })).task_status, 'open');
  assert.equal(await store.transition(key, { task_status: null }, { task_status: 'done' }), null);
  assert.deepEqual((await store.transition(key, { status: 'processing' }, { steps: { hold: 'verified' }, classification: 'QUESTION' })).steps, { hold: 'verified' });
  assert.equal(await store.transition(eventKeyOf('z'), { status: 'received' }, { status: 'processing' }), null, 'no such event');
  const patch = db.requests.filter(request => request.method === 'PATCH')[0];
  assert.equal(patch.query, `event_key=eq.${key}&status=eq.received&attempts=eq.0`);
  assert.equal(patch.prefer, 'return=representation');
  assert.equal((await store.getEvent(key)).classification, 'QUESTION');
  assert.equal(await store.getEvent(eventKeyOf('z')), null);

  // The database's own constraints refuse a bad write; the store reports it rather than hiding it.
  await assert.rejects(() => store.transition(key, { status: 'processing' }, { alert_attempts: 3 }), /HeyReach storage returned 400/);
  await assert.rejects(() => store.insertEvent({ ...storedEvent('b'), event_type: 'message_sent' }), /HeyReach storage returned 400/);
  await assert.rejects(() => store.transition(key, { no_such_column: 'x' }, { status: 'failed' }), /HeyReach storage returned 400/, 'the double is strict about filters');
  const denied = createHeyReachStore({ env: { ...db.env, SUPABASE_SECRET_KEY: 'wrong' }, fetchImpl: db.fetchImpl });
  await assert.rejects(() => denied.getEvent(key), error => /returned 401/.test(error.message) && !error.message.includes('wrong'));
  assert.throws(() => createHeyReachStore({ env: {} }), /Supabase is not configured/);
});

test('store: unfinished events, due alerts and the event list are selected by the right filters', async () => {
  const db = createHeyReachPostgrestDouble();
  const store = createHeyReachStore({ env: db.env, fetchImpl: db.fetchImpl });
  const seed = (letter, fields) => db.rows.heyreach_events.set(eventKeyOf(letter), { ...db.rows.heyreach_events.get(eventKeyOf(letter)), ...fields });
  for (const letter of ['a', 'b', 'c', 'd', 'e', 'f']) await store.insertEvent(storedEvent(letter, { received_at: `2026-12-01T18:00:0${'abcdef'.indexOf(letter)}.000Z` }));
  seed('a', { status: 'failed', attempts: 2 });
  seed('b', { status: 'processed', attempts: 1 });
  seed('c', { status: 'processing', attempts: 1, updated_at: '2026-12-01T17:00:00.000Z' });      // abandoned
  seed('d', { status: 'processing', attempts: 1, updated_at: '2026-12-01T18:04:30.000Z' });      // being worked on
  seed('e', { status: 'failed', attempts: MAX_AUTO_ATTEMPTS });                                   // retries used up
  // 'f' stays received
  const unfinished = await store.listUnfinished({ staleBefore: '2026-12-01T18:03:00.000Z' });
  assert.deepEqual(unfinished.map(row => row.event_key[0]), ['a', 'c', 'f'], 'failed, abandoned and never-started; oldest first');
  assert.deepEqual(await store.countUnfinished(), { total: 5, failed: 2, exhausted: 1 });

  seed('a', { alert_status: 'pending', alert_send_after: null });
  seed('b', { alert_status: 'queued', alert_send_after: '2026-12-01T14:00:00.000Z' });
  seed('c', { alert_status: 'pending', alert_send_after: '2026-12-02T14:00:00.000Z' });           // not yet
  seed('d', { alert_status: 'sent', alert_send_after: null });
  seed('e', { alert_status: 'disabled', alert_send_after: null });
  assert.deepEqual((await store.listAlertsDue(new Date('2026-12-01T18:05:00Z'))).map(row => row.event_key[0]).sort(), ['a', 'b']);

  seed('a', { occurred_at: '2026-09-01T00:00:00.000Z' });
  seed('b', { occurred_at: '2026-12-01T20:00:00.000Z' });
  const listed = await store.listEvents({ since: '2026-11-01T00:00:00.000Z', limit: 3 });
  assert.equal(listed.length, 3);
  assert.equal(listed[0].event_key[0], 'b', 'newest first');
  assert.ok(listed.every(row => row.event_key[0] !== 'a'), 'older than the window');
  assert.equal(Object.prototype.hasOwnProperty.call(listed[0], 'lead_emails'), false, 'addresses are not part of the dashboard read');
});

test('store: the profile mapping is replaced by a push and never by a learned match', async () => {
  const db = createHeyReachPostgrestDouble();
  const store = createHeyReachStore({ env: db.env, fetchImpl: db.fetchImpl });
  assert.equal(await store.getLeadMap('linkedin.com/in/anna-lee'), null);
  assert.deepEqual(await store.upsertLeadMap([]), []);
  await store.upsertLeadMap([{ profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', email: 'anna@acme-staffing.example', heyreach_campaign_id: '1',
    heyreach_campaign_name: 'First', source: 'push', batch_id: 'b1' }, { profile_key: 'linkedin.com/in/éric-b', lead_id: 'L2', source: 'push' }]);
  assert.equal((await store.getLeadMap('linkedin.com/in/anna-lee')).lead_id, 'L1');
  assert.equal((await store.getLeadMap('linkedin.com/in/éric-b')).lead_id, 'L2', 'a key with a slash and non-ASCII letters survives the URL');
  // A learned match never replaces a mapping; a new push does.
  assert.equal(await store.insertLeadMapIfAbsent({ profile_key: 'linkedin.com/in/anna-lee', lead_id: 'OTHER', source: 'webhook_email_match' }), null);
  assert.equal((await store.getLeadMap('linkedin.com/in/anna-lee')).lead_id, 'L1');
  assert.equal((await store.insertLeadMapIfAbsent({ profile_key: 'linkedin.com/in/new', lead_id: 'L3', source: 'webhook_email_match' })).lead_id, 'L3');
  await store.upsertLeadMap([{ profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', heyreach_campaign_id: '2', heyreach_campaign_name: 'Second', source: 'push', batch_id: 'b2' }]);
  const mapped = await store.getLeadMap('linkedin.com/in/anna-lee');
  assert.equal(mapped.heyreach_campaign_id, '2');
  assert.equal(mapped.email, 'anna@acme-staffing.example', 'columns the push did not send are kept');
  assert.equal((await store.listLeadMap()).length, 3);
  await assert.rejects(() => store.upsertLeadMap([{ profile_key: 'linkedin.com/company/acme', lead_id: 'L1', source: 'push' }]), /returned 400/);
});

test('store + pipeline: a reply runs end to end over the real store and is handled once', async () => {
  const db = createHeyReachPostgrestDouble();
  const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })] });
  const store = createHeyReachStore({ env: db.env, fetchImpl: db.fetchImpl });
  const deps = { ...crm.deps, store };
  await store.upsertLeadMap([{ profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' }]);
  const result = await receiveHeyReachEvent(replyPayload('Please unsubscribe me'), deps);
  assert.equal(result.status, 'processed');
  assert.equal(result.optOut, 'unsubscribe');
  const [row] = [...db.rows.heyreach_events.values()];
  assert.equal(row.status, 'processed');
  assert.equal(row.lead_id, 'L1');
  assert.equal(row.matched_by, 'linkedin_url');
  assert.equal(row.classification, 'UNSUBSCRIBE');
  assert.equal(row.task_status, 'open');
  assert.equal(row.alert_status, 'pending');
  assert.deepEqual(row.steps, { match: 'linkedin_url', hold: 'verified', suppression: 'unsubscribe', timeline: 'done', task: 'done', alert: 'queued' });
  assert.ok(row.processed_at);
  assert.equal((await receiveHeyReachEvent(replyPayload('Please unsubscribe me'), deps)).status, 'already_processed');
  assert.equal(crm.ledger.length, 2);

  // The alert is claimed and sent once, also over HTTP.
  const args = { store, sendSms: crm.deps.sendSms, notify: crm.deps.notify, env: crm.deps.env, now: new Date('2026-12-01T18:01:00Z') };
  assert.deepEqual((await dispatchLinkedInAlerts(args)).map(item => item.alert_status), ['sent']);
  assert.deepEqual(await dispatchLinkedInAlerts(args), []);
  assert.equal(crm.sms.length, 1);
  assert.equal(db.rows.heyreach_events.get(row.event_key).alert_attempts, 1);

  // An orphan, and a failure followed by the maintenance retry.
  const stranger = payload('connection_request_sent');
  stranger.lead.profile_url = 'https://www.linkedin.com/in/stranger';
  assert.equal((await receiveHeyReachEvent(stranger, deps)).orphan, 'no_match');
  assert.equal([...db.rows.heyreach_events.values()].filter(item => item.orphan && item.lead_id === null).length, 1);
  crm.failReads = true;
  await assert.rejects(() => receiveHeyReachEvent(payload('connection_request_accepted'), deps));
  crm.failReads = false;
  assert.deepEqual((await retryUnfinishedEvents(deps)).map(item => item.status), ['processed']);
  assert.equal([...db.rows.heyreach_events.values()].filter(item => item.status !== 'processed').length, 0);
  assert.ok(db.requests.every(request => request.method === 'GET' || request.prefer.includes('return=representation')), 'every write asks for the row it changed');
});

// ── owner alert ─────────────────────────────────────────────────────────────

test('alert: one SMS per reply, in the email alert\'s wording, with no message text and no address', async () => {
  const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  const body = replyPayload('Yes, lets talk next week about our forklift operators');
  body.lead.email_address = 'anna@acme-staffing.example';
  await receiveHeyReachEvent(body, crm.deps);
  const args = { store: crm.store, sendSms: crm.deps.sendSms, notify: crm.deps.notify, env: crm.deps.env, now: new Date('2026-12-01T18:01:00Z') };   // 10:01 Pacific
  const sent = await dispatchLinkedInAlerts(args);
  assert.deepEqual(sent.map(item => item.alert_status), ['sent']);
  assert.deepEqual(crm.sms, ['Anna at Acme Staffing replied (on LinkedIn: wants a meeting). Open: https://receptionist.scalelabai.ca/#linkedin']);
  assert.ok(!crm.sms[0].includes('forklift') && !crm.sms[0].includes('@'));
  assert.equal([...crm.store.events.values()][0].alert_status, 'sent');
  assert.deepEqual(await dispatchLinkedInAlerts(args), []);
  assert.equal(crm.sms.length, 1, 'a second pass sends nothing');
  assert.equal(alertIntent('UNSUBSCRIBE'), 'on LinkedIn: opted out');
  assert.equal(alertIntent(''), 'on LinkedIn');
});

test('alert: quiet hours hold it until 06:00 Pacific; with SMS off nothing is sent', async () => {
  const crm = fakeCrm({ at: '2026-12-02T07:30:00Z', leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })] });   // 23:30 Pacific
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  await receiveHeyReachEvent(replyPayload('Thanks for connecting!'), crm.deps);
  const stored = [...crm.store.events.values()][0];
  assert.equal(stored.alert_status, 'pending');
  const sendAfter = pacificParts(new Date(stored.alert_send_after));
  assert.deepEqual([sendAfter.hour, sendAfter.minute], [6, 0], 'held until 06:00 Pacific');
  assert.equal(stored.alert_send_after, nextAlertTime(new Date('2026-12-02T07:30:00Z')).toISOString());
  const args = { store: crm.store, sendSms: crm.deps.sendSms, notify: crm.deps.notify, env: crm.deps.env };
  await dispatchLinkedInAlerts({ ...args, now: new Date('2026-12-02T07:31:00Z') });
  assert.equal(crm.sms.length, 0);
  await dispatchLinkedInAlerts({ ...args, now: new Date(Date.parse(stored.alert_send_after) + 120000) });
  assert.equal(crm.sms.length, 1);
  assert.match(crm.sms[0], /^Anna at Acme Staffing replied \(on LinkedIn: needs a read\)\. Open: /);

  const off = fakeCrm({ env: {}, leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })] });
  off.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  await receiveHeyReachEvent(replyPayload('Thanks for connecting!'), off.deps);
  assert.equal([...off.store.events.values()][0].alert_status, 'disabled');
  assert.deepEqual(await dispatchLinkedInAlerts({ store: off.store, sendSms: off.deps.sendSms, notify: off.deps.notify, env: {}, now: new Date('2026-12-01T18:01:00Z') }), []);
  assert.equal(off.sms.length, 0);
  assert.ok(off.byId.get('L1').notes.includes('[MANUAL HOLD]'), 'the hold does not depend on the alert switch');
});

test('alert: a failed SMS is retried once, then recorded as failed', async () => {
  const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  await receiveHeyReachEvent(replyPayload('Thanks for connecting!'), crm.deps);
  let attempts = 0;
  const results = await dispatchLinkedInAlerts({ store: crm.store, sendSms: async () => { attempts += 1; return { sent: false, reason: 'telnyx_http_500' }; },
    notify: crm.deps.notify, env: crm.deps.env, now: new Date('2026-12-01T18:01:00Z') });
  assert.equal(attempts, 2);
  assert.deepEqual(results.map(item => item.alert_status), ['failed']);
  const stored = [...crm.store.events.values()][0];
  assert.equal(stored.alert_status, 'failed');
  assert.equal(stored.alert_detail.sms, 'telnyx_http_500');
});

// ── timeline presentation ───────────────────────────────────────────────────

test('timeline: LinkedIn events read as LinkedIn activity and never count as email replies', () => {
  for (const type of [...TIMELINE_EVENT_TYPES, REPLY_TASK_EVENT]) assert.equal(REPLY_TYPES.has(type), false, `${type} must not enter email reply analytics`);
  const event = normalizeWebhookEvent(replyPayload('Sounds good'));
  const key = eventKey(event);
  const reply = normalizeStoredActivity(timelineActivity({ key, event, lead: lead(), matchedBy: 'linkedin_url', classification: 'INTERESTED', held: true }));
  assert.equal(reply.source, 'LinkedIn');
  assert.equal(reply.title, 'LinkedIn reply received');
  assert.equal(reply.summary, 'Read as interested · lead put on hold · HeyReach campaign: LinkedIn Reengage Dec');
  assert.equal(reply.needsHuman, true);
  assert.equal(reply.content, 'Sounds good');
  assert.equal(reply.metadata.channel, 'linkedin');
  assert.equal(reply.classification, '', 'no email reply classification is attached');
  const sent = normalizeStoredActivity(timelineActivity({ key, event: normalizeWebhookEvent(payload('connection_request_sent')), lead: lead(), matchedBy: 'email' }));
  assert.equal(sent.title, 'LinkedIn connection request sent');
  assert.equal(sent.source, 'LinkedIn');
  assert.equal(sent.content, '');
  const task = normalizeStoredActivity(replyTaskActivity({ key, event, lead: lead(), matchedBy: 'email', classification: 'QUESTION' }));
  assert.equal(task.title, 'LinkedIn reply task');
  assert.ok(CONTENT_BEARING_TYPES.has('linkedin_message_reply') && CONTENT_BEARING_TYPES.has('linkedin_inmail_reply'), 'the reply text is hydrated in the hybrid timeline');
  assert.equal(CONTENT_BEARING_TYPES.has('linkedin_connection_request_sent'), false);
});

// ── list push ───────────────────────────────────────────────────────────────

test('push: the CSV parser handles quotes, embedded commas and newlines, CRLF and a BOM', () => {
  const csv = '﻿linkedin_url,First Name,Last Name,Company,Email\r\n'
    + 'https://www.linkedin.com/in/anna-lee,Anna,Lee,"Acme, Staffing ""West""",Anna@Acme-Staffing.example\r\n'
    + '\r\n'
    + 'https://www.linkedin.com/in/bob,Bob,"O\'Neil\nJr",Beta,bob@beta.example\n';
  assert.deepEqual(parseCsv(csv)[1][3], 'Acme, Staffing "West"');
  const rows = rowsFromCsv(csv);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { line: 2, linkedinUrl: 'https://www.linkedin.com/in/anna-lee', firstName: 'Anna', lastName: 'Lee',
    company: 'Acme, Staffing "West"', email: 'anna@acme-staffing.example', leadId: '' });
  assert.equal(rows[1].lastName, 'O\'Neil\nJr');
  // Other header spellings, and a single name column.
  const alt = rowsFromCsv('Person Linkedin Url,Name,Company Name,Work Email,lead_id\nhttps://www.linkedin.com/in/c,Carla De Soto,Gamma,c@gamma.example,L9\n');
  assert.deepEqual(alt[0], { line: 2, linkedinUrl: 'https://www.linkedin.com/in/c', firstName: 'Carla', lastName: 'De Soto', company: 'Gamma', email: 'c@gamma.example', leadId: 'L9' });
  assert.throws(() => rowsFromCsv('name,email\nA,a@b.example\n'), /no LinkedIn URL column/);
  assert.throws(() => rowsFromCsv('linkedin_url,name\nhttps://www.linkedin.com/in/a,A\n'), /email or lead_id column/);
  assert.throws(() => rowsFromCsv(''), /empty/);
});

test('push: suppressed leads and leads in an active sequence are skipped, each with its reason', () => {
  const leads = [
    lead({ id: 'ok', email: 'ok@a.example', stage: 'Done', emailStatus: 'done' }),
    lead({ id: 'exhausted', email: 'exhausted@a.example', stage: 'Contacted', emailStatus: 'emailed', emailStep: '99' }),
    lead({ id: 'replied', email: 'replied@a.example', stage: 'Replied', emailStatus: 'replied' }),
    lead({ id: 'unsub', email: 'unsub@a.example', notes: '[REPLY: Unsubscribed]', stage: 'Unsub' }),
    lead({ id: 'stage-unsub', email: 'stage-unsub@a.example', notes: '', stage: 'Unsubscribed' }),
    lead({ id: 'notint', email: 'notint@a.example', notes: '[REPLY: Not Interested]' }),
    lead({ id: 'bounced', email: 'bounced@a.example', notes: '[BOUNCED: hard]' }),
    lead({ id: 'held', email: 'held@a.example', notes: '[MANUAL HOLD] talking' }),
    lead({ id: 'archived', email: 'archived@a.example', notes: '[ARCHIVED: campaign_completed]', stage: 'Archived' }),
    lead({ id: 'listed', email: 'listed@a.example' }),
    lead({ id: 'queued', email: 'queued@a.example', stage: 'Queued', emailStatus: '', emailStep: '' }),
    lead({ id: 'midseq', email: 'midseq@a.example', stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' }),
    lead({ id: 'scheduled', email: 'scheduled@a.example', stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', notes: '[MANUAL HOLD] [RESUME: 2027-06-01T15:00:00.000Z]' }),
    lead({ id: 'stageseq', email: 'stageseq@a.example' }),
    lead({ id: 'odd', email: 'odd@a.example', emailStatus: 'mystery' }),
    lead({ id: 'jole', email: 'jole@a.example', clientId: 'jole' }),
    lead({ id: 'pushed', email: 'pushed@a.example' }),
  ];
  const urls = Object.fromEntries(leads.map(item => [item.id, `https://www.linkedin.com/in/${item.id}`]));
  const rows = [
    ...leads.map((item, index) => ({ line: index + 2, linkedinUrl: urls[item.id], firstName: 'F', lastName: 'L', company: 'C', email: item.email, leadId: '' })),
    { line: 90, linkedinUrl: urls.ok, firstName: 'F', lastName: 'L', company: 'C', email: 'ok@a.example', leadId: '' },
    { line: 91, linkedinUrl: 'https://www.linkedin.com/company/acme', firstName: 'F', lastName: 'L', company: 'C', email: 'ok@a.example', leadId: '' },
    { line: 92, linkedinUrl: 'https://www.linkedin.com/in/stranger', firstName: 'F', lastName: 'L', company: 'C', email: 'stranger@a.example', leadId: '' },
  ];
  const plan = planPush({
    rows, leads, suppressedEmails: new Set(['listed@a.example']), campaignId: '48213',
    activitiesByLead: new Map([['stageseq', [{ eventType: 'sequence_enrolled', occurredAt: '2026-11-20T00:00:00Z', metadata: '{"sequenceId":"no_show_recovery_v1"}' }]]]),
    leadMap: [{ profile_key: 'linkedin.com/in/pushed', lead_id: 'pushed', heyreach_campaign_id: '48213', source: 'push' }],
    now: Date.parse('2026-12-01T18:00:00Z'),
  });
  assert.deepEqual(plan.eligible.map(item => item.leadId), ['ok', 'exhausted', 'replied']);
  const reasons = Object.fromEntries(plan.skipped.map(item => [item.line >= 90 ? `line${item.line}` : item.email.split('@')[0], item.reason]));
  assert.deepEqual(reasons, {
    unsub: SKIP.UNSUBSCRIBED, 'stage-unsub': SKIP.UNSUBSCRIBED, notint: SKIP.NOT_INTERESTED, bounced: SKIP.BOUNCED, held: SKIP.MANUAL_HOLD,
    archived: SKIP.ARCHIVED, listed: SKIP.SUPPRESSION_LIST, queued: SKIP.ACTIVE_SEQUENCE, midseq: SKIP.ACTIVE_SEQUENCE,
    // Held with a resume date still ahead: a person scheduled it, and it is not sendable now.
    scheduled: SKIP.MANUAL_HOLD,
    stageseq: SKIP.ACTIVE_SEQUENCE, odd: SKIP.STATE_UNKNOWN,
    // Another client's lead does not answer for an address: the row is unknown to ScaleLab.
    jole: SKIP.UNKNOWN_LEAD, pushed: SKIP.ALREADY_PUSHED,
    line90: SKIP.DUPLICATE, line91: SKIP.NO_LINKEDIN_URL, line92: SKIP.UNKNOWN_LEAD,
  });
  assert.equal(plan.summary.rows, rows.length);
  assert.equal(plan.summary.eligible, 3);
  assert.equal(plan.summary.skipped, rows.length - 3);
  assert.equal(plan.summary.reasons[SKIP.ACTIVE_SEQUENCE], 3);
  assert.equal(plan.summary.eligibleRepliedByEmail, 1);
  assert.deepEqual(plan.eligible[0], { line: 2, profileKey: 'linkedin.com/in/ok', profileUrl: 'https://www.linkedin.com/in/ok', leadId: 'ok',
    firstName: 'F', lastName: 'L', company: 'C', email: 'ok@a.example', repliedByEmail: false });

  // A scheduled resume whose time has passed means the email sequence is live again.
  const resumedLead = lead({ id: 'resumed', email: 'resumed@a.example', stage: 'Contacted', emailStatus: 'emailed', emailStep: '1',
    notes: '[MANUAL HOLD] [RESUME: 2026-06-01T15:00:00.000Z]' });
  const resumed = planPush({ rows: [{ line: 2, linkedinUrl: 'https://www.linkedin.com/in/resumed', firstName: '', lastName: '', company: '', email: 'resumed@a.example', leadId: '' }],
    leads: [resumedLead], suppressedEmails: new Set() });
  assert.equal(resumed.skipped[0].reason, SKIP.ACTIVE_SEQUENCE);
  // Another client's lead is not matched by lead id either.
  const byId = planPush({ rows: [{ line: 2, linkedinUrl: urls.jole, firstName: '', lastName: '', company: '', email: '', leadId: 'jole' }], leads, suppressedEmails: new Set() });
  assert.equal(byId.skipped[0].reason, SKIP.NOT_SCALELAB);
  // The address in the file is checked even when the lead is matched by id under a different address.
  const fileAddress = planPush({ rows: [{ line: 2, linkedinUrl: urls.ok, firstName: '', lastName: '', company: '', email: 'old@a.example', leadId: 'ok' }],
    leads, suppressedEmails: new Set(['old@a.example']) });
  assert.equal(fileAddress.skipped[0].reason, SKIP.SUPPRESSION_LIST);
  // Without the Suppression list there is no plan.
  assert.throws(() => planPush({ rows, leads, suppressedEmails: null }), /Suppression list is required/);
});

test('push: the digest names exactly the profiles and the campaign', () => {
  const eligible = [{ profileKey: 'linkedin.com/in/a', leadId: '1' }, { profileKey: 'linkedin.com/in/b', leadId: '2' }];
  assert.equal(planDigest('5', eligible), planDigest(5, eligible.map(item => ({ ...item, extra: true }))));
  assert.notEqual(planDigest('5', eligible), planDigest('6', eligible));
  assert.notEqual(planDigest('5', eligible), planDigest('5', eligible.slice(0, 1)));
  assert.match(planDigest('5', eligible), /^[0-9a-f]{64}$/);
});

test('push: executes in chunks, stores each chunk\'s mapping, and stops at the first failed chunk', async () => {
  const eligible = Array.from({ length: 5 }, (_, i) => ({ profileKey: `linkedin.com/in/p${i}`, profileUrl: `https://www.linkedin.com/in/p${i}`,
    leadId: `L${i}`, firstName: 'F', lastName: '', company: 'C', email: `p${i}@a.example` }));
  const store = fakeStore();
  const sent = [];
  const client = { addLeadsToCampaign: async (id, leads) => {
    if (sent.length === 2) throw new HeyReachError('HeyReach 400: Campaign must be active', { status: 400, code: 'VALIDATION_ERROR' });
    sent.push(leads.map(item => item.profileUrl));
    return { added: leads.length, updated: 0, failed: 0, requests: 1 };
  } };
  const result = await executePush({ plan: { eligible }, campaign: { id: '48213', name: 'LinkedIn Reengage Dec' }, client, store, batchId: 'b1', chunkSize: 2 });
  assert.equal(result.ok, false);
  assert.equal(result.stoppedAt, 4);
  assert.equal(result.code, 'VALIDATION_ERROR');
  assert.deepEqual(result.totals, { attempted: 4, added: 4, updated: 0, failed: 0, requests: 2, mapped: 4 });
  assert.deepEqual([...store.leadMap.keys()], ['linkedin.com/in/p0', 'linkedin.com/in/p1', 'linkedin.com/in/p2', 'linkedin.com/in/p3']);
  assert.deepEqual({ ...store.leadMap.get('linkedin.com/in/p0') }, { profile_key: 'linkedin.com/in/p0', lead_id: 'L0', email: 'p0@a.example',
    heyreach_campaign_id: '48213', heyreach_campaign_name: 'LinkedIn Reengage Dec', source: 'push', batch_id: 'b1' });
  assert.deepEqual(toHeyReachLead(eligible[0]), { profileUrl: 'https://www.linkedin.com/in/p0', firstName: 'F', companyName: 'C', emailAddress: 'p0@a.example',
    customUserFields: [{ name: 'first_name', value: 'F' }, { name: 'company', value: 'C' }, { name: 'email', value: 'p0@a.example' }] });
});

// ── HTTP: webhook ───────────────────────────────────────────────────────────

test('webhook route: unauthenticated is 401, disabled is 503, bad JSON is 400, and a valid event is processed once', async () => {
  const crm = fakeCrm();
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push' });
  const env = { ...ON };
  const body = JSON.stringify(payload('connection_request_sent'));
  const post = (base, { token, headers = {}, data = body } = {}) => fetch(`${base}/api/webhooks/heyreach${token === undefined ? '' : `?token=${encodeURIComponent(token)}`}`,
    { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: data });
  await withApp(app => {
    registerHeyReachWebhookRoute(app, { express, getDeps: () => crm.deps, env, logger: silent });
    app.use(express.json());
  }, async base => {
    for (const attempt of [{}, { token: '' }, { token: 'wrong-token-wrong-token' }, { headers: { 'x-heyreach-secret': 'nope' } }]) {
      const response = await post(base, attempt);
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: 'Invalid webhook authentication' });
    }
    assert.equal(crm.store.events.size, 0, 'an unauthenticated delivery stores nothing');

    // Authenticated, but the kill switch is off: refused, nothing stored.
    env.HEYREACH_ENABLED = 'false';
    let response = await post(base, { token: SECRET });
    assert.equal(response.status, 503);
    assert.equal(crm.store.events.size, 0);
    assert.equal(crm.ledger.length, 0);
    delete env.HEYREACH_ENABLED;
    assert.equal((await post(base, { token: SECRET })).status, 503, 'off is the default');
    env.HEYREACH_ENABLED = 'true';

    assert.equal((await post(base, { token: SECRET, data: '{not json' })).status, 400);
    assert.equal((await post(base, { token: SECRET, data: '[1,2]' })).status, 400);

    response = await post(base, { token: SECRET });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'processed' });
    response = await post(base, { token: SECRET });
    assert.deepEqual(await response.json(), { status: 'already_processed' });
    assert.equal(crm.ledger.length, 1);

    // The other ways to present the secret.
    const raw = JSON.stringify(payload('connection_request_accepted'));
    const signature = crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
    response = await post(base, { headers: { 'x-heyreach-signature': signature }, data: raw });
    assert.deepEqual(await response.json(), { status: 'processed' });

    // An event type that is not handled is acknowledged and not stored.
    response = await post(base, { token: SECRET, data: JSON.stringify(payload('message_sent')) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ignored' });
    assert.equal(crm.store.events.size, 2);

    // A processing failure is a 500 with no detail; the event stays stored for the retry.
    crm.failReads = true;
    const other = payload('connection_request_sent');
    other.lead.profile_url = 'https://www.linkedin.com/in/second-person';
    other.lead.email_address = 'second@acme-staffing.example';
    response = await post(base, { token: SECRET, data: JSON.stringify(other) });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'Temporary processing failure' });
    assert.equal([...crm.store.events.values()].filter(row => row.status === 'failed').length, 1);
  });
});

test('webhook route: with no secret configured nothing is accepted, and repeated bad secrets are throttled', async () => {
  const crm = fakeCrm();
  await withApp(app => registerHeyReachWebhookRoute(app, { express, getDeps: () => crm.deps, env: { HEYREACH_ENABLED: 'true' }, logger: silent }), async base => {
    for (const token of ['', 'anything-at-all-anything', 'undefined']) {
      const response = await fetch(`${base}/api/webhooks/heyreach?token=${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(response.status, 401);
    }
  });
  await withApp(app => registerHeyReachWebhookRoute(app, { express, getDeps: () => crm.deps, env: ON, logger: silent }), async base => {
    let last = 0;
    for (let i = 0; i < 21; i += 1) {
      last = (await fetch(`${base}/api/webhooks/heyreach?token=guess-${i}-guess-guess-guess`, { method: 'POST', body: '{}' })).status;
    }
    assert.equal(last, 429, 'the 21st failure from one client is throttled');
  });
  assert.equal(crm.store.events.size, 0);
});

// ── HTTP: dashboard ─────────────────────────────────────────────────────────

function dashboardApp({ crm, env, client, inputs }) {
  const requireAuth = (req, res, next) => (req.headers.authorization === 'Basic ok' ? next() : res.status(401).send('Unauthorized'));
  return app => {
    app.use(express.json());
    registerHeyReachDashboardRoutes(app, requireAuth, {
      getDeps: () => crm.deps, getClient: () => client, env, logger: silent,
      readLeadStates: async ids => ({ leads: new Map(ids.filter(id => crm.byId.has(id)).map(id => [id, { ...crm.byId.get(id) }])), suppressedEmails: new Set(crm.suppression.keys()) }),
      readPushInputs: async () => inputs(),
    });
  };
}
const authed = (base, route, options = {}) => fetch(`${base}${route}`, { ...options, headers: { authorization: 'Basic ok', 'content-type': 'application/json', ...(options.headers || {}) } });

test('dashboard: every LinkedIn route is behind the dashboard auth', async () => {
  const crm = fakeCrm();
  await withApp(dashboardApp({ crm, env: ON, client: {}, inputs: async () => ({}) }), async base => {
    for (const [method, route] of [['GET', '/api/linkedin/overview'], ['POST', `/api/linkedin/tasks/${'a'.repeat(64)}/done`],
      ['POST', `/api/linkedin/events/${'a'.repeat(64)}/retry`], ['GET', '/api/linkedin/heyreach/status'], ['GET', '/api/linkedin/heyreach/campaigns'],
      ['POST', '/api/linkedin/heyreach/push']]) {
      assert.equal((await fetch(`${base}${route}`, { method })).status, 401, `${method} ${route}`);
    }
  });
  const source = fs.readFileSync(path.join(root, 'integrations/heyreach-routes.js'), 'utf8');
  const routes = source.match(/app\.(get|post)\('\/api\/linkedin[^']*', [a-zA-Z]+/g) || [];
  assert.equal(routes.length, 6);
  assert.ok(routes.every(line => line.endsWith('requireAuth')));
});

test('dashboard: per-campaign counts, events and replies per lead, orphans, and the reply task', async () => {
  const crm = fakeCrm({ leads: [lead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' }),
    lead({ id: 'L2', email: 'bo@beta.example', contactName: 'Bo Chen', company: 'Beta Labor' })] });
  crm.store.leadMap.set('linkedin.com/in/anna-lee', { profile_key: 'linkedin.com/in/anna-lee', lead_id: 'L1', source: 'push', heyreach_campaign_id: '48213', heyreach_campaign_name: 'LinkedIn Reengage Dec' });
  crm.store.leadMap.set('linkedin.com/in/bo-chen', { profile_key: 'linkedin.com/in/bo-chen', lead_id: 'L2', source: 'push', heyreach_campaign_id: '48213', heyreach_campaign_name: 'LinkedIn Reengage Dec' });
  const bo = type => { const body = payload(type); body.lead = { ...body.lead, profile_url: 'https://www.linkedin.com/in/bo-chen', full_name: 'Bo Chen', first_name: 'Bo', company_name: 'Beta Labor' }; return body; };
  const stranger = payload('connection_request_sent');
  stranger.lead = { ...stranger.lead, profile_url: 'https://www.linkedin.com/in/stranger', full_name: 'Sam Stranger' };
  for (const body of [payload('connection_request_sent'), payload('connection_request_accepted'), replyPayload('Yes, lets talk next week'),
    bo('connection_request_sent'), stranger]) await receiveHeyReachEvent(body, crm.deps);

  await withApp(dashboardApp({ crm, env: ON, client: {}, inputs: async () => ({}) }), async base => {
    const overview = await (await authed(base, '/api/linkedin/overview')).json();
    assert.deepEqual(overview.status, { enabled: true, apiKeyConfigured: true, webhookSecretConfigured: true, requestsPerMinute: 120 });
    assert.equal(JSON.stringify(overview).includes(API_KEY) || JSON.stringify(overview).includes(SECRET), false, 'no secret in the response');
    assert.equal(overview.campaigns.length, 1);
    assert.deepEqual({ ...overview.campaigns[0], lastEventAt: undefined }, { campaignId: '48213', name: 'LinkedIn Reengage Dec', pushed: 2, sent: 3, accepted: 1, replied: 1, lastEventAt: undefined });
    assert.deepEqual(overview.totals, { pushed: 2, sent: 3, accepted: 1, replied: 1 });
    assert.equal(overview.openTasks, 1);

    assert.deepEqual(overview.leads.map(item => item.leadId).sort(), ['L1', 'L2']);
    const anna = overview.leads.find(item => item.leadId === 'L1');
    assert.deepEqual(anna.events.map(event => event.type).sort(), ['connection_request_accepted', 'connection_request_sent', 'message_reply_received']);
    assert.equal(anna.replied && anna.sent && anna.accepted, true);
    assert.equal(anna.profileUrl, 'https://www.linkedin.com/in/anna-lee');
    assert.equal(anna.events.find(event => event.type === 'message_reply_received').text, 'Yes, lets talk next week');

    assert.equal(overview.replies.length, 1);
    const reply = overview.replies[0];
    assert.equal(reply.leadId, 'L1');
    assert.equal(reply.text, 'Yes, lets talk next week');
    assert.equal(reply.classification, 'wants a meeting');
    assert.equal(reply.taskStatus, 'open');
    assert.equal(reply.onHold, true);
    assert.equal(reply.optedOut, false);

    assert.equal(overview.orphans.length, 1);
    assert.equal(overview.orphans[0].name, 'Sam Stranger');
    assert.equal(overview.orphans[0].reason, 'no_match');

    // Marking the task handled closes the task only. The lead stays held.
    let response = await authed(base, `/api/linkedin/tasks/${reply.key}/done`, { method: 'POST', body: JSON.stringify({ by: 'owner' }) });
    assert.deepEqual(await response.json(), { ok: true, taskStatus: 'done' });
    response = await authed(base, `/api/linkedin/tasks/${reply.key}/done`, { method: 'POST', body: '{}' });
    assert.deepEqual(await response.json(), { ok: true, taskStatus: 'done', already: true });
    assert.ok(crm.byId.get('L1').notes.includes('[MANUAL HOLD]'));
    assert.equal((await (await authed(base, '/api/linkedin/overview')).json()).openTasks, 0);
    assert.equal((await authed(base, `/api/linkedin/tasks/${'f'.repeat(64)}/done`, { method: 'POST', body: '{}' })).status, 404);
    assert.equal((await authed(base, '/api/linkedin/tasks/not-a-key/done', { method: 'POST', body: '{}' })).status, 400);
  });
});

test('dashboard read model: a lead that could not be read shows an unknown hold, never "not held"', () => {
  const events = [{ event_key: 'k'.repeat(64), event_type: 'message_reply_received', occurred_at: '2026-12-01T18:00:00.000Z', heyreach_campaign_id: '1',
    heyreach_campaign_name: 'C', lead_id: 'L1', lead_name: 'Anna Lee', reply_text: 'hi', classification: 'UNSUBSCRIBE', task_status: 'open', status: 'processed', orphan: false }];
  const unknown = buildOverview({ events });
  assert.equal(unknown.replies[0].onHold, null);
  assert.equal(unknown.replies[0].optedOut, null);
  const known = buildOverview({ events, leadStates: new Map([['L1', lead({ notes: '[MANUAL HOLD] [REPLY: Unsubscribed]' })]]) });
  assert.equal(known.replies[0].onHold, true);
  assert.equal(known.replies[0].optedOut, true);
  const released = buildOverview({ events, leadStates: new Map([['L1', lead({ notes: '' })]]) });
  assert.equal(released.replies[0].onHold, false);
  assert.equal(released.replies[0].optedOut, false);
  assert.deepEqual(buildOverview({}).totals, { pushed: 0, sent: 0, accepted: 0, replied: 0 });
});

test('push route: a dry run pushes nothing; the real run needs the switch on and the dry run\'s digest', async () => {
  const crm = fakeCrm({ leads: [lead({ id: 'ok', email: 'ok@a.example' }), lead({ id: 'unsub', email: 'unsub@a.example', notes: '[REPLY: Unsubscribed]' }),
    lead({ id: 'midseq', email: 'midseq@a.example', stage: 'Contacted', emailStatus: 'emailed', emailStep: '1' })] });
  const rows = ['ok', 'unsub', 'midseq'].map((id, i) => ({ line: i + 2, linkedinUrl: `https://www.linkedin.com/in/${id}`, firstName: 'F', lastName: 'L', company: 'C', email: `${id}@a.example` }));
  const added = [];
  let lookups = 0;
  const client = {
    findCampaignByName: async name => { lookups += 1; if (name !== 'LinkedIn Reengage Dec') throw new HeyReachError('no HeyReach campaign is named that', { code: 'CAMPAIGN_NOT_FOUND', status: 404 }); return { id: '48213', name, status: 'IN_PROGRESS' }; },
    addLeadsToCampaign: async (id, leads) => { added.push({ id, leads }); return { added: leads.length, updated: 0, failed: 0, requests: 1 }; },
  };
  const env = { ...ON };
  let inputsFail = false;
  const inputs = async () => {
    if (inputsFail) throw Object.assign(new Error('outreach corpus unreadable: HTTP 503'), { code: 'corpus_unavailable' });
    return { leads: [...crm.byId.values()], suppressedEmails: new Set(), activitiesByLead: new Map() };
  };
  const push = (base, body) => authed(base, '/api/linkedin/heyreach/push', { method: 'POST', body: JSON.stringify(body) });
  await withApp(dashboardApp({ crm, env, client, inputs }), async base => {
    // Kill switch off: the dry run still plans, without contacting HeyReach.
    env.HEYREACH_ENABLED = 'false';
    let response = await push(base, { campaignName: 'LinkedIn Reengage Dec', rows });
    let data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.dryRun, true);
    assert.equal(data.pushed, false);
    assert.equal(data.campaign, null);
    assert.equal(lookups, 0);
    assert.deepEqual(data.summary.reasons, { [SKIP.UNSUBSCRIBED]: 1, [SKIP.ACTIVE_SEQUENCE]: 1 });
    response = await push(base, { campaignName: 'LinkedIn Reengage Dec', rows, apply: true, confirm: data.digest });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'INTEGRATION_DISABLED');
    assert.equal(added.length, 0);

    env.HEYREACH_ENABLED = 'true';
    response = await push(base, { campaignName: 'LinkedIn Reengage Dec', rows });
    data = await response.json();
    assert.deepEqual(data.campaign, { id: '48213', name: 'LinkedIn Reengage Dec', status: 'IN_PROGRESS' });
    assert.deepEqual(data.eligible.map(item => item.leadId), ['ok']);
    assert.equal(data.skipped.length, 2);
    assert.equal(added.length, 0, 'a dry run never adds a lead');
    assert.equal(crm.store.leadMap.size, 0);
    const digest = data.digest;

    // The real run without, or with the wrong, confirmation is refused.
    for (const confirm of [undefined, '', 'f'.repeat(64)]) {
      response = await push(base, { campaignName: 'LinkedIn Reengage Dec', rows, apply: true, confirm });
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'plan_changed');
    }
    // Lead state changed since the dry run: the same digest no longer applies.
    crm.byId.get('ok').notes = '[MANUAL HOLD] replied yesterday';
    response = await push(base, { campaignName: 'LinkedIn Reengage Dec', rows, apply: true, confirm: digest });
    assert.equal(response.status, 409);
    assert.equal(added.length, 0);
    crm.byId.get('ok').notes = '';

    // Unknown campaign, unreadable lead state: refused, nothing pushed.
    assert.equal((await push(base, { campaignName: 'Nope', rows, apply: true, confirm: digest })).status, 404);
    inputsFail = true;
    response = await push(base, { campaignName: 'LinkedIn Reengage Dec', rows, apply: true, confirm: digest });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).pushed, false);
    inputsFail = false;
    assert.equal(added.length, 0);

    // The confirmed real run.
    response = await push(base, { campaignName: 'LinkedIn Reengage Dec', rows, apply: true, confirm: digest, accountId: 7606 });
    data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.pushed, true);
    assert.deepEqual(data.result.totals, { attempted: 1, added: 1, updated: 0, failed: 0, requests: 1, mapped: 1 });
    assert.equal(added.length, 1);
    assert.equal(added[0].id, '48213');
    assert.deepEqual(added[0].leads.map(item => item.profileUrl), ['https://www.linkedin.com/in/ok']);
    assert.equal(crm.store.leadMap.get('linkedin.com/in/ok').lead_id, 'ok');

    // Running it again pushes nobody: the lead is already in that campaign.
    data = await (await push(base, { campaignName: 'LinkedIn Reengage Dec', rows })).json();
    assert.equal(data.summary.eligible, 0);
    assert.equal(data.summary.reasons[SKIP.ALREADY_PUSHED], 1);

    assert.equal((await push(base, { rows })).status, 400);
    assert.equal((await push(base, { campaignName: 'x' })).status, 400);
  });
});

// ── wiring and configuration pins ───────────────────────────────────────────

test('wiring: the webhook is public and registered before the JSON parser and the dashboard auth', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const webhookAt = server.indexOf("heyreachRoutes.registerHeyReachWebhookRoute(app, { express, getDeps: () => heyreachDeps() });");
  assert.ok(webhookAt > 0);
  assert.ok(webhookAt < server.indexOf("app.use(express.json({ limit: '10mb' }));"), 'raw body before the JSON parser');
  assert.ok(webhookAt < server.indexOf('app.use(requireAuth);'), 'public: HeyReach cannot present dashboard credentials');
  assert.ok(server.indexOf('heyreachRoutes.registerHeyReachDashboardRoutes(app, requireAuth, {') > server.indexOf('app.use(requireAuth);'));
  assert.match(server, /cron\.schedule\('3-58\/5 \* \* \* \*', \(\) => \{ runHeyReachMaintenance\(\); \}\);/);
  assert.match(server, /if \(!heyreachConfig\(\)\.enabled \|\| heyreachMaintenanceRunning\) return;/, 'the maintenance tick does nothing while the integration is off');
  // Lead writes go through applyLeadChange; reads are single-row canonical reads.
  const block = server.slice(server.indexOf('// ── HEYREACH (LinkedIn, ScaleLab only)'), server.indexOf('// ── AGENT ROUTES'));
  assert.match(block, /await applyLeadChange\(leadId, patch, \{ row, sheetsClient: sheets\(\), spreadsheetId: SPREADSHEET_ID, resumeIntent \}\);/);
  // Canonical single-row reads only, refused unless Supabase is the authority.
  assert.match(block, /if \(outreachWriteAuthority\(\) !== 'supabase' \|\| outreachStateMode\(\) !== 'primary'\) \{\s*throw new Error\('canonical outreach authority required'\);/);
  assert.match(block, /await readCanonicalLead\(leadId\)/);
  assert.match(block, /await readCanonicalOutreachRecipient\(email\)/);
  assert.match(block, /if \(canonical\.reason === 'lead not found in Supabase'\) return null;\s*throw new Error/, 'only "not found" is a missing lead; any other failure throws');
  assert.equal((block.match(/readOutreachCorpus\(\)/g) || []).length, 1, 'one corpus read, in the operator-invoked push only');
  assert.ok(block.indexOf('readOutreachCorpus()') > block.indexOf('async function heyreachPushInputs()'));
  // The boot line reports whether each secret is set, never its value.
  assert.match(server, /apiKey=\$\{hr\.apiKeyConfigured \? 'set' : 'unset'\}/);
  assert.equal(/console\.[a-z]+\([^)]*HEYREACH_(API_KEY|WEBHOOK_SECRET)/.test(server), false);
});

test('wiring: the HeyReach modules cannot send email or write a lead row themselves', () => {
  const files = fs.readdirSync(path.join(root, 'integrations')).filter(name => /^heyreach-.*\.js$/.test(name));
  assert.deepEqual(files.sort(), ['heyreach-client.js', 'heyreach-events.js', 'heyreach-push.js', 'heyreach-routes.js', 'heyreach-store.js', 'heyreach-webhook.js']);
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, 'integrations', file), 'utf8');
    const requires = [...source.matchAll(/require\('([^']+)'\)/g)].map(match => match[1]);
    for (const banned of ['gmail', 'smartlead-client', 'send-lock', 'send-safety', 'outreach-providers', 'googleapis', 'outreach-state', 'scalelab-reply-send']) {
      assert.ok(!requires.some(name => name.includes(banned)), `${file} must not require ${banned}`);
    }
    assert.equal(/outreach_leads/.test(source), false, `${file} never addresses the lead table directly`);
    assert.equal(/process\.env\.HEYREACH_API_KEY|console\.[a-z]+\([^)]*apiKey/.test(source), false, `${file} never reads the key outside the client's env or logs it`);
  }
  const client = fs.readFileSync(path.join(root, 'integrations/heyreach-client.js'), 'utf8');
  assert.equal((client.match(/HEYREACH_API_KEY/g) || []).length >= 1, true);
  assert.equal(/console\./.test(client), false, 'the client logs nothing');
});

test('configuration: the switch defaults off, no secret is committed, the workspace and migration are in place', () => {
  const env = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  assert.match(env, /^HEYREACH_ENABLED=false$/m);
  assert.match(env, /^HEYREACH_API_KEY=$/m);
  assert.match(env, /^HEYREACH_WEBHOOK_SECRET=$/m);

  assert.ok(WORKSPACE_IDS.includes('linkedin'));
  assert.ok(navigationFor(getClient('scalelab')).workspaces.includes('linkedin'));
  assert.equal(navigationFor(getClient('jole')).workspaces.includes('linkedin'), false, 'ScaleLab only');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.match(html, /data-workspace="linkedin"/);
  assert.match(html, /if \(name === 'linkedin'\) return loadLinkedInWorkspace\(\);/);
  assert.match(html, /linkedin:  \['LinkedIn', /);
  assert.match(html, /fetch\('\/api\/linkedin\/overview'\)/);
  // Prospect text reaches the page only through esc().
  const view = html.slice(html.indexOf('function renderLinkedInWorkspace()'), html.indexOf('async function openLinkedInLead('));
  // (`data.days` is a number written through textContent.)
  assert.equal(/\$\{\s*(row|lead|event)\.[A-Za-z.]+\s*\}/.test(view), false, 'no value is interpolated without esc()');
  assert.ok((view.match(/esc\(/g) || []).length >= 25);

  const sql = fs.readFileSync(path.join(root, 'supabase/migrations/20261201120000_heyreach_linkedin.sql'), 'utf8');
  for (const table of ['heyreach_events', 'heyreach_leads']) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table} \\(`));
    assert.match(sql, new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY;`));
    assert.match(sql, new RegExp(`REVOKE ALL ON public\\.${table} FROM PUBLIC, anon, authenticated;`));
  }
  assert.equal(/\bDROP\b|ALTER TABLE public\.(?!heyreach_)|\bDELETE\b|\bUPDATE public\.|\bTRUNCATE\b/.test(sql), false, 'additive only');
  for (const type of SUPPORTED_EVENTS) assert.ok(sql.includes(`'${type}'`), type);

  const script = fs.readFileSync(path.join(root, 'scripts/heyreach-push-linkedin-list.js'), 'utf8');
  assert.match(script, /if \(args\.apply && !\/\^\[0-9a-f\]\{64\}\$\/\.test\(args\.confirm\)\) throw new Error\('--apply needs --confirm <digest> from the dry run'\);/);
  assert.equal(/HEYREACH_API_KEY/.test(script), false, 'the script holds no HeyReach key');
});
