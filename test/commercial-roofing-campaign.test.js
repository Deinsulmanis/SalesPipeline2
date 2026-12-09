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
  assert.deepEqual(profile.COMMERCIAL_ROOFING_VARIANTS, ['sequence_1'], 'one variant: the owner\'s 3-email sequence');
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

// ── Copy and copy assignment (owner brief 2026-12-08) ───────────────────────
const copy = require('../integrations/commercial-roofing-copy');
const crAssign = require('../integrations/commercial-roofing-assign');
const { renderCommercialRoofingEmail, validateCommercialRoofingEmail } = require('../integrations/commercial-roofing-render');
const IDENTITY_ENV = { STAFFING_SENDER_COMPANY: 'ScaleLab', COMMERCIAL_MAILING_ADDRESS: '1200 Fixture Ave, Suite 4, Vancouver BC V6B 1A1' };
const vars = (extra = {}) => ({ first_name: 'Sam', metro: 'austin', role: '', opener_rule: '7', condo_keyword: '', ...extra });
const record = (lead, extra = {}) => ({ lead_id: lead.id, email: lead.email, copy_first_name: 'Sam', copy_metro: 'austin', copy_role: '',
  copy_opener_rule: '7', copy_condo_keyword: '', ...extra });
const assignPayload = (records, extra = {}) => ({ schema: crAssign.CR_ASSIGN_SCHEMA, assigned_by: 'owner', records, ...extra });
const assigned = (lead, extra = {}) => {
  const plan = crAssign.planCommercialRoofingAssignment(assignPayload([record(lead, extra)]), { leads: [lead] }, { now: NOW });
  assert.equal(plan.changes.length, 1, JSON.stringify(plan.refusals));
  return { ...lead, ...plan.changes[0].patch };
};

test('CR9. the copy is the owner\'s wording exactly; the opener line, greeting fallback and "your area" render as specified', () => {
  const e1 = copy.renderCommercialRoofingCopy({ copyVersion: 'v1', step: 1, vars: vars({ opener_rule: '4', metro: 'denver' }) });
  assert.equal(e1.subject, 'commercial work in denver');
  assert.equal(e1.body, 'hey Sam,\n\nbigger buildings in denver have to put on a cool roof every time they reroof.\n\n'
    + 'we book commercial roofers meetings with property managers who are actively looking for bids on roof work.\n\n'
    + "that's 20 of them over the next 90 days. if we don't hit 20, you're refunded for every one we miss.\n\n"
    + "we're live within 2 weeks. we set it all up and handle every reply, you just show up and quote.\n\nopen to a quick chat?\n\nDeins");
  // No opener: straight from the greeting to the offer, no double blank line. No first name: "hey there".
  const bare = copy.renderCommercialRoofingCopy({ copyVersion: 'v1', step: 1, vars: vars({ first_name: '', metro: 'your area', opener_rule: 'none' }) });
  assert.match(bare.body, /^hey there,\n\nwe book commercial roofers/);
  assert.equal(bare.subject, 'commercial work in your area');
  assert.doesNotMatch(bare.body, /\n\n\n/);
  const e2 = copy.renderCommercialRoofingCopy({ copyVersion: 'v1', step: 2, vars: vars({ first_name: '' }) });
  assert.match(e2.body, /^hey there, following up on this\.\n\n/);
  assert.match(e2.body, /p\.s\. not sure if austin has enough demand\?/);
  const e3 = copy.renderCommercialRoofingCopy({ copyVersion: 'v1', step: 3, vars: vars() });
  assert.equal(e3.body, 'hey Sam, closing the loop.\n\nis more commercial work in 2027 a priority? a "yes" or "no" is all i need.\n\nDeins');
  // Each opener rule prints its own line; rule 1 prints the role.
  const r1 = copy.renderCommercialRoofingCopy({ copyVersion: 'v1', step: 1, vars: vars({ opener_rule: '1', role: 'commercial roofing estimator' }) });
  assert.match(r1.body, /\n\nsaw the commercial roofing estimator posting\. sounds like you're gearing up for more commercial work\.\n\n/);
  assert.match(copy.renderCommercialRoofingCopy({ copyVersion: 'v1', step: 1, vars: vars({ opener_rule: '3', condo_keyword: 'HOA' }) }).body,
    /with the new condo reserve rules, roofs are the first thing associations have to fund\./);
  assert.match(copy.renderCommercialRoofingCopy({ copyVersion: 'v1', step: 1, vars: vars({ opener_rule: '6' }) }).body,
    /saw you guys do residential and commercial\. this is for the commercial side\./);
});

test('CR10. values that cannot fill the copy are refused: no placeholder or blank greeting can ever render', () => {
  const problem = extra => copy.copyVarsProblem(vars(extra));
  assert.equal(problem({}), null);
  assert.equal(problem({ first_name: 'TJ' }), null, 'letter-pair nicknames are allowed');
  assert.match(problem({ first_name: 'BRANDON' }), /all capitals/);
  assert.match(problem({ first_name: 'J.' }), /clean first name|all capitals/);
  assert.match(problem({ metro: 'Dallas' }), /lowercase/);
  assert.match(problem({ metro: 'a much too long metro name here' }), /lowercase|subject/);
  assert.match(problem({ opener_rule: '1' }), /role/);
  assert.match(problem({ opener_rule: '7', role: 'estimator' }), /only for opener rule 1/);
  assert.match(problem({ opener_rule: '7', metro: 'your area' }), /real metro/);
  assert.match(problem({ opener_rule: '5', metro: 'your area' }), /real metro/);
  assert.match(problem({ opener_rule: '3' }), /condo keyword/);
  assert.match(problem({ opener_rule: '9' }), /unknown opener rule/);
  assert.throws(() => copy.renderCommercialRoofingCopy({ copyVersion: 'v2', step: 1, vars: vars() }), /does not exist/);
});

test('CR11. imported seals stay valid; the assignment re-seals with the copy values as REVIEW_READY and renders with the compliance footer', () => {
  const lead = crLead();
  const before = profile.readCommercialRoofingProfile(lead);
  assert.equal(before.ok, true);
  assert.equal(before.vars, null, 'an imported profile carries no copy values');
  const after = assigned(lead, { copy_opener_rule: '6' });
  const read = profile.readCommercialRoofingProfile(after);
  assert.equal(read.ok, true);
  assert.equal(read.profile.copy_status, 'ASSIGNED');
  assert.equal(read.profile.review_status, 'REVIEW_READY');
  assert.equal(read.copyVersion, 'v1');
  assert.deepEqual(read.vars, { first_name: 'Sam', metro: 'austin', role: '', opener_rule: '6', condo_keyword: '' });
  for (const field of profile.IMPORTED_FIELDS) assert.equal(read.profile[field], before.profile[field], field);
  assert.equal(commercialRoofingCopyState(after).state, 'Copy assigned, awaiting approval');
  for (const step of [1, 2, 3]) {
    const email = renderCommercialRoofingEmail(after, step, { env: IDENTITY_ENV });
    assert.equal(validateCommercialRoofingEmail({ ...email, subject: email.approvedSubject, step }), null);
    assert.ok(email.body.trim().endsWith('Ref: SA-48271'));
    assert.doesNotMatch(email.body, /Fixture Roof Co/, 'never the prospect\'s company name');
  }
  // Tampering with a copy value, or dropping one, fails closed.
  const parsed = JSON.parse(after.campaign_notes);
  assert.equal(profile.readCommercialRoofingProfile({ campaign_notes: JSON.stringify({ ...parsed, copy_metro: 'dallas' }) }).reason,
    profile.CR_PROFILE_INTEGRITY_FAILED);
  const { copy_role: _dropped, ...partial } = parsed;
  assert.equal(profile.readCommercialRoofingProfile({ campaign_notes: JSON.stringify(partial) }).reason, profile.CR_PROFILE_INTEGRITY_FAILED);
});

test('CR12. an assigned lead still cannot be queued, routed or sent, even if marked live', (t) => {
  t.after(() => setCommercialRoofingLiveForTests(null));
  const lead = assigned(crLead());
  assert.match(commercialRoofingSendBlock(lead), /SEND_READY approval/);
  assert.match(commercialRoofingQueueRefusal(lead, { stage: 'Queued' }), /^commercial_roofing_queue_refused: /);
  // Even a SEND_READY lead on a live campaign has no send path.
  const parsed = JSON.parse(lead.campaign_notes);
  delete parsed.profile_digest;
  const approved = { ...lead, campaign_notes: profile.serializeCommercialRoofingProfile({ ...parsed, review_status: 'SEND_READY' }) };
  assert.match(commercialRoofingSendBlock(approved), /paused/);
  setCommercialRoofingLiveForTests(true);
  assert.match(commercialRoofingSendBlock(approved), /no send path yet/);
  for (const candidate of [lead, approved]) {
    for (const purpose of ['cold', 'sequence', 'warm', 'human_reply']) {
      const verdict = evaluateFreshSendSafety(queued(candidate), queued(candidate), new Set(), { purpose, env: ACTIVATED });
      assert.equal(verdict.allowed, false, purpose);
      assert.equal(verdict.code, 'commercial_roofing_held', purpose);
    }
  }
});

test('CR13. campaign_notes: only an assignment re-seal on an uncontacted Import lead passes; never SEND_READY, never imported fields', () => {
  const lead = crLead();
  const next = assigned(lead).campaign_notes;
  assert.equal(commercialRoofingCampaignNotesRefusal(lead, next), null);
  assert.match(commercialRoofingCampaignNotesRefusal({ ...lead, stage: 'Queued' }, next), /commercial_roofing_profile_read_only/);
  assert.match(commercialRoofingCampaignNotesRefusal({ ...lead, emailStep: '1' }, next), /commercial_roofing_profile_read_only/);
  const parsed = JSON.parse(next);
  delete parsed.profile_digest;
  const reseal = changes => profile.serializeCommercialRoofingProfile({ ...parsed, ...changes });
  assert.match(commercialRoofingCampaignNotesRefusal(lead, reseal({ review_status: 'SEND_READY' })), /read_only/);
  assert.match(commercialRoofingCampaignNotesRefusal(lead, reseal({ city: 'Dallas' })), /read_only/);
  assert.match(commercialRoofingCampaignNotesRefusal(lead, reseal({ copy_metro: 'Not A Metro' })), /read_only/);
  // Back to awaiting copy is allowed (all copy values removed).
  const awaiting = { ...parsed, copy_status: 'AWAITING_COPY', copy_variant: '', copy_version: '', review_status: 'AWAITING_COPY', assigned_at: '', assigned_by: '' };
  for (const field of profile.COPY_VAR_FIELDS) delete awaiting[field];
  assert.equal(commercialRoofingCampaignNotesRefusal(assigned(lead), profile.serializeCommercialRoofingProfile(awaiting)), null);
});

test('CR14. the assignment refuses mismatched, suppressed, contacted and unrenderable leads, never SEND_READY, and a dry run writes nothing', async () => {
  const lead = crLead();
  const plan = records => crAssign.planCommercialRoofingAssignment(assignPayload(records), { leads: [lead], suppressedEmails: new Set(['gone@fixtureroofco.com']) }, { now: NOW });
  assert.equal(plan([record(lead, { email: 'other@fixtureroofco.com' })]).refusals[0].code, 'identity_mismatch');
  assert.equal(plan([record(lead, { copy_opener_rule: '1' })]).refusals[0].code, 'cannot_render');
  assert.equal(plan([record(lead), record(lead)]).refusals[0].code, 'duplicate_in_request');
  assert.equal(plan([{ ...record(lead), lead_id: 'nope' }]).refusals[0].code, 'lead_not_found');
  const contacted = { ...lead, emailStep: '1', lastEmailedAt: '2026-12-01T15:00:00Z' };
  assert.equal(crAssign.planCommercialRoofingAssignment(assignPayload([record(contacted)]), { leads: [contacted] }).refusals[0].code, 'lead_not_editable');
  const supp = crLead({ email: 'gone@fixtureroofco.com', domain: 'goneroof.com', website: 'https://goneroof.com', company_name: 'Gone Roof' });
  assert.equal(crAssign.planCommercialRoofingAssignment(assignPayload([record(supp)]), { leads: [supp], suppressedEmails: new Set([supp.email]) }).refusals[0].code, 'suppressed');
  assert.throws(() => crAssign.validateAssignPayload(assignPayload([record(lead)], { owner_approved_send_ready: true })), /never marks a lead SEND_READY/);
  // Repeating the same assignment is a no-op.
  const once = assigned(lead);
  assert.equal(crAssign.planCommercialRoofingAssignment(assignPayload([record(once)]), { leads: [once] }).unchanged, 1);
  let applied = 0;
  const run = dryRun => crAssign.assignCommercialRoofingCopy({ payload: assignPayload([record(lead)]), dryRun, now: NOW,
    readCorpus: async () => ({ leads: [lead], suppressedEmails: new Set() }),
    applyChanges: async changes => { applied += changes.length; return changes.map(change => ({ leadId: change.leadId, status: 'succeeded' })); } });
  const dry = await run(true);
  assert.equal(dry.planned, 1); assert.equal(dry.written, 0); assert.equal(applied, 0);
  const real = await run(false);
  assert.equal(real.written, 1); assert.equal(applied, 1);
  assert.deepEqual(real.byReviewStatus, { REVIEW_READY: 1 });
  // The patch is campaign_notes only: stage, sender and step are never touched.
  const { changes } = crAssign.planCommercialRoofingAssignment(assignPayload([record(lead)]), { leads: [lead] }, { now: NOW });
  assert.deepEqual(Object.keys(changes[0].patch), ['campaign_notes']);
});

// ── Signal fields (owner approval 2026-12-09): paid-ads check and priority tier ──
const signals = (extra = {}) => ({ ads_google_active: 'Y', ads_meta_active: 'no_tag', ads_focus: 'mixed', ads_commercial_term: 'Y',
  priority_tier: 'T1', signals_checked_at: '2026-12-09', ...extra });

test('CR15. signal fields re-seal with the copy values, read back verified, change nothing else, and never open a send', (t) => {
  t.after(() => setCommercialRoofingLiveForTests(null));
  const lead = assigned(crLead(), { copy_opener_rule: '6' });
  const before = profile.readCommercialRoofingProfile(lead);
  assert.equal(before.signals, null, 'an assigned profile without signals reads as before');
  const after = assigned(lead, { copy_opener_rule: '2', signals: signals() });
  const read = profile.readCommercialRoofingProfile(after);
  assert.equal(read.ok, true, read.detail);
  assert.deepEqual(read.signals, signals());
  assert.equal(read.vars.opener_rule, '2');
  for (const field of profile.IMPORTED_FIELDS) assert.equal(read.profile[field], before.profile[field], field);
  assert.equal(read.profile.send_priority, before.profile.send_priority, 'send_priority is unchanged');
  assert.equal(read.profile.review_status, 'REVIEW_READY');
  assert.equal(commercialRoofingCopyState(after).priorityTier, 'T1');
  assert.equal(commercialRoofingCampaignNotesRefusal(lead, after.campaign_notes), null);
  // Still held at the owner's approval, and never sendable for any purpose.
  setCommercialRoofingLiveForTests(true);
  assert.match(commercialRoofingSendBlock(after), /SEND_READY approval/);
  assert.match(commercialRoofingQueueRefusal(after, { stage: 'Queued' }), /^commercial_roofing_queue_refused: /);
  for (const purpose of ['cold', 'sequence', 'warm']) {
    assert.equal(evaluateFreshSendSafety(queued(after), queued(after), new Set(), { purpose, env: ACTIVATED }).allowed, false, purpose);
  }
  // Tampering with a signal, or dropping one, fails closed.
  const parsed = JSON.parse(after.campaign_notes);
  assert.equal(profile.readCommercialRoofingProfile({ campaign_notes: JSON.stringify({ ...parsed, priority_tier: 'T3' }) }).reason, profile.CR_PROFILE_INTEGRITY_FAILED);
  const { ads_focus: _dropped, ...partial } = parsed;
  assert.equal(profile.readCommercialRoofingProfile({ campaign_notes: JSON.stringify(partial) }).reason, profile.CR_PROFILE_INTEGRITY_FAILED);
  // Repeating is a no-op; a record without signals keeps the lead's signals.
  assert.equal(crAssign.planCommercialRoofingAssignment(assignPayload([record(after, { copy_opener_rule: '2', signals: signals() })]), { leads: [after] }).unchanged, 1);
  assert.equal(crAssign.planCommercialRoofingAssignment(assignPayload([record(after, { copy_opener_rule: '2' })]), { leads: [after] }).unchanged, 1);
  // Signals alone (same copy values) keep the assignment's version and time.
  const tierOnly = assigned(lead, { copy_opener_rule: '6', signals: signals({ ads_commercial_term: 'N', ads_focus: 'residential', priority_tier: 'T2' }) });
  const tierRead = profile.readCommercialRoofingProfile(tierOnly);
  assert.equal(tierRead.profile.assigned_at, before.profile.assigned_at);
  assert.equal(tierRead.profile.copy_version, before.profile.copy_version);
  assert.equal(tierRead.signals.priority_tier, 'T2');
});

test('CR16. malformed signals are refused, and opener rule 2 needs ads that name commercial work', async () => {
  const lead = assigned(crLead(), { copy_opener_rule: '6' });
  const refusal = extra => {
    const plan = crAssign.planCommercialRoofingAssignment(assignPayload([record(lead, extra)]), { leads: [lead] }, { now: NOW });
    return plan.refusals[0]?.code || null;
  };
  assert.equal(refusal({ signals: signals({ extra: 'x' }) }), 'invalid_signals');
  assert.equal(refusal({ signals: { ...signals(), ads_focus: undefined } }), 'invalid_signals');
  assert.equal(refusal({ signals: signals({ ads_focus: 'lots' }) }), 'invalid_signals');
  assert.equal(refusal({ signals: signals({ ads_google_active: 'yes' }) }), 'invalid_signals');
  assert.equal(refusal({ signals: signals({ ads_google_active: 'N', ads_meta_active: 'N' }) }), 'invalid_signals', 'focus without active ads');
  assert.equal(refusal({ signals: signals({ ads_focus: 'none' }) }), 'invalid_signals', 'active ads need a focus');
  assert.equal(refusal({ signals: signals({ ads_google_active: 'N', ads_meta_active: 'not_checked', ads_focus: 'none' }) }), 'invalid_signals', 'term without ads');
  assert.equal(refusal({ signals: signals({ priority_tier: 'T4' }) }), 'invalid_signals');
  assert.equal(refusal({ signals: signals({ signals_checked_at: 'yesterday' }) }), 'invalid_signals');
  assert.equal(refusal({ signals: 'T1' }), 'invalid_signals');
  assert.equal(refusal({ copy_opener_rule: '2', signals: signals({ ads_commercial_term: 'N' }) }), 'opener_needs_commercial_ads');
  assert.equal(refusal({ copy_opener_rule: '2', signals: signals() }), null);
  assert.equal(refusal({ signals: signals({ ads_google_active: 'no_tag', ads_meta_active: 'N', ads_focus: 'none', ads_commercial_term: 'N', priority_tier: 'T3' }) }), null);
  // A lead with signals that say no commercial ads cannot be moved to rule 2 later without new signals.
  const residential = assigned(lead, { signals: signals({ ads_focus: 'residential', ads_commercial_term: 'N', priority_tier: 'T2' }) });
  assert.equal(crAssign.planCommercialRoofingAssignment(assignPayload([record(residential, { copy_opener_rule: '2' })]), { leads: [residential] }).refusals[0].code,
    'opener_needs_commercial_ads');
  // A lead without signals keeps today's behaviour for rule 2.
  assert.equal(crAssign.planCommercialRoofingAssignment(assignPayload([record(lead, { copy_opener_rule: '2' })]), { leads: [lead] }).refusals.length, 0);
  // The dry run reports tiers and opener changes, and writes nothing.
  let applied = 0;
  const result = await crAssign.assignCommercialRoofingCopy({ payload: assignPayload([record(lead, { copy_opener_rule: '2', signals: signals() })]), now: NOW,
    readCorpus: async () => ({ leads: [lead], suppressedEmails: new Set() }), applyChanges: async changes => { applied += changes.length; return []; } });
  assert.equal(result.dryRun, true); assert.equal(applied, 0);
  assert.deepEqual(result.byPriorityTier, { T1: 1 });
  assert.equal(result.openerChanged, 1);
  assert.deepEqual(result.byReviewStatus, { REVIEW_READY: 1 });
});
