'use strict';
// Supabase storage for Insurance Campaign 1 sample lists (the PDF and its
// rows). Server-side secret key; RLS denies anon/authenticated. A failed
// read or write throws: the caller drafts nothing without a stored copy.
const { createHash } = require('node:crypto');
const { mirrorConfig } = require('./supabase-mirror');

const TABLE = 'insurance_sample_lists';
const SUMMARY_COLUMNS = 'sample_id,lead_id,action_id,trigger,hook,status,reason,area,scope,row_count,data_source,data_freshness,'
  + 'pulled_on,filename,pdf_sha256,gmail_draft_id,mailbox_id,thread_id,credits_used,created_at';

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

function createInsuranceSampleStore({ env = process.env, fetchImpl = global.fetch } = {}) {
  const config = mirrorConfig(env);
  if (!config.enabled) throw new Error('insurance sample database unavailable');
  const headers = { apikey: config.key, Authorization: 'Bearer ' + config.key, 'Content-Type': 'application/json' };
  async function request(method, query, body, prefer) {
    const response = await fetchImpl(`${config.url}/rest/v1/${TABLE}?${new URLSearchParams(query)}`, {
      method, headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) }, signal: AbortSignal.timeout(10000),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`insurance sample storage returned ${response.status}`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('invalid insurance sample storage response');
    return rows;
  }
  return {
    /** Insert one sample. A ready sample carries its PDF; a failed one only its reason. */
    async save({ sampleId, leadId, actionId = null, trigger, sample, mailboxId = null, threadId = null }) {
      const ready = sample.status === 'ready';
      const row = {
        sample_id: sampleId, client_id: 'scalelab', lead_id: leadId, action_id: actionId, trigger,
        hook: sample.hook || sample.inputs?.hook || 'unknown', status: ready ? 'built' : 'failed',
        reason: ready ? null : String(sample.reason || '').slice(0, 300), area: sample.area || null, scope: sample.scope || null,
        row_count: ready ? sample.rowCount : 0, data_source: sample.sourceLabel || null,
        data_freshness: sample.freshness || null, pulled_on: sample.pulledOn || null,
        rows: ready ? sample.rows : [], filename: ready ? sample.filename : null,
        pdf_base64: ready ? sample.pdf.toString('base64') : null, pdf_sha256: ready ? sha256(sample.pdf) : null,
        mailbox_id: mailboxId, thread_id: threadId, credits_used: sample.creditsUsed || 0,
      };
      const [saved] = await request('POST', {}, row, 'return=representation');
      if (!saved || saved.sample_id !== sampleId) throw new Error('insurance sample not saved');
      return saved;
    },
    async markDrafted(sampleId, { gmailDraftId, mailboxId, threadId }) {
      const [row] = await request('PATCH', { sample_id: 'eq.' + sampleId, status: 'eq.built' },
        { status: 'drafted', gmail_draft_id: gmailDraftId, mailbox_id: mailboxId || null, thread_id: threadId || null,
          updated_at: new Date().toISOString() }, 'return=representation');
      if (!row) throw new Error('insurance sample draft not recorded');
      return row;
    },
    /** One sample with its PDF (download). */
    async get(sampleId) {
      if (!/^[0-9a-f-]{36}$/.test(String(sampleId || ''))) return null;
      return (await request('GET', { sample_id: 'eq.' + sampleId, limit: '1' }))[0] || null;
    },
    /** The lead's samples, newest first, without the PDF bytes. */
    async listForLead(leadId, limit = 10) {
      return request('GET', { lead_id: 'eq.' + leadId, select: SUMMARY_COLUMNS, order: 'created_at.desc', limit: String(limit) });
    },
  };
}

module.exports = { createInsuranceSampleStore, TABLE, sha256 };
