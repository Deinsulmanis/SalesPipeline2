'use strict';

// Insurance Campaign 1 (owner brief 2026-11-29; final copy locked 2026-12-02).
// Pins: the campaign's own identity and its separation from Campaign 3 /
// Campaign 4, the copy slots (three hold the owner's final copy, three are
// empty) and their validator, the hard gate (no assigned copy variant: never
// queued, never sent; assigned but not approved: never queued, never sent), the
// copy assignment path, the dedupe guard, the shared holiday send calendar, the
// daily share that cannot draw on Campaign 3 or 4, the reply behaviour
// (sample-list requests go to a person), and that Campaign 3 / Campaign 4
// renders and shares are byte-identical to production 041e6d8.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const insurance = require('../integrations/insurance-campaign');
const copy = require('../integrations/insurance-campaign-1-copy');
const profile = require('../integrations/insurance-campaign-1-profile');
const insImport = require('../integrations/insurance-campaign-1-import');
const assign = require('../integrations/insurance-campaign-1-assign');
const insShare = require('../integrations/insurance-campaign-1-share');
const sendCalendar = require('../integrations/send-calendar');
const share = require('../integrations/campaign-4-share');
const c4import = require('../integrations/campaign-4-import');
const c3import = require('../integrations/staffing-campaign-3-import');
const staffing = require('../integrations/staffing-campaign');
const { CAMPAIGN_VERSIONS, activeVersionForLead, coldSendAttribution, resolveLeadFamily } = require('../integrations/campaign-versions');
const { templateById, routedLeadReady, validateRoute, campaignVersionsForRoute, LEAD_TYPE_IDS } = require('../integrations/campaign-routing');
const { queueSelectedLeads } = require('../integrations/outreach-queue');
const { isStaffingLead, staffingSendBlockReason } = require('../integrations/staffing-launch-gate');
const { evaluateFreshSendSafety, guardProviderSend } = require('../integrations/send-safety-revalidate');
const { draftSampleListForAction, INSURANCE_MANUAL_REASON } = require('../integrations/scalelab-sample-list-flow');
const { INTENT: SAMPLE_LIST_INTENT } = require('../integrations/scalelab-sample-list');
const { queueRoutedReplies } = require('../integrations/scalelab-reply-alerts');
const { createReplyDrafter } = require('../integrations/scalelab-reply-drafter');
const { planScaleLabRoute } = require('../integrations/scalelab-reply-router');
const { scaleLabOwner } = require('../integrations/scalelab-response-classification');
const { resolveLeadClient } = require('../integrations/clients/ownership');
const { STAFFING_RENDER_OPTIONS: OPTIONS } = require('../test-support/staffing-mail');

const {
  INSURANCE_CAMPAIGN_1, isInsuranceMarked, insuranceSendBlock, insuranceCopyState, insuranceCampaignNotesRefusal,
  insuranceQueueRefusal, insuranceCatchAllsLast, renderInsuranceEmail, validateInsuranceEmail, setInsuranceC1LiveForTests,
} = insurance;

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const ACTIVATED = { STAFFING_LAUNCH_ACTIVATED_AT: '2026-09-01T00:00:00.000Z' };
const NOW = () => '2026-11-29T18:00:00.000Z';
const DASH = /[‒–—―−]/;

// One row of the approved list (runs-private approved_contacts_AB.csv), invented values.
const row = (extra = {}) => ({
  email: 'pat@fixtureriskadvisors.com', first_name: 'Pat', last_name: 'Nguyen', title: 'President', tier: '1',
  agency: 'Fixture Risk Advisors', domain: 'fixtureriskadvisors.com', city: 'Waco', state: 'TX', office_count: '1',
  specialties: 'workers comp; construction', wc_focus: 'yes', icp_reason: 'independent Texas agency with core commercial lines',
  evidence_url: 'https://fixtureriskadvisors.com/business', email_status: 'verified', cohort: 'A_TX', source: 'tx_run_apollo_reveal',
  writes_trucking: '', writes_contractors: '', writes_manufacturing: '', hook_segment: '', final_hook: 'renewal_list_tx', ...extra,
});
const payload = (records, extra = {}) => ({ schema: insImport.INS_IMPORT_SCHEMA, sourcing_run_id: 'insurance-ab-2026-11-29', records, ...extra });
let ids = 0;
const newId = () => `inslead${++ids}`;
function insLead(rowExtra = {}, extra = {}) {
  const result = insImport.evaluateInsuranceImport(payload([{ row: row(rowExtra) }]), {}, { now: NOW, newId });
  assert.equal(result.accepted.length, 1, JSON.stringify(result.refusals));
  return { ...result.accepted[0].lead, ...extra };
}
const queued = lead => ({ ...lead, stage: 'Queued', senderInboxId: 'primary' });
// A Campaign 4 lead, built by Campaign 4's own import (campaign-4-hold-test.test.js fixtures).
const c4Lead = (rowExtra = {}) => {
  const result = c4import.evaluateCampaign4Import({ schema: c4import.C4_IMPORT_SCHEMA, sourcing_run_id: 't', owner_approved_send_ready: true,
    records: [{ row: { email: 'dana@tradecostaff.com', company_domain: 'tradecostaff.com', company_name: 'Tradeco Staffing', first_name: 'Dana', last_name: 'Smith',
      state: 'TX', contact_status: 'VALID', hold_reason: 'placement model unclear', source: 'apollo', gate_run: 'w2k', ...rowExtra },
    evidence: { asOf: '2026-11-27', employerAds: [], candidateAds: [], salesHiring: [], expansion: [], leadership: [],
      specialization: { phrase: 'light industrial', url: 'https://tradecostaff.com/employers', quote: 'Light industrial staffing for warehouses and plants.' }, specialtyLine: null } }] },
  {}, { now: NOW, newId });
  assert.equal(result.accepted.length, 1, JSON.stringify(result.refusals));
  return result.accepted[0].lead;
};

// Fixture copy for tests only; `EMPTY_SHELL` models a module with no copy at all.
// The real module holds the owner's final copy in three slots (I20 to I23).
const fixtureSlot = (label = 'renewals') => ({ current: 'v1', versions: { v1: {
  subject: `${label} for {{agency}}`,
  emails: {
    1: `Hi {{first_name}},\n\nA question about ${label} at {{agency}} in {{city}}.\n\nWe book meetings for agencies and only get paid for the meetings we book.\n\nWorth a look?\n\nDeins`,
    2: 'Hi {{first_name}},\n\nFollowing up on my note.\n\nDeins',
    3: 'Hi {{first_name}},\n\nShould I close this out?\n\nDeins',
  } } } });
const EMPTY_SHELL = Object.freeze({});
const withCopy = (t, slots = { renewal_list_tx: fixtureSlot(), hiring_growth: fixtureSlot('hiring') }) => {
  copy.setInsuranceCopyForTests(slots);
  t.after(() => copy.setInsuranceCopyForTests(null));
};
const assigned = (lead, { variant = 'renewal_list_tx', sendReady = true } = {}) => {
  const plan = assign.planInsuranceAssignment({ schema: assign.INS_ASSIGN_SCHEMA, assigned_by: 'owner',
    owner_approved_send_ready: sendReady, records: [{ lead_id: lead.id, copy_variant: variant }] }, { leads: [lead] }, { now: NOW });
  assert.equal(plan.changes.length, 1, JSON.stringify(plan.refusals));
  return { ...lead, ...plan.changes[0].patch };
};

test.afterEach(() => { setInsuranceC1LiveForTests(null); insurance.setInsuranceC1QueueOpenForTests(null); copy.setInsuranceCopyForTests(null); });

// ── Identity: its own campaign, not staffing ────────────────────────────────

test('I1. Insurance Campaign 1 has its own id, family, lead type and template, registered as a paused draft', () => {
  assert.equal(INSURANCE_CAMPAIGN_1.name, 'Insurance Campaign 1');
  assert.equal(INSURANCE_CAMPAIGN_1.id, 'insurance_campaign_1');
  assert.equal(INSURANCE_CAMPAIGN_1.family, 'insurance_campaign_1');
  const version = CAMPAIGN_VERSIONS.insurance_campaign_1;
  assert.equal(version.label, 'Insurance Campaign 1');
  assert.equal(version.family, 'insurance_campaign_1');
  assert.equal(version.status, 'draft', 'paused');
  assert.equal(version.activatedAt, null);
  const template = templateById(INSURANCE_CAMPAIGN_1.emailTemplateId);
  assert.equal(template.name, 'Insurance Campaign 1');
  assert.equal(template.sequenceSteps, 3, 'day 0 / +3 / +7, as Campaign 4');
  assert.equal(template.ready, false);
  assert.match(template.reason, /paused/);
  // Queueing open, sending paused (owner go-ahead 2026-12-10): the draft
  // version is offered for queueing only while its queue is open, and its copy
  // is queueable but never ready.
  assert.equal(template.queueReady, true, 'queueing only');
  assert.deepEqual(campaignVersionsForRoute({ niche: INSURANCE_CAMPAIGN_1.niche }).map(v => v.id), [INSURANCE_CAMPAIGN_1.id], 'offered for queueing only while the queue is open');
  insurance.setInsuranceC1QueueOpenForTests(false);
  assert.equal(template.queueReady, false);
  assert.deepEqual(campaignVersionsForRoute({ niche: INSURANCE_CAMPAIGN_1.niche }), [], 'a draft version with its queue closed is not offered for routing');
  assert.ok(!LEAD_TYPE_IDS.includes(INSURANCE_CAMPAIGN_1.niche), 'the legacy import dropdowns are unchanged');
});

test('I2. an insurance lead is never a staffing, Campaign 3 or Campaign 4 lead, and the reverse', () => {
  const lead = insLead();
  assert.equal(lead.campaign, 'Insurance Campaign 1');
  assert.equal(lead.stage, 'Import');
  assert.equal(lead.senderInboxId, '', 'nothing routed');
  assert.equal(lead.clientId, 'scalelab');
  assert.equal(isInsuranceMarked(lead), true);
  assert.equal(isStaffingLead(lead), false, 'no staffing gate matches it');
  assert.equal(staffingSendBlockReason(lead, ACTIVATED), '');
  assert.equal(staffing.isStaffingCampaign(lead), false);
  assert.equal(staffing.isCampaign4Marked(lead), false);
  assert.equal(staffing.isStaffingV4Marked(lead), false);
  assert.equal(staffing.isStaffingTemplateId(lead.emailTemplateId), false);
  assert.ok(!staffing.isStaffingCampaignVersionId(INSURANCE_CAMPAIGN_1.id));
  assert.deepEqual(resolveLeadFamily(lead), { family: 'insurance_campaign_1', confident: true, reason: '' });
  assert.deepEqual(resolveLeadClient(lead).clientId, 'scalelab');
  // Campaign 3 and Campaign 4 leads are untouched by every insurance check.
  const c4 = c4Lead();
  const c3 = { id: 'c3a', email: 'pat@acmestaff.com', campaign: staffing.STAFFING_CAMPAIGN_V4.name, emailTemplateId: staffing.STAFFING_CAMPAIGN_V4.emailTemplateId,
    intendedCampaignVersion: staffing.STAFFING_CAMPAIGN_V4.id, leadNiche: 'industrial_staffing', clientId: 'scalelab' };
  for (const other of [c4, c3, { id: 'x', email: 'a@b.com' }]) {
    assert.equal(isInsuranceMarked(other), false);
    assert.equal(insuranceSendBlock(other), null);
    assert.equal(insuranceCopyState(other), null);
    assert.equal(insuranceQueueRefusal(other, { stage: 'Queued' }), null);
  }
  // A lead that mixes identities is held, never sent as either.
  assert.match(insuranceSendBlock({ ...c3, campaign_notes: lead.campaign_notes }), /requires its explicit campaign/);
  assert.match(insuranceSendBlock({ ...lead, emailTemplateId: staffing.STAFFING_CAMPAIGN_C4.emailTemplateId }), /requires its explicit campaign/);
});

test('I3. every column of the approved list is kept on the sealed profile, with the catch-all flag', () => {
  const b = insLead({ email: 'ana@bluewateragency.com', domain: 'bluewateragency.com', agency: 'Bluewater Agency', first_name: 'Ana', state: 'FL', city: 'Tampa',
    cohort: 'B', source: 'B_FL', writes_trucking: 'Y', writes_contractors: 'N', writes_manufacturing: 'Y', hook_segment: 'B_trucking',
    final_hook: 'renewal_list_trucking', email_status: 'verified (catch-all, queue last)' });
  const read = profile.readInsuranceProfile(b, { campaignId: INSURANCE_CAMPAIGN_1.id });
  assert.equal(read.ok, true);
  const p = read.profile;
  for (const field of profile.LIST_FIELDS) assert.equal(typeof p[field], 'string', field);
  assert.deepEqual([p.email, p.first_name, p.last_name, p.title, p.tier, p.agency, p.domain, p.city, p.state],
    ['ana@bluewateragency.com', 'Ana', 'Nguyen', 'President', '1', 'Bluewater Agency', 'bluewateragency.com', 'Tampa', 'FL']);
  assert.deepEqual([p.cohort, p.hook_segment, p.final_hook, p.writes_trucking, p.writes_contractors, p.writes_manufacturing],
    ['B', 'B_trucking', 'renewal_list_trucking', 'Y', 'N', 'Y']);
  assert.deepEqual([p.specialties, p.wc_focus, p.email_status, p.catch_all], ['workers comp; construction', 'yes', 'verified (catch-all, queue last)', 'true']);
  assert.deepEqual([p.copy_status, p.copy_variant, p.copy_version, p.review_status], ['AWAITING_COPY', '', '', 'AWAITING_COPY']);
  // The names the reply alert and reply screen read from campaign_notes.
  assert.deepEqual([p.var_first_name, p.var_company, p.company_domain, p.hq_state], ['Ana', 'Bluewater Agency', 'bluewateragency.com', 'FL']);
  assert.equal(profile.readInsuranceProfile(insLead()).profile.catch_all, 'false');
  // Tampering breaks the seal; a Campaign 4 reader never accepts it.
  const tampered = { ...b, campaign_notes: b.campaign_notes.replace('"final_hook":"renewal_list_trucking"', '"final_hook":"hiring_growth"') };
  assert.equal(profile.readInsuranceProfile(tampered).reason, profile.INS_PROFILE_INTEGRITY_FAILED);
  assert.equal(require('../integrations/campaign-4-profile').readC4Profile(b).ok, false);
  assert.equal(insuranceCopyState(b).state, 'Awaiting copy');
  assert.equal(insuranceCopyState(b).catchAll, true);
});

// ── Copy: the slots and their validator ─────────────────────────────────────

test('I4. one slot per hook: an empty slot holds nothing, assigns nothing and renders nothing', () => {
  assert.deepEqual(copy.INSURANCE_C1_HOOKS, ['renewal_list_tx', 'renewal_list_or', 'renewal_list_trucking', 'renewal_list_ca', 'renewal_list_fl', 'hiring_growth']);
  // In source today: three slots hold the final copy, three are still empty (I20 pins the text).
  assert.deepEqual(copy.filledHooks(), ['renewal_list_tx', 'renewal_list_or', 'hiring_growth']);
  const src = read('integrations/insurance-campaign-1-copy.js');
  for (const hook of ['renewal_list_trucking', 'renewal_list_ca', 'renewal_list_fl']) {
    assert.equal(copy.hookHasCopy(hook), false, hook);
    assert.equal(copy.currentCopyVersion(hook), '', hook);
    assert.equal(copy.slotCopy(hook, 'v1'), null, hook);
    assert.throws(() => copy.renderInsuranceCopy({ variant: hook, copyVersion: 'v1', step: 1, vars: {}, appendFooter: text => text }), /has no copy for .* yet/);
    assert.match(src, new RegExp(`\\n  ${hook}: null,\\n`), `${hook} is null in source`);
  }
  // A module with no copy at all behaves the same for every hook.
  copy.setInsuranceCopyForTests(EMPTY_SHELL);
  assert.deepEqual(copy.filledHooks(), []);
  for (const hook of copy.INSURANCE_C1_HOOKS) {
    assert.equal(copy.hookHasCopy(hook), false);
    assert.equal(copy.currentCopyVersion(hook), '');
    assert.throws(() => copy.renderInsuranceCopy({ variant: hook, copyVersion: 'v1', step: 1, vars: {}, appendFooter: text => text }), /has no copy for .* yet/);
  }
  copy.setInsuranceCopyForTests(null);
  // Copy in a slot renders nothing for a lead that has no variant assigned.
  assert.throws(() => renderInsuranceEmail(insLead(), 1, OPTIONS), /awaiting copy/);
});

test('I5. the validator: locked phrase exactly once in Email 1, no dashes, no prices, known placeholders, footer and Ref', (t) => {
  const good = fixtureSlot();
  assert.deepEqual(copy.slotProblems('renewal_list_tx', good), []);
  assert.deepEqual(copy.slotProblems('renewal_list_tx', null), [], 'an empty slot is valid (and unsendable)');
  const withEmail1 = text => ({ current: 'v1', versions: { v1: { ...good.versions.v1, emails: { ...good.versions.v1.emails, 1: text } } } });
  const e1 = good.versions.v1.emails[1];
  assert.match(copy.slotProblems('hiring_growth', withEmail1(e1.replace(copy.LOCKED_PHRASE, 'get paid on results'))).join(' '), /exactly once \(found 0\)/);
  assert.match(copy.slotProblems('hiring_growth', withEmail1(`${e1}\n\nWe ${copy.LOCKED_PHRASE}.`)).join(' '), /exactly once \(found 2\)/);
  assert.match(copy.slotProblems('hiring_growth', withEmail1(e1.replace('A question', 'A question — quick one'))).join(' '), /en or em dash/);
  assert.match(copy.slotProblems('hiring_growth', withEmail1(e1.replace('Worth a look?', 'It is $500 per meeting.'))).join(' '), /price/);
  assert.match(copy.slotProblems('hiring_growth', withEmail1(e1.replace('{{city}}', '{{revenue}}'))).join(' '), /unknown placeholder revenue/);
  assert.match(copy.slotProblems('hiring_growth', withEmail1(`${e1}\n\nRef: SA-48271`)).join(' '), /must not carry the campaign reference/);
  assert.match(copy.slotProblems('hiring_growth', { current: 'v2', versions: good.versions }).join(' '), /current version is missing/);
  assert.match(copy.slotProblems('not_a_hook', good).join(' '), /unknown hook/);
  assert.throws(() => copy.setInsuranceCopyForTests({ hiring_growth: withEmail1('Hi {{first_name}},\n\nNo lock here.\n\nDeins') }), /copy is invalid/);
  // A rendered email: footer once, Ref last, no dash, locked phrase once in Email 1, follow-ups keep the thread subject.
  withCopy(t);
  const lead = assigned(insLead());
  for (const step of [1, 2, 3]) {
    const email = renderInsuranceEmail(lead, step, OPTIONS);
    assert.equal(email.campaignId, 'insurance_campaign_1');
    assert.equal(email.copyVariant, 'renewal_list_tx');
    assert.equal(email.copyVersion, 'v1');
    assert.equal(email.body.split('Ref: SA-48271').length, 2, `step ${step} Ref once`);
    assert.ok(email.body.trim().endsWith('Ref: SA-48271'), 'Ref is the final line');
    assert.match(email.body, /This is a commercial email\. Not relevant\? Reply "unsubscribe"/);
    assert.doesNotMatch(email.body, /scalelabai\.ca/, 'no website line, as Campaigns 3 and 4');
    assert.doesNotMatch(email.body, DASH);
    assert.equal(email.body.split(copy.LOCKED_PHRASE).length - 1, step === 1 ? 1 : 0);
    assert.equal(validateInsuranceEmail({ subject: email.subject, body: email.body, leadId: lead.id }, step), null);
    if (step === 1) assert.equal(email.subject, 'renewals for Fixture Risk Advisors');
    else assert.equal(email.subject, null, 'follow-ups keep the thread subject');
  }
  const e = renderInsuranceEmail(lead, 1, OPTIONS);
  assert.match(e.body, /^Hi Pat,\n\nA question about renewals at Fixture Risk Advisors in Waco\./);
  const check = (body, subject = e.subject, step = 1) => validateInsuranceEmail({ subject, body }, step);
  assert.match(check(e.body.replace(copy.LOCKED_PHRASE, 'get paid')), /exactly once/);
  assert.match(check(e.body.replace('A question', 'A – question')), /dash/);
  assert.match(check(e.body.replace('Worth a look?', 'Only 300 dollars.')), /price/);
  assert.match(check(e.body.replace('\n\nRef: SA-48271', '')), /Ref: SA-48271/);
  assert.match(check(`${e.body}\nmore`), /final line/);
  assert.match(check(e.body.replace('Hi Pat', 'Hi {{first_name}}')), /placeholder/);
  assert.match(check(e.body, 'Ref SA-48271 renewals'), /subject must not contain/);
  assert.match(check(e.body, 'a subject', 2), /thread subject/);
  assert.match(check(e.body.replace('agencies', 'staffing agencies')), /another offer/);
});

// ── The hard gate ───────────────────────────────────────────────────────────

test('I6. a lead with no assigned copy variant cannot be queued: queue route, routing, stage guard and attribution all refuse', async () => {
  const lead = insLead();
  assert.match(insuranceSendBlock(lead), /awaiting copy: no copy variant is assigned/);
  // The queue route refuses first, with the insurance reason, and writes nothing.
  let wrote = false;
  let validated = false;
  const result = await queueSelectedLeads({ ids: [lead.id], senderInboxId: 'primary', emailTemplateId: INSURANCE_CAMPAIGN_1.emailTemplateId, campaignVersionId: INSURANCE_CAMPAIGN_1.id }, {
    loadState: async () => ({ leads: [lead], activities: [] }),
    validateSelection: () => { validated = true; return { ok: true }; },
    assignSenders: () => { validated = true; return { assignments: new Map() }; },
    applyChanges: async () => { wrote = true; return []; },
    appendActivity: async () => { wrote = true; }, appendActivities: async () => { wrote = true; },
  });
  assert.equal(result.status, 422);
  assert.equal(result.code, 'insurance_campaign_1_held');
  assert.match(result.error, /awaiting copy/);
  assert.equal(wrote, false);
  assert.equal(validated, false, 'refused before any sender or route work');
  // Queued under another template or version: still refused.
  const foreign = await queueSelectedLeads({ ids: [lead.id], senderInboxId: 'primary', emailTemplateId: staffing.STAFFING_CAMPAIGN_C4.emailTemplateId, campaignVersionId: staffing.STAFFING_CAMPAIGN_C4.id }, {
    loadState: async () => ({ leads: [lead], activities: [] }), validateSelection: () => ({ ok: true }),
    applyChanges: async () => { wrote = true; return []; }, appendActivity: async () => { wrote = true; }, appendActivities: async () => { wrote = true; },
  });
  assert.equal(foreign.status, 422);
  assert.equal(wrote, false);
  // Routing: refused, also when the row lost its routing flag (the legacy bypass for non-staffing rows).
  for (const candidate of [queued(lead), { ...queued(lead), routingRequired: '' }, { ...queued(lead), routingRequired: '', leadNiche: '', emailTemplateId: '' }]) {
    const verdict = routedLeadReady(candidate, ACTIVATED);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, 'insurance_campaign_1_held');
    assert.notEqual(verdict.legacy, true);
  }
  const route = validateRoute({ niche: lead.leadNiche, senderInboxId: 'primary', emailTemplateId: lead.emailTemplateId, campaignVersionId: INSURANCE_CAMPAIGN_1.id,
    inboxes: [{ id: 'primary', email: 'a@scalelabai.ca', sendEligible: true, deliveryImplemented: true }], lead });
  assert.equal(route.ok, false);
  // The one write path every lead change passes: a move to Queued is refused there too.
  assert.match(insuranceQueueRefusal(lead, { stage: 'Queued' }), /^insurance_campaign_1_queue_refused: .*awaiting copy/);
  assert.match(insuranceQueueRefusal(lead, { stage: 'Queued', senderInboxId: 'primary' }), /awaiting copy/);
  assert.equal(insuranceQueueRefusal(lead, { stage: 'Done' }), null, 'other stage changes are not this guard\'s business');
  assert.equal(insuranceQueueRefusal(lead, { notes: 'x' }), null);
  const state = read('integrations/outreach-state.js');
  assert.match(state, /const queueRefusal = insuranceQueueRefusal\(current\.lead, patch\);\s+if \(queueRefusal\) \{[\s\S]*?return \{ ok: false, refused: true, conflicts, reason: queueRefusal \};/, 'applyLeadChange refuses before any write');
  assert.match(read('server.js'), /const insuranceQueue = insuranceQueueRefusal\(current, Object\.fromEntries\(CE_EDITABLE_COLUMNS\.map\(\(col, i\) => \[col, vals\[0\]\[i\]\]\)\)\);\s+if \(insuranceQueue\) return res\.status\(422\)/, 'the full-row edit refuses too');
  // Nothing can be attributed to the campaign while it is a draft.
  assert.throws(() => activeVersionForLead(lead), /not active/);
  assert.throws(() => coldSendAttribution(lead, 1), /not active/);
});

test('I7. the final gate refuses an insurance lead awaiting copy for every purpose, on the selected row and on the fresh row', () => {
  const lead = queued(insLead());
  for (const purpose of ['cold', 'sequence', 'warm', 'human_reply']) {
    const verdict = evaluateFreshSendSafety(lead, lead, new Set(), { purpose, env: ACTIVATED });
    assert.equal(verdict.allowed, false, purpose);
    assert.equal(verdict.code, 'insurance_campaign_1_held', purpose);
    assert.match(verdict.reason, /awaiting copy/);
  }
  // The run-start snapshot looked like another lead; the fresh row is insurance: still refused.
  const stale = { id: lead.id, email: lead.email, stage: 'Queued', clientId: 'scalelab' };
  assert.equal(evaluateFreshSendSafety(stale, lead, new Set(), { purpose: 'cold', env: ACTIVATED }).code, 'insurance_campaign_1_held');
  const gate = read('integrations/send-safety-revalidate.js');
  assert.match(gate, /const insurance = insuranceSendBlock\(lead\);\s+if \(insurance\) return \{ allowed: false, code: 'insurance_campaign_1_held'/);
  assert.match(gate, /const insuranceNow = insuranceSendBlock\(current\);\s+if \(insuranceNow\) return \{ allowed: false, code: 'insurance_campaign_1_held'/);
});

test('I8. every lock holds on its own: copy slot, assignment, owner approval and the pause', (t) => {
  const lead = queued(insLead());
  // 1. Copy exists for the hook but the lead has no assignment: awaiting copy.
  withCopy(t);
  setInsuranceC1LiveForTests(true);
  assert.match(insuranceSendBlock(lead), /no copy variant is assigned/);
  // 2. Assigned without the owner's approval: REVIEW READY.
  const review = queued(assigned(insLead(), { sendReady: false }));
  assert.match(insuranceSendBlock(review), /REVIEW READY, not SEND READY/);
  assert.equal(insuranceCopyState(review).state, 'Copy assigned, awaiting approval');
  // 3. Assigned and approved, campaign live: the only state this gate does not refuse.
  const ready = queued(assigned(insLead()));
  assert.equal(insuranceSendBlock(ready), null);
  assert.equal(insuranceCopyState(ready).state, 'Send ready');
  // 4. Paused (the source value): refused.
  setInsuranceC1LiveForTests(null);
  assert.equal(insurance.insuranceC1Live(), false, 'the campaign is paused in source');
  assert.match(insuranceSendBlock(ready), /Insurance Campaign 1 is paused/);
  assert.equal(evaluateFreshSendSafety(ready, ready, new Set(), { purpose: 'cold', env: ACTIVATED }).code, 'insurance_campaign_1_held');
  setInsuranceC1LiveForTests(true);
  // 5. The pinned copy version disappears from the slot: awaiting copy again, never another version.
  copy.setInsuranceCopyForTests({ renewal_list_tx: { current: 'v2', versions: { v2: fixtureSlot().versions.v1 } } });
  assert.match(insuranceSendBlock(ready), /awaiting copy: renewal_list_tx v1 has no copy/);
  assert.equal(insuranceCopyState(ready).state, 'Awaiting copy');
  assert.throws(() => renderInsuranceEmail(ready, 1, OPTIONS), /no copy version v1/);
  // 6. Opt-out, hold, bounce and the suppression list still stop a fully ready lead.
  withCopy(t);
  for (const notes of ['[REPLY: Unsubscribed]', '[REPLY: Not Interested]', '[MANUAL HOLD]', '[BOUNCED]']) {
    assert.equal(evaluateFreshSendSafety(ready, { ...ready, notes }, new Set(), { purpose: 'cold', env: ACTIVATED }).allowed, false, notes);
  }
  assert.equal(evaluateFreshSendSafety(ready, ready, new Set([ready.email]), { purpose: 'cold', env: ACTIVATED }).allowed, false);
  // 7. A profile for another address, or a broken seal, is refused.
  assert.match(insuranceSendBlock({ ...ready, email: 'other@fixtureriskadvisors.com' }), /another address/);
  assert.equal(insuranceSendBlock({ ...ready, campaign_notes: ready.campaign_notes.replace('"tier":"1"', '"tier":"2"') }), profile.INS_PROFILE_INTEGRITY_FAILED);
  // The agent has no insurance render path: with no staffing or managed template the step-1 build throws.
  const agent = read('outreach-agent.js');
  assert.doesNotMatch(agent, /renderInsuranceEmail/, 'sending is not wired; turning it on is a reviewed change');
  assert.match(agent, /no email copy exists for this lead \(only staffing and managed-client copy can send\)/);
});

// ── Assignment: final_hook stays editable, variants are assigned later ──────

test('I9. final_hook can be edited and a variant assigned later without re-importing; an empty slot refuses the variant', (t) => {
  const tx = insLead();
  const fl = insLead({ email: 'ana@bluewateragency.com', domain: 'bluewateragency.com', agency: 'Bluewater Agency', first_name: 'Ana', state: 'FL',
    cohort: 'B', source: 'B_FL', hook_segment: 'B_FL', final_hook: 'hiring_growth' });
  const leads = [tx, fl];
  const request = extra => ({ schema: assign.INS_ASSIGN_SCHEMA, assigned_by: 'owner', ...extra });
  // Empty slots: a variant cannot be assigned, by record or by rule.
  copy.setInsuranceCopyForTests(EMPTY_SHELL);
  const empty = assign.planInsuranceAssignment(request({ rules: { assign_variant_from_final_hook: true } }), { leads }, { now: NOW });
  assert.equal(empty.changes.length, 0);
  assert.deepEqual(empty.refusalsByCode, { copy_slot_empty: 2 });
  const byRecord = assign.planInsuranceAssignment(request({ records: [{ email: tx.email, copy_variant: 'renewal_list_tx' }] }), { leads }, { now: NOW });
  assert.deepEqual(byRecord.refusalsByCode, { copy_slot_empty: 1 });
  // final_hook is editable all the same: by rule (hook_segment) and by record.
  const rehook = assign.planInsuranceAssignment(request({ rules: { final_hook_by_hook_segment: { B_FL: 'renewal_list_fl' } },
    records: [{ email: tx.email, final_hook: 'hiring_growth' }] }), { leads }, { now: NOW });
  assert.deepEqual(rehook.changes.map(c => [c.email, c.from.finalHook, c.to.finalHook]),
    [['pat@fixtureriskadvisors.com', 'renewal_list_tx', 'hiring_growth'], ['ana@bluewateragency.com', 'hiring_growth', 'renewal_list_fl']]);
  for (const change of rehook.changes) {
    assert.deepEqual(Object.keys(change.patch), ['campaign_notes'], 'only the profile is patched');
    const lead = leads.find(l => l.id === change.leadId);
    assert.equal(staffing.staffingV2CampaignNotesRefusal(lead, change.patch.campaign_notes), null, 'the write guard allows exactly this re-seal');
    const after = profile.readInsuranceProfile({ campaign_notes: change.patch.campaign_notes });
    assert.equal(after.ok, true);
    assert.equal(after.awaitingCopy, true, 'still awaiting copy');
    assert.equal(change.expectedState.stage, 'Import');
  }
  assert.equal(assign.planInsuranceAssignment(request({ rules: { final_hook_by_hook_segment: { B_FL: 'hiring_growth' } } }), { leads }, { now: NOW }).unchanged, 2);
  // With copy in the slot: the variant is assigned and the slot's current version pinned.
  withCopy(t);
  const byHook = assign.planInsuranceAssignment(request({ rules: { assign_variant_from_final_hook: true } }), { leads }, { now: NOW });
  assert.deepEqual(byHook.changes.map(c => [c.email, c.to.variant, c.to.copyVersion, c.to.reviewStatus]),
    [['pat@fixtureriskadvisors.com', 'renewal_list_tx', 'v1', 'REVIEW_READY'], ['ana@bluewateragency.com', 'hiring_growth', 'v1', 'REVIEW_READY']]);
  const scoped = assign.planInsuranceAssignment(request({ owner_approved_send_ready: true, rules: { assign_variant_from_final_hook: true, only_final_hooks: ['hiring_growth'] } }), { leads }, { now: NOW });
  assert.deepEqual(scoped.changes.map(c => [c.email, c.to.reviewStatus]), [['ana@bluewateragency.com', 'SEND_READY']]);
  // The pinned version stays when the slot moves on.
  const txAssigned = { ...tx, ...byHook.changes[0].patch };
  copy.setInsuranceCopyForTests({ renewal_list_tx: { current: 'v2', versions: { v1: fixtureSlot().versions.v1, v2: fixtureSlot('renewal dates').versions.v1 } } });
  const again = assign.planInsuranceAssignment(request({ owner_approved_send_ready: true, records: [{ lead_id: tx.id, copy_variant: 'renewal_list_tx' }] }), { leads: [txAssigned] }, { now: NOW });
  assert.equal(again.changes[0].to.copyVersion, 'v1', 'copy_version stays pinned per lead');
  assert.equal(again.changes[0].to.reviewStatus, 'SEND_READY');
  // Unassigning returns the lead to awaiting copy.
  const back = assign.planInsuranceAssignment(request({ records: [{ lead_id: tx.id, copy_variant: '' }] }), { leads: [txAssigned] }, { now: NOW });
  assert.deepEqual([back.changes[0].to.variant, back.changes[0].to.reviewStatus], ['', 'AWAITING_COPY']);
  // Refusals: unknown lead, unknown hook, a contacted or queued lead, a duplicate.
  const bad = assign.planInsuranceAssignment(request({ records: [
    { email: 'nobody@nowhere.com', final_hook: 'hiring_growth' }, { email: tx.email, final_hook: 'not_a_hook' },
    { email: fl.email, final_hook: 'renewal_list_fl' }, { email: fl.email, final_hook: 'hiring_growth' },
  ] }), { leads: [tx, { ...fl, stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: NOW() }] }, { now: NOW });
  assert.deepEqual(bad.refusals.map(r => r.code), ['lead_not_found', 'invalid_final_hook', 'duplicate_in_request', 'lead_not_editable']);
  assert.throws(() => assign.validateAssignPayload(request({})), /records or at least one rule/);
  assert.throws(() => assign.validateAssignPayload({ schema: assign.INS_ASSIGN_SCHEMA, records: [{ email: 'a@b.com' }] }), /assigned_by is required/);
  assert.doesNotMatch(read('integrations/insurance-campaign-1-assign.js'), /'Queued'|sendEmail|guardProviderSend|queueSelectedLeads|senderInboxId:\s*'/, 'assignment never queues, routes or sends');
});

test('I10. campaign_notes is sealed: only a copy assignment on an uncontacted Import lead may re-seal it', (t) => {
  const lead = insLead();
  const guard = staffing.staffingV2CampaignNotesRefusal;
  assert.equal(guard(lead, lead.campaign_notes), null, 'an unchanged value is not a write');
  assert.match(guard(lead, 'free text'), /insurance_campaign_1_profile_read_only/);
  assert.match(guard(lead, ''), /insurance_campaign_1_profile_read_only/);
  // An insurance profile can never be put on another lead.
  assert.match(guard({ id: 'x', email: 'pat@fixtureriskadvisors.com', campaign: '', campaign_notes: '' }, lead.campaign_notes), /written only by the Insurance Campaign 1 import/);
  assert.match(guard({ id: 'y', email: 'pat@fixtureriskadvisors.com', campaign: 'Industrial Campaign 3', campaign_notes: '' }, lead.campaign_notes), /read_only/, 'nor on a Campaign 3 lead');
  assert.match(guard(c4Lead(), lead.campaign_notes), /read_only/, 'nor on a Campaign 4 lead');
  // A re-seal that changes an imported field is refused, even with a valid digest.
  const p = profile.readInsuranceProfile(lead).profile;
  const reseal = changes => profile.serializeInsuranceProfile({ ...p, ...changes });
  assert.match(guard(lead, reseal({ email: 'other@fixtureriskadvisors.com' })), /read_only/);
  assert.match(guard(lead, reseal({ agency: 'Another Agency' })), /read_only/);
  assert.match(guard(lead, reseal({ catch_all: 'true' })), /read_only/);
  assert.equal(guard(lead, reseal({ final_hook: 'hiring_growth' })), null, 'a final_hook edit is allowed');
  // A variant whose slot is empty cannot be sealed on, whoever writes it.
  const assignedNotes = reseal({ copy_status: 'ASSIGNED', copy_variant: 'renewal_list_tx', copy_version: 'v1', review_status: 'SEND_READY', assigned_at: NOW(), assigned_by: 'x' });
  copy.setInsuranceCopyForTests(EMPTY_SHELL);
  assert.match(guard(lead, assignedNotes), /read_only/);
  // In source, renewal_list_trucking is one of the empty slots: the same refusal.
  copy.setInsuranceCopyForTests(null);
  assert.match(guard(lead, reseal({ copy_status: 'ASSIGNED', copy_variant: 'renewal_list_trucking', copy_version: 'v1',
    review_status: 'REVIEW_READY', assigned_at: NOW(), assigned_by: 'x' })), /read_only/);
  // Nor a copy version the slot does not hold.
  assert.match(guard(lead, reseal({ copy_status: 'ASSIGNED', copy_variant: 'renewal_list_tx', copy_version: 'v9',
    review_status: 'REVIEW_READY', assigned_at: NOW(), assigned_by: 'x' })), /read_only/);
  withCopy(t);
  assert.equal(guard(lead, assignedNotes), null);
  // Not once the lead was contacted, or has left Import.
  assert.match(guard({ ...lead, emailStep: '1', emailStatus: 'emailed' }, reseal({ final_hook: 'hiring_growth' })), /read_only/);
  assert.match(guard({ ...lead, stage: 'Queued' }, reseal({ final_hook: 'hiring_growth' })), /read_only/);
  // The profile itself refuses contradictory assignment fields.
  assert.throws(() => reseal({ copy_status: 'ASSIGNED' }), /assigned copy variant/);
  assert.throws(() => reseal({ review_status: 'SEND_READY' }), /awaiting copy cannot be review or send ready/);
  assert.throws(() => reseal({ final_hook: 'nope' }), /final_hook is not a known hook/);
  assert.throws(() => staffing.replaceStaffingReviewTag(lead.campaign_notes, { fit: 'ICP_CONFIRMED', personalization: 'NONE_REQUIRED', routingReady: true }), /Insurance Campaign 1 profile is not a V1 review record/);
});

// ── Dedupe guard ────────────────────────────────────────────────────────────

test('I11. the import refuses any email or agency domain already in any ScaleLab campaign, and is a no-op on a repeat', () => {
  const c3 = { id: 'c3a', email: 'pat@acmestaff.com', website: 'https://acmestaff.com', campaign: staffing.STAFFING_CAMPAIGN_V4.name,
    emailTemplateId: staffing.STAFFING_CAMPAIGN_V4.emailTemplateId, intendedCampaignVersion: staffing.STAFFING_CAMPAIGN_V4.id, clientId: 'scalelab', stage: 'Contacted' };
  const c4 = c4Lead({ email: 'dana@holdco.com', company_domain: 'holdco.com', company_name: 'Holdco' });
  const existing = insLead({ email: 'sam@firstins.com', domain: 'firstins.com', agency: 'First Insurance' });
  const corpus = { leads: [
    c3, c4, existing,
    { id: 'v1a', email: 'old@legacyagency.com', website: 'https://legacyagency.com', campaign: 'Industrial Staffing Agency', clientId: 'scalelab', stage: 'Done' },
    { id: 'j1', email: 'jo@joleclient.com', website: 'https://joleclient.com', clientId: 'jole', intendedCampaignVersion: 'jole-btx-employer-acquisition', campaign: 'jole-btx-employer-acquisition' },
  ], suppressedEmails: new Set(['blocked@cleanagency.com']) };
  const r = (email, domain, extra = {}) => ({ row: row({ email, domain, agency: `${domain} agency`, ...extra }) });
  // Each record on its own request, so the verdict is the corpus check's, not a repeat inside the batch.
  const verdict = record => {
    const result = insImport.evaluateInsuranceImport(payload([record]), corpus, { now: NOW, newId });
    return result.refusals[0]?.code || (result.alreadyImported.length ? `already_imported:${result.alreadyImported[0].leadId}` : `accepted:${result.accepted[0].lead.stage}`);
  };
  const cases = [
    [r('pat@acmestaff.com', 'acmestaff.com'), 'email_in_campaign_3'],
    [r('new@acmestaff.com', 'acmestaff.com'), 'company_in_campaign_3'],
    [r('dana@holdco.com', 'holdco.com'), 'email_in_campaign_4'],
    [r('kim@holdco.com', 'holdco.com'), 'company_in_campaign_4'],
    [r('lee@legacyagency.com', 'legacyagency.com'), 'company_in_earlier_scalelab_campaign'],
    [r('two@firstins.com', 'firstins.com'), 'company_in_insurance_campaign_1'],
    [r('jo@joleclient.com', 'otheragency.com'), 'cross_client_duplicate'],
    [r('blocked@cleanagency.com', 'cleanagency.com'), 'suppressed'],
    [r('me@gmail.com', 'fineagency.com'), 'personal_mailbox'],
    [r('v@pending.com', 'pending.com', { email_status: 'CATCH_ALL' }), 'contact_not_verified'],
    [r('h@badhook.com', 'badhook.com', { final_hook: 'renewal_list_ny' }), 'invalid_final_hook'],
    [r('c@badcohort.com', 'badcohort.com', { cohort: 'C' }), 'invalid_cohort'],
    [r('n@noname.com', 'noname.com', { agency: '' }), 'missing_agency'],
    // The email is on another domain than the agency's: both domains are checked.
    [r('ann@elsewhere.com', 'legacyagency.com'), 'company_in_earlier_scalelab_campaign'],
    [r('x@acmestaff.com', 'elsewhere.com'), 'company_in_campaign_3'],
    // The identical record again is a safe no-op; a new agency is accepted, in Import.
    [r('sam@firstins.com', 'firstins.com', { agency: 'First Insurance' }), `already_imported:${existing.id}`],
    [r('ok@freshagency.com', 'freshagency.com'), 'accepted:Import'],
  ];
  for (const [record, expected] of cases) assert.equal(verdict(record), expected, record.row.email);
  // Inside one request the first record for an agency is kept and a later one refused (one contact per agency),
  // also when only the email domain is shared.
  const batch = insImport.evaluateInsuranceImport(payload([r('a@twice.com', 'twice.com'), r('b@twice.com', 'twice.com'), r('c@twice.com', 'sisteragency.com'),
    r('ok@freshagency.com', 'freshagency.com')]), corpus, { now: NOW, newId });
  assert.deepEqual(batch.refusals.map(x => [x.index, x.code]), [[1, 'duplicate_in_batch'], [2, 'duplicate_in_batch']]);
  assert.deepEqual(batch.accepted.map(x => x.lead.email), ['a@twice.com', 'ok@freshagency.com']);
  // The list's state is kept as written; hq_state is its two-letter code, or blank when it is not a US state. Never a refusal.
  const states = Object.fromEntries(['TX', 'Virginia', 'Dublin', ''].map((state, i) => {
    const one = insImport.evaluateInsuranceImport(payload([r(`s${i}@state${i}.com`, `state${i}.com`, { state })]), corpus, { now: NOW, newId });
    const p = profile.readInsuranceProfile(one.accepted[0].lead).profile;
    return [state, [p.state, p.hq_state]];
  }));
  assert.deepEqual(states, { TX: ['TX', 'TX'], Virginia: ['Virginia', 'VA'], Dublin: ['Dublin', ''], '': ['', ''] });
  assert.throws(() => insImport.validateInsurancePayload({ schema: 'x', records: [{}] }), /schema must be/);
  assert.throws(() => insImport.validateInsurancePayload(payload(Array.from({ length: 501 }, () => ({})))), /at most 500/);
});

test('I12. the import writes Import-stage leads awaiting copy and never queues; a dry run writes nothing', async () => {
  const calls = [];
  const deps = { readCorpus: async () => ({ leads: [], suppressedEmails: new Set() }), newId, now: NOW,
    appendLeads: async leads => calls.push(['append', leads.length]), mirrorLeads: async leads => { calls.push(['mirror', leads.length]); return { scheduled: true }; } };
  const records = [{ row: row() }, { row: row({ email: 'ana@bluewateragency.com', domain: 'bluewateragency.com', agency: 'Bluewater Agency', first_name: 'Ana', cohort: 'B', hook_segment: 'B_FL', final_hook: 'hiring_growth', email_status: 'verified (catch-all, queue last)' }) }];
  const dry = await insImport.importInsuranceLeads({ payload: payload(records), ...deps });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.written, 0);
  assert.deepEqual(calls, []);
  const live = await insImport.importInsuranceLeads({ payload: payload(records), dryRun: false, ...deps });
  assert.deepEqual(calls, [['append', 2], ['mirror', 2]]);
  assert.deepEqual([live.accepted, live.written, live.queued, live.state], [2, 2, 0, 'Awaiting copy']);
  assert.deepEqual(live.byCohort, { A_TX: 1, B: 1 });
  assert.deepEqual(live.byFinalHook, { renewal_list_tx: 1, hiring_growth: 1 });
  assert.equal(live.catchAll, 1);
  const src = read('integrations/insurance-campaign-1-import.js');
  assert.match(src, /stage: 'Import', emailStatus: '', lastEmailedAt: '', emailStep: ''/);
  assert.match(src, /senderInboxId: '', emailTemplateId: INSURANCE_CAMPAIGN_1\.emailTemplateId, routingRequired: 'true'/);
  assert.doesNotMatch(src, /owner_approved_send_ready|SEND_READY|REVIEW\.SEND/, 'the import cannot make a lead send ready');
  // Insurance enters only through its own import.
  const server = read('server.js');
  assert.match(server, /app\.post\('\/api\/insurance\/campaign-1\/leads\/import', requireAuth/);
  assert.match(server, /app\.post\('\/api\/insurance\/campaign-1\/leads\/assign', requireAuth/);
  assert.match(server, /app\.get\('\/api\/insurance\/campaign-1\/status', requireAuth/);
  assert.equal((server.match(/code: 'use_insurance_campaign_1_import'/g) || []).length, 2, 'the flat import and lead creation both refuse it');
});

// ── Holiday send calendar (shared) ──────────────────────────────────────────

test('I13. the US holiday blackout and Email 1 freeze are the shared send calendar\'s and apply to insurance sends too', async (t) => {
  // One calendar for every campaign: Insurance Campaign 1 keeps no holiday table of its own.
  for (const file of ['integrations/insurance-campaign.js', 'integrations/insurance-campaign-1-copy.js', 'integrations/insurance-campaign-1-share.js']) {
    assert.doesNotMatch(read(file), /require\('\.\/us-holidays'\)|thanksgiving/i, file);
  }
  assert.equal(fs.existsSync(path.join(root, 'integrations', 'us-holidays.js')), false);
  assert.equal(sendCalendar.sendCalendarDay('2026-12-25', {}).blackout, 'Christmas Day');
  assert.equal(sendCalendar.sendCalendarDay('2026-11-26', {}).blackout, 'Thanksgiving');
  assert.equal(sendCalendar.sendCalendarDay('2026-12-01', {}).blackout, '');
  // A fully ready, live insurance lead: the final gate still refuses on a blackout day and an Email 1 in the freeze,
  // before any canonical read, exactly as for every other campaign.
  withCopy(t);
  setInsuranceC1LiveForTests(true);
  const ready = queued(assigned(insLead()));
  let reads = 0;
  const env = { SENDING_ENABLED: 'true', SEND_AUTHORIZED_ENV: 'production', RAILWAY_ENVIRONMENT: 'production',
    SEND_AUTHORIZED_TOKEN: 'test-token', SEND_WORKER_ROLE: 'outreach-sender', SEND_LOCK_ENABLED: 'true' };
  const deps = { env, loadFreshLead: async () => { reads += 1; return ready; }, loadSuppressedEmails: async () => { reads += 1; return new Set(); } };
  const at = day => () => Date.parse(`${day}T17:00:00Z`);
  const blackout = await guardProviderSend(ready, { ...deps, now: at('2026-12-25') }, { purpose: 'cold', step: 2 });
  assert.deepEqual([blackout.allowed, blackout.code], [false, 'send_blackout_day']);
  const freeze = await guardProviderSend(ready, { ...deps, now: at('2026-12-28') }, { purpose: 'cold', step: 1 });
  assert.deepEqual([freeze.allowed, freeze.code], [false, 'email1_freeze']);
  assert.equal(reads, 0, 'refused before any canonical read');
  // And on an ordinary day a lead awaiting copy is refused by the insurance gate itself.
  const awaiting = queued(insLead({ email: 'kim@otheragency.com', domain: 'otheragency.com', agency: 'Other Agency', first_name: 'Kim' }));
  const held = await guardProviderSend(awaiting, { ...deps, loadFreshLead: async () => awaiting, now: at('2026-12-01') }, { purpose: 'cold', step: 1 });
  assert.deepEqual([held.allowed, held.code], [false, 'insurance_campaign_1_held']);
});

// ── Daily share: its own bucket, never Campaign 3's or Campaign 4's ─────────

test('I14. the insurance share is 0 and can never draw on the 170 Campaign 3 and Campaign 4 keep', () => {
  assert.deepEqual(insShare.insuranceShareFromEnv({}, 170), { cap: 170, share: 0, allowance: 0, headroom: 0, source: 'default' });
  // Even a configured share gets nothing while ScaleLab's cap is 170.
  const blocked = insShare.insuranceShareFromEnv({ INSURANCE_CAMPAIGN_1_DAILY_SENDS: '40' }, 170);
  assert.deepEqual([blocked.share, blocked.allowance], [40, 0]);
  assert.match(blocked.reason, /Campaign 3 and Campaign 4 keep 170 of ScaleLab's 170/);
  for (const bad of ['abc', '-1', '7.5', '35%']) assert.equal(insShare.insuranceShareFromEnv({ INSURANCE_CAMPAIGN_1_DAILY_SENDS: bad }, 300).allowance, 0, bad);
  // Only capacity above 170 can ever go to insurance.
  const raised = insShare.insuranceShareFromEnv({ INSURANCE_CAMPAIGN_1_DAILY_SENDS: '30' }, 200);
  assert.deepEqual([raised.allowance, raised.headroom], [30, 30]);
  assert.equal(insShare.insuranceShareFromEnv({ INSURANCE_CAMPAIGN_1_DAILY_SENDS: '90' }, 200).allowance, 30);
  // The Campaign 3 / Campaign 4 split is computed over the same cap as today whenever the allowance is 0 ...
  for (const [env, cap] of [[{}, 170], [{ INSURANCE_CAMPAIGN_1_DAILY_SENDS: '40' }, 170], [{ INSURANCE_CAMPAIGN_1_DAILY_SENDS: '0' }, 200], [{}, 200]]) {
    assert.equal(insShare.capForCampaignSplit(cap, insShare.insuranceShareFromEnv(env, cap)), cap);
  }
  // ... and when insurance is given 30 of a raised 200, Campaign 3 and Campaign 4 still split 170 as 100 / 70.
  const splitCap = insShare.capForCampaignSplit(200, raised);
  assert.equal(splitCap, 170);
  assert.deepEqual(share.campaignSplitFromEnv({}, splitCap), { cap: 170, c3: 100, c4: 70, source: 'default' });
  // The throttle refuses every insurance attempt at allowance 0, and stops at the allowance otherwise.
  const none = insShare.createInsuranceShareThrottle({ share: insShare.insuranceShareFromEnv({}, 170) });
  assert.deepEqual([none.reserve().ok, none.reserve().reason], [false, 'Insurance Campaign 1 daily share reached (0/0)']);
  const some = insShare.createInsuranceShareThrottle({ share: raised, sent: 28 });
  assert.deepEqual([some.reserve().ok, some.reserve().ok, some.reserve().ok], [true, true, false]);
  assert.equal(insShare.insuranceSendsToday([
    { eventId: 'e1', eventType: 'initial_email_sent', leadId: 'CE-i1', occurredAt: '2026-12-01T16:00:00.000Z' },
    { eventId: 'e1', eventType: 'initial_email_sent', leadId: 'CE-i1', occurredAt: '2026-12-01T16:00:00.000Z' },
    { eventId: 'e2', eventType: 'follow_up_sent', leadId: 'CE-c3', occurredAt: '2026-12-01T16:05:00.000Z' },
    { eventId: 'e3', eventType: 'initial_email_sent', leadId: 'CE-i1', occurredAt: '2026-11-30T16:00:00.000Z' },
  ], '2026-12-01', id => id === 'i1'), 1);
  assert.match(insShare.insuranceShareLogLine(insShare.insuranceShareFromEnv({}, 170), '2026-12-01'),
    /^\[insurance-share\] day=2026-12-01 scalelabCap=170 share=0 \(default\) allowance=0 \| protected c3\+c4=170 \| sentToday=0 \| paused$/);
});

test('I15. Campaign 3 and Campaign 4 daily shares are unchanged: follow-ups first, Email 1s 100 / 70 with rollover, insurance in neither bucket', () => {
  assert.deepEqual(share.campaignSplitFromEnv({}, 170), { cap: 170, c3: 100, c4: 70, source: 'default' });
  // The split the agent computes with an insurance share configured (but no cap above 170) is the split without it.
  const withInsurance = share.campaignSplitFromEnv({}, insShare.capForCampaignSplit(170, insShare.insuranceShareFromEnv({ INSURANCE_CAMPAIGN_1_DAILY_SENDS: '50' }, 170)));
  assert.deepEqual(withInsurance, share.campaignSplitFromEnv({}, 170));
  const today = { c3: { sent: 10, email1Sent: 0, followUpsDue: 20, queuedEmail1: 10 }, c4: { followUpsDue: 5, queuedEmail1: 383 } };
  assert.deepEqual(share.planDailySplit(withInsurance, today), share.planDailySplit(share.campaignSplitFromEnv({}, 170), today));
  const clear = share.planDailySplit(withInsurance, { c3: { queuedEmail1: 200 }, c4: { queuedEmail1: 383 } });
  assert.deepEqual(clear.email1Allowance, { c3: 100, c4: 70 }, 'no follow-ups due: exactly 100 / 70');
  const thin = share.planDailySplit(withInsurance, today);
  assert.deepEqual(thin.rollover, { toC3: 0, toC4: 70 }, 'rollover is unchanged');
  assert.equal(share.planDailySplit(withInsurance, { c3: {}, c4: { queuedEmail1: 383 } }).email1Allowance.c4, 170, 'Campaign 3 done: Campaign 4 gets the whole budget');
  // An insurance send is counted in neither Campaign 3 nor Campaign 4.
  const bucket = id => ({ i1: insShare.INSURANCE_BUCKET, c3a: 'c3', c4a: 'c4' }[id] ?? 'unknown');
  const sent = share.campaignSendsToday([
    { eventId: 'a', eventType: 'initial_email_sent', leadId: 'CE-i1', occurredAt: '2026-12-01T16:00:00.000Z', metadata: '{}' },
    { eventId: 'b', eventType: 'initial_email_sent', leadId: 'CE-c3a', occurredAt: '2026-12-01T16:00:00.000Z', metadata: '{}' },
    { eventId: 'c', eventType: 'follow_up_sent', leadId: 'CE-c4a', occurredAt: '2026-12-01T16:00:00.000Z', metadata: '{}' },
  ], '2026-12-01', bucket);
  assert.deepEqual(sent, { c3: 1, c4: 1, email1: { c3: 1, c4: 0 } });
  // The agent: insurance leads leave the split before Campaign 3's "every other ScaleLab lead" and use their own throttle.
  const agent = read('outreach-agent.js');
  // (Re-engagement Staffing leads leave it first, to their own journey: reengagement-staffing-send.js.)
  assert.match(agent, /function campaignSplitBucket\(lead\) \{\s+const owner = resolveLeadClient\(lead\);\s+if \(owner\.ok && owner\.clientId !== DEFAULT_CLIENT_ID\) return null;[\s\S]{0,200}?if \(isReengagementStaffingMarked\(lead\)\) return RS_BUCKET;\s+if \(isInsuranceMarked\(lead\)\) return INSURANCE_BUCKET;\s+return isCampaign4Marked\(lead\) \? 'c4' : 'c3';\s+\}/);
  assert.match(agent, /if \(bucket === INSURANCE_BUCKET\) \{\s+if \(!activeInsuranceShare\) return \{ ok: false, reason: 'Insurance Campaign 1 daily share unavailable' \};\s+return activeInsuranceShare\.reserve\(lead, step\);/, 'fails closed without a share');
  // The Re-engagement Staffing allowance is 0 while its journey is not armed, so the split cap is unchanged.
  assert.match(agent, /const split = campaignSplitFromEnv\(process\.env, capAfterReengagement\(capForCampaignSplit\(scalelabCap, insuranceShare\), reengagement\)\);/);
  assert.match(agent, /console\.log\(insuranceShareLogLine\(insuranceShare, senderDayKey, \{ sent: insuranceSent, paused: !insuranceC1Live\(\) \}\)\);/);
  assert.match(agent, /const scalelabCap = Number\(SENDER_CAPACITY\.clientLimits\?\.\[DEFAULT_CLIENT_ID\]\?\.daily\) \|\| 0;/, 'no cap was changed');
  // campaign-4-share.js itself is untouched: its bucket list is still Campaign 3 and Campaign 4 only.
  assert.match(read('integrations/campaign-4-share.js'), /const BUCKETS = Object\.freeze\(\['c3', 'c4'\]\);/);
});

test('I16. Campaign 3 and Campaign 4 renders and split plans are byte-identical to production 041e6d8', () => {
  // Fingerprints taken on production 041e6d8 (the base of this change) with this same matrix:
  // every Campaign 4 variant incl. COPY_G and three Campaign 3 leads, Emails 1 to 3, with and without the
  // out-of-office resume line; and the split plans for three CAMPAIGN_4_DAILY_SENDS settings.
  const r = (extra = {}) => ({ email: 'dana@tradecostaff.com', company_domain: 'tradecostaff.com', company_name: 'Tradeco Staffing',
    first_name: 'Dana', last_name: 'Smith', state: 'TX', contact_status: 'VALID', hold_reason: 'placement model unclear', source: 'apollo', gate_run: 'w2k', ...extra });
  const ev = (extra = {}) => ({ asOf: '2026-11-27', employerAds: [], candidateAds: [], salesHiring: [], expansion: [], leadership: [],
    specialization: { phrase: 'light industrial', url: 'https://tradecostaff.com/employers', quote: 'Light industrial staffing for warehouses and plants.' }, specialtyLine: null, ...extra });
  const cases = [
    { r: {}, e: {} },
    { r: { email: 'lee@postco.com', company_domain: 'postco.com', company_name: 'Postco Staffing', first_name: 'Lee' },
      e: { candidateAds: [{ url: 'https://jobs.example.org/1', quote: 'Assembler (Glens Falls, NY, posted 2026-11-20); Assembler (Glens Falls, NY, posted 2026-11-18)', role: 'assembler', location: 'Glens Falls, NY', current: true, lastSeen: '2026-11-20' }] } },
    { r: { email: 'kim@lineco.com', company_domain: 'lineco.com', company_name: 'Lineco', first_name: 'Kim' },
      e: { specialtyLine: { line: 'welders and electricians for manufacturers', url: 'https://lineco.com', quote: 'We place welders and electricians for manufacturers across Ohio.' } } },
    { r: { email: 'a@nospec.com', company_domain: 'nospec.com', company_name: 'Nospec Staffing', first_name: 'Ana' }, e: { specialization: null } },
  ];
  const at = () => '2026-11-27T18:00:00.000Z';
  let n = 0;
  const out = [];
  const renderAll = (label, lead) => {
    for (const step of [1, 2, 3]) {
      for (const ooo of step === 1 ? [false] : [false, true]) {
        const email = staffing.renderStaffingEmail(lead, step, { ...OPTIONS, ...(ooo ? { oooResumeContext: true } : {}) });
        out.push([label, step, ooo, email.subject, email.body, email.html, email.campaignId, email.copyVariant, email.copyVersion]);
      }
    }
  };
  const c4 = c4import.evaluateCampaign4Import({ schema: c4import.C4_IMPORT_SCHEMA, sourcing_run_id: 'fp', owner_approved_send_ready: true,
    records: cases.map(c => ({ row: r(c.r), evidence: ev(c.e) })) }, {}, { now: at, newId: () => `c4-${++n}` });
  assert.equal(c4.accepted.length, 4);
  c4.accepted.forEach((a, i) => renderAll(`c4-${i}-${a.variant}`, a.lead));
  const c3 = c3import.evaluateCampaign3Import({ schema: c3import.IMPORT_SCHEMA, sourcing_run_id: 'fp', owner_approved_send_ready: true,
    records: cases.slice(0, 3).map(c => ({ row: { ...r(c.r), contact_name: `${r(c.r).first_name} Smith` },
      evidence: { ...ev(c.e), firstName: r(c.r).first_name, company: r(c.r).company_name, contactName: `${r(c.r).first_name} Smith`, emailResolved: true, contactStatus: 'READY_FOR_REVIEW' } })) },
  {}, { now: at, newId: () => `c3-${++n}` });
  assert.equal(c3.accepted.length, 3);
  c3.accepted.forEach((a, i) => renderAll(`c3-${i}-${a.variant || ''}`, a.lead));
  const plans = [{}, { CAMPAIGN_4_DAILY_SENDS: '50' }, { CAMPAIGN_4_DAILY_SENDS: 'x' }].map(env => {
    const s = share.campaignSplitFromEnv(env, 170);
    return [s, share.planDailySplit(s, { c3: { sent: 10, followUpsDue: 20, queuedEmail1: 0 }, c4: { sent: 0, followUpsDue: 5, queuedEmail1: 383 } }),
      share.planDailySplit(s, { c3: { sent: 0, followUpsDue: 40, queuedEmail1: 200 }, c4: { sent: 0, followUpsDue: 0, queuedEmail1: 383 } })];
  });
  const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  assert.equal(out.length, 35);
  assert.equal(sha(out), '2030d1d7d31876e388eb453db77d212625a55a6edde55807fff63e9d3be0cd4c', 'Campaign 3 / Campaign 4 renders changed');
  // 2026-12-07: plans also carry the per-inbox follow-up reserve. Without inbox
  // data it reserves every follow-up, as before, so every field production
  // 041e6d8 had keeps its fingerprint.
  const INBOX_FIELDS = ['followUpsClaim', 'followUpsBeyondInboxRoom', 'inboxReserve', 'unownedFollowUpsDue'];
  for (const [, ...planned] of plans) {
    for (const p of planned) {
      assert.equal(p.followUpsClaim, p.followUpsToday);
      assert.equal(p.followUpsBeyondInboxRoom, 0);
      assert.deepEqual(p.inboxReserve, {});
    }
  }
  const legacy = plans.map(([s, ...planned]) => [s, ...planned.map(p => Object.fromEntries(Object.entries(p).filter(([key]) => !INBOX_FIELDS.includes(key))))]);
  assert.equal(sha(legacy), '824dcc840267af62f14805195d8ba946099795dde5f661a0b186f287d7c13126', 'Campaign 3 / Campaign 4 split plans changed');
});

// ── Replies ─────────────────────────────────────────────────────────────────

test('I17. the staffing sample-list flow does not fire for an insurance lead: the request becomes a manual hand-off', async () => {
  const lead = insLead({}, { id: 'ins-sample-1' });
  const events = new Map();
  const calls = [];
  const store = {
    getEvent: async id => events.get(id) || null,
    logEvent: async event => { calls.push(['logEvent', event.kind]); const saved = { ...event, occurred_at: event.occurredAt }; events.set(event.eventId, saved); return saved; },
    updateEvent: async () => { calls.push(['updateEvent']); },
    listHiring: async () => { calls.push(['listHiring']); return []; },
    recordCheck: async () => { calls.push(['recordCheck']); },
    getAgencyStates: async () => { calls.push(['getAgencyStates']); return []; },
  };
  const deps = { store, recheck: async () => { calls.push(['recheck']); return {}; }, createDraft: async () => { calls.push(['createDraft']); return { id: 'd1' }; },
    publishTask: async () => { calls.push(['publishTask']); }, notify: async message => { calls.push(['notify', message.title, message.message]); },
    appendFooter: text => text };
  const now = new Date('2026-12-01T18:00:00.000Z');
  const action = { id: 'act1', leadId: lead.id, messageId: 'm1', mailboxId: 'primary', step: 'complete', receivedAt: '2026-12-01T17:55:00.000Z',
    verdict: { intent: SAMPLE_LIST_INTENT, confidence: 'high', reason: 'asked for the list' } };
  const inbound = { threadId: 't1', subject: 'Re: renewals', rfcMessageId: '<m1@x>', text: 'Yes, send me the list.' };
  const first = await draftSampleListForAction({ action, inbound, lead, suppressedEmails: new Set(), now, deps });
  assert.deepEqual(first, { status: 'manual', reason: INSURANCE_MANUAL_REASON });
  assert.deepEqual(calls.map(c => c[0]), ['logEvent', 'notify'], 'no employer list, no recheck, no Gmail draft, no drafted-task event');
  assert.equal(calls[0][1], 'review');
  assert.match(calls[1][1], /Insurance Campaign 1/);
  assert.match(calls[1][2], /Fixture Risk Advisors asked for the list\. Insurance Campaign 1 has no automatic sample list: build and send it by hand/);
  // Idempotent: the next pass does nothing more.
  const second = await draftSampleListForAction({ action, inbound, lead, suppressedEmails: new Set(), now, deps });
  assert.deepEqual(second, { status: 'existing', reason: 'already_in_review' });
  assert.equal(calls.length, 2);
  // A staffing lead still goes down the staffing flow (it reaches the employer list).
  calls.length = 0;
  const staffingLead = { id: 'c3-1', email: 'pat@acmestaff.com', company: 'Acme Staffing', campaign: 'Industrial Campaign 3', notes: '', campaign_notes: '' };
  await draftSampleListForAction({ action: { ...action, id: 'act2', leadId: 'c3-1' }, inbound, lead: staffingLead, suppressedEmails: new Set(), now, deps });
  assert.ok(calls.some(c => c[0] === 'listHiring'), 'the staffing flow is unchanged for staffing leads');
  // The restock demand reads only Campaign 3 and Campaign 4 agencies.
  assert.match(read('integrations/scalelab-sample-list-store.js'), /campaign: 'in\.\("Industrial Campaign 3","HOLD Company Test"\)'/);
});

test('I18. replies use the same router, alert and reply screen, labelled "Insurance Campaign 1"; drafts never use staffing wording', async () => {
  const lead = insLead({}, { id: 'ins-reply-1', stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', lastEmailedAt: '2026-12-01T16:00:00.000Z', senderInboxId: 'primary' });
  assert.equal(scaleLabOwner(lead), true, 'the ScaleLab reply route owns it');
  // The router plans a human follow-up task for a sample-list request, as for any ScaleLab lead.
  const candidate = { id: 'a1', leadId: lead.id, at: '2026-12-01T17:00:00.000Z', verdict: { intent: SAMPLE_LIST_INTENT } };
  const plan = planScaleLabRoute(candidate, { lead, boards: [], suppressed: new Set(), twins: 1 });
  assert.deepEqual([plan.action, plan.boardId, plan.targetStage], ['create_follow_up', `CE-${lead.id}`, 'follow_up']);
  assert.match(read('integrations/scalelab-reply-router.js'), /owner: 'human', autoSendAllowed: false, policyVersion: POLICY_VERSION,\s+campaign: String\(state\.lead\.campaign \|\| ''\)/);
  // The alert and reply screen read the names from the profile and the label from the lead's campaign.
  const enqueued = [];
  const transitions = [];
  const store = { enqueue: async rowIn => { enqueued.push(rowIn); return { ...rowIn, draft_text: null }; },
    transition: async (id, _from, patch) => { transitions.push(patch); return { action_id: id, ...patch }; } };
  let engineCalls = 0;
  const drafter = createReplyDrafter({ engine: async () => { engineCalls += 1; return { text: 'We help staffing agencies win employer meetings.', source: 'claude' }; } });
  const record = { mode: 'apply', step: 'complete', action_id: 'a1', lead_id: lead.id, message_id: 'm1', mailbox_id: 'primary',
    received_at: '2026-12-01T17:00:00.000Z', verdict: { intent: 'pricing_request' } };
  await queueRoutedReplies({ records: [record], leads: [lead], threads: new Map([['a1', { threadId: 't1', text: 'What does it cost?' }]]), store, drafter,
    now: new Date('2026-12-01T17:05:00.000Z'), env: { SCALELAB_FAST_REPLY_ENABLED: 'true', SCALELAB_REPLY_SMS_ENABLED: 'true' } });
  assert.deepEqual([enqueued[0].first_name, enqueued[0].company, enqueued[0].intent, enqueued[0].alert_status], ['Pat', 'Fixture Risk Advisors', 'pricing_request', 'pending']);
  assert.equal(engineCalls, 0, 'the staffing drafter engine is never called for an insurance lead');
  assert.equal(transitions[0].draft_source, 'insurance_template_v0');
  assert.equal(transitions[0].draft_text, 'Hi Pat,\n\nThanks for getting back to me. [FILL: Insurance Campaign 1 reply]\n\n'
    + `You can pick a time that suits you for a quick 15-minute call here: ${require('../integrations/scalelab-reply-drafter').bookingLink()}\n\nDeins`);
  assert.doesNotMatch(transitions[0].draft_text, /staffing|employer/i);
  // A staffing lead still gets the staffing drafter.
  const c3 = { id: 'c3-1', email: 'pat@acmestaff.com', company: 'Acme Staffing', contactName: 'Pat Lee', campaign: 'Industrial Campaign 3', campaign_notes: '' };
  // Its pricing answer is the fixed offer wording (never the model, 2026-11-30)...
  await queueRoutedReplies({ records: [{ ...record, action_id: 'a2', lead_id: 'c3-1' }], leads: [c3], threads: new Map([['a2', { threadId: 't2', text: 'Cost?' }]]), store, drafter,
    now: new Date('2026-12-01T17:05:00.000Z'), env: { SCALELAB_FAST_REPLY_ENABLED: 'true' } });
  assert.equal(engineCalls, 0);
  assert.ok(transitions.at(-1).draft_text.includes(require('../guarantee').PRICING_ANSWER));
  // ...and any other staffing intent still reaches the staffing engine.
  await queueRoutedReplies({ records: [{ ...record, action_id: 'a3', lead_id: 'c3-1', verdict: { intent: 'interest' } }], leads: [c3],
    threads: new Map([['a3', { threadId: 't3', text: 'Interested' }]]), store, drafter,
    now: new Date('2026-12-01T17:05:00.000Z'), env: { SCALELAB_FAST_REPLY_ENABLED: 'true' } });
  assert.equal(engineCalls, 1);
  // The dashboard row and reply list show the campaign name and the lead's state.
  const server = read('server.js');
  assert.match(server, /row\.insuranceCopyState = insurance\.state;/);
  assert.match(server, /campaign: campaigns\.get\(String\(row\.lead_id\)\) \|\| ''/);
  const ui = read('public/index.html');
  assert.match(ui, /if \(l\.insuranceCopyState\) chips\.push\(/);
  assert.match(ui, /row\.campaign \? `<span class="replies-meta">\$\{esc\(campaignName\(row\.campaign\)\)\}<\/span>`/);
  assert.equal(lead.campaign, 'Insurance Campaign 1');
});

test('I19. when sending starts, catch-all addresses queue last among insurance leads; every other lead keeps its place', () => {
  const plain = id => ({ id, email: `${id}@x.com` });
  const ins = (id, catchAll) => insLead({ email: `${id}@${id}agency.com`, domain: `${id}agency.com`, agency: `${id} agency`,
    email_status: catchAll ? 'verified (catch-all, queue last)' : 'verified' }, { id });
  const batch = [plain('c3a'), ins('i1', true), plain('c4a'), ins('i2', false), ins('i3', true), plain('c3b'), ins('i4', false)];
  const ordered = insuranceCatchAllsLast(batch);
  assert.deepEqual(ordered.map(l => l.id), ['c3a', 'i2', 'c4a', 'i4', 'i1', 'c3b', 'i3']);
  const others = [plain('a'), plain('b'), plain('c')];
  assert.deepEqual(insuranceCatchAllsLast(others), others, 'no insurance lead: unchanged');
  const agent = read('outreach-agent.js');
  assert.match(agent, /for \(const \[senderId, lane\] of newBatchBySender\) newBatchBySender\.set\(senderId, insuranceCatchAllsLast\(lane\)\);/);
  assert.match(agent, /for \(const lead of interleaveFranchiseLeads\(interleaveCampaign4Leads\(newBatch, campaign4Email1Fraction\(activeCampaignSplit\.plan\), isCampaign4Marked\)\)\) \{/, 'the Campaign 3 / Campaign 4 ordering line is unchanged');
});

// ── The final copy (owner, 2026-12-02): three slots, version v1 ─────────────

// The owner's text, typed here independently of the module. A changed word in
// either place fails I20: v1 is locked, and a new wording is a new version.
const RENEWAL_V1 = stateName => ({
  subject: 'your take on something I built',
  emails: {
    1: `{{first_name}}, I just built a system that finds ${stateName} employers whose workers' comp policies are coming up for renewal, then books commercial agencies meetings with them ahead of the renewal date.\n\n`
      + 'I reached out given your role at {{agency}}. You\'d know better than most whether this would actually help an agency in {{city}}.\n\n'
      + 'Would value your honest, blunt take. We only get paid for the meetings we book, so I\'m mostly trying to learn what agencies like yours would want from it.\n\n'
      + 'Deins',
    2: '{{first_name}}, easier than describing it: I can send you a short sample of {{city}} employers with workers\' comp renewals coming up, so you can judge it yourself. Want me to send it?\n\n'
      + 'Deins',
    3: '{{first_name}}, last note from me on this.\n\n'
      + 'If renewals aren\'t something {{agency}} goes after, even a quick "not for us" would help me a lot as I build this out.\n\n'
      + 'And if they are, the offer stands: I can send a short sample of {{city}} employers with renewals coming up, so you can judge it on real data.\n\n'
      + 'Deins',
  },
});
const HIRING_V1 = {
  subject: 'quick opinion?',
  emails: {
    1: '{{first_name}}, I just built a system that finds employers in {{state}} whose headcount and payroll are growing, the ones whose commercial coverage needs are changing, and books agencies meetings with them.\n\n'
      + 'I reached out given your role at {{agency}}. Curious whether something like this would be useful to you or just noise.\n\n'
      + 'Would value your blunt take. We only get paid for the meetings we book, so honest feedback from people who actually write these accounts is worth a lot to me right now.\n\n'
      + 'Deins',
    2: '{{first_name}}, easier than describing it: I can send you a few employers in {{state}} that are hiring and growing right now, so you can judge it yourself. Want me to send them?\n\n'
      + 'Deins',
    3: '{{first_name}}, last note from me on this.\n\n'
      + 'If growing employers aren\'t a fit for how {{agency}} finds new accounts, even a quick "not for us" would help me as I build this out.\n\n'
      + 'And if they are, happy to send over a few in {{state}} so you can see what I mean.\n\n'
      + 'Deins',
  },
};
const FINAL_COPY = { renewal_list_tx: RENEWAL_V1('Texas'), renewal_list_or: RENEWAL_V1('Oregon'), hiring_growth: HIRING_V1 };
// One lead per hook, built by the import (invented values).
const hookLead = {
  renewal_list_tx: (extra = {}) => insLead(extra),
  renewal_list_or: (extra = {}) => insLead({ email: 'eric@fixturecascadeins.com', domain: 'fixturecascadeins.com', agency: 'Fixture Cascade Insurance',
    first_name: 'Eric', city: 'Eugene', state: 'OR', cohort: 'A_OR', source: 'or_run', final_hook: 'renewal_list_or', ...extra }),
  hiring_growth: (extra = {}) => insLead({ email: 'josh@fixtureprairierisk.com', domain: 'fixtureprairierisk.com', agency: 'Fixture Prairie Risk',
    first_name: 'Josh', city: 'Tulsa', state: 'OK', cohort: 'B', source: 'B_hiring', hook_segment: 'B_hiring', final_hook: 'hiring_growth', ...extra }),
  renewal_list_trucking: (extra = {}) => insLead({ email: 'kim@fixturefreightins.com', domain: 'fixturefreightins.com', agency: 'Fixture Freight Insurance',
    first_name: 'Kim', city: 'Tampa', state: 'FL', cohort: 'B', source: 'B_trucking', hook_segment: 'B_trucking', writes_trucking: 'Y', final_hook: 'renewal_list_trucking', ...extra }),
  renewal_list_ca: (extra = {}) => insLead({ email: 'lee@fixturegoldenins.com', domain: 'fixturegoldenins.com', agency: 'Fixture Golden Insurance',
    first_name: 'Lee', city: 'Fresno', state: 'CA', cohort: 'B', source: 'B_CA', hook_segment: 'B_CA_contractors', writes_contractors: 'Y', final_hook: 'renewal_list_ca', ...extra }),
};
// The owner's assignment request (2026-12-02), exactly.
const OWNER_ASSIGNMENT = Object.freeze({ schema: assign.INS_ASSIGN_SCHEMA, assigned_by: 'owner', owner_approved_send_ready: false,
  rules: { assign_variant_from_final_hook: true, only_final_hooks: ['renewal_list_tx', 'renewal_list_or', 'hiring_growth'] } });
const ownerAssigned = lead => {
  const plan = assign.planInsuranceAssignment(OWNER_ASSIGNMENT, { leads: [lead] }, { now: NOW });
  assert.equal(plan.changes.length, 1, JSON.stringify(plan.refusals));
  return { ...lead, ...plan.changes[0].patch };
};

test('I20. three slots hold the owner\'s final copy, word for word, as v1; trucking, California and Florida stay empty', () => {
  assert.deepEqual(copy.filledHooks(), ['renewal_list_tx', 'renewal_list_or', 'hiring_growth']);
  for (const [hook, expected] of Object.entries(FINAL_COPY)) {
    assert.equal(copy.currentCopyVersion(hook), 'v1', hook);
    const stored = copy.slotCopy(hook, 'v1');
    assert.equal(stored.subject, expected.subject, `${hook} subject`);
    for (const step of [1, 2, 3]) assert.equal(stored.emails[step], expected.emails[step], `${hook} Email ${step}`);
    assert.deepEqual(Object.keys(stored).sort(), ['emails', 'subject']);
    assert.deepEqual(Object.keys(stored.emails), ['1', '2', '3']);
    assert.equal(copy.slotCopy(hook, 'v2'), null, 'v1 is the only version');
    assert.deepEqual(copy.slotProblems(hook, { current: 'v1', versions: { v1: stored } }), [], `${hook} passes every copy rule`);
    // Locked: the stored copy cannot be edited in place.
    assert.ok(Object.isFrozen(stored) && Object.isFrozen(stored.emails));
    assert.throws(() => { stored.emails[1] = 'x'; }, TypeError);
  }
  // Oregon is the Texas text with one change: the state named in Email 1.
  const tx = copy.slotCopy('renewal_list_tx', 'v1');
  const or = copy.slotCopy('renewal_list_or', 'v1');
  assert.equal(or.subject, tx.subject);
  assert.equal(or.emails[1], tx.emails[1].replace('Texas employers', 'Oregon employers'));
  assert.equal(tx.emails[1].split('Texas').length - 1, 1);
  assert.deepEqual([or.emails[2], or.emails[3]], [tx.emails[2], tx.emails[3]]);
  // The copy rules, on the text itself.
  for (const [hook, expected] of Object.entries(FINAL_COPY)) {
    const all = [expected.subject, ...Object.values(expected.emails)].join('\n');
    assert.equal(expected.emails[1].split(copy.LOCKED_PHRASE).length - 1, 1, `${hook}: locked phrase once in Email 1`);
    assert.doesNotMatch(all, DASH, `${hook}: no dash`);
    assert.doesNotMatch(all, /[$€£]|\d/, `${hook}: no price, no figure`);
    assert.doesNotMatch(all, /SA-48271|unsubscribe|commercial email/i, `${hook}: no footer of its own`);
    assert.deepEqual([...new Set([...all.matchAll(/{{(\w+)}}/g)].map(match => match[1]))].sort(),
      hook === 'hiring_growth' ? ['agency', 'first_name', 'state'] : ['agency', 'city', 'first_name'], `${hook}: placeholders`);
  }
  for (const hook of ['renewal_list_trucking', 'renewal_list_ca', 'renewal_list_fl']) assert.equal(copy.hookHasCopy(hook), false, `${hook} stays empty`);
});

test('I21. each filled hook renders Emails 1 to 3: merges in place, the standard footer, Ref last, follow-ups on the thread', () => {
  const expectFirstLine = {
    renewal_list_tx: 'Pat, I just built a system that finds Texas employers whose workers\' comp policies are coming up for renewal, then books commercial agencies meetings with them ahead of the renewal date.',
    renewal_list_or: 'Eric, I just built a system that finds Oregon employers whose workers\' comp policies are coming up for renewal, then books commercial agencies meetings with them ahead of the renewal date.',
    hiring_growth: 'Josh, I just built a system that finds employers in Oklahoma whose headcount and payroll are growing, the ones whose commercial coverage needs are changing, and books agencies meetings with them.',
  };
  for (const hook of Object.keys(FINAL_COPY)) {
    const lead = ownerAssigned(hookLead[hook]());
    const vars = profile.readInsuranceProfile(lead).vars;
    for (const step of [1, 2, 3]) {
      const email = renderInsuranceEmail(lead, step, OPTIONS);
      const label = `${hook} Email ${step}`;
      assert.deepEqual([email.campaignId, email.copyVariant, email.copyVersion], ['insurance_campaign_1', hook, 'v1'], label);
      // The owner's text with this lead's values (the state by its name), then the footer and nothing else.
      const expected = FINAL_COPY[hook].emails[step].replace(/{{(\w+)}}/g, (_, name) => (name === 'state' ? copy.STATE_NAMES[vars.state] : vars[name]));
      assert.ok(email.body.startsWith(`${expected}\n\n`), label);
      assert.doesNotMatch(email.body, /{{|}}/, label);
      assert.equal(email.body.split('Ref: SA-48271').length, 2, `${label}: Ref once`);
      assert.ok(email.body.trim().endsWith('Ref: SA-48271'), `${label}: Ref is the final line`);
      assert.match(email.body, /This is a commercial email\. Not relevant\? Reply "unsubscribe"/, label);
      assert.doesNotMatch(email.body, DASH, label);
      assert.equal(email.body.split(copy.LOCKED_PHRASE).length - 1, step === 1 ? 1 : 0, label);
      assert.equal(validateInsuranceEmail({ subject: email.subject, body: email.body, leadId: lead.id }, step), null, label);
      assert.equal(email.subject, step === 1 ? FINAL_COPY[hook].subject : null, `${label}: follow-ups keep the thread subject`);
      assert.equal(email.approvedSubject, FINAL_COPY[hook].subject, label);
    }
    assert.equal(renderInsuranceEmail(lead, 1, OPTIONS).body.split('\n\n')[0], expectFirstLine[hook]);
  }
});

test('I22. the owner\'s assignment: Texas, Oregon and hiring leads become REVIEW_READY on v1; trucking and California stay awaiting copy; nothing can be queued or sent', async () => {
  const leads = Object.values(hookLead).map(build => build());
  const plan = assign.planInsuranceAssignment(OWNER_ASSIGNMENT, { leads }, { now: NOW });
  assert.deepEqual(plan.changes.map(c => [c.from.finalHook, c.to.variant, c.to.copyVersion, c.to.reviewStatus]), [
    ['renewal_list_tx', 'renewal_list_tx', 'v1', 'REVIEW_READY'], ['renewal_list_or', 'renewal_list_or', 'v1', 'REVIEW_READY'],
    ['hiring_growth', 'hiring_growth', 'v1', 'REVIEW_READY'],
  ]);
  // Out of the rule's scope: not changed, and not a refusal either.
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.unchanged, 0);
  for (const change of plan.changes) {
    assert.deepEqual(Object.keys(change.patch), ['campaign_notes'], 'only the profile is patched');
    assert.equal(change.from.finalHook, change.to.finalHook, 'final_hook is not changed');
    assert.equal(change.expectedState.stage, 'Import');
    assert.equal(change.expectedState.senderInboxId, '');
  }
  // Without the scope, the empty slots refuse their leads.
  const unscoped = assign.planInsuranceAssignment({ ...OWNER_ASSIGNMENT, rules: { assign_variant_from_final_hook: true } }, { leads }, { now: NOW });
  assert.equal(unscoped.changes.length, 3);
  assert.deepEqual(unscoped.refusalsByCode, { copy_slot_empty: 2 });
  // A second identical request changes nothing.
  const after = leads.map(lead => ({ ...lead, ...(plan.changes.find(c => c.leadId === lead.id)?.patch || {}) }));
  const again = assign.planInsuranceAssignment(OWNER_ASSIGNMENT, { leads: after }, { now: () => '2026-12-03T00:00:00.000Z' });
  assert.equal(again.changes.length, 0);
  assert.equal(again.unchanged, 3);

  for (const lead of after) {
    const hook = profile.readInsuranceProfile(lead).profile.final_hook;
    const assignedHook = Object.keys(FINAL_COPY).includes(hook);
    assert.equal(insuranceCopyState(lead).state, assignedHook ? 'Copy assigned, awaiting approval' : 'Awaiting copy', hook);
    assert.match(insuranceSendBlock(lead), assignedHook ? /REVIEW READY, not SEND READY/ : /awaiting copy: no copy variant is assigned/, hook);
    assert.equal(lead.stage, 'Import');
    assert.equal(lead.senderInboxId || '', '');
    // The queue route, the write path, routing and the final gate all refuse.
    let wrote = false;
    const result = await queueSelectedLeads({ ids: [lead.id], senderInboxId: 'primary', emailTemplateId: INSURANCE_CAMPAIGN_1.emailTemplateId, campaignVersionId: INSURANCE_CAMPAIGN_1.id }, {
      loadState: async () => ({ leads: [lead], activities: [] }), validateSelection: () => ({ ok: true }), assignSenders: () => ({ assignments: new Map() }),
      applyChanges: async () => { wrote = true; return []; }, appendActivity: async () => { wrote = true; }, appendActivities: async () => { wrote = true; },
    });
    assert.deepEqual([result.status, result.code, wrote], [422, 'insurance_campaign_1_held', false], hook);
    assert.match(insuranceQueueRefusal(lead, { stage: 'Queued', senderInboxId: 'primary' }), /^insurance_campaign_1_queue_refused/, hook);
    assert.equal(routedLeadReady(queued(lead), ACTIVATED).code, 'insurance_campaign_1_held', hook);
    for (const purpose of ['cold', 'sequence', 'warm', 'human_reply']) {
      assert.equal(evaluateFreshSendSafety(queued(lead), queued(lead), new Set(), { purpose, env: ACTIVATED }).code, 'insurance_campaign_1_held', `${hook} ${purpose}`);
    }
  }
  // Even the owner's SEND_READY approval sends nothing: the campaign is paused in source and its share is 0.
  const approved = assigned(hookLead.renewal_list_tx(), { variant: 'renewal_list_tx', sendReady: true });
  assert.equal(insurance.insuranceC1Live(), false);
  assert.match(insuranceSendBlock(approved), /Insurance Campaign 1 is paused/);
  assert.equal(INSURANCE_CAMPAIGN_1.status, 'draft');
  assert.throws(() => activeVersionForLead(approved), /not active/);
  assert.deepEqual([insShare.insuranceShareFromEnv({}, 170).share, insShare.insuranceShareFromEnv({}, 170).allowance], [0, 0]);
  assert.doesNotMatch(read('outreach-agent.js'), /renderInsuranceEmail/, 'the agent still has no insurance send path');
});

// A lead that was assigned before values were checked at assignment (2026-12-02):
// the profile is sealed as assigned, whatever its values.
const sealedAssigned = (lead, variant, reviewStatus = 'REVIEW_READY') => ({ ...lead, campaign_notes: profile.serializeInsuranceProfile({
  ...profile.readInsuranceProfile(lead).profile, copy_status: 'ASSIGNED', copy_variant: variant, copy_version: 'v1',
  review_status: reviewStatus, assigned_at: NOW(), assigned_by: 'owner' }) });

test('I23. a lead whose values cannot fill the copy renders nothing and cannot be sent: no blank, no fallback, only the values a hook uses matter', () => {
  const failsWith = (lead, pattern, steps = [1, 2, 3]) => {
    for (const step of steps) assert.throws(() => renderInsuranceEmail(lead, step, OPTIONS), pattern, `Email ${step}`);
  };
  const blocked = (build, hook, reason) => {
    const lead = sealedAssigned(build(), hook);
    assert.equal(insurance.insuranceRenderProblem(lead), reason);
    assert.equal(insuranceCopyState(lead).state, 'Copy assigned, cannot render');
    assert.equal(insuranceCopyState(lead).renderProblem, reason);
    // The gate says so for a REVIEW_READY lead and for an approved one, live or not.
    assert.equal(insuranceSendBlock(lead), `Insurance Campaign 1 lead cannot be rendered: ${reason}`);
    setInsuranceC1LiveForTests(true);
    const approved = queued(sealedAssigned(build(), hook, 'SEND_READY'));
    assert.equal(insuranceSendBlock(approved), `Insurance Campaign 1 lead cannot be rendered: ${reason}`);
    assert.equal(evaluateFreshSendSafety(approved, approved, new Set(), { purpose: 'cold', env: ACTIVATED }).code, 'insurance_campaign_1_held');
    assert.match(insuranceQueueRefusal(sealedAssigned(build(), hook, 'SEND_READY'), { stage: 'Queued' }), /cannot be rendered/);
    setInsuranceC1LiveForTests(null);
    return lead;
  };
  // The Texas and Oregon copy names the city in every email.
  failsWith(blocked(() => hookLead.renewal_list_tx({ city: '' }), 'renewal_list_tx', 'city is blank'), /variable refused: city is blank/);
  failsWith(blocked(() => hookLead.renewal_list_or({ city: '' }), 'renewal_list_or', 'city is blank'), /variable refused: city is blank/);
  // An address fragment or a state in the city field is refused, never repaired.
  for (const city of ['S. Main St Keller', 'Ave. Suite A Hermiston', 'Mckinney Avenue Dallas', 'St.Katy', 'St Austin', 'Dr Trophy Club',
    'Corpus Corpus Christi', 'Avenue D Katy', 'Rd. San Antonio', 'Texas', '100 Main', 'TX']) {
    assert.equal(insurance.insuranceRenderProblem(sealedAssigned(hookLead.renewal_list_tx({ city }), 'renewal_list_tx')), 'city is not a city name', city);
  }
  for (const city of ['San Antonio', 'North Richland Hills', 'Fort Worth', 'Mt. Angel', 'St. Helens', 'Oregon City', 'West Linn', 'McKinney', 'Port Arthur', 'Corpus Christi']) {
    assert.equal(copy.variableProblem('city', city), null, city);
  }
  // A one-state hook is only for a lead in that state: a Texas-cohort lead listed in California is held.
  failsWith(blocked(() => hookLead.renewal_list_tx({ state: 'CA', city: 'Escondido' }), 'renewal_list_tx', 'lead is not in Texas'), /refused: lead is not in Texas/);
  failsWith(blocked(() => hookLead.renewal_list_tx({ state: 'Dublin', city: 'Dublin' }), 'renewal_list_tx', 'lead is not in Texas'), /refused: lead is not in Texas/);
  failsWith(blocked(() => hookLead.renewal_list_or({ state: 'WA', city: 'Vancouver' }), 'renewal_list_or', 'lead is not in Oregon'), /refused: lead is not in Oregon/);
  // The hiring copy names the state, never the city: no state, no email; no city, no problem.
  failsWith(blocked(() => hookLead.hiring_growth({ state: 'Dublin' }), 'hiring_growth', 'state is blank'), /variable refused: state is blank/);
  const noCity = ownerAssigned(hookLead.hiring_growth({ city: '' }));
  assert.equal(insurance.insuranceRenderProblem(noCity), null);
  for (const step of [1, 2, 3]) assert.equal(validateInsuranceEmail(renderInsuranceEmail(noCity, step, OPTIONS), step), null);
  const anyState = ownerAssigned(hookLead.hiring_growth({ state: 'CA', city: 'Fresno' }));
  assert.match(renderInsuranceEmail(anyState, 1, OPTIONS).body, /finds employers in California whose headcount/);
  // An agency name longer than 80 characters: the emails that name the agency are refused.
  const long80 = sealedAssigned(hookLead.hiring_growth({ agency: `Fixture ${'Insurance and Risk '.repeat(5)}Agency` }), 'hiring_growth');
  failsWith(long80, /variable refused: agency is longer than 80 characters/, [1, 3]);
  assert.equal(insurance.insuranceRenderProblem(long80), 'agency is longer than 80 characters');
  // Long names and punctuation the list really holds are merged as written.
  // (A partner, division or tagline tail is not printed: I27.)
  const long = ownerAssigned(hookLead.renewal_list_tx({ agency: 'Fixture, Harley, Harper & Associates Insurance and Risk Advisors, Ltd.', city: 'North Richland Hills' }));
  assert.match(renderInsuranceEmail(long, 3, OPTIONS).body, /If renewals aren't something Fixture, Harley, Harper & Associates Insurance and Risk Advisors, Ltd\. goes after/);
  assert.match(renderInsuranceEmail(long, 2, OPTIONS).body, /a short sample of North Richland Hills employers with workers' comp renewals coming up/);
  // A lead awaiting copy is checked against the copy its hook would get; an empty slot has nothing to check.
  assert.equal(insurance.insuranceRenderProblem(hookLead.renewal_list_tx({ city: '' })), 'city is blank');
  assert.equal(insurance.insuranceRenderProblem(hookLead.renewal_list_tx()), null);
  assert.equal(insurance.insuranceRenderProblem(hookLead.renewal_list_trucking({ city: '' })), null);
  assert.equal(insurance.insuranceRenderProblem({ id: 'x', email: 'a@b.com', campaign: 'Industrial Campaign 3' }), null);
});

test('I24. merge rules: a value is tidied the way a person would type it, and the copy text is never touched', () => {
  const value = (name, raw) => copy.mergeValue(name, raw).value;
  // First name: a trailing initial is dropped; one-case names get a capital; initials and double names stay.
  assert.deepEqual(['William C.', 'Leah R', 'Linda M.', 'RONNY', 'john', 'wayne', 'MCKENZIE', 'T.J.', 'JC', "D'Yan", 'Juan Camilo', 'Mary-Ann', '  Pat  ']
    .map(raw => value('first_name', raw)), ['William', 'Leah', 'Linda', 'Ronny', 'John', 'Wayne', 'McKenzie', 'T.J.', 'JC', "D'Yan", 'Juan Camilo', 'Mary-Ann', 'Pat']);
  // Agency: capitals become proper case; initials and legal forms keep theirs; mixed-case names are left alone.
  const agencies = {
    'A BEST INSURANCE': 'A Best Insurance', 'ABT INSURANCE SERVICES': 'ABT Insurance Services', 'AMC AGENTS LLC': 'AMC Agents LLC',
    'FIXTURE SURETY AGENCY INC': 'Fixture Surety Agency Inc', 'FIXTURE & HENRY, INC.': 'Fixture & Henry, Inc.',
    'GTX INSURANCE PARTNERS LLC': 'GTX Insurance Partners LLC', 'JAMES FIXTURE & ASSOCIATES, L.L.P.': 'James Fixture & Associates, L.L.P.',
    'JOE W. MCFIXTURE INSURANCE AGENCY, INC.': 'Joe W. McFixture Insurance Agency, Inc.', 'TECH INSURANCE AGENCY(TIA)': 'Tech Insurance Agency(TIA)',
    'ALL FIXTURE INSURANCE OF TEXAS': 'All Fixture Insurance of Texas', 'THE FIXTURE GROUP LLC': 'The Fixture Group LLC',
    'RED RIVER INSURANCE AND BONDS': 'Red River Insurance and Bonds', "O'FIXTURE INSURANCE": "O'Fixture Insurance", "JOE'S FIXTURE AGENCY": "Joe's Fixture Agency",
    'DFW FIXTURE AGENCY': 'DFW Fixture Agency', 'TWFG-FIXTURE FAMILY INSURANCE': 'TWFG-Fixture Family Insurance',
    // Not all capitals: only the spacing and the legal form are tidied.
    'Fixture,  Llc': 'Fixture, LLC', 'Fixture Insurance Agency, Pllc': 'Fixture Insurance Agency, PLLC', 'Fixture Partners Llp': 'Fixture Partners LLP',
    'Fixture  Family   Insurance': 'Fixture Family Insurance', 'TWFG-Fixture Family Insurance': 'TWFG-Fixture Family Insurance',
    'BIG / Fixture Insurance Group': 'BIG / Fixture Insurance Group',
    'Sgrc Fixture Service Inc': 'Sgrc Fixture Service Inc', 'Fixture Insurance, Inc.': 'Fixture Insurance, Inc.',
  };
  for (const [raw, expected] of Object.entries(agencies)) assert.equal(value('agency', raw), expected, raw);
  // State: the code is printed as the state's name; anything else is refused.
  assert.deepEqual(['OK', 'IN', 'LA', 'AZ', 'TX', 'OR'].map(raw => value('state', raw)), ['Oklahoma', 'Indiana', 'Louisiana', 'Arizona', 'Texas', 'Oregon']);
  assert.equal(Object.keys(copy.STATE_NAMES).length, 51);
  assert.deepEqual(['', 'ok', 'ZZ', 'Texas'].map(raw => copy.variableProblem('state', raw)),
    ['state is blank', 'state is not a two-letter code', 'state is not a US state', 'state is longer than 2 characters']);
  // Nothing is invented: unsafe, placeholder and oversized values are still refused.
  assert.equal(copy.variableProblem('agency', 'Fixture <b>Agency</b>'), 'agency contains an unsafe character');
  assert.equal(copy.variableProblem('agency', 'Fixture — Agency'), 'agency contains an unsafe character');
  assert.equal(copy.variableProblem('first_name', 'Unknown'), 'first_name is a placeholder');
  assert.equal(copy.variableProblem('first_name', 'A'), 'first_name is not a plain first name');
  assert.equal(copy.variableProblem('city', undefined), 'city is missing');

  // In the email. A name that ends in a period, before the sentence's own period: one period.
  const inc = ownerAssigned(hookLead.renewal_list_tx({ agency: 'FIXTURE WORTH INSURANCE AGENCY, INC.', first_name: 'William C.', city: 'Fort Worth' }));
  const e1 = renderInsuranceEmail(inc, 1, OPTIONS).body;
  assert.match(e1, /^William, I just built a system/);
  assert.match(e1, /your role at Fixture Worth Insurance Agency, Inc\. You'd know better than most whether this would actually help an agency in Fort Worth\./);
  assert.doesNotMatch(e1, /\.\./);
  // Mid-sentence the name keeps its period.
  assert.match(renderInsuranceEmail(inc, 3, OPTIONS).body, /If renewals aren't something Fixture Worth Insurance Agency, Inc\. goes after, even a quick/);
  const hiring = ownerAssigned(hookLead.hiring_growth({ state: 'LA', city: 'Baton Rouge', first_name: 'wayne', agency: 'Fixture,  Llc' }));
  assert.match(renderInsuranceEmail(hiring, 1, OPTIONS).body, /^Wayne, I just built a system that finds employers in Louisiana whose headcount/);
  assert.match(renderInsuranceEmail(hiring, 1, OPTIONS).body, /your role at Fixture, LLC\. Curious whether/);
  assert.match(renderInsuranceEmail(hiring, 2, OPTIONS).body, /a few employers in Louisiana that are hiring/);
  assert.match(renderInsuranceEmail(hiring, 3, OPTIONS).body, /happy to send over a few in Louisiana so you can see what I mean\./);
  for (const lead of [inc, hiring]) {
    for (const step of [1, 2, 3]) assert.equal(validateInsuranceEmail(renderInsuranceEmail(lead, step, OPTIONS), step), null);
  }
  // The copy text itself is exactly the owner's (I20); the stored values are not rewritten either.
  assert.equal(profile.readInsuranceProfile(inc).vars.agency, 'FIXTURE WORTH INSURANCE AGENCY, INC.');
  assert.equal(profile.readInsuranceProfile(inc).vars.first_name, 'William C.');
  assert.equal(profile.readInsuranceProfile(hiring).vars.state, 'LA');
});

test('I27. an agency name prints without its partner, division or tagline tail; the legal form stays; the stored name is never changed', () => {
  const printed = raw => copy.mergeValue('agency', raw).value;
  const tails = {
    // A partner or division phrase.
    'Fixture Benefits Group, PLLC Insurance Services an Integra Partner': 'Fixture Benefits Group, PLLC Insurance Services',
    'Fixture Insurance, An Alera Group Company': 'Fixture Insurance',
    'Fixture Insurance, a division of Fixture Holdings Inc.': 'Fixture Insurance',
    'Fixture Choice Insurance Agency Div of Fixture World Wide, Inc.': 'Fixture Choice Insurance Agency',
    'Fixture Agency LLC, a wholly owned subsidiary of Fixture Corp': 'Fixture Agency LLC',
    'Fixture Insurance A Proud Member of the Fixture Group': 'Fixture Insurance',
    'Fixture Insurance Agency powered by Fixture Network': 'Fixture Insurance Agency',
    // A separator and a tagline, a person or a place.
    'Fixture Group - Insurance & Financial Services': 'Fixture Group',
    'McFixture & Co - Insurance Services': 'McFixture & Co',
    'Fixture Insurance Advisors - Betty Fixture, Agent': 'Fixture Insurance Advisors',
    'Fixture Insurance Group LLC - Houston, TX': 'Fixture Insurance Group LLC',
    'Fixture Insurance- Brownwood, TX': 'Fixture Insurance',
    'Tans Fixture-  Independent Insurance Agency': 'Tans Fixture',
    'Fixture Insurance Inc. -Summerville': 'Fixture Insurance Inc.',
    'Fixture & Company Insurance - Since 1921': 'Fixture & Company Insurance',
    'Fixture insurance - "The Intelligent Choice"': 'Fixture insurance',
    "Top O' Fixture Insurance Solutions - TOFIA247": "Top O' Fixture Insurance Solutions",
    'Fixture Agency / Business Insurance & Employee Benefits': 'Fixture Agency',
    'Jordan - Fixture & Associates - Since 1950': 'Jordan - Fixture & Associates',
    // A trade mark sign ends the name.
    'Fixture One™ Insurance & Financial': 'Fixture One',
    'Fixture & Associates RISK MANAGEMENT™': 'Fixture & Associates RISK MANAGEMENT',
    'The Fixture’s Office®': 'The Fixture’s Office',
    'Fixture Trust Insurance Agency LLC®': 'Fixture Trust Insurance Agency LLC',
    // Words after a legal form and a comma.
    'Fixture Risk Solutions, Inc., independent insurance agency and recruitment solutions firm': 'Fixture Risk Solutions, Inc.',
    'Fixture Services LLC, DBA Fixture Insurance & Services': 'Fixture Services LLC',
    // Capitals are tidied after the tail is gone.
    'FIXTURE INSURANCE AGENCY - SINCE 1921': 'Fixture Insurance Agency',
    'FIXTURE AGENCY LLC®': 'Fixture Agency LLC',
  };
  for (const [raw, expected] of Object.entries(tails)) assert.equal(printed(raw), expected, raw);
  assert.deepEqual(Object.keys(tails).map(copy.withoutNameTail).filter((name, i) => name === Object.keys(tails)[i]), [], 'every one of these has a tail');

  // Not a tail: the name prints as it is stored.
  const whole = [
    'TWFG-Fixture Family Insurance', 'Harding-Fixture-Drawert-Tinch Insurance Agency, Inc.', 'Insurance Agency of Mid-Fixture, Inc',
    'Jordan - Fixture & Associates, Inc',           // one word before the hyphen: a double-barrelled name
    'Fixture Insurance - Fixture Agency, LLC',      // the legal form closes the name it belongs to
    'BIG / Fixture Insurance Group', 'J. Fixture Insurance Group/Fixture Commercial Insurance Group', 'Pathfinder/LL&D Fixture Group',
    'A For The Fixture Insurance Agency, Inc.', 'John A Fixture Company', 'Fixture and Sons A Family Company',
    'Fixture & Stults Co., Inc.', 'Fixture Murphy & Company, LLP', 'Fixture, Bastian and Cartwright, LP', 'Fixture, Gordon & Sands, Inc.',
    'Fixture Insurance, Inc., LLC', 'Insure Fixture Group (IFG)', 'Fixture Insurance Agency Belton, TX',
    'Division of Fixture Insurance', 'Fixture Insurance Service of Texas', 'Kinghorn Fixture Agency of Beaufort, LLC.',
  ];
  for (const name of whole) {
    assert.equal(copy.withoutNameTail(name), name, name);
    assert.equal(printed(name), name, name);
  }

  // The 80 characters are counted on what the email prints.
  const longTail = 'Fixture Risk Solutions, Inc., independent insurance agency and recruitment solutions firm';
  assert.ok(longTail.length > 80);
  assert.equal(copy.variableProblem('agency', longTail), null);
  assert.equal(copy.variableProblem('agency', `${'Fixture Insurance and Risk '.repeat(4)}- Since 1921`), 'agency is longer than 80 characters');
  // A stored value that is unsafe or a placeholder is still refused whole: a tail does not launder it.
  assert.equal(copy.variableProblem('agency', 'Fixture Agency — Since 1921'), 'agency contains an unsafe character');
  assert.equal(copy.variableProblem('agency', 'Fixture Agency | Since 1921'), 'agency contains an unsafe character');
  assert.equal(copy.variableProblem('agency', 'Fixture Agency - <b>Since 1921</b>'), 'agency contains an unsafe character');
  assert.equal(copy.variableProblem('agency', 'Fixture Agency - test'), 'agency is a placeholder');
  // Only the agency name has tails.
  assert.equal(copy.mergeValue('city', 'Winston - Salem').value, 'Winston - Salem');

  // In the email: the name without its tail, one period, and the stored value untouched.
  const tailed = ownerAssigned(hookLead.renewal_list_tx({ agency: 'Fixture Worth Insurance, Inc., an independent agency in Fort Worth', city: 'Fort Worth' }));
  const first = renderInsuranceEmail(tailed, 1, OPTIONS);
  assert.match(first.body, /your role at Fixture Worth Insurance, Inc\. You'd know better than most/);
  assert.doesNotMatch(first.body, /independent agency|\.\./);
  assert.match(renderInsuranceEmail(tailed, 3, OPTIONS).body, /something Fixture Worth Insurance, Inc\. goes after/);
  const partner = ownerAssigned(hookLead.hiring_growth({ agency: 'Fixture Benefits Group, PLLC Insurance Services an Integra Partner' }));
  assert.match(renderInsuranceEmail(partner, 1, OPTIONS).body, /your role at Fixture Benefits Group, PLLC Insurance Services\. Curious whether/);
  for (const lead of [tailed, partner]) {
    for (const step of [1, 2, 3]) {
      const email = renderInsuranceEmail(lead, step, OPTIONS);
      assert.equal(validateInsuranceEmail(email, step), null);
      assert.doesNotMatch(email.body, /Integra|independent agency/);
    }
    assert.equal(insurance.insuranceRenderProblem(lead), null);
  }
  assert.equal(profile.readInsuranceProfile(tailed).vars.agency, 'Fixture Worth Insurance, Inc., an independent agency in Fort Worth');
  assert.equal(profile.readInsuranceProfile(partner).vars.agency, 'Fixture Benefits Group, PLLC Insurance Services an Integra Partner');
});

test('I25. assignment: a variant goes only to a lead it can render; the rest stay awaiting copy, and no later rule or approval sweeps them in', () => {
  const good = hookLead.renewal_list_tx();
  const noCity = hookLead.renewal_list_tx({ email: 'a@fixturenocity.com', domain: 'fixturenocity.com', agency: 'Fixture No City', city: '' });
  const badCity = hookLead.renewal_list_tx({ email: 'b@fixturebadcity.com', domain: 'fixturebadcity.com', agency: 'Fixture Bad City', city: 'S. Main St Keller' });
  const outOfState = hookLead.renewal_list_tx({ email: 'c@fixtureelsewhere.com', domain: 'fixtureelsewhere.com', agency: 'Fixture Elsewhere', city: 'Miami', state: 'FL' });
  const hiring = hookLead.hiring_growth({ city: '' });
  const leads = [good, noCity, badCity, outOfState, hiring];
  const plan = assign.planInsuranceAssignment(OWNER_ASSIGNMENT, { leads }, { now: NOW });
  assert.deepEqual(plan.changes.map(c => c.email), [good.email, hiring.email]);
  assert.deepEqual(plan.refusals.map(r => [r.email, r.code, r.reason]), [
    [noCity.email, 'cannot_render', 'city is blank'], [badCity.email, 'cannot_render', 'city is not a city name'],
    [outOfState.email, 'cannot_render', 'lead is not in Texas'],
  ]);
  assert.deepEqual(plan.cannotRenderByReason, { 'city is blank': 1, 'city is not a city name': 1, 'lead is not in Texas': 1 });
  // Named one by one, they are refused the same way.
  assert.deepEqual(assign.planInsuranceAssignment({ ...OWNER_ASSIGNMENT, rules: undefined, records: [{ lead_id: noCity.id, copy_variant: 'renewal_list_tx' }] },
    { leads }, { now: NOW }).refusalsByCode, { cannot_render: 1 });
  // A lead whose hook suits it better can be re-hooked and then assigned: final_hook stays editable.
  const rehooked = assign.planInsuranceAssignment({ ...OWNER_ASSIGNMENT, rules: undefined,
    records: [{ lead_id: outOfState.id, final_hook: 'hiring_growth', copy_variant: 'hiring_growth' }] }, { leads }, { now: NOW });
  assert.deepEqual(rehooked.changes.map(c => [c.to.finalHook, c.to.variant, c.to.reviewStatus]), [['hiring_growth', 'hiring_growth', 'REVIEW_READY']]);

  // Leads assigned before the check existed: `unassign_unrenderable` returns them to awaiting copy, and only them.
  const before = [ownerAssigned(good), sealedAssigned(noCity, 'renewal_list_tx'), sealedAssigned(badCity, 'renewal_list_tx'),
    sealedAssigned(outOfState, 'renewal_list_tx'), ownerAssigned(hiring), hookLead.renewal_list_trucking()];
  const request = rules => ({ schema: assign.INS_ASSIGN_SCHEMA, assigned_by: 'owner', owner_approved_send_ready: false, rules });
  const cleanup = assign.planInsuranceAssignment(request({ unassign_unrenderable: true }), { leads: before }, { now: NOW });
  assert.deepEqual(cleanup.changes.map(c => [c.email, c.from.variant, c.to.variant, c.to.reviewStatus, c.unassignedBecause]), [
    [noCity.email, 'renewal_list_tx', '', 'AWAITING_COPY', 'city is blank'], [badCity.email, 'renewal_list_tx', '', 'AWAITING_COPY', 'city is not a city name'],
    [outOfState.email, 'renewal_list_tx', '', 'AWAITING_COPY', 'lead is not in Texas'],
  ]);
  assert.deepEqual(cleanup.unassignedByReason, { 'renewal_list_tx: city is blank': 1, 'renewal_list_tx: city is not a city name': 1, 'renewal_list_tx: lead is not in Texas': 1 });
  assert.equal(cleanup.unchanged, 3);
  assert.deepEqual(cleanup.refusals, []);
  for (const change of cleanup.changes) {
    assert.deepEqual(Object.keys(change.patch), ['campaign_notes']);
    const after = profile.readInsuranceProfile({ campaign_notes: change.patch.campaign_notes }).profile;
    assert.deepEqual([after.copy_status, after.copy_variant, after.copy_version, after.assigned_by, after.final_hook], ['AWAITING_COPY', '', '', '', 'renewal_list_tx']);
    assert.equal(insuranceCampaignNotesRefusal(before.find(l => l.id === change.leadId), change.patch.campaign_notes), null, 'the write guard allows the re-seal');
  }
  // The rule can be scoped, and it never assigns anything.
  assert.equal(assign.planInsuranceAssignment(request({ unassign_unrenderable: true, only_final_hooks: ['hiring_growth'] }), { leads: before }, { now: NOW }).changes.length, 0);
  const awaiting = [good, noCity].map(lead => ({ ...lead }));
  assert.equal(assign.planInsuranceAssignment(request({ unassign_unrenderable: true }), { leads: awaiting }, { now: NOW }).changes.length, 0);
  assert.throws(() => assign.validateAssignPayload(request({ unassign_unrenderable: 'yes' })), /must be true or false/);

  // After the cleanup, the owner's rule and the owner's approval both leave them out.
  const after = before.map(lead => ({ ...lead, ...(cleanup.changes.find(c => c.leadId === lead.id)?.patch || {}) }));
  const approve = assign.planInsuranceAssignment({ ...OWNER_ASSIGNMENT, owner_approved_send_ready: true }, { leads: after }, { now: NOW });
  assert.deepEqual(approve.changes.map(c => [c.email, c.to.reviewStatus]), [[good.email, 'SEND_READY'], [hiring.email, 'SEND_READY']]);
  assert.deepEqual(approve.refusalsByCode, { cannot_render: 3 });
  // Without the cleanup, an approval still cannot reach an assigned lead that cannot render.
  const approveDirty = assign.planInsuranceAssignment({ ...OWNER_ASSIGNMENT, owner_approved_send_ready: true }, { leads: before }, { now: NOW });
  assert.deepEqual(approveDirty.changes.map(c => c.email), [good.email, hiring.email]);
  assert.deepEqual(approveDirty.refusalsByCode, { cannot_render: 3 });
  const hookOnly = assign.planInsuranceAssignment({ schema: assign.INS_ASSIGN_SCHEMA, assigned_by: 'owner', owner_approved_send_ready: true,
    rules: { final_hook_by_cohort: { A_TX: 'renewal_list_tx' } } }, { leads: before }, { now: NOW });
  assert.ok(hookOnly.changes.every(c => ![noCity.email, badCity.email, outOfState.email].includes(c.email)));
  assert.equal(hookOnly.refusalsByCode.cannot_render, 3);
});

test('I26. the status route counts the leads that cannot render, by hook and reason', () => {
  const server = read('server.js');
  assert.match(server, /cannotRender: \(\(\) => \{\s+const blocked = leads\.map\(lead => \[states\.get\(lead\)\?\.finalHook \|\| '\(blank\)', insuranceRenderProblem\(lead\)\]\)\.filter\(\(\[, problem\]\) => problem\);/);
  assert.match(server, /assigned: leads\.filter\(lead => states\.get\(lead\)\?\.state === 'Copy assigned, cannot render'\)\.length,/);
});
