'use strict';

/**
 * Commercial Roofing import (owner brief 2026-12-05).
 *
 * Writes new Import-stage ScaleLab leads, each carrying its sealed Commercial
 * Roofing profile (commercial-roofing-profile.js) in campaign_notes, in the
 * AWAITING_COPY state. Such a lead cannot be queued or sent
 * (commercial-roofing-campaign.js commercialRoofingSendBlock). The import never
 * queues, routes, assigns a sender or sends, and takes no send-ready approval.
 *
 * Dedupe guard, with no exception of any kind:
 *   - an address on the global Suppression list is refused;
 *   - an address already in the lead database (any client, any campaign) is
 *     refused, except the identical Commercial Roofing record, which is a safe
 *     no-op (so a retried request never writes twice);
 *   - a company domain (the record's domain or its email domain) that already
 *     has ANY ScaleLab lead is refused: Campaign 3, Campaign 4, Insurance
 *     Campaign 1, a lead of the retired roofing offer, an earlier ScaleLab
 *     campaign, or another Commercial Roofing lead;
 *   - inside one request the first record for an address or company domain is
 *     kept and every later one refused (one contact per firm);
 *   - a junk address, an email that is not valid or catch-all, or a missing
 *     company, domain or first name is refused.
 *
 * A personal mailbox (gmail.com, yahoo.com, ...) is accepted when the record
 * names the firm's own website domain: the approved list keeps such an address
 * only when it was verified and published on the firm's own site (owner
 * decision 2026-12-05). The firm is deduped by its website domain, never by
 * the mailbox provider, and the profile keeps email_on_company_domain = N.
 *
 * Every column of the approved list is kept on the profile. A catch-all address
 * is flagged so it can be queued last when sending starts.
 */

const crypto = require('node:crypto');
const { classify } = require('../check-leads');
const { resolveLeadClient } = require('./clients/ownership');
const { DEFAULT_CLIENT_ID } = require('./clients/registry');
const { COMMERCIAL_ROOFING, isCommercialRoofingMarked } = require('./commercial-roofing-campaign');
const {
  LIST_FIELDS, COPY_STATUS, REVIEW_STATUS, serializeCommercialRoofingProfile, readCommercialRoofingProfile, hasCommercialRoofingProfileMarker,
} = require('./commercial-roofing-profile');

const CR_IMPORT_SCHEMA = 'commercial_roofing_import_v1';
const MAX_RECORDS = 1500;
const FOCUS_TAGS = Object.freeze(['COMMERCIAL_CORE', 'MIXED_COMMERCIAL_RESIDENTIAL']);
const EMAIL_STATUSES = Object.freeze(['valid', 'catch_all']);
const STATE_CODES = new Set(['AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME',
  'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN',
  'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC']);
const PERSONAL_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com',
  'msn.com', 'aol.com', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'gmx.com', 'yandex.com', 'mail.com',
  'att.net', 'comcast.net', 'sbcglobal.net', 'bellsouth.net', 'verizon.net', 'ymail.com', 'cox.net', 'charter.net',
  'frontier.com', 'windstream.net', 'earthlink.net', 'zoho.com']);

const text = value => (value === null || value === undefined ? '' : String(value).trim());
const normalizeEmail = value => text(value).toLowerCase();
const stateCode = value => (STATE_CODES.has(text(value).toUpperCase()) ? text(value).toUpperCase() : '');
const emailDomain = email => normalizeEmail(email).split('@')[1] || '';
const normalizeDomain = value => text(value).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
const hostOf = value => {
  const raw = text(value).toLowerCase();
  if (!raw) return '';
  try { return new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
};
const workDomains = domains => [...new Set(domains.map(normalizeDomain).filter(d => d && !PERSONAL_DOMAINS.has(d)))];
const companyDomainsOf = lead => {
  const sealed = hasCommercialRoofingProfileMarker(lead) ? readCommercialRoofingProfile(lead) : null;
  return workDomains([hostOf(lead.website), emailDomain(lead.email), sealed?.ok ? sealed.profile.company_domain : '']);
};

function commercialRoofingImportKeyFor(email) {
  return crypto.createHash('sha256').update(`${COMMERCIAL_ROOFING.id}|${normalizeEmail(email)}`).digest('hex').slice(0, 32);
}

function validateCommercialRoofingPayload(payload = {}) {
  const fail = message => { throw Object.assign(new Error(message), { code: 'invalid_payload' }); };
  if (!payload || typeof payload !== 'object') fail('payload must be an object');
  if (payload.schema !== CR_IMPORT_SCHEMA) fail(`schema must be ${CR_IMPORT_SCHEMA}`);
  if (payload.campaign_id !== COMMERCIAL_ROOFING.id) fail(`campaign_id must be ${COMMERCIAL_ROOFING.id}`);
  if (!Array.isArray(payload.records) || !payload.records.length) fail('records must be a non-empty array');
  if (payload.records.length > MAX_RECORDS) fail(`at most ${MAX_RECORDS} records per request`);
  if (!text(payload.sourcing_run_id)) fail('sourcing_run_id is required');
  return { records: payload.records, sourcingRunId: text(payload.sourcing_run_id) };
}

/** Which campaign an existing ScaleLab lead belongs to, for the refusal code. */
function campaignOf(lead) {
  if (isCommercialRoofingMarked(lead)) return 'commercial_roofing';
  const { isInsuranceMarked } = require('./insurance-campaign');
  if (isInsuranceMarked(lead)) return 'insurance_campaign_1';
  const { isCampaign4Marked, isStaffingV4Marked, STAFFING_CAMPAIGN_V4 } = require('./staffing-campaign');
  if (isCampaign4Marked(lead)) return 'campaign_4';
  if (isStaffingV4Marked(lead) || text(lead.campaign) === STAFFING_CAMPAIGN_V4.name) return 'campaign_3';
  const { retiredOfferBlock } = require('./lead-archive');
  if (retiredOfferBlock(lead)?.offerId === 'roofing') return 'retired_roofing_offer';
  return 'earlier_scalelab_campaign';
}
const CAMPAIGN_ORDER = Object.freeze(['campaign_3', 'campaign_4', 'insurance_campaign_1', 'commercial_roofing', 'retired_roofing_offer', 'earlier_scalelab_campaign']);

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

/** Pure: which records would be written, which are already imported, and why the rest are refused. */
function evaluateCommercialRoofingImport(payload, { leads = [], suppressedEmails = new Set() } = {}, { now = () => new Date().toISOString(), newId } = {}) {
  const request = validateCommercialRoofingPayload(payload);
  const index = indexCorpus(leads);
  const accepted = [];
  const alreadyImported = [];
  const refusals = [];
  const claimed = new Set(); // addresses and company domains already taken by an earlier record of this request
  request.records.forEach((record, position) => {
    const row = record?.row || {};
    const email = normalizeEmail(row.email);
    const domain = normalizeDomain(row.domain);
    const company = text(row.company_name);
    const firstName = text(row.first_name);
    const emailStatus = text(row.email_status).toLowerCase();
    const focusTag = text(row.focus_tag);
    const refuse = (code, reason) => refusals.push({ index: position, email, company, code, reason });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || classify(email) !== 'CLEAN') return refuse('invalid_email', 'email is missing or not deliverable-looking');
    if (!domain || PERSONAL_DOMAINS.has(domain)) return refuse('missing_domain', 'the firm\'s own website domain is required');
    if (!company) return refuse('missing_company', 'the company name is required');
    if (!firstName) return refuse('missing_first_name', 'the contact first name is required');
    if (!EMAIL_STATUSES.includes(emailStatus)) return refuse('email_not_verified', `email_status must be one of ${EMAIL_STATUSES.join(', ')}`);
    if (!FOCUS_TAGS.includes(focusTag)) return refuse('invalid_focus_tag', `focus_tag must be one of ${FOCUS_TAGS.join(', ')}`);
    if (suppressedEmails.has(email)) return refuse('suppressed', 'address is on the global suppression list');
    const keys = [...new Set([`email:${email}`, ...workDomains([domain, emailDomain(email)]).map(d => `domain:${d}`)])];
    if (keys.some(key => claimed.has(key))) return refuse('duplicate_in_batch', 'an earlier record of this request has this address or company domain');
    const sameEmail = index.byEmail.get(email) || [];
    if (sameEmail.length) {
      const sameRecord = sameEmail.every(lead => {
        const read = readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id });
        return read.ok && normalizeEmail(read.profile.email) === email;
      });
      if (sameRecord && new Set(sameEmail.map(lead => text(lead.id))).size === 1) {
        alreadyImported.push({ index: position, email, company, leadId: text(sameEmail[0].id) });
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
      return refuse(`company_in_${CAMPAIGN_ORDER.find(code => where.includes(code))}`, 'a ScaleLab lead already exists for this company domain');
    }
    const profile = {
      campaign_id: COMMERCIAL_ROOFING.id,
      ...Object.fromEntries(LIST_FIELDS.map(field => [field, text(row[field]).slice(0, 600)])),
      email, domain, email_status: emailStatus, catch_all: emailStatus === 'catch_all' ? 'true' : 'false',
      contact_name: text(`${firstName} ${text(row.last_name)}`), company, company_domain: domain, hq_state: stateCode(row.state),
      var_first_name: firstName, var_company: company, contact_status: 'VALID',
      sourcing_run_id: request.sourcingRunId, imported_at: String(now()),
      copy_status: COPY_STATUS.AWAITING, copy_variant: '', copy_version: '',
      review_status: REVIEW_STATUS.AWAITING, assigned_at: '', assigned_by: '',
    };
    let campaignNotes;
    try { campaignNotes = serializeCommercialRoofingProfile(profile); } catch (error) { return refuse('profile_invalid', error.message); }
    const sealed = readCommercialRoofingProfile({ campaign_notes: campaignNotes }, { campaignId: COMMERCIAL_ROOFING.id });
    if (!sealed.ok) return refuse('profile_integrity_failed', sealed.detail || sealed.reason);
    keys.forEach(key => claimed.add(key));
    accepted.push({
      index: position, importKey: commercialRoofingImportKeyFor(email), focusTag, employeeBand: profile.employee_band,
      catchAll: profile.catch_all === 'true',
      lead: {
        id: newId ? newId() : '', company, contactName: profile.contact_name, email, city: text(row.city),
        tradeType: '', website: `https://${domain}`,
        stage: 'Import', emailStatus: '', lastEmailedAt: '', emailStep: '',
        notes: '', reviewCount: '', rating: '', tier: '', siteContext: '',
        campaign: COMMERCIAL_ROOFING.name, campaign_notes: campaignNotes, enrichment_attempted: '',
        leadNiche: COMMERCIAL_ROOFING.niche,
        // Explicit Commercial Roofing identity from the first write; no sender, nothing routed.
        senderInboxId: '', emailTemplateId: COMMERCIAL_ROOFING.emailTemplateId, routingRequired: 'true',
        intendedCampaignVersion: COMMERCIAL_ROOFING.id, clientId: DEFAULT_CLIENT_ID,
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
async function importCommercialRoofingLeads({ payload, dryRun = true, readCorpus, appendLeads, mirrorLeads, newId, now } = {}) {
  if (!readCorpus || !appendLeads || !mirrorLeads || !newId) throw new Error('Commercial Roofing import requires readCorpus, appendLeads, mirrorLeads and newId');
  validateCommercialRoofingPayload(payload);
  const corpus = await readCorpus();
  const result = evaluateCommercialRoofingImport(payload, corpus, { now, newId });
  const leads = result.accepted.map(item => item.lead);
  let written = 0;
  let mirror = null;
  if (!dryRun && leads.length) {
    await appendLeads(leads);
    written = leads.length;
    mirror = await mirrorLeads(leads);
  }
  return {
    dryRun: Boolean(dryRun), campaignId: COMMERCIAL_ROOFING.id, campaign: COMMERCIAL_ROOFING.name,
    templateId: COMMERCIAL_ROOFING.emailTemplateId, sourcingRunId: result.request.sourcingRunId,
    state: 'Awaiting copy', queued: 0,
    received: result.request.records.length, accepted: leads.length, alreadyImported: result.alreadyImported.length,
    refused: result.refusals.length, written, mirror,
    byFocusTag: tally(result.accepted, item => item.focusTag), byEmployeeBand: tally(result.accepted, item => item.employeeBand),
    catchAll: result.accepted.filter(item => item.catchAll).length,
    leads: result.accepted.map(item => ({ index: item.index, id: item.lead.id, email: item.lead.email, company: item.lead.company })),
    alreadyImportedLeads: result.alreadyImported, refusals: result.refusals, refusalsByCode: result.refusalsByCode,
  };
}

module.exports = {
  CR_IMPORT_SCHEMA, MAX_RECORDS, validateCommercialRoofingPayload, evaluateCommercialRoofingImport, importCommercialRoofingLeads,
  commercialRoofingImportKeyFor,
};
