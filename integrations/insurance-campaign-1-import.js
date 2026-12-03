'use strict';

/**
 * Insurance Campaign 1 import (owner brief 2026-11-29).
 *
 * Writes new Import-stage ScaleLab leads, each carrying its sealed Insurance
 * Campaign 1 profile (insurance-campaign-1-profile.js) in campaign_notes, in
 * the AWAITING_COPY state: no copy variant, no copy version. Such a lead cannot
 * be queued or sent (insurance-campaign.js insuranceSendBlock). The import
 * never queues, routes or sends, and takes no send-ready approval: approval is
 * given later, with the copy, through the assignment path.
 *
 * Dedupe guard, with no exception of any kind:
 *   - an address on the global Suppression list is refused;
 *   - an address already in the lead database (any client, any campaign) is
 *     refused, except the identical Insurance Campaign 1 record, which is a
 *     safe no-op (so a retried request never writes twice);
 *   - an agency domain (the record's domain or its email domain) that already
 *     has ANY ScaleLab lead is refused: Campaign 3, Campaign 4, an earlier
 *     ScaleLab campaign, or another Insurance Campaign 1 lead;
 *   - inside one request the first record for an address or agency domain is
 *     kept and every later one refused (one contact per agency);
 *   - a personal mailbox, a junk address, a contact that is not verified, an
 *     unknown hook or a missing agency name is refused.
 *
 * Every column of the approved list is kept on the profile. final_hook stays
 * editable later (insurance-campaign-1-assign.js). A catch-all address is
 * flagged so it is queued last when sending starts.
 */

const crypto = require('node:crypto');
const { classify } = require('../check-leads');
const { resolveLeadClient } = require('./clients/ownership');
const { DEFAULT_CLIENT_ID } = require('./clients/registry');
const { INSURANCE_CAMPAIGN_1, isInsuranceMarked } = require('./insurance-campaign');
const { INSURANCE_C1_HOOKS } = require('./insurance-campaign-1-copy');
const {
  LIST_FIELDS, COPY_STATUS, REVIEW_STATUS, serializeInsuranceProfile, readInsuranceProfile, hasInsuranceProfileMarker,
} = require('./insurance-campaign-1-profile');

const INS_IMPORT_SCHEMA = 'insurance_campaign_1_import_v1';
const MAX_RECORDS = 500;
const COHORTS = Object.freeze(['A_TX', 'A_OR', 'B']);
const US_STATE = /^[A-Z]{2}$/;
const STATE_CODES = Object.freeze({ alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT',
  delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY',
  louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT',
  nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC',
  'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV',
  wisconsin: 'WI', wyoming: 'WY', 'district of columbia': 'DC' });
const PERSONAL_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com',
  'msn.com', 'aol.com', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'gmx.com', 'yandex.com', 'mail.com',
  'att.net', 'comcast.net', 'sbcglobal.net', 'bellsouth.net', 'verizon.net', 'ymail.com']);

const text = value => (value === null || value === undefined ? '' : String(value).trim());
const normalizeEmail = value => text(value).toLowerCase();
// The list's state column is kept as written; hq_state is its two-letter code, or blank when it is not a US state.
const stateCode = value => {
  const raw = text(value);
  if (US_STATE.test(raw.toUpperCase()) && Object.values(STATE_CODES).includes(raw.toUpperCase())) return raw.toUpperCase();
  return STATE_CODES[raw.toLowerCase()] || '';
};
const emailDomain = email => normalizeEmail(email).split('@')[1] || '';
const normalizeDomain = value => text(value).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
const hostOf = value => {
  const raw = text(value).toLowerCase();
  if (!raw) return '';
  try { return new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
};
const workDomains = domains => [...new Set(domains.map(normalizeDomain).filter(d => d && !PERSONAL_DOMAINS.has(d)))];
const companyDomainsOf = lead => {
  const sealed = hasInsuranceProfileMarker(lead) ? readInsuranceProfile(lead) : null;
  return workDomains([hostOf(lead.website), emailDomain(lead.email), sealed?.ok ? sealed.profile.company_domain : '']);
};

function insuranceImportKeyFor(email) {
  return crypto.createHash('sha256').update(`${INSURANCE_CAMPAIGN_1.id}|${normalizeEmail(email)}`).digest('hex').slice(0, 32);
}

function validateInsurancePayload(payload = {}) {
  const fail = message => { throw Object.assign(new Error(message), { code: 'invalid_payload' }); };
  if (!payload || typeof payload !== 'object') fail('payload must be an object');
  if (payload.schema !== INS_IMPORT_SCHEMA) fail(`schema must be ${INS_IMPORT_SCHEMA}`);
  if (!Array.isArray(payload.records) || !payload.records.length) fail('records must be a non-empty array');
  if (payload.records.length > MAX_RECORDS) fail(`at most ${MAX_RECORDS} records per request`);
  if (!text(payload.sourcing_run_id)) fail('sourcing_run_id is required');
  return { records: payload.records, sourcingRunId: text(payload.sourcing_run_id) };
}

/** Which campaign an existing ScaleLab lead belongs to, for the refusal code. */
function campaignOf(lead) {
  if (isInsuranceMarked(lead)) return 'insurance_campaign_1';
  const { isCampaign4Marked, isStaffingV4Marked, STAFFING_CAMPAIGN_V4 } = require('./staffing-campaign');
  if (isCampaign4Marked(lead)) return 'campaign_4';
  if (isStaffingV4Marked(lead) || text(lead.campaign) === STAFFING_CAMPAIGN_V4.name) return 'campaign_3';
  return 'earlier_scalelab_campaign';
}

function indexCorpus(leads = []) {
  const byEmail = new Map();
  const scalelabDomains = new Map();
  for (const lead of leads) {
    const email = normalizeEmail(lead.email);
    if (email) byEmail.set(email, [...(byEmail.get(email) || []), lead]);
    const owner = resolveLeadClient(lead);
    // A lead whose owner cannot be resolved still counts as ScaleLab's (fail safe).
    if (!owner.ok || owner.clientId === DEFAULT_CLIENT_ID) {
      for (const domain of companyDomainsOf(lead)) scalelabDomains.set(domain, [...(scalelabDomains.get(domain) || []), lead]);
    }
  }
  return { byEmail, scalelabDomains };
}

const catchAllOf = row => {
  const explicit = text(row.catch_all).toLowerCase();
  if (explicit === 'true' || explicit === 'false') return explicit;
  return /catch[\s-]?all/i.test(text(row.email_status)) ? 'true' : 'false';
};
const verifiedStatus = status => /^(?:valid|verified)\b/i.test(text(status));

/** Pure: which records would be written, which are already imported, and why the rest are refused. */
function evaluateInsuranceImport(payload, { leads = [], suppressedEmails = new Set() } = {}, { now = () => new Date().toISOString(), newId } = {}) {
  const request = validateInsurancePayload(payload);
  const index = indexCorpus(leads);
  const accepted = [];
  const alreadyImported = [];
  const refusals = [];
  const claimed = new Set(); // addresses and agency domains already taken by an earlier record of this request
  const keysOf = record => {
    const row = record?.row || {};
    const email = normalizeEmail(row.email);
    return [`email:${email}`, ...workDomains([row.domain, emailDomain(email)]).map(d => `domain:${d}`)];
  };
  request.records.forEach((record, position) => {
    const row = record?.row || {};
    const email = normalizeEmail(row.email);
    const domain = normalizeDomain(row.domain);
    const agency = text(row.agency);
    const firstName = text(row.first_name);
    const state = stateCode(row.state);
    const cohort = text(row.cohort);
    const finalHook = text(row.final_hook);
    const refuse = (code, reason) => refusals.push({ index: position, email, agency, code, reason });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || classify(email) !== 'CLEAN') return refuse('invalid_email', 'email is missing or not deliverable-looking');
    if (PERSONAL_DOMAINS.has(emailDomain(email))) return refuse('personal_mailbox', 'a personal mailbox is not an agency contact');
    if (!domain) return refuse('missing_domain', 'the agency domain is required');
    if (!agency) return refuse('missing_agency', 'the agency name is required');
    if (!firstName) return refuse('missing_first_name', 'the contact first name is required');
    if (!verifiedStatus(row.email_status)) return refuse('contact_not_verified', 'only verified contacts are imported');
    if (!COHORTS.includes(cohort)) return refuse('invalid_cohort', `cohort must be one of ${COHORTS.join(', ')}`);
    if (finalHook && !INSURANCE_C1_HOOKS.includes(finalHook)) return refuse('invalid_final_hook', `final_hook must be one of ${INSURANCE_C1_HOOKS.join(', ')}`);
    if (suppressedEmails.has(email)) return refuse('suppressed', 'address is on the global suppression list');
    const keys = [...new Set(keysOf(record))];
    if (keys.some(key => claimed.has(key))) return refuse('duplicate_in_batch', 'an earlier record of this request has this address or agency domain');
    const sameEmail = index.byEmail.get(email) || [];
    if (sameEmail.length) {
      const sameRecord = sameEmail.every(lead => {
        const read = readInsuranceProfile(lead, { campaignId: INSURANCE_CAMPAIGN_1.id });
        return read.ok && normalizeEmail(read.profile.email) === email;
      });
      if (sameRecord && new Set(sameEmail.map(lead => text(lead.id))).size === 1) {
        alreadyImported.push({ index: position, email, agency, leadId: text(sameEmail[0].id) });
        keys.forEach(key => claimed.add(key));
        return undefined;
      }
      const otherClient = sameEmail.some(lead => { const owner = resolveLeadClient(lead); return owner.ok && owner.clientId !== DEFAULT_CLIENT_ID; });
      if (otherClient) return refuse('cross_client_duplicate', 'this address already exists in the lead database');
      return refuse(`email_in_${campaignOf(sameEmail[0])}`, 'this address already exists in a ScaleLab campaign');
    }
    const domainLeads = workDomains([domain, emailDomain(email)]).flatMap(d => index.scalelabDomains.get(d) || []);
    if (domainLeads.length) {
      const where = domainLeads.map(campaignOf);
      const first = ['campaign_3', 'campaign_4', 'insurance_campaign_1', 'earlier_scalelab_campaign'].find(code => where.includes(code));
      return refuse(`company_in_${first}`, 'a ScaleLab lead already exists for this agency domain');
    }
    const profile = {
      campaign_id: INSURANCE_CAMPAIGN_1.id,
      ...Object.fromEntries(LIST_FIELDS.map(field => [field, text(row[field]).slice(0, 600)])),
      email, domain, catch_all: catchAllOf(row),
      contact_name: text(`${firstName} ${text(row.last_name)}`), company: agency, company_domain: domain, hq_state: state,
      var_first_name: firstName, var_company: agency, contact_status: 'VALID',
      sourcing_run_id: request.sourcingRunId, imported_at: String(now()),
      final_hook: finalHook, copy_status: COPY_STATUS.AWAITING, copy_variant: '', copy_version: '',
      review_status: REVIEW_STATUS.AWAITING, assigned_at: '', assigned_by: '',
    };
    let campaignNotes;
    try { campaignNotes = serializeInsuranceProfile(profile); } catch (error) { return refuse('profile_invalid', error.message); }
    const sealed = readInsuranceProfile({ campaign_notes: campaignNotes }, { campaignId: INSURANCE_CAMPAIGN_1.id });
    if (!sealed.ok) return refuse('profile_integrity_failed', sealed.detail || sealed.reason);
    keys.forEach(key => claimed.add(key));
    accepted.push({
      index: position, importKey: insuranceImportKeyFor(email), cohort, finalHook, hookSegment: text(row.hook_segment), catchAll: profile.catch_all === 'true',
      lead: {
        id: newId ? newId() : '', company: agency, contactName: profile.contact_name, email, city: text(row.city),
        tradeType: '', website: `https://${domain}`,
        stage: 'Import', emailStatus: '', lastEmailedAt: '', emailStep: '',
        notes: '', reviewCount: '', rating: '', tier: '', siteContext: '',
        campaign: INSURANCE_CAMPAIGN_1.name, campaign_notes: campaignNotes, enrichment_attempted: '',
        leadNiche: INSURANCE_CAMPAIGN_1.niche,
        // Explicit Insurance Campaign 1 identity from the first write; no sender, nothing routed.
        senderInboxId: '', emailTemplateId: INSURANCE_CAMPAIGN_1.emailTemplateId, routingRequired: 'true',
        intendedCampaignVersion: INSURANCE_CAMPAIGN_1.id, clientId: DEFAULT_CLIENT_ID,
      },
    });
    return undefined;
  });
  const refusalsByCode = {};
  for (const refusal of refusals) refusalsByCode[refusal.code] = (refusalsByCode[refusal.code] || 0) + 1;
  return { request, accepted, alreadyImported, refusals, refusalsByCode };
}

const tally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});

/** The import. `dryRun` (the default) writes nothing. */
async function importInsuranceLeads({ payload, dryRun = true, readCorpus, appendLeads, mirrorLeads, newId, now } = {}) {
  if (!readCorpus || !appendLeads || !mirrorLeads || !newId) throw new Error('Insurance Campaign 1 import requires readCorpus, appendLeads, mirrorLeads and newId');
  validateInsurancePayload(payload);
  const corpus = await readCorpus();
  const result = evaluateInsuranceImport(payload, corpus, { now, newId });
  const leads = result.accepted.map(item => item.lead);
  let written = 0;
  let mirror = null;
  if (!dryRun && leads.length) {
    await appendLeads(leads);
    written = leads.length;
    mirror = await mirrorLeads(leads);
  }
  return {
    dryRun: Boolean(dryRun), campaignId: INSURANCE_CAMPAIGN_1.id, campaign: INSURANCE_CAMPAIGN_1.name,
    templateId: INSURANCE_CAMPAIGN_1.emailTemplateId, sourcingRunId: result.request.sourcingRunId,
    state: 'Awaiting copy', queued: 0,
    received: result.request.records.length, accepted: leads.length, alreadyImported: result.alreadyImported.length,
    refused: result.refusals.length, written, mirror,
    byCohort: tally(result.accepted, item => item.cohort), byFinalHook: tally(result.accepted, item => item.finalHook),
    byHookSegment: tally(result.accepted, item => item.hookSegment), catchAll: result.accepted.filter(item => item.catchAll).length,
    leads: result.accepted.map(item => ({ index: item.index, id: item.lead.id, email: item.lead.email, agency: item.lead.company, finalHook: item.finalHook })),
    alreadyImportedLeads: result.alreadyImported, refusals: result.refusals, refusalsByCode: result.refusalsByCode,
  };
}

module.exports = {
  INS_IMPORT_SCHEMA, MAX_RECORDS, validateInsurancePayload, evaluateInsuranceImport, importInsuranceLeads, insuranceImportKeyFor,
};
