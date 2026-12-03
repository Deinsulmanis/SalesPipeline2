'use strict';
// Dashboard "Generate sample" for Insurance Campaign 1 (the phone fallback to
// the reply trigger) and the PDF download. POST builds the list and the PDF for
// one lead, stores them, creates the same Gmail DRAFT the reply trigger would
// (in the lead's latest reply thread, from the inbox that received it) and logs
// it on the lead's timeline. Nothing here sends. The automatic trigger is gated
// by INSURANCE_SAMPLE_LIST_ENABLED; this button is an owner action and is not.
const { generateInsuranceSampleForLead } = require('./insurance-sample-list-flow');
const { createSampleDraft } = require('./insurance-sample-draft');
const { isInsuranceMarked } = require('./insurance-campaign');
const { sha256 } = require('./insurance-sample-store');

const SAMPLE_ID = /^[0-9a-f-]{36}$/;
const downloadUrl = sampleId => `/api/insurance/campaign-1/samples/${sampleId}/pdf`;

function activityMeta(row) {
  try { return JSON.parse(row?.metadata || '{}'); } catch { return {}; }
}

/** The lead's latest reply on record: { threadId, rfcMessageId, subject, mailboxId, occurredAt } or null. */
function latestReplyThread(activities, leadId) {
  const id = String(leadId || '');
  let latest = null;
  for (const row of activities || []) {
    if (String(row.sourceLeadId || '') !== id || !String(row.eventId || '').startsWith('gmail-reply:')) continue;
    const meta = activityMeta(row);
    if (!meta.gmailThreadId || !meta.senderInboxId || (meta.clientId && meta.clientId !== 'scalelab')) continue;
    const at = Date.parse(row.occurredAt || '');
    if (!Number.isFinite(at) || (latest && latest.at >= at)) continue;
    latest = { at, threadId: meta.gmailThreadId, rfcMessageId: meta.rfcMessageId || '', subject: row.subject || '',
      mailboxId: meta.senderInboxId, occurredAt: row.occurredAt };
  }
  if (!latest) return null;
  const { at, ...thread } = latest;
  return thread;
}

/**
 * The inbox to draft from: the one that received the latest reply (in that
 * thread); else the lead's own sender inbox (a new thread); else none.
 * Gmail thread ids belong to one mailbox, so a thread is only kept with its inbox.
 */
function pickSender({ thread, lead, senders }) {
  const byId = id => (senders || []).find(item => item.id === String(id || '').trim()) || null;
  const receiving = thread ? byId(thread.mailboxId) : null;
  if (receiving) return { sender: receiving, thread };
  const own = byId(lead?.senderInboxId);
  return { sender: own, thread: null };
}

/**
 * deps: {
 *   readLead(id) -> { ok, lead, reason }       one canonical row
 *   readSuppression() -> Set                     strict; throws when unreadable
 *   readActivities() -> rows                     the shared dataset snapshot
 *   senders() -> configured Gmail inboxes
 *   gmailFor(inboxId) -> { sender, gmail }
 *   samples() -> insurance sample store          throws when the database is unavailable
 *   build(lead, now) -> sample                   buildInsuranceSample with live clients
 *   appendFooter(text) -> text
 *   recordActivity(event)                        timeline append
 *   afterWrite()                                 cache invalidation
 *   log(message)
 * }
 */
function registerInsuranceSampleRoutes(app, requireAuth, deps) {
  const inFlight = new Set();
  const log = deps.log || (() => {});

  app.post('/api/insurance/campaign-1/leads/:leadId/sample', requireAuth, async (req, res) => {
    const leadId = String(req.params.leadId || '').trim();
    if (!leadId) return res.status(400).json({ error: 'lead id required' });
    if (inFlight.has(leadId)) return res.status(409).json({ error: 'A sample for this lead is already being built.', code: 'in_progress' });
    inFlight.add(leadId);
    const started = Date.now();
    try {
      const canonical = await deps.readLead(leadId);
      if (!canonical?.ok) {
        const missing = /not found/i.test(String(canonical?.reason || ''));
        return res.status(missing ? 404 : 503).json({ error: missing ? 'lead not found' : `lead unreadable: ${canonical?.reason}`,
          code: missing ? 'not_found' : 'lead_unavailable' });
      }
      const lead = canonical.lead;
      if ((lead.clientId && lead.clientId !== 'scalelab') || !isInsuranceMarked(lead)) {
        return res.status(422).json({ error: 'Not an Insurance Campaign 1 lead.', code: 'not_insurance' });
      }
      let samples;
      try { samples = deps.samples(); } catch (error) {
        return res.status(503).json({ error: 'Sample storage is unavailable; nothing was built.', code: 'storage_unavailable' });
      }
      const [suppressedEmails, activities] = await Promise.all([deps.readSuppression(), deps.readActivities()]);
      const picked = pickSender({ thread: latestReplyThread(activities, lead.id), lead, senders: deps.senders() });
      const result = await generateInsuranceSampleForLead({
        lead, thread: picked.thread, sender: picked.sender, suppressedEmails, now: new Date(),
        deps: {
          samples, build: deps.build, appendFooter: deps.appendFooter, log,
          createDraft: async ({ sender, inbound, subject, body, attachments }) => {
            const { sender: inbox, gmail } = deps.gmailFor(sender.id);
            const draft = await createSampleDraft(gmail, { fromEmail: inbox.email, fromName: inbox.fromName,
              to: String(lead.email || '').trim(), subject, body, attachments, inbound });
            return { id: draft.id, inbox: inbox.email };
          },
          publishTask: async event => { await deps.recordActivity(event); },
        },
      });
      if (result.status === 'drafted' || result.status === 'built') await Promise.resolve(deps.afterWrite?.()).catch(() => {});
      const buildMs = Date.now() - started;
      log(`lead ${lead.id}: ${result.status}${result.reason ? ` (${result.reason})` : ''} in ${buildMs} ms`);
      if (result.status === 'refused') return res.status(422).json({ ...result, code: 'refused' });
      if (result.status === 'failed') return res.status(200).json({ ...result, buildMs });
      return res.json({ ...result, buildMs, downloadUrl: downloadUrl(result.sampleId) });
    } catch (error) {
      if (error?.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
      log(`lead ${leadId}: error ${error.message}`);
      return res.status(500).json({ error: `Couldn't generate the sample: ${error.message}` });
    } finally {
      inFlight.delete(leadId);
    }
  });

  // The lead's samples, newest first (no PDF bytes).
  app.get('/api/insurance/campaign-1/leads/:leadId/samples', requireAuth, async (req, res) => {
    try {
      const rows = await deps.samples().listForLead(String(req.params.leadId || '').trim(), 10);
      res.json({ samples: rows.map(row => ({ sampleId: row.sample_id, status: row.status, trigger: row.trigger, hook: row.hook,
        area: row.area, rows: row.row_count, dataFreshness: row.data_freshness, pulledOn: row.pulled_on, reason: row.reason || '',
        filename: row.filename, drafted: Boolean(row.gmail_draft_id), createdAt: row.created_at,
        downloadUrl: row.status === 'failed' ? null : downloadUrl(row.sample_id) })) });
    } catch (error) {
      log(`sample list read failed: ${error.message}`);
      res.status(503).json({ error: 'Sample storage is unavailable.', code: 'storage_unavailable' });
    }
  });

  // The PDF itself, from private storage (dashboard auth).
  app.get('/api/insurance/campaign-1/samples/:sampleId/pdf', requireAuth, async (req, res) => {
    const sampleId = String(req.params.sampleId || '');
    if (!SAMPLE_ID.test(sampleId)) return res.status(404).json({ error: 'not found' });
    try {
      const row = await deps.samples().get(sampleId);
      if (!row || row.client_id !== 'scalelab' || !row.pdf_base64) return res.status(404).json({ error: 'not found' });
      const bytes = Buffer.from(row.pdf_base64, 'base64');
      if (row.pdf_sha256 && sha256(bytes) !== row.pdf_sha256) return res.status(500).json({ error: 'stored PDF failed its checksum' });
      const filename = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.pdf$/.test(row.filename || '') ? row.filename : 'sample.pdf';
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(bytes);
    } catch (error) {
      log(`sample download failed: ${error.message}`);
      res.status(503).json({ error: 'Sample storage is unavailable.', code: 'storage_unavailable' });
    }
  });
}

module.exports = { registerInsuranceSampleRoutes, latestReplyThread, pickSender, downloadUrl };
