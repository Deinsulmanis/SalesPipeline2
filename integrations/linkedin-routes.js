'use strict';
/**
 * linkedin-routes.js: dashboard routes for LinkedIn outreach (Basic auth). ScaleLab only.
 *
 *   POST /api/linkedin/outreach/load                 queue a reviewed list (dry run unless apply)
 *   POST /api/linkedin/outreach/push                 today's capped push (dry run unless apply + confirm)
 *   POST /api/linkedin/outreach/sweep                email-side stops, 14-day rule, InMail flags (dry run unless apply)
 *   POST /api/linkedin/outreach/:leadId/inmail-sent  record an InMail the owner sent by hand
 *   POST /api/linkedin/outreach/:leadId/stopped      record that the owner stopped the lead in HeyReach
 *   GET  /api/linkedin/summary                       the daily summary
 *   POST /api/linkedin/heyreach/test/add             test mode: add one named profile to the test campaign (dry run unless apply)
 *   POST /api/linkedin/heyreach/test/stop            test mode: stop that profile in the test campaign (dry run unless apply)
 *   GET  /api/linkedin/heyreach/test/events          test mode: the webhook events received from the test campaign
 *
 * Only a real push adds leads to HeyReach, and only a real sweep stops one
 * there. Both refuse while HEYREACH_ENABLED is not "true". Nothing here sends
 * email, a LinkedIn message or an InMail.
 */

const { heyreachConfig, HeyReachError } = require('./heyreach-client');
const { loadList, runDailyPush, runSweep, markInmailSent, markStoppedByHand, buildSummary, testAdd, testStop, testEvents } = require('./linkedin-runner');
const { MAX_ROWS } = require('./linkedin-list');

const short = error => String((error && error.message) || 'failed').replace(/[\r\n\x00-\x1f]+/g, ' ').replace(/\S+@\S+/g, '[email]').slice(0, 200);

function registerLinkedInOutreachRoutes(app, requireAuth, { getDeps, env = process.env, logger = console } = {}) {
  // One answer for every failure: a refusal keeps its own status and code; a
  // missing table says so; anything else is "unavailable" with no detail.
  const fail = (res, error, what) => {
    if (error && error.code && error.status && !(error instanceof HeyReachError)) {
      return res.status(error.status).json({ error: error.message, code: error.code, ...(error.digest ? { digest: error.digest } : {}) });
    }
    if (error instanceof HeyReachError) return res.status(error.code === 'INTEGRATION_DISABLED' ? 503 : 502).json({ error: error.message, code: error.code });
    if (error && error.code === 'corpus_unavailable') return res.status(503).json({ error: 'Lead state could not be read, so nothing was planned or changed.' });
    if (/returned 404/.test(String(error && error.message))) {
      return res.status(503).json({ error: 'LinkedIn outreach tables are not installed (the migration has not been applied).', code: 'not_installed' });
    }
    logger.warn(`[linkedin] ${what} failed: ${short(error)}`);
    return res.status(503).json({ error: `${what} is unavailable right now.` });
  };
  const cleanRows = rows => rows.map((row, index) => ({
    line: Number.isInteger(row && row.line) ? row.line : index + 2,
    linkedinUrl: String((row && row.linkedinUrl) || '').slice(0, 400), email: String((row && row.email) || '').trim().toLowerCase().slice(0, 254),
    leadId: String((row && row.leadId) || '').slice(0, 80), arm: String((row && row.arm) || '').slice(0, 40),
    score: String((row && row.score) ?? '').slice(0, 20), title: String((row && row.title) || '').slice(0, 200),
  }));

  app.post('/api/linkedin/outreach/load', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    if (!Array.isArray(body.rows) || !body.rows.length) return res.status(400).json({ error: 'rows (the parsed list) are required' });
    if (body.rows.length > MAX_ROWS) return res.status(400).json({ error: `a list may hold at most ${MAX_ROWS} rows` });
    try {
      res.json(await loadList({ rows: cleanRows(body.rows), deps: getDeps(), apply: body.apply === true,
        defaultArm: String(body.defaultArm || ''), batch: String(body.batch || '').replace(/[^\w .-]/g, '').slice(0, 120) }));
    } catch (error) { fail(res, error, 'The list load'); }
  });

  app.post('/api/linkedin/outreach/push', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    try {
      res.json(await runDailyPush({ deps: getDeps(), apply: body.apply === true, confirm: String(body.confirm || '') }));
    } catch (error) { fail(res, error, 'The LinkedIn push'); }
  });

  app.post('/api/linkedin/outreach/sweep', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const apply = (req.body || {}).apply === true;
    if (apply && !heyreachConfig(env).enabled) return res.status(503).json({ error: 'HeyReach integration is disabled. Nothing was changed.', code: 'INTEGRATION_DISABLED' });
    try { res.json(await runSweep({ deps: getDeps(), apply })); } catch (error) { fail(res, error, 'The LinkedIn sweep'); }
  });

  app.post('/api/linkedin/outreach/:leadId/inmail-sent', requireAuth, async (req, res) => {
    const leadId = String(req.params.leadId || '');
    if (!/^[\w.:-]{1,80}$/.test(leadId)) return res.status(400).json({ error: 'invalid lead id' });
    try {
      const deps = getDeps();
      res.json(await markInmailSent({ store: deps.store, leadId, now: deps.now() }));
    } catch (error) { fail(res, error, 'Recording the InMail'); }
  });

  app.post('/api/linkedin/outreach/:leadId/stopped', requireAuth, async (req, res) => {
    const leadId = String(req.params.leadId || '');
    if (!/^[\w.:-]{1,80}$/.test(leadId)) return res.status(400).json({ error: 'invalid lead id' });
    try {
      const deps = getDeps();
      res.json(await markStoppedByHand({ store: deps.store, leadId, now: deps.now() }));
    } catch (error) { fail(res, error, 'Recording the manual stop'); }
  });

  // Test mode. One profile per call, in the test campaign only; no cap, ledger or lead table is involved.
  const text = (value, max) => String(value === undefined || value === null ? '' : value).slice(0, max);
  app.post('/api/linkedin/heyreach/test/add', requireAuth, async (req, res) => {
    const body = req.body || {};
    try {
      res.json(await testAdd({ deps: getDeps(), linkedinUrl: text(body.linkedinUrl, 400), firstName: text(body.firstName, 100), lastName: text(body.lastName, 100),
        company: text(body.company, 100), note: text(body.note, 1000), apply: body.apply === true }));
    } catch (error) { fail(res, error, 'The HeyReach test add'); }
  });
  app.post('/api/linkedin/heyreach/test/stop', requireAuth, async (req, res) => {
    const body = req.body || {};
    try { res.json(await testStop({ deps: getDeps(), linkedinUrl: text(body.linkedinUrl, 400), apply: body.apply === true })); }
    catch (error) { fail(res, error, 'The HeyReach test stop'); }
  });
  app.get('/api/linkedin/heyreach/test/events', requireAuth, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await testEvents({ deps: getDeps() })); } catch (error) { fail(res, error, 'The HeyReach test events'); }
  });

  app.get('/api/linkedin/summary', requireAuth, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await buildSummary({ deps: getDeps() })); } catch (error) { fail(res, error, 'The LinkedIn summary'); }
  });
}

module.exports = { registerLinkedInOutreachRoutes };
