'use strict';
/**
 * heyreach-routes.js: HTTP surface of the HeyReach (LinkedIn) channel. ScaleLab only.
 *
 * PUBLIC (registered before the JSON parser and the dashboard auth)
 *   POST /api/webhooks/heyreach      shared secret or signature required (401 otherwise);
 *                                    503 while HEYREACH_ENABLED is not "true"
 *
 * DASHBOARD (Basic auth)
 *   GET  /api/linkedin/overview             per-campaign counts, per-lead events and replies, orphans
 *   POST /api/linkedin/tasks/:key/done      mark a reply task handled (does not touch the lead or its hold)
 *   POST /api/linkedin/events/:key/retry    retry an event that did not finish
 *   GET  /api/linkedin/heyreach/status      switches and counters; never a secret
 *   GET  /api/linkedin/heyreach/campaigns   campaigns in HeyReach
 *   POST /api/linkedin/heyreach/push        plan (dry run, default) or push a LinkedIn list
 *
 * Nothing here sends email. The push is the only call that changes anything in
 * HeyReach, and only with apply: true plus the digest of a dry run.
 */

const crypto = require('node:crypto');
const { verifyWebhookAuth, REPLY_EVENTS, CLASSIFICATION_LABEL, profileUrlFromKey } = require('./heyreach-events');
const { heyreachConfig, HeyReachError } = require('./heyreach-client');
const { receiveHeyReachEvent, processStoredEvent, dispatchLinkedInAlerts, safeError } = require('./heyreach-webhook');
const { planPush, executePush, MAX_ROWS } = require('./heyreach-push');
const { createAuthAttemptGuard, clientKey } = require('./dashboard-auth');
const { hasManualHold, manualHoldReleased, sendSuppressionReason } = require('./pipeline-state');

const KEY_PATTERN = /^[0-9a-f]{64}$/;

function registerHeyReachWebhookRoute(app, { express, getDeps, env = process.env, logger = console,
  guard = createAuthAttemptGuard({ maxFailures: 20 }) } = {}) {
  // Raw bytes: a signature covers exactly what was sent. Any content type.
  app.post('/api/webhooks/heyreach', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const client = clientKey(req);
    if (guard.inspect(client).blocked) return res.status(429).json({ error: 'Too many authentication attempts' });
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const auth = verifyWebhookAuth({ rawBody, headers: req.headers, query: req.query, secret: env.HEYREACH_WEBHOOK_SECRET });
    if (!auth.ok) {
      guard.recordFailure(client);
      return res.status(401).json({ error: 'Invalid webhook authentication' });
    }
    guard.recordSuccess(client);
    if (!heyreachConfig(env).enabled) return res.status(503).json({ error: 'HeyReach integration is disabled' });
    let payload;
    try { payload = JSON.parse(rawBody.toString('utf8')); } catch (_) { return res.status(400).json({ error: 'Invalid JSON' }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return res.status(400).json({ error: 'Invalid JSON' });
    let deps;
    try { deps = getDeps(); } catch (_) { return res.status(503).json({ error: 'HeyReach storage is unavailable' }); }
    try {
      const result = await receiveHeyReachEvent(payload, deps);
      res.status(200).json({ status: result.status });
      // The alert goes out after HeyReach has its answer; a failure here is retried by the maintenance tick.
      if (result.reply) {
        dispatchLinkedInAlerts({ store: deps.store, sendSms: deps.sendSms, notify: deps.notify, now: deps.now(), env: deps.env, log: deps.log })
          .catch(error => logger.warn(`[heyreach] alert dispatch failed: ${safeError(error)}`));
      }
    } catch (error) {
      // No payload, name or address in the log: a short reference only.
      const ref = crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 12);
      logger.error(`[heyreach] webhook processing failed for delivery ${ref}: ${safeError(error)}`);
      res.status(500).json({ error: 'Temporary processing failure' });
    }
  });
}

const identityOf = row => row.lead_id || row.profile_key || row.event_key;

/**
 * The dashboard read model. PURE. events: heyreach_events rows, newest first.
 * leadMap: heyreach_leads rows. leadStates: Map(leadId -> canonical lead) for
 * leads with a reply, so a reply row can say whether the lead is still on hold.
 */
function buildOverview({ events = [], leadMap = [], leadStates = new Map(), suppressedEmails = new Set(), now = Date.now() } = {}) {
  const campaigns = new Map();
  const campaign = (id, name) => {
    const key = String(id || name || '');
    if (!campaigns.has(key)) campaigns.set(key, { campaignId: String(id || ''), name: String(name || '') || '(no campaign named)',
      pushed: 0, sent: new Set(), accepted: new Set(), replied: new Set(), lastEventAt: '' });
    const entry = campaigns.get(key);
    if (name && entry.name === '(no campaign named)') entry.name = String(name);
    return entry;
  };
  for (const item of leadMap) if (item.source === 'push') campaign(item.heyreach_campaign_id, item.heyreach_campaign_name).pushed += 1;

  const leads = new Map();
  const replies = [];
  const orphans = [];
  for (const row of events) {
    const entry = campaign(row.heyreach_campaign_id, row.heyreach_campaign_name);
    const who = identityOf(row);
    const isReply = REPLY_EVENTS.includes(row.event_type);
    if (row.event_type === 'connection_request_sent') entry.sent.add(who);
    if (row.event_type === 'connection_request_accepted') entry.accepted.add(who);
    if (isReply) entry.replied.add(who);
    if (String(row.occurred_at) > entry.lastEventAt) entry.lastEventAt = String(row.occurred_at);

    const profileUrl = row.profile_url || profileUrlFromKey(row.profile_key);
    const base = { key: row.event_key, type: row.event_type, at: row.occurred_at, campaign: entry.name };
    if (row.orphan || !row.lead_id) {
      // Not yet matched and not finished is "pending", not an orphan.
      if (row.orphan) orphans.push({ ...base, name: row.lead_name || '', company: row.lead_company || '', profileUrl,
        reason: row.orphan_reason || '', text: isReply ? (row.reply_text || '') : '',
        classification: CLASSIFICATION_LABEL[row.classification] || '' });
      continue;
    }
    if (!leads.has(row.lead_id)) leads.set(row.lead_id, { leadId: row.lead_id, name: row.lead_name || '', company: row.lead_company || '',
      profileUrl, campaigns: [], sent: false, accepted: false, replied: false, lastEventAt: '', events: [] });
    const lead = leads.get(row.lead_id);
    if (!lead.campaigns.includes(entry.name)) lead.campaigns.push(entry.name);
    if (!lead.profileUrl && profileUrl) lead.profileUrl = profileUrl;
    if (row.event_type === 'connection_request_sent') lead.sent = true;
    if (row.event_type === 'connection_request_accepted') lead.accepted = true;
    if (isReply) lead.replied = true;
    if (String(row.occurred_at) > lead.lastEventAt) lead.lastEventAt = String(row.occurred_at);
    lead.events.push({ ...base, ...(isReply ? { text: row.reply_text || '', classification: CLASSIFICATION_LABEL[row.classification] || '' } : {}) });
    if (isReply) {
      const state = leadStates.get(row.lead_id);
      const suppressed = state ? sendSuppressionReason({ ...state, notes: String(state.notes || '').split('[MANUAL HOLD]').join('') }, { suppressedEmails }) : null;
      replies.push({ ...base, leadId: row.lead_id, name: row.lead_name || '', firstName: row.lead_first_name || '', company: row.lead_company || '',
        profileUrl, text: row.reply_text || '', classification: CLASSIFICATION_LABEL[row.classification] || '',
        matchedBy: row.matched_by || '', taskStatus: row.task_status || '', taskDoneAt: row.task_done_at || '', alertStatus: row.alert_status || '',
        processing: row.status,
        // null when the lead could not be read: the page says "unknown", never "not held".
        onHold: state ? hasManualHold(state.notes) && !manualHoldReleased(state.notes, now) : null,
        optedOut: state ? Boolean(suppressed) : null });
    }
  }
  const count = entry => ({ campaignId: entry.campaignId, name: entry.name, pushed: entry.pushed, sent: entry.sent.size,
    accepted: entry.accepted.size, replied: entry.replied.size, lastEventAt: entry.lastEventAt });
  const campaignRows = [...campaigns.values()].map(count).sort((a, b) => String(b.lastEventAt).localeCompare(String(a.lastEventAt)) || a.name.localeCompare(b.name));
  return {
    campaigns: campaignRows,
    totals: campaignRows.reduce((sum, row) => ({ pushed: sum.pushed + row.pushed, sent: sum.sent + row.sent,
      accepted: sum.accepted + row.accepted, replied: sum.replied + row.replied }), { pushed: 0, sent: 0, accepted: 0, replied: 0 }),
    replies, orphans,
    leads: [...leads.values()].sort((a, b) => String(b.lastEventAt).localeCompare(String(a.lastEventAt))),
    openTasks: replies.filter(row => row.taskStatus === 'open').length,
  };
}

function registerHeyReachDashboardRoutes(app, requireAuth, { getDeps, getClient, readLeadStates, readPushInputs,
  env = process.env, logger = console } = {}) {
  const unavailable = (res, error, what) => {
    logger.warn(`[heyreach] ${what} unavailable: ${safeError(error)}`);
    return res.status(503).json({ error: `${what} is unavailable right now.` });
  };
  const status = () => {
    const config = heyreachConfig(env);
    return { enabled: config.enabled, apiKeyConfigured: config.apiKeyConfigured, webhookSecretConfigured: config.webhookSecretConfigured,
      requestsPerMinute: config.requestsPerMinute };
  };

  app.get('/api/linkedin/overview', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { store } = getDeps();
      const days = Math.max(1, Math.min(Number.parseInt(req.query.days, 10) || 90, 365));
      const since = new Date(Date.now() - days * 86400000).toISOString();
      const [events, leadMap, unfinished] = await Promise.all([store.listEvents({ since }), store.listLeadMap(), store.countUnfinished()]);
      const replyLeadIds = [...new Set(events.filter(row => row.lead_id && REPLY_EVENTS.includes(row.event_type)).map(row => row.lead_id))];
      // A failed state read leaves hold/opt-out "unknown" on the page; it never blanks the page.
      const state = await readLeadStates(replyLeadIds).catch(() => ({ leads: new Map(), suppressedEmails: new Set() }));
      res.json({ status: status(), days, attention: unfinished,
        ...buildOverview({ events, leadMap, leadStates: state.leads, suppressedEmails: state.suppressedEmails }) });
    } catch (error) { unavailable(res, error, 'LinkedIn activity'); }
  });

  app.post('/api/linkedin/tasks/:key/done', requireAuth, async (req, res) => {
    const key = String(req.params.key || '');
    if (!KEY_PATTERN.test(key)) return res.status(400).json({ error: 'invalid task id' });
    try {
      const { store } = getDeps();
      const by = String((req.body && req.body.by) || 'owner').replace(/[^\w .@-]/g, '').slice(0, 80) || 'owner';
      const done = await store.transition(key, { task_status: 'open' }, { task_status: 'done', task_done_at: new Date().toISOString(), task_done_by: by });
      if (done) return res.json({ ok: true, taskStatus: 'done' });
      const row = await store.getEvent(key);
      if (!row || !row.task_status) return res.status(404).json({ error: 'no such reply task' });
      return res.json({ ok: true, taskStatus: row.task_status, already: true });
    } catch (error) { unavailable(res, error, 'LinkedIn tasks'); }
  });

  app.post('/api/linkedin/events/:key/retry', requireAuth, async (req, res) => {
    const key = String(req.params.key || '');
    if (!KEY_PATTERN.test(key)) return res.status(400).json({ error: 'invalid event id' });
    if (!heyreachConfig(env).enabled) return res.status(503).json({ error: 'HeyReach integration is disabled' });
    try {
      const deps = getDeps();
      const result = await deps.locks.run(key, async () => {
        const row = await deps.store.getEvent(key);
        return row ? processStoredEvent(row, deps, { force: true }) : null;
      });
      if (!result) return res.status(404).json({ error: 'no such event' });
      res.json({ ok: true, status: result.status });
    } catch (error) {
      logger.warn(`[heyreach] retry of event ${key.slice(0, 12)} failed: ${safeError(error)}`);
      res.status(502).json({ error: 'The event still fails. It stays stored and will be retried.' });
    }
  });

  app.get('/api/linkedin/heyreach/status', requireAuth, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    let attention = null;
    try { attention = await getDeps().store.countUnfinished(); } catch (_) { attention = null; }
    res.json({ ...status(), attention });
  });

  app.get('/api/linkedin/heyreach/campaigns', requireAuth, async (_req, res) => {
    try {
      res.json({ campaigns: await getClient().listCampaigns() });
    } catch (error) {
      const known = error instanceof HeyReachError;
      res.status(known && error.code === 'INTEGRATION_DISABLED' ? 503 : 502).json({ error: known ? error.message : 'HeyReach request failed', code: known ? error.code : '' });
    }
  });

  let pushRunning = false;
  app.post('/api/linkedin/heyreach/push', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const apply = body.apply === true;
    const campaignName = String(body.campaignName || '').trim();
    const rows = Array.isArray(body.rows) ? body.rows : null;
    if (!campaignName) return res.status(400).json({ error: 'campaignName is required' });
    if (!rows || !rows.length) return res.status(400).json({ error: 'rows (the parsed list) are required' });
    if (rows.length > MAX_ROWS) return res.status(400).json({ error: `a list may hold at most ${MAX_ROWS} rows` });
    const config = heyreachConfig(env);
    if (apply && !config.enabled) return res.status(503).json({ error: 'HeyReach integration is disabled (HEYREACH_ENABLED is not "true"). Nothing was pushed.', code: 'INTEGRATION_DISABLED' });
    if (apply && pushRunning) return res.status(409).json({ error: 'a push is already running' });
    if (apply) pushRunning = true;
    try {
      // The campaign is looked up only when the integration is on. With it off
      // the dry run still shows who would be skipped; it cannot name the campaign.
      let campaign = null;
      let campaignNote = '';
      if (config.enabled) {
        try { campaign = await getClient().findCampaignByName(campaignName); }
        catch (error) {
          if (!(error instanceof HeyReachError)) throw error;
          if (apply) return res.status(error.status === 404 ? 404 : error.status === 409 ? 409 : 502).json({ error: error.message, code: error.code });
          campaignNote = error.message;
        }
      } else campaignNote = 'HeyReach integration is disabled, so the campaign was not looked up';
      const inputs = await readPushInputs();
      const { store } = getDeps();
      const leadMap = await store.listLeadMap();
      const clean = rows.map((row, index) => ({
        line: Number.isInteger(row && row.line) ? row.line : index + 2,
        linkedinUrl: String((row && row.linkedinUrl) || '').slice(0, 400), firstName: String((row && row.firstName) || '').slice(0, 120),
        lastName: String((row && row.lastName) || '').slice(0, 120), company: String((row && row.company) || '').slice(0, 200),
        email: String((row && row.email) || '').trim().toLowerCase().slice(0, 254), leadId: String((row && row.leadId) || '').slice(0, 80),
      }));
      const plan = planPush({ rows: clean, leads: inputs.leads, suppressedEmails: inputs.suppressedEmails,
        activitiesByLead: inputs.activitiesByLead, leadMap, campaignId: campaign ? campaign.id : '' });
      const report = { campaign: campaign ? { id: campaign.id, name: campaign.name, status: campaign.status } : null, campaignNote,
        summary: plan.summary, digest: plan.digest, eligible: plan.eligible, skipped: plan.skipped };
      if (!apply) return res.json({ dryRun: true, pushed: false, ...report });
      if (!campaign) return res.status(409).json({ error: campaignNote || 'the HeyReach campaign could not be resolved', pushed: false });
      if (String(body.confirm || '') !== plan.digest) {
        return res.status(409).json({ error: 'The plan is not the one the dry run showed (the list, the campaign or lead state changed). Run the dry run again and confirm its digest.',
          code: 'plan_changed', pushed: false, digest: plan.digest, summary: plan.summary });
      }
      const batchId = `push-${new Date().toISOString()}-${plan.digest.slice(0, 8)}`;
      const result = await executePush({ plan, campaign, client: getClient(), store, batchId,
        linkedInAccountId: body.accountId === undefined || body.accountId === null || body.accountId === '' ? null : body.accountId });
      logger.log(`[heyreach] push ${batchId}: ok=${result.ok} attempted=${result.totals.attempted} added=${result.totals.added} updated=${result.totals.updated} failed=${result.totals.failed}`);
      return res.status(result.ok ? 200 : 502).json({ dryRun: false, pushed: result.totals.attempted > 0, batchId, result, ...report });
    } catch (error) {
      if (error && error.code === 'corpus_unavailable') return res.status(503).json({ error: 'Lead state could not be read, so nothing was planned or pushed.', pushed: false });
      return unavailable(res, error, 'The LinkedIn push');
    } finally {
      if (apply) pushRunning = false;
    }
  });
}

module.exports = { registerHeyReachWebhookRoute, registerHeyReachDashboardRoutes, buildOverview };
