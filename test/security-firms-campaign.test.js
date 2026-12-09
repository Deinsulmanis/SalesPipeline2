'use strict';

// Security Firms Campaign (owner brief 2026-12-06). Pins: its own identity, that it is
// not staffing, roofing, dental or insurance, the sealed profile, the hard gate (no
// copy: never queued, never routed, never sent, for every purpose), the
// campaign_notes write guard, the dedupe guard of the import, and that the
// import writes Import-stage leads only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const security = require('../integrations/security-firms-campaign');
const profile = require('../integrations/security-firms-profile');
const sfImport = require('../integrations/security-firms-import');
const insImport = require('../integrations/insurance-campaign-1-import');
const { CAMPAIGN_VERSIONS, activeVersionForLead, coldSendAttribution, resolveLeadFamily } = require('../integrations/campaign-versions');
const { templateById, routedLeadReady, validateRoute } = require('../integrations/campaign-routing');
const { queueSelectedLeads } = require('../integrations/outreach-queue');
const { evaluateFreshSendSafety } = require('../integrations/send-safety-revalidate');
const { outreachBlockForLead, retiredOfferBlock } = require('../integrations/lead-archive');
const { isCommercialRoofingMarked, commercialRoofingSendBlock } = require('../integrations/commercial-roofing-campaign');
const { staffingV2CampaignNotesRefusal } = require('../integrations/staffing-campaign');
const { isStaffingLead } = require('../integrations/staffing-launch-gate');
const { isInsuranceMarked } = require('../integrations/insurance-campaign');
const { excludedCampaign } = require('../integrations/linkedin-outreach');

const {
  SECURITY_FIRMS, isSecurityFirmsMarked, securityFirmsSendBlock, securityFirmsCopyState,
  securityFirmsCampaignNotesRefusal, securityFirmsQueueRefusal, setSecurityFirmsLiveForTests,
} = security;

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const ACTIVATED = { STAFFING_LAUNCH_ACTIVATED_AT: '2026-09-01T00:00:00.000Z' };
const NOW = () => '2026-12-06T18:00:00.000Z';

// One row of the approved list, invented values.
const row = (extra = {}) => ({
  email: 'sam@fixtureguardco.com', first_name: 'Sam', last_name: 'Ortiz', title: 'Owner', company_name: 'Fixture Guard Co',
  website: 'https://fixtureguardco.com', domain: 'fixtureguardco.com', buyer_tier: 'tier_1',
  signal_tag: 'V4|SEC|PASS|STANDARD|CLIENT_ACQUISITION|COPY_TIER_PENDING', signal_priority: 'STANDARD', score_total: '50',
  segment: 'standard', ad_class: 'CLIENT_ACQUISITION', client_ads_current: '2', inhouse_sales_postings: '0', hiring_title: '',
  ownership_check: 'NOT_FLAGGED', services: 'unarmed guards; mobile patrol', verticals: 'industrial / logistics',
  signal_hooks: 'running current Google ads for its security services (2 client-facing)', ad_example: 'Licensed guards for your site',
  ad_evidence_url: 'https://example.com/ad', hiring_url: '', linkedin_url: '', email_status: 'valid',
  lead_source: 'qe_2026-12-04_grow', verified_by: 'getleads_email_validation_2026-12-04', jev_model: 'jev-1.14.0', ...extra,
});
const payload = (records, extra = {}) => ({ schema: sfImport.SF_IMPORT_SCHEMA, campaign_id: SECURITY_FIRMS.id,
  sourcing_run_id: 'security-final-2026-12-05', records, ...extra });
let ids = 0;
const newId = () => `sflead${++ids}`;
function sfLead(rowExtra = {}, extra = {}) {
  const result = sfImport.evaluateSecurityFirmsImport(payload([{ row: row(rowExtra) }]), {}, { now: NOW, newId });
  assert.equal(result.accepted.length, 1, JSON.stringify(result.refusals));
  return { ...result.accepted[0].lead, ...extra };
}
const queued = lead => ({ ...lead, stage: 'Queued', senderInboxId: 'primary' });

test('SF1. Security Firms Campaign has its own id, family, lead type and template, registered as a paused draft', () => {
  assert.equal(SECURITY_FIRMS.name, 'Security Firms Campaign');
  assert.equal(SECURITY_FIRMS.id, 'security_firms_campaign_1');
  assert.equal(SECURITY_FIRMS.niche, 'security_firms');
  assert.equal(SECURITY_FIRMS.emailTemplateId, 'security-firms-campaign-1');
  assert.equal(SECURITY_FIRMS.status, 'draft');
  assert.equal(SECURITY_FIRMS.ready, false);
  const version = CAMPAIGN_VERSIONS[SECURITY_FIRMS.id];
  assert.equal(version.status, 'draft');
  assert.equal(version.family, SECURITY_FIRMS.family);
  assert.equal(templateById(SECURITY_FIRMS.emailTemplateId).ready, false);
  assert.equal(templateById(SECURITY_FIRMS.emailTemplateId).niche, SECURITY_FIRMS.niche);
  assert.deepEqual(profile.SECURITY_FIRMS_VARIANTS, [], 'no copy exists yet');
  assert.match(read('integrations/security-firms-campaign.js'), /const SECURITY_FIRMS_LIVE = false;/);
});

test('SF2. a Security Firms Campaign lead is not staffing, roofing, dental or insurance, and the reverse', () => {
  const lead = sfLead();
  assert.equal(outreachBlockForLead(lead), null, 'never refused as a retired offer');
  assert.equal(retiredOfferBlock(lead), null);
  const family = resolveLeadFamily(lead);
  assert.deepEqual([family.family, family.confident], [SECURITY_FIRMS.family, true]);
  assert.equal(isStaffingLead(lead), false);
  assert.equal(isInsuranceMarked(lead), false);
  assert.equal(isCommercialRoofingMarked(lead), false);
  assert.equal(commercialRoofingSendBlock(lead), null);
  assert.equal(excludedCampaign(lead), 'security_firms', 'never pushed to LinkedIn outreach');
  // None of its identifiers contains a word the family keyword rules match on.
  for (const value of [SECURITY_FIRMS.name, SECURITY_FIRMS.id, SECURITY_FIRMS.niche, SECURITY_FIRMS.emailTemplateId, SECURITY_FIRMS.family]) {
    assert.doesNotMatch(value.toLowerCase(), /staffing|roof|dent/, value);
  }
  // Other campaigns' leads are not Security Firms leads.
  const oldRoofing = { id: 'old1', email: 'a@oldroofer.com', leadNiche: 'roofing', campaign: 'Roofing survey', emailTemplateId: 'roofing-survey-v1', stage: 'Queued' };
  assert.equal(isSecurityFirmsMarked(oldRoofing), false);
  assert.equal(securityFirmsSendBlock(oldRoofing), null);
  const staffing = { id: 's1', email: 'a@somestaffing.com', leadNiche: 'industrial_staffing', campaign: 'Industrial Campaign 3' };
  assert.equal(isSecurityFirmsMarked(staffing), false);
  // Only the campaign's exact identifiers map to its family; free text naming security does not.
  assert.equal(resolveLeadFamily({ campaign: 'security guards' }).family === SECURITY_FIRMS.family, false);
});

test('SF3. every column of the approved list is sealed on the profile, with the catch-all flag; tampering fails closed', () => {
  const lead = sfLead({ email_status: 'catch_all' });
  const read = profile.readSecurityFirmsProfile(lead, { campaignId: SECURITY_FIRMS.id });
  assert.equal(read.ok, true);
  for (const field of profile.LIST_FIELDS) assert.equal(typeof read.profile[field], 'string', field);
  assert.equal(read.profile.signal_priority, 'STANDARD');
  assert.equal(read.profile.ad_class, 'CLIENT_ACQUISITION');
  assert.equal(read.profile.signal_tag, 'V4|SEC|PASS|STANDARD|CLIENT_ACQUISITION|COPY_TIER_PENDING');
  assert.equal(read.profile.catch_all, 'true');
  assert.equal(read.profile.copy_status, 'AWAITING_COPY');
  assert.equal(read.profile.review_status, 'AWAITING_COPY');
  assert.equal(read.awaitingCopy, true);
  const tampered = { ...lead, campaign_notes: lead.campaign_notes.replace('"signal_priority":"STANDARD"', '"signal_priority":"HIGH_PRIORITY"') };
  assert.equal(securityFirmsSendBlock(tampered), profile.SF_PROFILE_INTEGRITY_FAILED);
  // A profile that claims an assignment is refused: no copy variant exists yet.
  const parsed = JSON.parse(lead.campaign_notes);
  delete parsed.profile_digest;
  delete parsed.schema;
  assert.throws(() => profile.serializeSecurityFirmsProfile({ ...parsed, copy_status: 'ASSIGNED', copy_variant: 'x', copy_version: 'v1',
    review_status: 'SEND_READY', assigned_at: NOW(), assigned_by: 'someone' }), /not a known variant/);
  assert.equal(securityFirmsCopyState(lead).state, 'Awaiting copy');
  assert.equal(securityFirmsCopyState(lead).signalPriority, 'STANDARD');
});

test('SF4. a Security Firms Campaign lead cannot be queued: queue route, routing, the lead-write path and the full-row edit all refuse', async () => {
  const lead = sfLead();
  assert.match(securityFirmsSendBlock(lead), /awaiting copy/);
  let wrote = false;
  let validated = false;
  const result = await queueSelectedLeads({ ids: [lead.id], senderInboxId: 'primary', emailTemplateId: SECURITY_FIRMS.emailTemplateId, campaignVersionId: SECURITY_FIRMS.id }, {
    loadState: async () => ({ leads: [lead], activities: [] }),
    validateSelection: () => { validated = true; return { ok: true }; },
    assignSenders: () => { validated = true; return { assignments: new Map() }; },
    applyChanges: async () => { wrote = true; return []; },
    appendActivity: async () => { wrote = true; }, appendActivities: async () => { wrote = true; },
  });
  assert.equal(result.status, 422);
  assert.equal(result.code, 'security_firms_held');
  assert.equal(wrote, false);
  assert.equal(validated, false, 'refused before any sender or route work');
  for (const candidate of [queued(lead), { ...queued(lead), routingRequired: '' }, { ...queued(lead), routingRequired: '', leadNiche: '', emailTemplateId: '' }]) {
    const verdict = routedLeadReady(candidate, ACTIVATED);
    assert.equal(verdict.ok, false);
    assert.notEqual(verdict.legacy, true);
  }
  assert.equal(routedLeadReady(queued(lead), ACTIVATED).code, 'security_firms_held');
  const route = validateRoute({ niche: lead.leadNiche, senderInboxId: 'primary', emailTemplateId: lead.emailTemplateId, campaignVersionId: SECURITY_FIRMS.id,
    inboxes: [{ id: 'primary', email: 'a@scalelabai.ca', sendEligible: true, deliveryImplemented: true }], lead });
  assert.equal(route.ok, false);
  assert.match(securityFirmsQueueRefusal(lead, { stage: 'Queued' }), /^security_firms_queue_refused: .*awaiting copy/);
  assert.equal(securityFirmsQueueRefusal(lead, { stage: 'Done' }), null);
  assert.equal(securityFirmsQueueRefusal({ id: 'x', email: 'x@y.com', campaign: 'Other' }, { stage: 'Queued' }), null);
  assert.match(read('integrations/outreach-state.js'), /const securityQueueRefusal = securityFirmsQueueRefusal\(current\.lead, patch\);\s+if \(securityQueueRefusal\) \{[\s\S]*?return \{ ok: false, refused: true, conflicts, reason: securityQueueRefusal \};/);
  assert.match(read('server.js'), /const securityQueue = securityFirmsQueueRefusal\(current, Object\.fromEntries\(CE_EDITABLE_COLUMNS\.map\(\(col, i\) => \[col, vals\[0\]\[i\]\]\)\)\);\s+if \(securityQueue\) return res\.status\(422\)/);
  // Nothing can be attributed to the campaign while it is a draft.
  assert.throws(() => activeVersionForLead(lead), /not active/);
  assert.throws(() => coldSendAttribution(lead, 1), /not active/);
});

test('SF5. the final gate refuses a Security Firms Campaign lead for every purpose, on the selected row and on the fresh row, even if marked live', (t) => {
  t.after(() => setSecurityFirmsLiveForTests(null));
  for (const live of [false, true]) {
    setSecurityFirmsLiveForTests(live);
    const lead = queued(sfLead());
    for (const purpose of ['cold', 'sequence', 'warm', 'human_reply']) {
      const verdict = evaluateFreshSendSafety(lead, lead, new Set(), { purpose, env: ACTIVATED });
      assert.equal(verdict.allowed, false, purpose);
      assert.equal(verdict.code, 'security_firms_held', purpose);
    }
    const stale = { id: lead.id, email: lead.email, stage: 'Queued', clientId: 'scalelab' };
    assert.equal(evaluateFreshSendSafety(stale, lead, new Set(), { purpose: 'cold', env: ACTIVATED }).code, 'security_firms_held');
  }
  const gate = read('integrations/send-safety-revalidate.js');
  assert.match(gate, /const security = securityFirmsSendBlock\(lead\);\s+if \(security\) return \{ allowed: false, code: 'security_firms_held'/);
  assert.match(gate, /const securityNow = securityFirmsSendBlock\(current\);\s+if \(securityNow\) return \{ allowed: false, code: 'security_firms_held'/);
});

test('SF6. campaign_notes is sealed: no writer changes it, and no writer puts a Security Firms Campaign profile on another lead', () => {
  const lead = sfLead();
  assert.equal(securityFirmsCampaignNotesRefusal(lead, lead.campaign_notes), null, 'rewriting the same value is allowed');
  assert.match(securityFirmsCampaignNotesRefusal(lead, ''), /security_firms_profile_read_only/);
  assert.match(securityFirmsCampaignNotesRefusal(lead, 'anything'), /security_firms_profile_read_only/);
  const other = { id: 'o1', email: 'o@other.com', campaign: 'Other', campaign_notes: '' };
  assert.match(securityFirmsCampaignNotesRefusal(other, lead.campaign_notes), /written only by the Security Firms Campaign import/);
  assert.equal(securityFirmsCampaignNotesRefusal(other, 'free text'), null);
  // The shared write guard every path calls includes it.
  assert.match(staffingV2CampaignNotesRefusal(lead, ''), /security_firms_profile_read_only/);
  assert.match(staffingV2CampaignNotesRefusal(other, lead.campaign_notes), /security_firms_profile_read_only/);
});

test('SF7. the import refuses suppressed, existing and duplicate contacts, any company already in a ScaleLab campaign, and is a no-op on a repeat', () => {
  const existing = sfLead({}, { id: 'sflead-existing' });
  const insurance = insImport.evaluateInsuranceImport({ schema: insImport.INS_IMPORT_SCHEMA, sourcing_run_id: 't', records: [{ row: {
    email: 'pat@fixtureagency.com', first_name: 'Pat', agency: 'Fixture Agency', domain: 'fixtureagency.com', state: 'TX', email_status: 'verified', cohort: 'A_TX' } }] },
  {}, { now: NOW, newId }).accepted[0].lead;
  const corpus = {
    leads: [
      existing,
      insurance,
      { id: 'c3', email: 'dana@somestaffing.com', website: 'https://somestaffing.com', campaign: 'Staffing Outreach', clientId: 'scalelab' },
      { id: 'j1', email: 'kim@joleprospect.com', website: 'https://joleprospect.com', clientId: 'jole', campaign: 'Jole BTX' },
    ],
    suppressedEmails: new Set(['blocked@suppressedguard.com']),
  };
  const roofingLead = { id: 'cr1', email: 'owner@someroofer.com', website: 'https://someroofer.com', campaign: 'Commercial Roofing',
    leadNiche: 'commercial_roofing', emailTemplateId: 'commercial-roofing-campaign-1', intendedCampaignVersion: 'commercial_roofing_campaign_1', clientId: 'scalelab' };
  corpus.leads.push(roofingLead);
  const records = [
    { row: row() }, // the identical record already imported: a no-op
    { row: row({ email: 'blocked@suppressedguard.com', domain: 'suppressedguard.com' }) },
    { row: row({ email: 'pat@fixtureagency.com', domain: 'fixtureagency.com' }) },
    { row: row({ email: 'new@someroofer.com', domain: 'someroofer.com' }) },
    { row: row({ email: 'jo@somestaffing.com', domain: 'somestaffing.com' }) },
    { row: row({ email: 'kim@joleprospect.com', domain: 'joleprospect.com' }) },
    { row: row({ email: 'a@newguard.com', domain: 'newguard.com', company_name: 'New Guard', signal_priority: 'HIGH_PRIORITY' }) },
    { row: row({ email: 'b@newguard.com', domain: 'newguard.com', company_name: 'New Guard' }) },
    { row: row({ email: 'c@gmail.com', domain: 'gmail.com' }) },
    { row: row({ email: 'owner.guard@gmail.com', domain: 'ownerguard.com', company_name: 'Owner Guard' }) },
    { row: row({ email: 'second.owner@gmail.com', domain: 'ownerguard.com', company_name: 'Owner Guard' }) },
    { row: row({ email: 'd@pendingguard.com', domain: 'pendingguard.com', email_status: 'ambiguous' }) },
    { row: row({ email: 'e@nobucket.com', domain: 'nobucket.com', signal_priority: 'INSUFFICIENT_EVIDENCE' }) },
    { row: row({ email: 'f@noname.com', domain: 'noname.com', first_name: '' }) },
  ];
  const result = sfImport.evaluateSecurityFirmsImport(payload(records), corpus, { now: NOW, newId });
  // A personal mailbox published by a firm with its own domain is accepted; the firm is deduped by that domain.
  assert.deepEqual(result.accepted.map(item => item.lead.email), ['a@newguard.com', 'owner.guard@gmail.com']);
  assert.equal(result.accepted[1].lead.website, 'https://ownerguard.com');
  assert.deepEqual(result.alreadyImported.map(item => item.leadId), ['sflead-existing']);
  assert.deepEqual(result.refusalsByCode, {
    suppressed: 1, email_in_insurance_campaign_1: 1, company_in_commercial_roofing: 1, company_in_earlier_scalelab_campaign: 1,
    cross_client_duplicate: 1, duplicate_in_batch: 2, missing_domain: 1, email_not_verified: 1, invalid_signal_priority: 1, missing_first_name: 1,
  });
  // The payload must name this campaign.
  assert.throws(() => sfImport.evaluateSecurityFirmsImport(payload([{ row: row() }], { campaign_id: 'insurance_campaign_1' })), /campaign_id must be/);
  assert.throws(() => sfImport.evaluateSecurityFirmsImport({ ...payload([{ row: row() }]), schema: 'x' }), /schema must be/);
});

test('SF8. the import writes Import-stage leads awaiting copy and never queues; a dry run writes nothing', async () => {
  const calls = [];
  const deps = { readCorpus: async () => ({ leads: [], suppressedEmails: new Set() }), newId, now: NOW,
    appendLeads: async leads => calls.push(['append', leads.length]), mirrorLeads: async leads => { calls.push(['mirror', leads.length]); return { scheduled: true }; } };
  const records = [{ row: row() }, { row: row({ email: 'ana@bluepeakpatrol.com', domain: 'bluepeakpatrol.com', company_name: 'Blue Peak Patrol',
    first_name: 'Ana', signal_priority: 'HIGH_PRIORITY', ad_class: 'MIXED', email_status: 'catch_all' }) }];
  const dry = await sfImport.importSecurityFirmsLeads({ payload: payload(records), ...deps });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.written, 0);
  assert.deepEqual(calls, []);
  const live = await sfImport.importSecurityFirmsLeads({ payload: payload(records), dryRun: false, ...deps });
  assert.deepEqual(calls, [['append', 2], ['mirror', 2]]);
  assert.deepEqual([live.accepted, live.written, live.queued, live.state], [2, 2, 0, 'Awaiting copy']);
  assert.deepEqual(live.bySignalPriority, { STANDARD: 1, HIGH_PRIORITY: 1 });
  assert.equal(live.catchAll, 1);
  const lead = sfLead();
  assert.deepEqual([lead.stage, lead.senderInboxId, lead.emailStatus, lead.emailStep, lead.lastEmailedAt], ['Import', '', '', '', '']);
  assert.deepEqual([lead.campaign, lead.leadNiche, lead.emailTemplateId, lead.intendedCampaignVersion, lead.clientId],
    ['Security Firms Campaign', 'security_firms', 'security-firms-campaign-1', 'security_firms_campaign_1', 'scalelab']);
  assert.doesNotMatch(read('integrations/security-firms-import.js'), /SEND_READY|REVIEW_STATUS\.SEND/, 'the import cannot make a lead send ready');
  const server = read('server.js');
  assert.match(server, /app\.post\('\/api\/security-firms\/leads\/import', requireAuth/);
  assert.match(server, /app\.get\('\/api\/security-firms\/status', requireAuth/);
  assert.equal((server.match(/code: 'use_security_firms_import'/g) || []).length, 2, 'the flat import and lead creation both refuse it');
});
