'use strict';

// Queueing open, sending paused (owner go-ahead 2026-12-10) for Commercial
// Roofing, Insurance Campaign 1 and Security Firms Campaign, and the owner's
// SEND_READY approval path. Pins, for each campaign:
//   - a REVIEW_READY lead is still never queued or sent;
//   - the approval is exactly one re-seal (review_status REVIEW_READY →
//     SEND_READY, nothing else) and the write guard refuses anything more;
//   - an approved lead can be queued (campaign gate, routing, version, write
//     path, queue route) and can never be sent (send block, routedLeadReady in
//     both modes, the final gate);
//   - closing the queue closes it again;
//   - the agent logs held leads once per campaign, and the Send Monitor keeps
//     them out of the forecast.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const roofing = require('../integrations/commercial-roofing-campaign');
const roofingProfile = require('../integrations/commercial-roofing-profile');
const crImport = require('../integrations/commercial-roofing-import');
const crAssign = require('../integrations/commercial-roofing-assign');
const security = require('../integrations/security-firms-campaign');
const securityProfile = require('../integrations/security-firms-profile');
const sfImport = require('../integrations/security-firms-import');
const sfAssign = require('../integrations/security-firms-assign');
const insurance = require('../integrations/insurance-campaign');
const insuranceProfile = require('../integrations/insurance-campaign-1-profile');
const insImport = require('../integrations/insurance-campaign-1-import');
const seqAssign = require('../integrations/insurance-campaign-1-sequence-assign');
const approval = require('../integrations/campaign-send-ready-approval');
const { templateById, routedLeadReady, validateRoute, validateCampaignVersionRoute, campaignVersionsForRoute } = require('../integrations/campaign-routing');
const { CAMPAIGN_VERSIONS } = require('../integrations/campaign-versions');
const { queueSelectedLeads } = require('../integrations/outreach-queue');
const { evaluateFreshSendSafety } = require('../integrations/send-safety-revalidate');
const { staffingV2CampaignNotesRefusal } = require('../integrations/staffing-campaign');
const sm = require('../integrations/send-monitor');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const ACTIVATED = { STAFFING_LAUNCH_ACTIVATED_AT: '2026-09-01T00:00:00.000Z' };
const INBOXES = [{ id: 'primary', email: 'a@scalelabai.ca', sendEligible: true, deliveryImplemented: true }];

// ── fixtures: invented values, as in each campaign's own tests ──────────────
let ids = 0;
function roofingLead() {
  const row = {
    email: `sam${ids}@fixtureroofco.com`, first_name: 'Sam', last_name: 'Ortiz', title: 'Owner', company_name: 'Fixture Roof Co',
    website: 'https://fixtureroofco.com', domain: 'fixtureroofco.com', city: 'Austin', state: 'TX', employee_band: '20 - 99',
    revenue_band: 'Not Available', segment: 'COMMERCIAL_ROOFING', focus_tag: 'COMMERCIAL_CORE', icp_reason_code: 'VERIFIED_COMMERCIAL_ROOFER',
    source_pool: 'P1', services: 'single_ply;metal', verticals: 'warehouse_industrial', multi_location: 'N',
    hiring_sales_or_estimator_90d: 'Y', google_ads_last_30d: 'not_checked', linkedin_url: '', email_status: 'valid', send_priority: '1',
    email_on_company_domain: 'Y', verified_at: '2026-12-05T10:00:00Z', jev_model: 'jev-1.14.0', contact_source: 'QuickEnrich',
  };
  const imported = crImport.evaluateCommercialRoofingImport({ schema: crImport.CR_IMPORT_SCHEMA, campaign_id: roofing.COMMERCIAL_ROOFING.id,
    sourcing_run_id: 'roofing-full-2026-12-05', records: [{ row }] }, {}, { now: () => '2026-12-05T18:00:00.000Z', newId: () => `crq${++ids}` });
  assert.equal(imported.accepted.length, 1, JSON.stringify(imported.refusals));
  return imported.accepted[0].lead;
}
function roofingAssigned() {
  const lead = roofingLead();
  const plan = crAssign.planCommercialRoofingAssignment({ schema: crAssign.CR_ASSIGN_SCHEMA, assigned_by: 'owner', records: [{
    lead_id: lead.id, email: lead.email, copy_first_name: 'Sam', copy_metro: 'austin', copy_role: '', copy_opener_rule: '7', copy_condo_keyword: '',
    signals: { ads_google_active: 'Y', ads_meta_active: 'no_tag', ads_focus: 'mixed', ads_commercial_term: 'Y', priority_tier: 'T2', signals_checked_at: '2026-12-09' },
  }] }, { leads: [lead] }, { now: () => '2026-12-08T18:00:00.000Z' });
  assert.equal(plan.changes.length, 1, JSON.stringify(plan.refusals));
  return { ...lead, ...plan.changes[0].patch };
}
function securityLead() {
  const row = {
    email: `sam${ids}@fixtureguardco.com`, first_name: 'Sam', last_name: 'Ortiz', title: 'Owner', company_name: 'Fixture Guard Co',
    website: 'https://fixtureguardco.com', domain: 'fixtureguardco.com', buyer_tier: 'tier_1',
    signal_tag: 'V4|SEC|PASS|STANDARD|CLIENT_ACQUISITION|COPY_TIER_PENDING', signal_priority: 'STANDARD', score_total: '50',
    segment: 'standard', ad_class: 'CLIENT_ACQUISITION', client_ads_current: '2', inhouse_sales_postings: '0', hiring_title: '',
    ownership_check: 'NOT_FLAGGED', services: 'unarmed guards; mobile patrol', verticals: 'industrial / logistics',
    signal_hooks: 'running current Google ads for its security services (2 client-facing)', ad_example: 'Licensed guards for your site',
    ad_evidence_url: 'https://example.com/ad', hiring_url: '', linkedin_url: '', email_status: 'valid',
    lead_source: 'qe_2026-12-04_grow', verified_by: 'getleads_email_validation_2026-12-04', jev_model: 'jev-1.14.0',
  };
  const imported = sfImport.evaluateSecurityFirmsImport({ schema: sfImport.SF_IMPORT_SCHEMA, campaign_id: security.SECURITY_FIRMS.id,
    sourcing_run_id: 'security-final-2026-12-05', records: [{ row }] }, {}, { now: () => '2026-12-06T18:00:00.000Z', newId: () => `sfq${++ids}` });
  assert.equal(imported.accepted.length, 1, JSON.stringify(imported.refusals));
  return imported.accepted[0].lead;
}
function securityAssigned() {
  const lead = securityLead();
  const plan = sfAssign.planSecurityFirmsAssignment({ schema: sfAssign.SF_ASSIGN_SCHEMA, assigned_by: 'owner', records: [{
    lead_id: lead.id, email: lead.email, copy_first_name: 'Sam', copy_metro: 'houston', copy_role: '', copy_licence_state: '',
    copy_opener_rule: '8', copy_tier: 'T2',
  }] }, { leads: [lead] }, { now: () => '2026-12-09T18:00:00.000Z' });
  assert.equal(plan.changes.length, 1, JSON.stringify(plan.refusals));
  return { ...lead, ...plan.changes[0].patch };
}
function insuranceLead() {
  const row = {
    email: `pat${ids}@fixtureriskadvisors.com`, first_name: 'Pat', last_name: 'Nguyen', title: 'President', tier: '1',
    agency: 'Fixture Risk Advisors', domain: 'fixtureriskadvisors.com', city: 'Waco', state: 'TX', office_count: '1',
    specialties: 'workers comp; construction', wc_focus: 'yes', icp_reason: 'independent Texas agency with core commercial lines',
    evidence_url: 'https://fixtureriskadvisors.com/business', email_status: 'verified', cohort: 'A_TX', source: 'tx_run_apollo_reveal',
    writes_trucking: '', writes_contractors: '', writes_manufacturing: '', hook_segment: '', final_hook: 'renewal_list_tx',
  };
  const imported = insImport.evaluateInsuranceImport({ schema: insImport.INS_IMPORT_SCHEMA, sourcing_run_id: 'insurance-ab-2026-11-29',
    records: [{ row }] }, {}, { now: () => '2026-12-08T20:00:00.000Z', newId: () => `insq${++ids}` });
  assert.equal(imported.accepted.length, 1, JSON.stringify(imported.refusals));
  return imported.accepted[0].lead;
}
function insuranceAssigned() {
  const lead = insuranceLead();
  const plan = seqAssign.planInsuranceSequenceAssignment({ schema: seqAssign.INS_SEQUENCE_ASSIGN_SCHEMA, assigned_by: 'owner', records: [{
    email: lead.email, lead_id: lead.id, copy_first_name: 'Pat', copy_state: 'texas', copy_role: '', copy_opener_rule: '7',
    copy_ad_platform: '', copy_mechanism: 'tx', copy_tier: 'T2',
  }] }, { leads: [lead] }, { now: () => '2026-12-08T20:00:00.000Z' });
  assert.equal(plan.changes.length, 1, JSON.stringify(plan.refusals));
  return { ...lead, campaign_notes: plan.changes[0].patch.campaign_notes };
}

const SPECS = [
  { name: 'Commercial Roofing', campaign: roofing.COMMERCIAL_ROOFING, code: 'commercial_roofing_held', unassigned: roofingLead, assigned: roofingAssigned,
    queueBlock: roofing.commercialRoofingQueueBlock, sendBlock: roofing.commercialRoofingSendBlock, queueRefusal: roofing.commercialRoofingQueueRefusal,
    notesRefusal: roofing.commercialRoofingCampaignNotesRefusal, setLive: roofing.setCommercialRoofingLiveForTests, setQueueOpen: roofing.setCommercialRoofingQueueOpenForTests,
    read: lead => roofingProfile.readCommercialRoofingProfile(lead), serialize: roofingProfile.serializeCommercialRoofingProfile, varField: 'copy_metro', otherValue: 'denver' },
  { name: 'Insurance Campaign 1', campaign: insurance.INSURANCE_CAMPAIGN_1, code: 'insurance_campaign_1_held', unassigned: insuranceLead, assigned: insuranceAssigned,
    queueBlock: insurance.insuranceQueueBlock, sendBlock: insurance.insuranceSendBlock, queueRefusal: insurance.insuranceQueueRefusal,
    notesRefusal: insurance.insuranceCampaignNotesRefusal, setLive: insurance.setInsuranceC1LiveForTests, setQueueOpen: insurance.setInsuranceC1QueueOpenForTests,
    read: lead => insuranceProfile.readInsuranceProfile(lead), serialize: insuranceProfile.serializeInsuranceProfile, varField: 'copy_opener_rule', otherValue: '6' },
  { name: 'Security Firms Campaign', campaign: security.SECURITY_FIRMS, code: 'security_firms_held', unassigned: securityLead, assigned: securityAssigned,
    queueBlock: security.securityFirmsQueueBlock, sendBlock: security.securityFirmsSendBlock, queueRefusal: security.securityFirmsQueueRefusal,
    notesRefusal: security.securityFirmsCampaignNotesRefusal, setLive: security.setSecurityFirmsLiveForTests, setQueueOpen: security.setSecurityFirmsQueueOpenForTests,
    read: lead => securityProfile.readSecurityFirmsProfile(lead), serialize: securityProfile.serializeSecurityFirmsProfile, varField: 'copy_metro', otherValue: 'dallas' },
];

test.afterEach(() => { for (const spec of SPECS) { spec.setLive(null); spec.setQueueOpen(null); } });

const approvePayload = (spec, extra = {}) => ({ schema: approval.APPROVAL_SCHEMA, campaign_id: spec.campaign.id, approved_by: 'owner', all_review_ready: true, ...extra });
function approved(spec, lead = spec.assigned()) {
  const plan = approval.planSendReadyApproval(approvePayload(spec), { leads: [lead] });
  assert.equal(plan.changes.length, 1, JSON.stringify(plan.refusals));
  return { lead, next: { ...lead, ...plan.changes[0].patch }, plan };
}
const queued = lead => ({ ...lead, stage: 'Queued', senderInboxId: 'primary', routingRequired: 'true' });
const route = (lead, extra = {}) => validateRoute({ niche: lead.leadNiche, senderInboxId: 'primary', emailTemplateId: lead.emailTemplateId,
  campaignVersionId: lead.intendedCampaignVersion, inboxes: INBOXES, lead, preparation: true, ...extra });

test('QO0. the source values: paused, queue open; the registry stays draft and the template is never ready', () => {
  for (const spec of SPECS) {
    assert.match(read(`integrations/${{ 'Commercial Roofing': 'commercial-roofing-campaign', 'Insurance Campaign 1': 'insurance-campaign', 'Security Firms Campaign': 'security-firms-campaign' }[spec.name]}.js`),
      /_LIVE = false;[\s\S]*_QUEUE_OPEN = true;/, spec.name);
    const version = CAMPAIGN_VERSIONS[spec.campaign.id];
    assert.equal(version.status, 'draft', `${spec.name}: no send, analytics default or attribution treats it as live`);
    assert.equal(version.queueOpen, true);
    const template = templateById(spec.campaign.emailTemplateId);
    assert.equal(template.ready, false, spec.name);
    assert.equal(template.queueReady, true, spec.name);
    assert.deepEqual(campaignVersionsForRoute({ niche: spec.campaign.niche }).map(v => v.id), [spec.campaign.id]);
  }
});

test('QO1. a REVIEW_READY lead (copy assigned, not approved) is still never queued or sent', () => {
  for (const spec of SPECS) {
    const lead = spec.assigned();
    assert.match(spec.queueBlock(lead), /SEND_READY|SEND READY/, spec.name);
    assert.match(spec.queueRefusal(lead, { stage: 'Queued' }), /queue_refused/, spec.name);
    const verdict = route(lead);
    assert.equal(verdict.ok, false, spec.name);
    assert.equal(verdict.code, spec.code);
    assert.ok(spec.sendBlock(queued(lead)), spec.name);
    assert.equal(routedLeadReady(queued(lead), ACTIVATED).ok, false);
  }
});

test('QO2. the approval re-seals review_status to SEND_READY and nothing else; the combined write guard accepts exactly that', () => {
  for (const spec of SPECS) {
    const { lead, next, plan } = approved(spec);
    assert.deepEqual(Object.keys(plan.changes[0].patch), ['campaign_notes'], `${spec.name}: no stage, sender, template, version or step`);
    assert.equal(spec.notesRefusal(lead, next.campaign_notes), null, spec.name);
    assert.equal(staffingV2CampaignNotesRefusal(lead, next.campaign_notes), null, `${spec.name}: the write path's combined guard`);
    const before = spec.read(lead).profile;
    const after = spec.read(next).profile;
    assert.equal(before.review_status, 'REVIEW_READY');
    assert.equal(after.review_status, 'SEND_READY');
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (key === 'review_status' || key === 'profile_digest') continue;
      assert.equal(after[key], before[key], `${spec.name}: ${key} unchanged`);
    }
  }
});

test('QO3. an approved lead can be queued: campaign gate, routing (queueing only), version, write path', () => {
  for (const spec of SPECS) {
    const { next } = approved(spec);
    assert.equal(spec.queueBlock(next), null, spec.name);
    assert.equal(spec.queueRefusal(next, { stage: 'Queued', senderInboxId: 'primary' }), null, spec.name);
    const verdict = route(next);
    assert.equal(verdict.ok, true, `${spec.name}: ${verdict.reason}`);
    assert.equal(validateCampaignVersionRoute({ niche: next.leadNiche, emailTemplateId: next.emailTemplateId, campaignVersionId: spec.campaign.id }).ok, true);
    // Outside queueing (preparation), "ready" still means ready to send.
    assert.equal(route(next, { preparation: false }).ok, false, `${spec.name}: the copy is not ready to send`);
  }
});

test('QO4. an approved, queued lead can never be sent: send block, routedLeadReady (both modes), final gate', () => {
  for (const spec of SPECS) {
    const lead = queued(approved(spec).next);
    assert.match(spec.sendBlock(lead), /paused/, spec.name);
    const verdict = routedLeadReady(lead, ACTIVATED);
    assert.equal(verdict.ok, false, spec.name);
    assert.equal(verdict.code, spec.code);
    // The balancer's movability check: never movable, never counted as an inbox's load.
    assert.equal(routedLeadReady(lead, ACTIVATED, { preparation: true }).ok, false, spec.name);
    for (const purpose of ['cold', 'sequence', 'warm']) {
      const fresh = evaluateFreshSendSafety(lead, lead, new Set(), { purpose, env: ACTIVATED });
      assert.equal(fresh.allowed, false, `${spec.name} ${purpose}`);
      assert.equal(fresh.code, spec.code);
    }
  }
});

test('QO5. Roofing and Security still have no send path even if their live flag were on; Insurance answers to its live flag', () => {
  for (const spec of SPECS) {
    const lead = queued(approved(spec).next);
    spec.setLive(true);
    if (spec.campaign === insurance.INSURANCE_CAMPAIGN_1) assert.equal(spec.sendBlock(lead), null);
    else assert.match(spec.sendBlock(lead), /no send path yet/, spec.name);
  }
});

test('QO6. closing the queue closes it: the approved lead is held again and the version is not offered', () => {
  for (const spec of SPECS) {
    const { next } = approved(spec);
    spec.setQueueOpen(false);
    assert.match(spec.queueBlock(next), /paused/, spec.name);
    assert.match(spec.queueRefusal(next, { stage: 'Queued' }), /queue_refused/);
    assert.equal(route(next).ok, false);
    assert.deepEqual(campaignVersionsForRoute({ niche: spec.campaign.niche }), []);
    assert.equal(validateCampaignVersionRoute({ niche: next.leadNiche, emailTemplateId: next.emailTemplateId, campaignVersionId: spec.campaign.id }).ok, false);
  }
});

test('QO7. the queue route queues an approved lead with its route, and refuses a REVIEW_READY lead before any route work', async () => {
  for (const spec of SPECS) {
    const { lead, next } = approved(spec);
    const validateSelection = (item, sender) => {
      const r = validateRoute({ niche: item.leadNiche, senderInboxId: sender, emailTemplateId: spec.campaign.emailTemplateId, inboxes: INBOXES,
        lead: item, campaignVersionId: spec.campaign.id, preparation: true });
      if (!r.ok) return r;
      return validateCampaignVersionRoute({ niche: item.leadNiche, emailTemplateId: spec.campaign.emailTemplateId, campaignVersionId: spec.campaign.id });
    };
    const request = item => ({ ids: [item.id], senderInboxId: 'primary', emailTemplateId: spec.campaign.emailTemplateId, campaignVersionId: spec.campaign.id });
    let patches = [];
    const deps = state => ({
      loadState: async () => state, validateSelection,
      applyChanges: async changes => { patches = changes.map(change => change.patch); return changes.map(change => ({ leadId: change.lead.id, status: 'succeeded' })); },
      appendActivities: async () => {},
    });
    const ok = await queueSelectedLeads(request(next), deps({ leads: [next], activities: [], boardLeads: [] }));
    assert.equal(ok.error, undefined, `${spec.name}: ${ok.error}`);
    assert.equal(ok.queued, 1);
    assert.deepEqual(patches, [{ stage: 'Queued', senderInboxId: 'primary', emailTemplateId: spec.campaign.emailTemplateId,
      routingRequired: 'true', intendedCampaignVersion: spec.campaign.id }]);
    patches = [];
    let validated = false;
    const refused = await queueSelectedLeads(request(lead), { ...deps({ leads: [lead], activities: [], boardLeads: [] }),
      validateSelection: () => { validated = true; return { ok: true }; } });
    assert.equal(refused.status, 422);
    assert.equal(refused.code, spec.code);
    assert.equal(validated, false);
    assert.deepEqual(patches, []);
  }
});

test('QO8. approval refuses: suppressed or held, contacted or past Import, awaiting copy, unknown id; already approved is unchanged', () => {
  for (const spec of SPECS) {
    const base = spec.assigned();
    const plan = leads => approval.planSendReadyApproval(approvePayload(spec), { leads, suppressedEmails: new Set(['listed@example.com']) });
    const codeOf = lead => { const p = plan([lead]); assert.equal(p.changes.length, 0, spec.name); return p.refusals[0]?.code; };
    assert.equal(codeOf({ ...base, notes: '[MANUAL HOLD] email verification' }), 'held_or_suppressed', spec.name);
    assert.equal(codeOf({ ...base, notes: '[REPLY: Unsubscribed]' }), 'held_or_suppressed');
    const listed = approval.planSendReadyApproval(approvePayload(spec), { leads: [base], suppressedEmails: new Set([base.email.toLowerCase()]) });
    assert.equal(listed.changes.length, 0);
    assert.equal(listed.refusals[0].code, 'held_or_suppressed', `${spec.name}: an address on the Suppression list`);
    assert.equal(codeOf({ ...base, email: 'listed@example.com' }), 'identity_mismatch', 'the profile belongs to another address');
    assert.equal(codeOf({ ...base, stage: 'Queued' }), 'lead_not_editable');
    assert.equal(codeOf({ ...base, emailStep: '1', lastEmailedAt: '2026-12-01T16:00:00.000Z' }), 'lead_not_editable');
    assert.equal(codeOf(spec.unassigned()), 'awaiting_copy');
    const p = approval.planSendReadyApproval(approvePayload(spec, { all_review_ready: undefined, lead_ids: ['nope'] }), { leads: [base] });
    assert.equal(p.refusals[0].code, 'lead_not_found');
    const { next } = approved(spec, base);
    const again = plan([next]);
    assert.equal(again.changes.length, 0);
    assert.equal(again.unchanged, 1, `${spec.name}: already SEND_READY`);
  }
});

test('QO9. approval refuses a contact status that is not VALID', () => {
  const spec = SPECS[0];
  const lead = spec.assigned();
  const profile = { ...spec.read(lead).profile, contact_status: 'CATCH_ALL_UNVERIFIED' };
  const odd = { ...lead, campaign_notes: spec.serialize(profile) };
  const plan = approval.planSendReadyApproval(approvePayload(spec), { leads: [odd] });
  assert.equal(plan.changes.length, 0);
  assert.equal(plan.refusals[0].code, 'contact_not_valid');
});

test('QO10. the write guard refuses an approval that changes anything else, or on a lead that is queued or contacted', () => {
  for (const spec of SPECS) {
    const { lead, next } = approved(spec);
    const more = spec.serialize({ ...spec.read(next).profile, [spec.varField]: spec.otherValue });
    assert.match(spec.notesRefusal(lead, more), /read_only/, `${spec.name}: approval plus a copy value change`);
    assert.match(spec.notesRefusal({ ...lead, stage: 'Queued' }, next.campaign_notes), /read_only/, `${spec.name}: not at Import`);
    assert.match(spec.notesRefusal({ ...lead, stage: 'Import', emailStep: '1' }, next.campaign_notes), /read_only/, `${spec.name}: contacted`);
    assert.match(spec.notesRefusal({ ...lead, email: 'other@example.com' }, next.campaign_notes), /read_only/, `${spec.name}: another address`);
  }
});

test('QO11. the approval payload is strict', () => {
  const spec = SPECS[0];
  const bad = extra => assert.throws(() => approval.validateApprovalPayload({ ...approvePayload(spec), ...extra }), /./);
  bad({ schema: 'other' });
  bad({ campaign_id: 'industrial_staffing_campaign_3' });
  bad({ approved_by: '' });
  bad({ lead_ids: ['a'] });
  bad({ all_review_ready: false });
  assert.deepEqual([...approval.APPROVABLE_CAMPAIGN_IDS].sort(), ['commercial_roofing_campaign_1', 'insurance_campaign_1', 'security_firms_campaign_1']);
});

test('QO12. the Send Monitor counts a queued paused-campaign lead as "sending paused", never as an expected send', () => {
  const senders = [{ id: 'primary', email: 'a@example.test', status: 'active', provider: 'gmail', clientId: 'scalelab', dailyLimit: 10, perRunLimit: 3, credentialConfigured: true, sendEligible: true }];
  for (const spec of SPECS) {
    const lead = queued(approved(spec).next);
    const model = sm.buildSendMonitorModel({ senders, leads: [lead], env: {}, nowMs: Date.parse('2026-12-14T15:00:00.000Z') });
    assert.equal(model.queue.email1Queue.length, 0, spec.name);
    const cell = model.queue.readiness.find(row => row.queuedPaused);
    assert.ok(cell, spec.name);
    assert.equal(cell.queuedPaused, 1);
    assert.equal(cell.queuedReady, 0);
  }
});

test('QO13. the agent holds queued paused-campaign leads with one line per campaign per run, only when their queue gate passes', () => {
  const agent = read('outreach-agent.js');
  const select = agent.slice(agent.indexOf('function selectQueued('), agent.indexOf('function routedLeadCanUseCurrentSender('));
  assert.match(select, /const paused = PAUSED_QUEUE_GATES\[routing\.code\];\s+if \(paused && !paused\.queueBlock\(l\)\) \{/);
  assert.match(select, /\[campaign-hold\] \$\{count\} queued \$\{label\} lead\(s\) held: queueing only, sending paused/);
  for (const code of ['insurance_campaign_1_held', 'commercial_roofing_held', 'security_firms_held']) assert.match(agent, new RegExp(`${code}: Object\\.freeze`));
});

test('QO14. the queue dialog offers these campaigns as queueing only and never reads Commercial Roofing as the retired roofing offer', () => {
  const page = read('public/index.html');
  assert.match(page, /if \(CAMPAIGN_ROUTE_NICHES\.includes\(value\)\) return value;\s+if \(value\.includes\('roof'\)\) return 'roofing';/);
  assert.match(page, /const usable = template => template\.ready \|\| template\.queueReady === true;/);
  assert.match(page, /version\?\.queueOnly\s+\? `Queueing only: \$\{version\.label\} sending is paused/);
  const server = read('server.js');
  assert.match(server, /queueOnly: version\.status !== 'active' && version\.queueOpen === true,/);
});

// ── every active inbox (owner decision 2026-12-10) ─────────────────────────
// "If I want to queue something it should be able to use all available active
// inboxes." These leads were primary-only under the old rule.
const { allowedForLead } = require('../integrations/gmail-sender-routing');
const { assignBatch, parkedFirstTouch, nextSendDayHorizon } = require('../integrations/sender-balance');

const POOL = [
  { id: 'primary', email: 'a@scalelabai.ca', status: 'active', sendEligible: true, dailyLimit: 50, perRunLimit: 6 },
  { id: 'b', email: 'b@fixture-inbox.com', status: 'active', sendEligible: true, dailyLimit: 25, perRunLimit: 3 },
  { id: 'c', email: 'c@fixture-inbox.com', status: 'active', sendEligible: true, dailyLimit: 25, perRunLimit: 3 },
  { id: 'w', email: 'w@fixture-inbox.com', status: 'warming', sendEligible: false, dailyLimit: 25, perRunLimit: 3 },
  { id: 'scalelabaiteam', email: 'deins@scalelabaiteam.com', status: 'active', sendEligible: true, dailyLimit: 15, perRunLimit: 3 },
];
const routedFor = spec => lead => ({ ...lead, emailTemplateId: spec.campaign.emailTemplateId, intendedCampaignVersion: spec.campaign.id });
const clones = (lead, n, prefix) => Array.from({ length: n }, (_, i) => ({ ...lead, id: `${prefix}${i}` }));
const admission = (batch, leads = []) => assignBatch({ batch, input: { leads, activities: [], boardLeads: [], senders: POOL,
  horizon: nextSendDayHorizon(new Date()), now: Date.now(), env: ACTIVATED } });
const countBy = assignments => [...assignments.values()].reduce((acc, id) => ({ ...acc, [id]: (acc[id] || 0) + 1 }), {});

test('QO15. every active ScaleLab inbox may take each campaign\'s approved lead; warming, staffing-only and other clients\' inboxes may not', () => {
  for (const spec of SPECS) {
    const lead = routedFor(spec)(approved(spec).next);
    for (const preparation of [false, true]) {
      for (const id of ['primary', 'b', 'c']) assert.equal(allowedForLead(POOL.find(s => s.id === id), lead, { preparation }), true, `${spec.name} ${id}`);
      assert.equal(allowedForLead(POOL.find(s => s.id === 'w'), lead, { preparation }), false, `${spec.name} warming`);
      assert.equal(allowedForLead(POOL.find(s => s.id === 'scalelabaiteam'), lead, { preparation }), false, `${spec.name} staffing-only`);
      assert.equal(allowedForLead({ id: 'jole_x', email: 'x@jolefixture.com', clientId: 'jole', status: 'active', sendEligible: true, dailyLimit: 20 },
        lead, { preparation }), false, `${spec.name} other client`);
    }
  }
});

test('QO16. queueing a campaign 100 at a time spreads it over every active inbox by daily limit, never a warming or staffing-only one', () => {
  for (const spec of SPECS) {
    const base = routedFor(spec)(approved(spec).next);
    let parked = [];
    for (let batchNo = 0; batchNo < 12; batchNo++) {
      const batch = clones(base, 100, `${spec.campaign.id}-${batchNo}-`);
      const { assignments, refused } = admission(batch, parked);
      assert.deepEqual(refused, [], spec.name);
      assert.equal(assignments.size, 100);
      parked = parked.concat(batch.map(lead => ({ ...lead, stage: 'Queued', senderInboxId: assignments.get(lead.id), routingRequired: 'true' })));
    }
    const totals = parked.reduce((acc, lead) => ({ ...acc, [lead.senderInboxId]: (acc[lead.senderInboxId] || 0) + 1 }), {});
    assert.deepEqual(Object.keys(totals).sort(), ['b', 'c', 'primary'], spec.name);
    // 1,200 leads over 50 + 25 + 25 a day: 600 / 300 / 300, give or take a few.
    assert.ok(Math.abs(totals.primary - 600) <= 6, `${spec.name} primary ${totals.primary}`);
    assert.ok(Math.abs(totals.b - 300) <= 6 && Math.abs(totals.c - 300) <= 6, `${spec.name} ${JSON.stringify(totals)}`);
  }
});

test('QO17. leads already queued on an inbox count: the next batch goes to the inboxes that hold fewer', () => {
  const spec = SPECS[0];
  const base = routedFor(spec)(approved(spec).next);
  const onPrimary = clones(base, 150, 'held-').map(lead => ({ ...lead, stage: 'Queued', senderInboxId: 'primary', routingRequired: 'true' }));
  const { assignments } = admission(clones(base, 100, 'next-'), onPrimary);
  const counts = countBy(assignments);
  assert.equal(counts.primary || 0, 0);
  assert.equal(counts.b, 50);
  assert.equal(counts.c, 50);
});

test('QO18. parked counting covers only queued, never-sent leads of a paused campaign, and never the batch itself', () => {
  const spec = SPECS[0];
  const base = { ...routedFor(spec)(approved(spec).next), stage: 'Queued', senderInboxId: 'b' };
  const leads = [
    { ...base, id: 'p1' }, { ...base, id: 'p2' },
    { ...base, id: 'sent', emailStep: '1' }, { ...base, id: 'status', emailStatus: 'Sent' },
    { ...base, id: 'import', stage: 'Import' }, { ...base, id: 'noinbox', senderInboxId: '' },
    { ...base, id: 'mine' },
    { id: 'staffing', stage: 'Queued', senderInboxId: 'b', leadNiche: 'industrial_staffing' },
  ];
  assert.deepEqual([...parkedFirstTouch(leads, new Set(['mine']))], [['b', 2]]);
  // Once the campaign is live its queued leads are send load (the workload counts them), not parked.
  spec.setLive(true);
  assert.deepEqual([...parkedFirstTouch(leads, new Set())], []);
});
