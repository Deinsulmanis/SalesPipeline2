'use strict';
/**
 * heyreach-push.js: push a reviewed LinkedIn list into one HeyReach campaign.
 * ScaleLab only. The planner is PURE; the executor takes its client and store.
 *
 * A row is pushed only when all of this holds, checked against canonical state
 * at the moment of the run:
 *   - it has a LinkedIn member profile URL, once in the file;
 *   - it is a known ScaleLab lead (matched by lead id, then by email). An
 *     unknown row is skipped: its suppression and sequence state cannot be shown;
 *   - the lead is not suppressed: no opt-out, not-interested, bounce or archive
 *     tag, no [MANUAL HOLD], and neither its address nor the row's address is on
 *     the Suppression list;
 *   - the lead is not in an active sequence: not queued or mid-sequence in an
 *     email campaign, no scheduled resume, no active stage sequence;
 *   - it was not already pushed to this campaign.
 *
 * Dry run first, always. The real run must present the digest the dry run
 * printed, and is refused if the plan is no longer the same.
 */

const crypto = require('node:crypto');
const { profileKey, profileUrlFromKey, normalizeEmail } = require('./heyreach-events');
const { sendSuppressionReason, deriveAutomationState } = require('./pipeline-state');
const { deriveSequenceState, SEQUENCE_STATUS } = require('./stage-sequences');
const { scaleLabOwner } = require('./scalelab-response-classification');
const { isArchivedLead } = require('./lead-archive');
const { MAX_LEADS_PER_REQUEST } = require('./heyreach-client');

const MAX_ROWS = 5000;
const SKIP = Object.freeze({
  NO_LINKEDIN_URL: 'no_linkedin_url', DUPLICATE: 'duplicate_in_file', UNKNOWN_LEAD: 'unknown_lead',
  NOT_SCALELAB: 'not_scalelab', ARCHIVED: 'archived', UNSUBSCRIBED: 'suppressed_unsubscribed',
  NOT_INTERESTED: 'suppressed_not_interested', BOUNCED: 'suppressed_bounced', MANUAL_HOLD: 'manual_hold',
  SUPPRESSION_LIST: 'suppressed_list', ACTIVE_SEQUENCE: 'active_sequence', STATE_UNKNOWN: 'state_unknown',
  ALREADY_PUSHED: 'already_pushed',
});

// Header names a list may use, normalised to lowercase letters and digits.
const COLUMN_ALIASES = Object.freeze({
  linkedinUrl: ['linkedinurl', 'linkedin', 'linkedinprofile', 'linkedinprofileurl', 'profileurl', 'personlinkedinurl', 'linkedinlink', 'liurl'],
  firstName: ['firstname', 'first', 'givenname'],
  lastName: ['lastname', 'last', 'surname', 'familyname'],
  fullName: ['name', 'fullname', 'contactname', 'contact'],
  company: ['company', 'companyname', 'organization', 'organisation', 'account', 'agency'],
  email: ['email', 'emailaddress', 'workemail', 'contactemail'],
  leadId: ['leadid', 'id', 'crmid', 'coldemailid'],
});

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes, CRLF, a leading BOM. */
function parseCsv(text) {
  const source = String(text || '').replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"') { if (source[i + 1] === '"') { field += '"'; i += 1; } else quoted = false; }
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.some(value => value.trim() !== '')) rows.push(row);
      row = [];
    } else field += char;
  }
  row.push(field);
  if (row.some(value => value.trim() !== '')) rows.push(row);
  return rows;
}

/** CSV text -> [{ line, linkedinUrl, firstName, lastName, company, email, leadId }]. Throws on an unusable header. */
function rowsFromCsv(text) {
  const table = parseCsv(text);
  if (!table.length) throw new Error('the list is empty');
  const header = table[0].map(name => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
  const column = {};
  for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
    const index = header.findIndex(name => aliases.includes(name));
    if (index !== -1) column[field] = index;
  }
  if (column.linkedinUrl === undefined) throw new Error('the list has no LinkedIn URL column (expected a header such as linkedin_url)');
  if (column.email === undefined && column.leadId === undefined) throw new Error('the list needs an email or lead_id column to match leads');
  const cell = (row, field) => (column[field] === undefined ? '' : String(row[column[field]] || '').trim());
  return table.slice(1).map((row, index) => {
    let firstName = cell(row, 'firstName');
    let lastName = cell(row, 'lastName');
    const fullName = cell(row, 'fullName');
    if (!firstName && fullName) { const [first, ...rest] = fullName.split(/\s+/); firstName = first; if (!lastName) lastName = rest.join(' '); }
    return { line: index + 2, linkedinUrl: cell(row, 'linkedinUrl'), firstName, lastName,
      company: cell(row, 'company'), email: normalizeEmail(cell(row, 'email')), leadId: cell(row, 'leadId') };
  });
}

function suppressionSkip(reason) {
  if (reason === '[REPLY: Unsubscribed]') return SKIP.UNSUBSCRIBED;
  if (reason === '[REPLY: Not Interested]') return SKIP.NOT_INTERESTED;
  if (String(reason).startsWith('[BOUNCED')) return SKIP.BOUNCED;
  if (String(reason).startsWith('[ARCHIVED')) return SKIP.ARCHIVED;
  if (reason === '[MANUAL HOLD]') return SKIP.MANUAL_HOLD;
  return SKIP.SUPPRESSION_LIST;
}

/** Why this lead may not be pushed, or null. One verdict, most permanent reason first. */
function leadSkipReason(lead, { suppressedEmails, activities = [], now = Date.now() }) {
  if (!scaleLabOwner(lead)) return { reason: SKIP.NOT_SCALELAB };
  if (isArchivedLead(lead)) return { reason: SKIP.ARCHIVED };
  const suppressed = sendSuppressionReason(lead, { suppressedEmails });
  if (suppressed) return { reason: suppressionSkip(suppressed) };
  if (['unsub', 'unsubscribed'].includes(String(lead.stage || '').trim().toLowerCase())) return { reason: SKIP.UNSUBSCRIBED };
  const automation = deriveAutomationState(lead, now);
  if (['active', 'scheduled'].includes(automation.state)) return { reason: SKIP.ACTIVE_SEQUENCE, detail: automation.reason };
  if (automation.state === 'unknown') return { reason: SKIP.STATE_UNKNOWN, detail: automation.reason };
  const sequence = deriveSequenceState(activities);
  if (sequence.status === SEQUENCE_STATUS.ACTIVE) return { reason: SKIP.ACTIVE_SEQUENCE, detail: `stage sequence ${sequence.sequenceId || ''} is active`.trim() };
  return null;
}

/**
 * The plan. rows: rowsFromCsv output. leads: the canonical corpus.
 * suppressedEmails: the Suppression list. activitiesByLead: Map(leadId -> rows).
 * leadMap: existing heyreach_leads rows. campaignId: '' when not resolved.
 */
function planPush({ rows, leads, suppressedEmails, activitiesByLead = new Map(), leadMap = [], campaignId = '', now = Date.now() }) {
  if (!(suppressedEmails instanceof Set)) throw new Error('the Suppression list is required to plan a push');
  if (rows.length > MAX_ROWS) throw new Error(`a list may hold at most ${MAX_ROWS} rows`);
  const byId = new Map();
  const byEmail = new Map();
  for (const lead of leads) {
    if (lead.id) byId.set(String(lead.id), lead);
    const email = normalizeEmail(lead.email);
    // Only ScaleLab's lead answers for an address; another client's row never does.
    if (email && scaleLabOwner(lead) && !byEmail.has(email)) byEmail.set(email, lead);
  }
  const pushed = new Map(leadMap.map(item => [item.profile_key, item]));
  const seen = new Set();
  const eligible = [];
  const skipped = [];
  const skip = (row, reason, detail = '', lead = null) => skipped.push({ line: row.line, reason, detail,
    leadId: lead ? lead.id : '', email: row.email || (lead ? normalizeEmail(lead.email) : ''), company: row.company || (lead ? lead.company : '') });
  for (const row of rows) {
    const key = profileKey(row.linkedinUrl);
    if (!key) { skip(row, SKIP.NO_LINKEDIN_URL); continue; }
    if (seen.has(key)) { skip(row, SKIP.DUPLICATE); continue; }
    seen.add(key);
    const lead = (row.leadId && byId.get(row.leadId)) || (row.email && byEmail.get(row.email)) || null;
    if (!lead) { skip(row, SKIP.UNKNOWN_LEAD); continue; }
    // The address in the file is checked too: it may differ from the lead's.
    if (row.email && suppressedEmails.has(row.email)) { skip(row, SKIP.SUPPRESSION_LIST, '', lead); continue; }
    const verdict = leadSkipReason(lead, { suppressedEmails, activities: activitiesByLead.get(String(lead.id)) || [], now });
    if (verdict) { skip(row, verdict.reason, verdict.detail || '', lead); continue; }
    const prior = pushed.get(key);
    if (prior && campaignId && String(prior.heyreach_campaign_id) === String(campaignId)) { skip(row, SKIP.ALREADY_PUSHED, '', lead); continue; }
    const [contactFirst = '', ...contactRest] = String(lead.contactName || '').trim().split(/\s+/);
    eligible.push({
      line: row.line, profileKey: key, profileUrl: profileUrlFromKey(key), leadId: String(lead.id),
      firstName: row.firstName || contactFirst, lastName: row.lastName || contactRest.join(' '),
      company: row.company || String(lead.company || ''), email: normalizeEmail(lead.email) || row.email,
      // Shown in the dry run only: an earlier email reply does not block the push.
      repliedByEmail: String(lead.emailStatus || '').trim().toLowerCase() === 'replied',
    });
  }
  const reasons = {};
  for (const item of skipped) reasons[item.reason] = (reasons[item.reason] || 0) + 1;
  return {
    eligible, skipped,
    summary: { rows: rows.length, eligible: eligible.length, skipped: skipped.length, reasons,
      eligibleRepliedByEmail: eligible.filter(item => item.repliedByEmail).length },
    digest: planDigest(campaignId, eligible),
  };
}

/** Identifies exactly which profiles would go to which campaign. */
function planDigest(campaignId, eligible) {
  return crypto.createHash('sha256').update(JSON.stringify([String(campaignId || ''), eligible.map(item => [item.profileKey, item.leadId])])).digest('hex');
}

const customField = (name, value) => ({ name, value: String(value || '') });

/** HeyReach lead payload: the profile URL, with name, company and email as native and custom fields. */
function toHeyReachLead(item) {
  return {
    profileUrl: item.profileUrl,
    ...(item.firstName ? { firstName: item.firstName } : {}),
    ...(item.lastName ? { lastName: item.lastName } : {}),
    ...(item.company ? { companyName: item.company } : {}),
    ...(item.email ? { emailAddress: item.email } : {}),
    customUserFields: [customField('first_name', item.firstName), customField('last_name', item.lastName),
      customField('company', item.company), customField('email', item.email)].filter(field => field.value),
  };
}

/**
 * The real run. One HeyReach request per chunk; the profile -> lead mapping of
 * a chunk is stored as soon as HeyReach accepts it, so webhook events for those
 * leads match at once. A failed chunk stops the run; earlier chunks stay pushed
 * and are skipped as already_pushed by the next run.
 */
async function executePush({ plan, campaign, client, store, batchId, linkedInAccountId = null, chunkSize = MAX_LEADS_PER_REQUEST }) {
  const totals = { attempted: 0, added: 0, updated: 0, failed: 0, requests: 0, mapped: 0 };
  const size = Math.max(1, Math.min(Number(chunkSize) || MAX_LEADS_PER_REQUEST, MAX_LEADS_PER_REQUEST));
  for (let offset = 0; offset < plan.eligible.length; offset += size) {
    const chunk = plan.eligible.slice(offset, offset + size);
    let result;
    try {
      result = await client.addLeadsToCampaign(campaign.id, chunk.map(toHeyReachLead), { linkedInAccountId, chunkSize: size });
    } catch (error) {
      return { ok: false, totals, stoppedAt: offset, error: String(error.message || 'HeyReach request failed').slice(0, 300), code: error.code || '' };
    }
    totals.attempted += chunk.length; totals.requests += result.requests;
    totals.added += result.added; totals.updated += result.updated; totals.failed += result.failed;
    try {
      const mapped = await store.upsertLeadMap(chunk.map(item => ({ profile_key: item.profileKey, lead_id: item.leadId, email: item.email,
        heyreach_campaign_id: String(campaign.id), heyreach_campaign_name: campaign.name, source: 'push', batch_id: batchId })));
      totals.mapped += mapped.length;
    } catch (_) {
      // HeyReach has these leads; only our profile mapping is missing. Their
      // events still match by email. Stop, so the gap is one chunk at most.
      return { ok: false, totals, stoppedAt: offset + chunk.length, code: 'mapping_not_stored',
        error: 'HeyReach accepted the leads but the profile mapping could not be stored; their events will match by email' };
    }
  }
  return { ok: true, totals };
}

module.exports = { MAX_ROWS, SKIP, COLUMN_ALIASES, parseCsv, rowsFromCsv, leadSkipReason, planPush, planDigest, toHeyReachLead, executePush };
