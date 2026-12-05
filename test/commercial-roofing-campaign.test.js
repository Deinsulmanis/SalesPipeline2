'use strict';

// Commercial Roofing (owner brief 2026-12-05). Pins: its own identity, that it is
// not the retired roofing-survey offer, the sealed profile, the hard gate (no
// copy: never queued, never routed, never sent, for every purpose), the
// campaign_notes write guard, the dedupe guard of the import, and that the
// import writes Import-stage leads only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const roofing = require('../integrations/commercial-roofing-campaign');
const profile = require('../integrations/commercial-roofing-profile');
const crImport = require('../integrations/commercial-roofing-import');
const insImport = require('../integrations/insurance-campaign-1-import');
const { CAMPAIGN_VERSIONS, activeVersionForLead, coldSendAttribution, resolveLeadFamily } = require('../integrations/campaign-versions');
const { templateById, routedLeadReady, validateRoute } = require('../integrations/campaign-routing');
const { queueSelectedLeads } = require('../integrations/outreach-queue');
const { evaluateFreshSendSafety } = require('../integrations/send-safety-revalidate');
const { outreachBlockForLead, retiredOfferBlock, roofingSignals } = require('../integrations/lead-archive');
const { staffingV2CampaignNotesRefusal } = require('../integrations/staffing-campaign');
const { isStaffingLead } = require('../integrations/staffing-launch-gate');
const { isInsuranceMarked } = require('../integrations/insurance-campaign');
const { excludedCampaign } = require('../integrations/linkedin-outreach');

const {
  COMMERCIAL_ROOFING, isCommercialRoofingMarked, commercialRoofingSendBlock, commercialRoofingCopyState,
  commercialRoofingCampaignNotesRefusal, commercialRoofingQueueRefusal, setCommercialRoofingLiveForTests,
} = roofing;

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const ACTIVATED = { STAFFING_LAUNCH_ACTIVATED_AT: '2026-09-01T00:00:00.000Z' };
const NOW = () => '2026-12-05T18:00:00.000Z';

// One row of the approved send-ready list, invented values.
const row = (extra = {}) => ({
  email: 'sam@fixtureroofco.com', first_name: 'Sam', last_name: 'Ortiz', title: 'Owner', company_name: 'Fixture Roof Co',
  website: 'https://fixtureroofco.com', domain: 'fixtureroofco.com', city: 'Austin', state: 'TX', employee_band: '20 - 99',
  revenue_band: 'Not Available', segment: 'COMMERCIAL_ROOFING', focus_tag: 'COMMERCIAL_CORE', icp_reason_code: 'VERIFIED_COMMERCIAL_ROOFER',
  source_pool: 'P1', services: 'single_ply;metal', verticals: 'warehouse_industrial', multi_location: 'N',
  hiring_sales_or_estimator_90d: 'Y', google_ads_last_30d: 'not_checked', linkedin_url: '', email_status: 'valid', send_priority: '1',
  email_on_company_domain: 'Y', verified_at: '2026-12-05T10:00:00Z', jev_model: 'jev-1.14.0', contact_source: 'QuickEnrich', ...extra,
});
const payload = (records, extra = {}) => ({ schema: crImport.CR_IMPORT_SCHEMA, campaign_id: COMMERCIAL_ROOFING.id,
  sourcing_run_id: 'roofing-full-2026-12-05', records, ...extra });
let ids = 0;
const newId = () => `crlead${++ids}`;
function crLead(rowExtra = {}, extra = {}) {
  const result = crImport.evaluateCommercialRoofingImport(payload([{ row: row(rowExtra) }]), {}, { now: NOW, newId });
  assert.equal(result.accepted.length, 1, JSON.stringify(result.refusals));
  return { ...result.accepted[0].lead, ...extra };
}
const queued = lead => ({ ...lead, stage: 'Queued', senderInboxId: 'primary' });

test('CR1. Commercial Roofing has its own id, family, lead type and template, registered as a paused draft', () => {
  assert.equal(COMMERCIAL_ROOFING.name, 'Commercial Roofing');
  assert.equal(COMMERCIAL_ROOFING.id, 'commercial_roofing_campaign_1');
  assert.equal(COMMERCIAL_ROOFING.niche, 'commercial_roofing');
  assert.equal(COMMERCIAL_ROOFING.emailTemplateId, 'commercial-roofing-campaign-1');
  assert.equal(COMMERCIAL_ROOFING.status, 'draft');
  assert.equal(COMMERCIAL_ROOFING.ready, false);
  const version = CAMPAIGN_VERSIONS[COMMERCIAL_ROOFING.id];
  assert.equal(version.status, 'draft');
  assert.equal(version.family, COMMERCIAL_ROOFING.family);
  assert.equal(templateById(COMMERCIAL_ROOFING.emailTemplateId).ready, false);
  assert.equal(templateById(COMMERCIAL_ROOFING.emailTemplateId).niche, COMMERCIAL_ROOFING.niche);
  assert.deepEqual(profile.COMMERCIAL_ROOFING_VARIANTS, [], 'no copy exists yet');
  assert.match(read('integrations/commercial-roofing-campaign.js'), /const COMMERCIAL_ROOFING_LIVE = false;/);
});

test('CR2. a Commercial Roofing lead is not the retired roofing offer, nor staffing or insurance, and the reverse', () => {
  const lead = crLead();
  assert.equal(outreachBlockForLead(lead), null, 'never refused as the retired roofing offer');
  assert.equal(retiredOfferBlock(lead), null);
  assert.deepEqual(roofingSignals(lead), [], 'the word "roofing" in its label is not a retired-offer signal');
  const family = resolveLeadFamily(lead);
  assert.deepEqual([family.family, family.confident], [COMMERCIAL_ROOFING.family, true]);
  assert.equal(isStaffingLead(lead), false);
  assert.equal(isInsuranceMarked(lead), false);
  assert.equal(excludedCampaign(lead), 'commercial_roofing', 'never pushed to LinkedIn outreach');
  // The retired offer still holds its own leads.
  const oldRoofing = { id: 'old1', email: 'a@oldroofer.com', leadNiche: 'roofing', campaign: 'Roofing survey', emailTemplateId: 'roofing-survey-v1', stage: 'Queued' };
  assert.equal(retiredOfferBlock(oldRoofing).offerId, 'roofing');
  assert.equal(isCommercialRoofingMarked(oldRoofing), false);
  assert.equal(commercialRoofingSendBlock(oldRoofing), null);
  // A legacy row whose only identity is a "roofing" campaign name stays the retired offer.
  assert.equal(retiredOfferBlock({ id: 'old2', email: 'b@x.com', campaign: 'Roofing April' }).offerId, 'roofing');
  // Only the campaign's exact identifiers change family; other roofing text keeps its old family.
  assert.equal(resolveLeadFamily({ campaign: 'Commercial roofing contractors' }).family, 'roofing_survey');
});

test('CR3. every column of the approved list is sealed on the profile, with the catch-all flag; tampering fails closed', () => {
  const lead = crLead({ email_status: 'catch_all', send_priority: '2 (queue last)' });
  const read = profile.readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id });
  assert.equal(read.ok, true);
  for (const field of profile.LIST_FIELDS) assert.equal(typeof read.profile[field], 'string', field);
  assert.equal(read.profile.focus_tag, 'COMMERCIAL_CORE');
  assert.equal(read.profile.hiring_sales_or_estimator_90d, 'Y');
  assert.equal(read.profile.catch_all, 'true');
  assert.equal(read.profile.copy_status, 'AWAITING_COPY');
  assert.equal(read.profile.review_status, 'AWAITING_COPY');
  assert.equal(read.awaitingCopy, true);
  const tampered = { ...lead, campaign_notes: lead.campaign_notes.replace('"focus_tag":"COMMERCIAL_CORE"', '"focus_tag":"MIXED_COMMERCIAL_RESIDENTIAL"') };
  assert.equal(commercialRoofingSendBlock(tampered), profile.CR_PROFILE_INTEGRITY_FAILED);
  // A profile that claims an assignment is refused: no copy variant exists yet.
  const parsed = JSON.parse(lead.campaign_notes);
  delete parsed.profile_digest;
  delete parsed.schema;
  assert.throws(() => profile.serializeCommercialRoofingProfile({ ...parsed, copy_status: 'ASSIGNED', copy_variant: 'x', copy_version: 'v1',
    review_status: 'SEND_READY', assigned_at: NOW(), assigned_by: 'someone' }), /not a known variant/);
  assert.equal(commercialRoofingCopyState(lead).state, 'Awaiting copy');
});

test('CR4. a Commercial Roofing lead cannot be queued: queue route, routing, the lead-write path and the full-row edit all refuse', async () => {
  const lead = crLead();
  assert.match(commercialRoofingSendBlock(lead), /awaiting copy/);
  let wrote = false;
  let validated = false;
  const result = await queueSelectedLeads({ ids: [lead.id], senderInboxId: 'primary', emailTemplateId: COMMERCIAL_ROOFING.emailTemplateId, campaignVersionId: COMMERCIAL_ROOFING.id }, {
    loadState: async () => ({ leads: [lead], activities: [] }),
    validateSelection: () => { validated = true; return { ok: true }; },
    assignSenders: () => { validated = true; return { assignments: new Map() }; },
    applyChanges: async () => { wrote = true; return []; },
    appendActivity: async () => { wrote = true; }, appendActivities: async () => { wrote = true; },
  });
  assert.equal(result.status, 422);
  assert.equal(result.code, 'commercial_roofing_held');
  assert.equal(wrote, false);
  assert.equal(validated, false, 'refused before any sender or route work');
  for (const candidate of [queued(lead), { ...queued(lead), routingRequired: '' }, { ...queued(lead), routingRequired: '', leadNiche: '', emailTemplateId: '' }]) {
    const verdict = routedLeadReady(candidate, ACTIVATED);
    assert.equal(verdict.ok, false);
    assert.notEqual(verdict.legacy, true);
  }
  assert.equal(routedLeadReady(queued(lead), ACTIVATED).code, 'commercial_roofing_held');
  const route = validateRoute({ niche: lead.leadNiche, senderInboxId: 'primary', emailTemplateId: lead.emailTemplateId, campaignVersionId: COMMERCIAL_ROOFING.id,
    inboxes: [{ id: 'primary', email: 'a@scalelabai.ca', sendEligible: true, deliveryImplemented: true }], lead });
  assert.equal(route.ok, false);
  assert.match(commercialRoofingQueueRefusal(lead, { stage: 'Queued' }), /^commercial_roofing_queue_refused: .*awaiting copy/);
  assert.equal(commercialRoofingQueueRefusal(lead, { stage: 'Done' }), null);
  assert.equal(commercialRoofingQueueRefusal({ id: 'x', email: 'x@y.com', campaign: 'Other' }, { stage: 'Queued' }), null);
  assert.match(read('integrations/outreach-state.js'), /const roofingQueueRefusal = commercialRoofingQueueRefusal\(current\.lead, patch\);\s+if \(roofingQueueRefusal\) \{[\s\S]*?return \{ ok: false, refused: true, conflicts, reason: roofingQueueRefusal \};/);
  assert.match(read('server.js'), /const roofingQueue = commercialRoofingQueueRefusal\(current, Object\.fromEntries\(CE_EDITABLE_COLUMNS\.map\(\(col, i\) => \[col, vals\[0\]\[i\]\]\)\)\);\s+if \(roofingQueue\) return res\.status\(422\)/);
  // Nothing can be attributed to the campaign while it is a draft.
  assert.throws(() => activeVersionForLead(lead), /not active/);
  assert.throws(() => coldSendAttribution(lead, 1), /not active/);
});

test('CR5. the final gate refuses a Commercial Roofing lead for every purpose, on the selected row and on the fresh row, even if marked live', (t) => {
  t.after(() => setCommercialRoofingLiveForTests(null));
  for (const live of [false, true]) {
    setCommercialRoofingLiveForTests(live);
    const lead = queued(crLead());
    for (const purpose of ['cold', 'sequence', 'warm', 'human_reply']) {
      const verdict = evaluateFreshSendSafety(lead, lead, new Set(), { purpose, env: ACTIVATED });
      assert.equal(verdict.allowed, false, purpose);
      assert.equal(verdict.code, 'commercial_roofing_held', purpose);
    }
    const stale = { id: lead.id, email: lead.email, stage: 'Queued', clientId: 'scalelab' };
    assert.equal(evaluateFreshSendSafety(stale, lead, new Set(), { purpose: 'cold', env: ACTIVATED }).code, 'commercial_roofing_held');
  }
  const gate = read('integrations/send-safety-revalidate.js');
  assert.match(gate, /const roofing = commercialRoofingSendBlock\(lead\);\s+if \(roofing\) return \{ allowed: false, code: 'commercial_roofing_held'/);
  assert.match(gate, /const roofingNow = commercialRoofingSendBlock\(current\);\s+if \(roofingNow\) return \{ allowed: false, code: 'commercial_roofing_held'/);
});

test('CR6. campaign_notes is sealed: no writer changes it, and no writer puts a Commercial Roofing profile on another lead', () => {
  const lead = crLead();
  assert.equal(commercialRoofingCampaignNotesRefusal(lead, lead.campaign_notes), null, 'rewriting the same value is allowed');
  assert.match(commercialRoofingCampaignNotesRefusal(lead, ''), /commercial_roofing_profile_read_only/);
  assert.match(commercialRoofingCampaignNotesRefusal(lead, 'anything'), /commercial_roofing_profile_read_only/);
  const other = { id: 'o1', email: 'o@other.com', campaign: 'Other', campaign_notes: '' };
  assert.match(commercialRoofingCampaignNotesRefusal(other, lead.campaign_notes), /written only by the Commercial Roofing import/);
  assert.equal(commercialRoofingCampaignNotesRefusal(other, 'free text'), null);
  // The shared write guard every path calls includes it.
  assert.match(staffingV2CampaignNotesRefusal(lead, ''), /commercial_roofing_profile_read_only/);
  assert.match(staffingV2CampaignNotesRefusal(other, lead.campaign_notes), /commercial_roofing_profile_read_only/);
});

test('CR7. the import refuses suppressed, existing and duplicate contacts, any company already in a ScaleLab campaign, and is a no-op on a repeat', () => {
  const existing = crLead({}, { id: 'crlead-existing' });
  const insurance = insImport.evaluateInsuranceImport({ schema: insImport.INS_IMPORT_SCHEMA, sourcing_run_id: 't', records: [{ row: {
    email: 'pat@fixtureagency.com', first_name: 'Pat', agency: 'Fixture Agency', domain: 'fixtureagency.com', state: 'TX', email_status: 'verified', cohort: 'A_TX' } }] },
  {}, { now: NOW, newId }).accepted[0].lead;
  const corpus = {
    leads: [
      existing,
      insurance,
      { id: 'old1', email: 'owner@oldroofer.com', website: 'https://oldroofer.com', leadNiche: 'roofing', emailTemplateId: 'roofing-survey-v1', clientId: 'scalelab' },
      { id: 'c3', email: 'dana@somestaffing.com', website: 'https://somestaffing.com', campaign: 'Staffing Outreach', clientId: 'scalelab' },
      { id: 'j1', email: 'kim@joleprospect.com', website: 'https://joleprospect.com', clientId: 'jole', campaign: 'Jole BTX' },
    ],
    suppressedEmails: new Set(['blocked@suppressedroof.com']),
  };
  const records = [
    { row: row() }, // the identical record already imported: a no-op
    { row: row({ email: 'blocked@suppressedroof.com', domain: 'suppressedroof.com' }) },
    { row: row({ email: 'pat@fixtureagency.com', domain: 'fixtureagency.com' }) },
    { row: row({ email: 'new@oldroofer.com', domain: 'oldroofer.com' }) },
    { row: row({ email: 'jo@somestaffing.com', domain: 'somestaffing.com' }) },
    { row: row({ email: 'kim@joleprospect.com', domain: 'joleprospect.com' }) },
    { row: row({ email: 'a@newroof.com', domain: 'newroof.com', company_name: 'New Roof', focus_tag: 'MIXED_COMMERCIAL_RESIDENTIAL' }) },
    { row: row({ email: 'b@newroof.com', domain: 'newroof.com', company_name: 'New Roof' }) },
    { row: row({ email: 'c@gmail.com', domain: 'gmail.com' }) },
    { row: row({ email: 'owner.roofer@gmail.com', domain: 'ownerroofer.com', company_name: 'Owner Roofer', email_on_company_domain: 'N' }) },
    { row: row({ email: 'second.owner@gmail.com', domain: 'ownerroofer.com', company_name: 'Owner Roofer' }) },
    { row: row({ email: 'd@pendingroof.com', domain: 'pendingroof.com', email_status: 'ambiguous' }) },
    { row: row({ email: 'e@nofocus.com', domain: 'nofocus.com', focus_tag: 'RESIDENTIAL' }) },
    { row: row({ email: 'f@noname.com', domain: 'noname.com', first_name: '' }) },
  ];
  const result = crImport.evaluateCommercialRoofingImport(payload(records), corpus, { now: NOW, newId });
  // A personal mailbox published by a firm with its own domain is accepted; the firm is deduped by that domain.
  assert.deepEqual(result.accepted.map(item => item.lead.email), ['a@newroof.com', 'owner.roofer@gmail.com']);
  assert.equal(result.accepted[1].lead.website, 'https://ownerroofer.com');
  assert.deepEqual(result.alreadyImported.map(item => item.leadId), ['crlead-existing']);
  assert.deepEqual(result.refusalsByCode, {
    suppressed: 1, email_in_insurance_campaign_1: 1, company_in_retired_roofing_offer: 1, company_in_earlier_scalelab_campaign: 1,
    cross_client_duplicate: 1, duplicate_in_batch: 2, missing_domain: 1, email_not_verified: 1, invalid_focus_tag: 1, missing_first_name: 1,
  });
  // The payload must name this campaign.
  assert.throws(() => crImport.evaluateCommercialRoofingImport(payload([{ row: row() }], { campaign_id: 'insurance_campaign_1' })), /campaign_id must be/);
  assert.throws(() => crImport.evaluateCommercialRoofingImport({ ...payload([{ row: row() }]), schema: 'x' }), /schema must be/);
});

test('CR8. the import writes Import-stage leads awaiting copy and never queues; a dry run writes nothing', async () => {
  const calls = [];
  const deps = { readCorpus: async () => ({ leads: [], suppressedEmails: new Set() }), newId, now: NOW,
    appendLeads: async leads => calls.push(['append', leads.length]), mirrorLeads: async leads => { calls.push(['mirror', leads.length]); return { scheduled: true }; } };
  const records = [{ row: row() }, { row: row({ email: 'ana@bluepeakroofing.com', domain: 'bluepeakroofing.com', company_name: 'Blue Peak Roofing',
    first_name: 'Ana', focus_tag: 'MIXED_COMMERCIAL_RESIDENTIAL', employee_band: '5 - 19', email_status: 'catch_all' }) }];
  const dry = await crImport.importCommercialRoofingLeads({ payload: payload(records), ...deps });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.written, 0);
  assert.deepEqual(calls, []);
  const live = await crImport.importCommercialRoofingLeads({ payload: payload(records), dryRun: false, ...deps });
  assert.deepEqual(calls, [['append', 2], ['mirror', 2]]);
  assert.deepEqual([live.accepted, live.written, live.queued, live.state], [2, 2, 0, 'Awaiting copy']);
  assert.deepEqual(live.byFocusTag, { COMMERCIAL_CORE: 1, MIXED_COMMERCIAL_RESIDENTIAL: 1 });
  assert.equal(live.catchAll, 1);
  const lead = crLead();
  assert.deepEqual([lead.stage, lead.senderInboxId, lead.emailStatus, lead.emailStep, lead.lastEmailedAt], ['Import', '', '', '', '']);
  assert.deepEqual([lead.campaign, lead.leadNiche, lead.emailTemplateId, lead.intendedCampaignVersion, lead.clientId],
    ['Commercial Roofing', 'commercial_roofing', 'commercial-roofing-campaign-1', 'commercial_roofing_campaign_1', 'scalelab']);
  assert.doesNotMatch(read('integrations/commercial-roofing-import.js'), /SEND_READY|REVIEW_STATUS\.SEND/, 'the import cannot make a lead send ready');
  const server = read('server.js');
  assert.match(server, /app\.post\('\/api\/commercial-roofing\/leads\/import', requireAuth/);
  assert.match(server, /app\.get\('\/api\/commercial-roofing\/status', requireAuth/);
  assert.equal((server.match(/code: 'use_commercial_roofing_import'/g) || []).length, 2, 'the flat import and lead creation both refuse it');
});
