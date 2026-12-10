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
  assert.deepEqual(profile.SECURITY_FIRMS_VARIANTS, ['sequence_1'], 'one variant: the owner\'s 3-email sequence');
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

// ── Copy and copy assignment (owner brief 2026-12-09) ───────────────────────
const copy = require('../integrations/security-firms-copy');
const sfAssign = require('../integrations/security-firms-assign');
const { renderSecurityFirmsEmail, validateSecurityFirmsEmail } = require('../integrations/security-firms-render');
const { securityFirmsAssignmentAllowed } = security;
const IDENTITY_ENV = { STAFFING_SENDER_COMPANY: 'ScaleLab', COMMERCIAL_MAILING_ADDRESS: '1200 Fixture Ave, Suite 4, Vancouver BC V6B 1A1' };
const vars = (extra = {}) => ({ first_name: 'Sam', metro: 'houston', role: '', licence_state: '', opener_rule: '8', tier: 'T2', ...extra });
const record = (lead, extra = {}) => ({ lead_id: lead.id, email: lead.email, copy_first_name: 'Sam', copy_metro: 'houston', copy_role: '',
  copy_licence_state: '', copy_opener_rule: '8', copy_tier: 'T2', ...extra });
const assignPayload = (records, extra = {}) => ({ schema: sfAssign.SF_ASSIGN_SCHEMA, assigned_by: 'owner', records, ...extra });
const assigned = (lead, extra = {}) => {
  const plan = sfAssign.planSecurityFirmsAssignment(assignPayload([record(lead, extra)]), { leads: [lead] }, { now: NOW });
  assert.equal(plan.changes.length, 1, JSON.stringify(plan.refusals));
  return { ...lead, ...plan.changes[0].patch };
};

test('SF9. the copy is the owner\'s wording exactly; the opener line, greeting fallback and "your area" render as specified', () => {
  const e1 = copy.renderSecurityFirmsCopy({ copyVersion: 'v1', step: 1, vars: vars({ opener_rule: '2' }) });
  assert.equal(e1.subject, 'quick question');
  assert.equal(e1.body, 'hey Sam,\n\nsaw you guys are running google ads.\n\n'
    + 'if i could put 15 property managers looking for a new guard company on your calendar in the next 90 days, would that be worth a look?\n\n'
    + "if we don't hit 15, you're refunded for every one we miss.\n\nDeins");
  // No opener: straight from the greeting to the offer, no double blank line. No first name: "hey there".
  const bare = copy.renderSecurityFirmsCopy({ copyVersion: 'v1', step: 1, vars: vars({ first_name: '', metro: 'your area', opener_rule: 'none' }) });
  assert.match(bare.body, /^hey there,\n\nif i could put 15 property managers/);
  assert.doesNotMatch(bare.body, /\n\n\n/);
  const e2 = copy.renderSecurityFirmsCopy({ copyVersion: 'v1', step: 2, vars: vars({ first_name: '' }) });
  assert.equal(e2.body, 'hey there, bumping this.\n\n'
    + 'we contact property managers, construction companies and hoas in your area every weekday, and only book the ones looking to switch or add a guard company.\n\n'
    + "if they don't show, it doesn't count toward your 15.\n\nworth a look?\n\n"
    + 'p.s. not sure if houston has enough demand? reply with "more info" and i\'ll show you how many property managers we\'d reach there.\n\nDeins');
  assert.match(copy.renderSecurityFirmsCopy({ copyVersion: 'v1', step: 2, vars: vars({ metro: 'your area', opener_rule: '5' }) }).body,
    /p\.s\. not sure if your area has enough demand\?/);
  const e3 = copy.renderSecurityFirmsCopy({ copyVersion: 'v1', step: 3, vars: vars() });
  assert.equal(e3.body, 'hey Sam, closing the loop.\n\nis landing more guard contracts in 2027 a priority? a "yes" or "no" is all i need.\n\nDeins');
  // Each opener rule prints its own line; rule 1 prints the role, rule 3 the state, rule 8 the metro.
  const line = extra => copy.renderSecurityFirmsCopy({ copyVersion: 'v1', step: 1, vars: vars(extra) }).body.split('\n\n')[1];
  assert.equal(line({ opener_rule: '1', role: 'business development manager' }), "saw the business development manager posting. sounds like you're pushing for more contracts.");
  assert.equal(line({ opener_rule: '3', licence_state: 'california' }), 'saw you just got licensed in california.');
  assert.equal(line({ opener_rule: '4' }), 'saw you guys are hiring a lot of officers right now.');
  assert.equal(line({ opener_rule: '5' }), 'saw you guys run a few locations.');
  assert.equal(line({ opener_rule: '6' }), 'saw you guys cover dispensaries.');
  assert.equal(line({ opener_rule: '7' }), 'saw you guys do construction site security.');
  assert.equal(line({ opener_rule: '8', metro: 'the inland empire' }), 'came across you guys looking at security companies in the inland empire.');
});

test('SF10. values that cannot fill the copy are refused: no placeholder or blank greeting can ever render', () => {
  const problem = extra => copy.copyVarsProblem(vars(extra));
  assert.equal(problem({}), null);
  assert.equal(problem({ first_name: 'TJ' }), null, 'letter-pair nicknames are allowed');
  assert.match(problem({ first_name: 'BRANDON' }), /all capitals/);
  assert.match(problem({ first_name: 'J.' }), /clean first name|all capitals/);
  assert.match(problem({ metro: 'Dallas' }), /lowercase/);
  assert.match(problem({ opener_rule: '1' }), /role/);
  assert.match(problem({ opener_rule: '8', role: 'sales manager' }), /only for opener rule 1/);
  assert.match(problem({ opener_rule: '3' }), /licence state/);
  assert.match(problem({ opener_rule: '3', licence_state: 'texas' }), /licence state/);
  assert.match(problem({ opener_rule: '5', licence_state: 'california' }), /only for opener rule 3/);
  assert.match(problem({ opener_rule: '8', metro: 'your area' }), /real metro/);
  assert.match(problem({ opener_rule: '9' }), /unknown opener rule/);
  assert.match(problem({ tier: 'T4' }), /unknown tier/);
  assert.throws(() => copy.renderSecurityFirmsCopy({ copyVersion: 'v2', step: 1, vars: vars() }), /does not exist/);
});

test('SF11. imported seals stay valid; the assignment re-seals with the copy values and tier as REVIEW_READY and renders with the compliance footer', () => {
  const lead = sfLead();
  const before = profile.readSecurityFirmsProfile(lead);
  assert.equal(before.ok, true);
  assert.equal(before.vars, null, 'an imported profile carries no copy values');
  const after = assigned(lead, { copy_opener_rule: '6', copy_tier: 'T1' });
  const read = profile.readSecurityFirmsProfile(after);
  assert.equal(read.ok, true);
  assert.equal(read.profile.copy_status, 'ASSIGNED');
  assert.equal(read.profile.review_status, 'REVIEW_READY');
  assert.equal(read.copyVersion, 'v1');
  assert.deepEqual(read.vars, { first_name: 'Sam', metro: 'houston', role: '', licence_state: '', opener_rule: '6', tier: 'T1' });
  for (const field of profile.IMPORTED_FIELDS) assert.equal(read.profile[field], before.profile[field], field);
  assert.equal(read.profile.buyer_tier, 'tier_1', 'the old buyer tier is untouched');
  assert.equal(read.profile.signal_priority, 'STANDARD', 'the old signal priority is untouched');
  assert.equal(securityFirmsCopyState(after).state, 'Copy assigned, awaiting approval');
  assert.equal(securityFirmsCopyState(after).tier, 'T1');
  for (const step of [1, 2, 3]) {
    const email = renderSecurityFirmsEmail(after, step, { env: IDENTITY_ENV });
    assert.equal(validateSecurityFirmsEmail({ ...email, subject: email.approvedSubject, step }), null);
    assert.ok(email.body.trim().endsWith('Ref: SA-48271'));
    assert.doesNotMatch(email.body, /Fixture Guard Co/, 'never the prospect\'s company name');
  }
  // Tampering with a copy value, or dropping one, fails closed.
  const parsed = JSON.parse(after.campaign_notes);
  assert.equal(profile.readSecurityFirmsProfile({ campaign_notes: JSON.stringify({ ...parsed, copy_tier: 'T3' }) }).reason,
    profile.SF_PROFILE_INTEGRITY_FAILED);
  const { copy_role: _dropped, ...partial } = parsed;
  assert.equal(profile.readSecurityFirmsProfile({ campaign_notes: JSON.stringify(partial) }).reason, profile.SF_PROFILE_INTEGRITY_FAILED);
});

test('SF12. an assigned lead still cannot be queued, routed or sent, even if marked live', (t) => {
  t.after(() => setSecurityFirmsLiveForTests(null));
  const lead = assigned(sfLead());
  assert.match(securityFirmsSendBlock(lead), /SEND_READY approval/);
  assert.match(securityFirmsQueueRefusal(lead, { stage: 'Queued' }), /^security_firms_queue_refused: /);
  // Even a SEND_READY lead on a live campaign has no send path.
  const parsed = JSON.parse(lead.campaign_notes);
  delete parsed.profile_digest;
  const approved = { ...lead, campaign_notes: profile.serializeSecurityFirmsProfile({ ...parsed, review_status: 'SEND_READY' }) };
  assert.match(securityFirmsSendBlock(approved), /paused/);
  setSecurityFirmsLiveForTests(true);
  assert.match(securityFirmsSendBlock(approved), /no send path yet/);
  for (const candidate of [lead, approved]) {
    for (const purpose of ['cold', 'sequence', 'warm', 'human_reply']) {
      const verdict = evaluateFreshSendSafety(queued(candidate), queued(candidate), new Set(), { purpose, env: ACTIVATED });
      assert.equal(verdict.allowed, false, purpose);
      assert.equal(verdict.code, 'security_firms_held', purpose);
    }
  }
});

test('SF13. campaign_notes: only an assignment re-seal on an uncontacted Import lead passes; never SEND_READY, never imported fields', () => {
  const lead = sfLead();
  const next = assigned(lead).campaign_notes;
  assert.equal(securityFirmsCampaignNotesRefusal(lead, next), null);
  assert.equal(securityFirmsAssignmentAllowed(lead, next), true);
  assert.match(securityFirmsCampaignNotesRefusal({ ...lead, stage: 'Queued' }, next), /security_firms_profile_read_only/);
  assert.match(securityFirmsCampaignNotesRefusal({ ...lead, emailStep: '1' }, next), /security_firms_profile_read_only/);
  const parsed = JSON.parse(next);
  delete parsed.profile_digest;
  const reseal = changes => profile.serializeSecurityFirmsProfile({ ...parsed, ...changes });
  assert.match(securityFirmsCampaignNotesRefusal(lead, reseal({ review_status: 'SEND_READY' })), /read_only/);
  assert.match(securityFirmsCampaignNotesRefusal(lead, reseal({ buyer_tier: 'tier_3' })), /read_only/);
  assert.match(securityFirmsCampaignNotesRefusal(lead, reseal({ copy_metro: 'Not A Metro' })), /read_only/);
  // Back to awaiting copy is allowed (all copy values removed).
  const awaiting = { ...parsed, copy_status: 'AWAITING_COPY', copy_variant: '', copy_version: '', review_status: 'AWAITING_COPY', assigned_at: '', assigned_by: '' };
  for (const field of profile.COPY_VAR_FIELDS) delete awaiting[field];
  assert.equal(securityFirmsCampaignNotesRefusal(assigned(lead), profile.serializeSecurityFirmsProfile(awaiting)), null);
  // A Security Firms assignment can never land on another campaign's lead.
  assert.match(securityFirmsCampaignNotesRefusal({ campaign: 'Other', campaign_notes: '' }, next), /written only by the Security Firms Campaign import/);
});

test('SF14. the assignment refuses mismatched, suppressed, contacted and unrenderable leads, never SEND_READY, and a dry run writes nothing', async () => {
  const lead = sfLead();
  const plan = records => sfAssign.planSecurityFirmsAssignment(assignPayload(records), { leads: [lead], suppressedEmails: new Set(['gone@fixtureguardco.com']) }, { now: NOW });
  assert.equal(plan([record(lead, { email: 'other@fixtureguardco.com' })]).refusals[0].code, 'identity_mismatch');
  assert.equal(plan([record(lead, { copy_opener_rule: '1' })]).refusals[0].code, 'cannot_render');
  assert.equal(plan([record(lead, { copy_tier: '' })]).refusals[0].code, 'cannot_render');
  assert.equal(plan([record(lead), record(lead)]).refusals[0].code, 'duplicate_in_request');
  assert.equal(plan([{ ...record(lead), lead_id: 'nope' }]).refusals[0].code, 'lead_not_found');
  const contacted = { ...lead, emailStep: '1', lastEmailedAt: '2026-12-01T15:00:00Z' };
  assert.equal(sfAssign.planSecurityFirmsAssignment(assignPayload([record(contacted)]), { leads: [contacted] }).refusals[0].code, 'lead_not_editable');
  const supp = sfLead({ email: 'gone@goneguard.com', domain: 'goneguard.com', website: 'https://goneguard.com', company_name: 'Gone Guard' });
  assert.equal(sfAssign.planSecurityFirmsAssignment(assignPayload([record(supp)]), { leads: [supp], suppressedEmails: new Set([supp.email]) }).refusals[0].code, 'suppressed');
  assert.throws(() => sfAssign.validateAssignPayload(assignPayload([record(lead)], { owner_approved_send_ready: true })), /never marks a lead SEND_READY/);
  assert.throws(() => sfAssign.validateAssignPayload({ ...assignPayload([record(lead)]), schema: 'commercial_roofing_assign_v1' }), /schema must be security_firms_assign_v1/);
  // Repeating the same assignment is a no-op.
  const once = assigned(lead);
  assert.equal(sfAssign.planSecurityFirmsAssignment(assignPayload([record(once)]), { leads: [once] }).unchanged, 1);
  // Roofing leads are never touched by the Security Firms assignment.
  assert.equal(sfAssign.planSecurityFirmsAssignment(assignPayload([record(lead)]), { leads: [] }).refusals[0].code, 'lead_not_found');
  let applied = 0;
  const run = dryRun => sfAssign.assignSecurityFirmsCopy({ payload: assignPayload([record(lead)]), dryRun, now: NOW,
    readCorpus: async () => ({ leads: [lead], suppressedEmails: new Set() }),
    applyChanges: async changes => { applied += changes.length; return changes.map(change => ({ leadId: change.leadId, status: 'succeeded' })); } });
  const dry = await run(true);
  assert.equal(dry.planned, 1); assert.equal(dry.written, 0); assert.equal(applied, 0);
  const real = await run(false);
  assert.equal(real.written, 1); assert.equal(applied, 1);
  assert.deepEqual(real.byReviewStatus, { REVIEW_READY: 1 });
  assert.deepEqual(real.byTier, { T2: 1 });
  // The patch is campaign_notes only: stage, sender and step are never touched.
  const { changes } = sfAssign.planSecurityFirmsAssignment(assignPayload([record(lead)]), { leads: [lead] }, { now: NOW });
  assert.deepEqual(Object.keys(changes[0].patch), ['campaign_notes']);
  const server = read('server.js');
  assert.match(server, /app\.post\('\/api\/security-firms\/leads\/assign', requireAuth/);
  assert.match(server, /const dryRun = body\.dry_run !== false;\n  if \(!dryRun && \(outreachStateMode\(\) !== 'primary' \|\| outreachWriteAuthority\(\) !== 'supabase'\)\) \{\n    return res\.status\(409\)\.json\(\{ error: 'Security Firms Campaign assignment/);
});
