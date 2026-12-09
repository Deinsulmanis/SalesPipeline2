'use strict';

// Insurance Campaign 1 sequence (owner brief 2026-12-08): the owner's 3-email
// sequence as variant sequence_1, with per-lead values sealed on the profile.
// Pins: the exact wording, the opener rules and fallbacks, the variable
// validator, the profile's all-or-none copy values (imported seals stay
// valid), the assignment path (REVIEW_READY only, suppression refused, a
// per-hook lead moves to the sequence with its final_hook kept), the notes
// guard, and that an assigned lead is still never queued or sent.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const seq = require('../integrations/insurance-campaign-1-sequence');
const profile = require('../integrations/insurance-campaign-1-profile');
const insImport = require('../integrations/insurance-campaign-1-import');
const assign = require('../integrations/insurance-campaign-1-assign');
const seqAssign = require('../integrations/insurance-campaign-1-sequence-assign');
const insurance = require('../integrations/insurance-campaign');
const { STAFFING_RENDER_OPTIONS: OPTIONS } = require('../test-support/staffing-mail');

const NOW = () => '2026-12-08T20:00:00.000Z';
const root = path.join(__dirname, '..');

// One row of the approved list, invented values (as in insurance-campaign-1.test.js).
const row = (extra = {}) => ({
  email: 'pat@fixtureriskadvisors.com', first_name: 'Pat', last_name: 'Nguyen', title: 'President', tier: '1',
  agency: 'Fixture Risk Advisors', domain: 'fixtureriskadvisors.com', city: 'Waco', state: 'TX', office_count: '1',
  specialties: 'workers comp; construction', wc_focus: 'yes', icp_reason: 'independent Texas agency with core commercial lines',
  evidence_url: 'https://fixtureriskadvisors.com/business', email_status: 'verified', cohort: 'A_TX', source: 'tx_run_apollo_reveal',
  writes_trucking: '', writes_contractors: '', writes_manufacturing: '', hook_segment: '', final_hook: 'renewal_list_tx', ...extra,
});
let ids = 0;
const newId = () => `seqlead${++ids}`;
function insLead(rowExtra = {}, extra = {}) {
  const result = insImport.evaluateInsuranceImport({ schema: insImport.INS_IMPORT_SCHEMA, sourcing_run_id: 'insurance-ab-2026-11-29',
    records: [{ row: row(rowExtra) }] }, {}, { now: NOW, newId });
  assert.equal(result.accepted.length, 1, JSON.stringify(result.refusals));
  return { ...result.accepted[0].lead, ...extra };
}
const VARS = (extra = {}) => ({ first_name: 'Pat', state: 'texas', role: '', opener_rule: '7', ad_platform: '', mechanism: 'tx', tier: 'T2', ...extra });
const record = (lead, vars = VARS()) => ({
  email: lead.email, lead_id: lead.id, copy_first_name: vars.first_name, copy_state: vars.state, copy_role: vars.role,
  copy_opener_rule: vars.opener_rule, copy_ad_platform: vars.ad_platform, copy_mechanism: vars.mechanism, copy_tier: vars.tier,
});
const body = (records, extra = {}) => ({ schema: seqAssign.INS_SEQUENCE_ASSIGN_SCHEMA, assigned_by: 'owner', records, ...extra });
function assigned(lead, vars = VARS()) {
  const plan = seqAssign.planInsuranceSequenceAssignment(body([record(lead, vars)]), { leads: [lead] }, { now: NOW });
  assert.equal(plan.changes.length, 1, JSON.stringify(plan.refusals));
  return { ...lead, campaign_notes: plan.changes[0].patch.campaign_notes };
}
const render = (vars, step) => seq.renderInsuranceSequence({ copyVersion: 'v1', step, vars }).core;

test('S1 the copy is the owner\'s exact wording (v1)', () => {
  const v1 = seq.SEQUENCE_COPY.versions.v1;
  assert.equal(seq.SEQUENCE_VARIANT, 'sequence_1');
  assert.equal(seq.currentSequenceVersion(), 'v1');
  assert.equal(v1.subject, "workers' comp renewals in {{state}}");
  assert.equal(v1.emails[1], `hey {{first_name}},

{{opener}}

we book insurance agents meetings with employers with 50+ staff whose workers' comp renews in the next 90 days.

that's 20 of them over the next 90 days. if we don't hit 20, you're refunded for every one we miss.

we're live within 2 weeks. we set it all up and handle every reply, you just show up and quote.

open to a quick chat?

Deins`);
  assert.equal(v1.emails[2], `hey {{first_name}}, following up on this.

{{mechanism}}

all the risk is on us. we only count meetings with employers whose policy is coming up and who actually show up. if we come up short of 20, you're refunded the difference.

open to it?

p.s. not sure how many employers we'd reach in {{state}}? reply with "more info" and i'll show you the number.

Deins`);
  assert.equal(v1.emails[3], `hey {{first_name}}, closing the loop.

is growing your commercial book in 2027 a priority? a "yes" or "no" is all i need.

Deins`);
  assert.deepEqual({ ...v1.openers }, {
    1: "saw the {{role}} posting. they're gonna need meetings to run.",
    '2:google': 'saw you guys are running google ads.',
    '2:facebook': 'saw you guys are running facebook ads.',
    3: "saw you guys write workers' comp for contractors.",
    4: 'saw you write for trucking companies.',
    5: 'saw you write for manufacturers.',
    6: "saw workers' comp is a big part of your book.",
    7: 'came across you guys looking at commercial agencies in {{state}}.',
  });
  assert.deepEqual({ ...v1.mechanisms }, {
    tx: "we use state filings to find employers whose workers' comp renews in the next few months, and reach them before their current agent does.",
    other: 'we find employers in your state that fit what you write, and reach the owners before their renewal comes up.',
  });
});

test('S2 each opener rule renders its line; "none" drops the line and its blank line', () => {
  const opener = vars => render(vars, 1).split('\n\n')[1];
  assert.equal(opener(VARS({ opener_rule: '1', role: 'commercial lines producer' })), "saw the commercial lines producer posting. they're gonna need meetings to run.");
  assert.equal(opener(VARS({ opener_rule: '2', ad_platform: 'google' })), 'saw you guys are running google ads.');
  assert.equal(opener(VARS({ opener_rule: '2', ad_platform: 'facebook' })), 'saw you guys are running facebook ads.');
  assert.equal(opener(VARS({ opener_rule: '3' })), "saw you guys write workers' comp for contractors.");
  assert.equal(opener(VARS({ opener_rule: '4' })), 'saw you write for trucking companies.');
  assert.equal(opener(VARS({ opener_rule: '5' })), 'saw you write for manufacturers.');
  assert.equal(opener(VARS({ opener_rule: '6' })), "saw workers' comp is a big part of your book.");
  assert.equal(opener(VARS({ opener_rule: '7' })), 'came across you guys looking at commercial agencies in texas.');
  const none = render(VARS({ opener_rule: 'none' }), 1);
  assert.ok(none.startsWith('hey Pat,\n\nwe book insurance agents meetings'));
  for (const rule of seq.OPENER_RULES) {
    const vars = VARS({ opener_rule: rule, role: rule === '1' ? 'insurance producer' : '', ad_platform: rule === '2' ? 'google' : '' });
    for (const step of seq.STEPS) {
      const core = render(vars, step);
      assert.doesNotMatch(core, /{{|}}/);
      assert.doesNotMatch(core, /\n\s*\n\s*\n/);
    }
  }
});

test('S3 fallbacks: "hey there" for no first name, "your state" in the subject and the P.S.; mechanism by state', () => {
  const vars = VARS({ first_name: '', state: 'your state', opener_rule: '6', mechanism: 'other' });
  const one = seq.renderInsuranceSequence({ copyVersion: 'v1', step: 1, vars });
  assert.equal(one.subject, "workers' comp renewals in your state");
  assert.ok(one.core.startsWith('hey there,\n\n'));
  const two = render(vars, 2);
  assert.ok(two.startsWith('hey there, following up on this.\n\nwe find employers in your state that fit what you write'));
  assert.match(two, /not sure how many employers we'd reach in your state\? reply with "more info"/);
  assert.ok(render(vars, 3).startsWith('hey there, closing the loop.'));
  assert.match(render(VARS(), 2), /\n\nwe use state filings to find employers whose workers' comp renews/);
  // Email 3 is identical for every lead except the greeting.
  const tail = core => core.slice(core.indexOf(','));
  assert.equal(tail(render(VARS({ first_name: 'Mary Ann' }), 3)), tail(render(vars, 3)));
});

test('S4 every subject fits 45 characters; the variable validator refuses what cannot render', () => {
  for (const state of [...Object.values(seq.STATE_NAMES), seq.STATE_FALLBACK]) {
    assert.ok(`workers' comp renewals in ${state}`.length <= seq.SUBJECT_MAX, state);
  }
  const problem = extra => seq.sequenceVarsProblem(VARS(extra));
  assert.equal(problem({}), null);
  assert.match(problem({ opener_rule: '7', state: 'your state', mechanism: 'other' }), /rule 7 needs a real state/);
  assert.match(problem({ opener_rule: '3', role: 'producer' }), /role is only for opener rule 1/);
  assert.match(problem({ opener_rule: '1', role: 'claims adjuster' }), /producer, sales or account/);
  assert.match(problem({ opener_rule: '1', role: 'Commercial Lines Producer' }), /producer, sales or account/);
  assert.match(problem({ opener_rule: '2' }), /ad platform/);
  assert.match(problem({ opener_rule: '4', ad_platform: 'google' }), /only for opener rule 2/);
  assert.match(problem({ mechanism: 'other' }), /exactly for Texas/);
  assert.match(problem({ state: 'oregon' }), /exactly for Texas/);
  assert.match(problem({ tier: 'T4' }), /unknown tier/);
  assert.match(problem({ state: 'district of columbia', mechanism: 'other' }), /US state name/);
  assert.match(problem({ first_name: 'RONALD' }), /all capitals/);
  assert.match(problem({ first_name: 'J.' }), /clean first name/);
  assert.match(problem({ first_name: 'pat' }), /clean first name/);
  assert.throws(() => seq.renderInsuranceSequence({ copyVersion: 'v1', step: 1, vars: VARS({ opener_rule: '9' }) }), /unknown opener rule/);
  assert.throws(() => seq.renderInsuranceSequence({ copyVersion: 'v2', step: 1, vars: VARS() }), /does not exist/);
});

test('S5 first names are cleaned to title case; initials and capitals fall back', () => {
  const cases = { 'Pat Q.': 'Pat', john: 'John', MORGAN: 'Morgan', 'T.J.': 'T.J.', TJ: 'TJ', 'Mary Ann': 'Mary Ann',
    'mary  ann': 'Mary Ann', McKenzie: 'McKenzie', "O'Neil": "O'Neil", 'Mary-Kate': 'Mary-Kate', 'J.': '', J: '', '': '',
    'J. R.': '', 'Pat 2': '', 'Ann Marie Lee': '', 'Robert (Bob)': 'Robert', '\u{1F91F}\u{1F3FB}Daniel': 'Daniel', 'Maria K': 'Maria' };
  for (const [raw, want] of Object.entries(cases)) assert.equal(seq.cleanFirstName(raw), want, raw);
  assert.equal(seq.stateNameFor('tx'), 'texas');
  assert.equal(seq.stateNameFor('Dublin'), '');
});

test('S6 the profile carries the copy values all or none; imported seals stay valid', () => {
  const lead = insLead();
  const before = profile.readInsuranceProfile(lead);
  assert.ok(before.ok);
  assert.equal(before.sequenceVars, null);
  assert.equal(before.isSequence, false);
  const after = profile.readInsuranceProfile(assigned(lead));
  assert.ok(after.ok, after.detail);
  assert.equal(after.isSequence, true);
  assert.deepEqual(after.sequenceVars, VARS());
  assert.ok(profile.sameImportedFields(before.profile, after.profile));
  const parsed = JSON.parse(assigned(lead).campaign_notes);
  // A tampered copy value breaks the seal.
  assert.equal(profile.readInsuranceProfile({ campaign_notes: JSON.stringify({ ...parsed, copy_state: 'oregon' }) }).reason,
    profile.INS_PROFILE_INTEGRITY_FAILED);
  // Partial copy values, or copy values on a per-hook variant, are refused.
  const { profile_digest: _digest, ...base } = parsed;
  const { copy_tier: _tier, ...partial } = base;
  assert.throws(() => profile.serializeInsuranceProfile(partial), /all present or all absent/);
  assert.throws(() => profile.serializeInsuranceProfile({ ...base, copy_variant: 'renewal_list_tx' }), /per-hook variant carries no copy variables/);
  assert.throws(() => profile.serializeInsuranceProfile({ ...base, copy_tier: 'T9' }), /unknown tier/);
});

test('S7 the assignment sets REVIEW_READY only, refuses suppression and SEND_READY, and moves a per-hook lead', () => {
  const lead = insLead();
  assert.throws(() => seqAssign.validateSequenceAssignPayload(body([record(lead)], { owner_approved_send_ready: true })), /never marks a lead SEND_READY/);
  const plan = seqAssign.planInsuranceSequenceAssignment(body([record(lead)]), { leads: [lead] }, { now: NOW });
  assert.equal(plan.changes.length, 1);
  assert.deepEqual(plan.changes[0].to, { variant: 'sequence_1', copyVersion: 'v1', reviewStatus: 'REVIEW_READY', openerRule: '7', mechanism: 'tx', tier: 'T2', state: 'texas' });
  assert.deepEqual(Object.keys(plan.changes[0].patch), ['campaign_notes']);
  // Suppressed address: refused, nothing changes.
  const sup = seqAssign.planInsuranceSequenceAssignment(body([record(lead)]), { leads: [lead], suppressedEmails: new Set([lead.email]) }, { now: NOW });
  assert.deepEqual(sup.refusals.map(r => r.code), ['suppressed']);
  // A per-hook (v1) lead gets the sequence; its final_hook is kept.
  const hookPlan = assign.planInsuranceAssignment({ schema: assign.INS_ASSIGN_SCHEMA, assigned_by: 'owner', records: [{ email: lead.email, copy_variant: 'renewal_list_tx' }] },
    { leads: [lead] }, { now: NOW });
  assert.equal(hookPlan.changes.length, 1, JSON.stringify(hookPlan.refusals));
  const hookLead = { ...lead, campaign_notes: hookPlan.changes[0].patch.campaign_notes };
  const moved = seqAssign.planInsuranceSequenceAssignment(body([record(hookLead)]), { leads: [hookLead] }, { now: NOW });
  assert.equal(moved.changes.length, 1, JSON.stringify(moved.refusals));
  assert.equal(moved.changes[0].from.variant, 'renewal_list_tx');
  const movedRead = profile.readInsuranceProfile({ ...hookLead, campaign_notes: moved.changes[0].patch.campaign_notes });
  assert.equal(movedRead.profile.final_hook, 'renewal_list_tx');
  assert.equal(movedRead.variant, 'sequence_1');
  // The identical request again changes nothing; unassign returns to awaiting copy.
  const done = assigned(lead);
  assert.equal(seqAssign.planInsuranceSequenceAssignment(body([record(done)]), { leads: [done] }, { now: NOW }).unchanged, 1);
  const back = seqAssign.planInsuranceSequenceAssignment(body([{ email: done.email, unassign: true }]), { leads: [done] }, { now: NOW });
  assert.equal(profile.readInsuranceProfile({ ...done, campaign_notes: back.changes[0].patch.campaign_notes }).awaitingCopy, true);
});

test('S8 identity, contact and stage refusals', () => {
  const lead = insLead();
  const plan = (records, leads = [lead]) => seqAssign.planInsuranceSequenceAssignment(body(records), { leads }, { now: NOW });
  assert.deepEqual(plan([{ ...record(lead), lead_id: 'other' }]).refusals.map(r => r.code), ['identity_mismatch']);
  assert.deepEqual(plan([{ ...record(lead), email: 'nobody@fixture.com' }]).refusals.map(r => r.code), ['lead_not_found']);
  assert.deepEqual(plan([record(lead), record(lead)]).refusals.map(r => r.code), ['duplicate_in_request']);
  assert.deepEqual(plan([record(lead, VARS({ opener_rule: '1', role: '' }))]).refusals.map(r => r.code), ['cannot_render']);
  assert.deepEqual(plan([record(lead)], [{ ...lead, emailStep: '1', lastEmailedAt: '2026-12-01T15:00:00Z' }]).refusals.map(r => r.code), ['lead_not_editable']);
  assert.deepEqual(plan([record(lead)], [{ ...lead, stage: 'Queued' }]).refusals.map(r => r.code), ['lead_not_editable']);
});

test('S9 the notes guard allows the sequence re-seal only as REVIEW_READY with the imported fields unchanged', () => {
  const lead = insLead();
  const done = assigned(lead);
  assert.equal(insurance.insuranceCampaignNotesRefusal(lead, done.campaign_notes), null);
  const parsed = JSON.parse(done.campaign_notes);
  const { profile_digest: _d, ...base } = parsed;
  const sendReady = profile.serializeInsuranceProfile({ ...base, review_status: 'SEND_READY' });
  assert.match(insurance.insuranceCampaignNotesRefusal(lead, sendReady), /insurance_campaign_1_profile_read_only/);
  const otherCity = profile.serializeInsuranceProfile({ ...base, city: 'Austin' });
  assert.match(insurance.insuranceCampaignNotesRefusal(lead, otherCity), /insurance_campaign_1_profile_read_only/);
  assert.match(insurance.insuranceCampaignNotesRefusal({ ...lead, emailStep: '1' }, done.campaign_notes), /insurance_campaign_1_profile_read_only/);
});

test('S10 an assigned sequence lead renders with the footer but is never queued or sent', () => {
  const done = assigned(insLead(), VARS({ opener_rule: '1', role: 'commercial lines producer' }));
  assert.equal(insurance.insuranceSendBlock(done), 'Insurance Campaign 1 lead is REVIEW READY, not SEND READY');
  assert.match(insurance.insuranceQueueRefusal(done, { stage: 'Queued' }), /insurance_campaign_1_queue_refused/);
  const state = insurance.insuranceCopyState(done);
  assert.equal(state.state, 'Copy assigned, awaiting approval');
  assert.deepEqual([state.variant, state.openerRule, state.mechanism, state.tier], ['sequence_1', '1', 'tx', 'T2']);
  assert.equal(insurance.insuranceRenderProblem(done), null);
  for (const step of [1, 2, 3]) {
    const email = insurance.renderInsuranceEmail(done, step, OPTIONS);
    assert.ok(email.body.startsWith(email.core));
    assert.ok(email.body.trim().endsWith('Ref: SA-48271'));
    assert.equal(email.subject, step === 1 ? "workers' comp renewals in texas" : null);
    assert.equal(insurance.validateInsuranceEmail({ ...email, subject: email.approvedSubject, leadId: done.id, copyVariant: 'sequence_1' }, step), null);
    // Without its variant a sequence email fails the per-hook rules: it holds, never passes by accident.
    assert.notEqual(insurance.validateInsuranceEmail({ subject: email.approvedSubject, body: email.body, leadId: done.id }, step), null);
  }
  assert.match(insurance.renderInsuranceEmail(done, 1, OPTIONS).core, /saw the commercial lines producer posting/);
});

test('S11 the per-hook assignment leaves a sequence lead alone', () => {
  const done = assigned(insLead());
  const plan = assign.planInsuranceAssignment({ schema: assign.INS_ASSIGN_SCHEMA, assigned_by: 'owner', rules: { assign_variant_from_final_hook: true } },
    { leads: [done] }, { now: NOW });
  assert.equal(plan.changes.length, 0);
  assert.deepEqual(plan.refusals.map(r => r.code), ['sequence_assigned']);
});

test('S12 the route is a dry run by default, canonical-only for writes, and wired to the sequence planner', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const start = server.indexOf("app.post('/api/insurance/campaign-1/sequence/assign'");
  assert.ok(start > 0);
  const route = server.slice(start, server.indexOf('\n});', start));
  assert.match(route, /const dryRun = body\.dry_run !== false;/);
  assert.match(route, /outreachStateMode\(\) !== 'primary' \|\| outreachWriteAuthority\(\) !== 'supabase'/);
  assert.match(route, /assignInsuranceSequence\(/);
  assert.match(route, /readCorpus: readCampaign3ConvertCorpus/);
  assert.match(route, /applyLeadChanges\(/);
  assert.doesNotMatch(route, /SEND_READY|owner_approved_send_ready/);
});
