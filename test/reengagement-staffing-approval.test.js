'use strict';

// Re-engagement Staffing Campaign: the owner's SEND_READY approval and its
// withdrawal (owner request 2026-12-11, "#5"). Pins: a fingerprinted, bounded
// request, dry run by default, every lead re-checked against its row, one
// compare-and-set writing campaign_notes only, the write guard accepting only
// approve and revoke, and unapproved profiles left byte-for-byte as the move
// wrote them. Invented leads only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const approval = require('../integrations/reengagement-staffing-approval');
const campaign = require('../integrations/reengagement-staffing-campaign');
const profileModule = require('../integrations/reengagement-staffing-profile');
const { rsLead } = require('../test-support/reengagement-staffing-fixture');

const { APPROVAL_SCHEMA, idsFingerprint, validateApprovalPayload, planReengagementStaffingApproval, approveReengagementStaffingLeads } = approval;
const { readReengagementStaffingProfile, reengagementStaffingReviewedProfile, serializeReengagementStaffingProfile, REVIEW_STATUS } = profileModule;
const { reengagementStaffingCampaignNotesRefusal, reengagementStaffingApprovalTransition } = campaign;

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const NOW = () => new Date('2026-12-14T18:00:00.000Z');
const payload = (ids, extra = {}) => ({ schema: APPROVAL_SCHEMA, action: 'approve', lead_ids: ids, lead_ids_md5: idsFingerprint(ids), approved_by: 'owner', ...extra });
const statusOf = notes => readReengagementStaffingProfile({ campaign_notes: notes }).profile.review_status;

test('RSA1. the request: schema, action, fingerprinted ids, a named approver who is not an email address', () => {
  const ids = ['a1', 'b2'];
  assert.deepEqual(validateApprovalPayload(payload(ids)), { action: 'approve', ids, idsMd5: idsFingerprint(ids), approvedBy: 'owner' });
  assert.equal(idsFingerprint(['b2', 'a1']), idsFingerprint(ids), 'order does not matter');
  const refusals = [
    [{ schema: 'x' }, /schema must be/],
    [{ action: 'queue' }, /action must be one of approve, revoke/],
    [{ lead_ids: [], lead_ids_md5: idsFingerprint([]) }, /non-empty array/],
    [{ lead_ids: ['a1', 'a1'], lead_ids_md5: idsFingerprint(['a1', 'a1']) }, /repeat/],
    [{ lead_ids_md5: '' }, /lead_ids_md5 is required/],
    [{ lead_ids_md5: idsFingerprint(['a1']) }, /does not match/],
    [{ approved_by: '' }, /approved_by must name who approves/],
    [{ approved_by: 'owner@example.com' }, /no email address/],
  ];
  for (const [extra, message] of refusals) {
    assert.throws(() => validateApprovalPayload(payload(ids, extra)), error => error.code === 'invalid_payload' && message.test(error.message), message.source);
  }
  const many = Array.from({ length: approval.MAX_RECORDS + 1 }, (_, i) => `id${i}`);
  assert.throws(() => validateApprovalPayload(payload(many)), /at most 600/);
  assert.doesNotThrow(() => validateApprovalPayload(payload(ids, { action: 'revoke', approved_by: '' })), 'revoke names no approver');
});

test('RSA2. approve: REVIEW_READY to SEND_READY with approved_at and approved_by, compare-and-set on the row as read', () => {
  const lead = rsLead();
  const plan = planReengagementStaffingApproval(payload([lead.id]), { leads: [lead] }, { now: NOW });
  assert.equal(plan.refusals.length, 0);
  const [change] = plan.changes;
  assert.deepEqual([change.leadId, change.from, change.to, change.verification, change.verifiedOn],
    [lead.id, REVIEW_STATUS.REVIEW, REVIEW_STATUS.SEND, 'valid', '2026-12-28']);
  assert.deepEqual(Object.keys(change.patch), ['campaign_notes'], 'campaign_notes only');
  const after = readReengagementStaffingProfile({ campaign_notes: change.patch.campaign_notes });
  assert.equal(after.ok, true);
  assert.deepEqual([after.profile.review_status, after.profile.approved_by, after.profile.approved_at],
    [REVIEW_STATUS.SEND, 'owner', '2026-12-14T18:00:00.000Z']);
  assert.deepEqual(change.expectedState, {
    email: lead.email, campaign: lead.campaign, intendedCampaignVersion: lead.intendedCampaignVersion, emailTemplateId: lead.emailTemplateId,
    campaign_notes: lead.campaign_notes, stage: lead.stage, emailStatus: lead.emailStatus, notes: lead.notes,
  });
  // Everything else in the profile is unchanged.
  const before = readReengagementStaffingProfile(lead).profile;
  for (const [key, value] of Object.entries(before)) if (!['review_status', 'profile_digest'].includes(key)) assert.equal(after.profile[key], value, key);
  // The write guard accepts exactly this change on exactly this row.
  assert.equal(reengagementStaffingApprovalTransition(lead, change.patch.campaign_notes), 'approve');
  assert.equal(reengagementStaffingCampaignNotesRefusal(lead, change.patch.campaign_notes), null);
});

test('RSA3. approve re-checks every lead and refuses with a reason; nothing is inferred', () => {
  const ok = rsLead();
  const v1 = { id: 'v1fx1', email: 'lee@v1fixture.example', campaign: 'Industrial Staffing Agency', notes: '' };
  const cases = [
    [rsLead({ emailStatus: 'replied' }), 'replied'],
    [rsLead({ stage: 'Review' }), 'stage'],
    [rsLead({ notes: 'cohort=CORE_ICP [MANUAL HOLD] [EMAIL VERIFY: getleads 2026-12-28 valid not catch-all]' }), 'suppressed'],
    [rsLead({ notes: 'cohort=CORE_ICP [REPLY: Not Interested] [EMAIL VERIFY: getleads 2026-12-28 valid not catch-all]' }), 'suppressed'],
    [rsLead({ notes: 'cohort=CORE_ICP [BOUNCED] [EMAIL VERIFY: getleads 2026-12-28 valid not catch-all]' }), 'suppressed'],
    [rsLead({ verified: '' }), 'not_verified'],
    [rsLead({ verified: '2026-12-28 invalid not catch-all; excluded' }), 'verification_excluded'],
    [{ ...rsLead(), campaign_notes: '{"tampered":true}' }, 'identity'],
    [v1, 'not_in_campaign'],
  ];
  const suppressedLead = rsLead();
  const leads = [ok, ...cases.map(([lead]) => lead), suppressedLead];
  const ids = [ok.id, ...cases.map(([lead]) => lead.id), suppressedLead.id, 'missing-id'];
  const plan = planReengagementStaffingApproval(payload(ids), { leads, suppressedEmails: new Set([suppressedLead.email]) }, { now: NOW });
  assert.deepEqual(plan.changes.map(change => change.leadId), [ok.id]);
  const byLead = Object.fromEntries(plan.refusals.map(refusal => [refusal.leadId, refusal.code]));
  for (const [lead, code] of cases) assert.equal(byLead[lead.id], code, code);
  assert.equal(byLead[suppressedLead.id], 'suppressed');
  assert.equal(byLead['missing-id'], 'lead_not_found');
  // Two rows with one id: never guessed.
  const twin = rsLead();
  assert.equal(planReengagementStaffingApproval(payload([twin.id]), { leads: [twin, { ...twin }] }, { now: NOW }).refusals[0].code, 'lead_not_found');
  // A "send last" verification may be approved; it is sent last, not excluded.
  const sendLast = rsLead({ verified: '2026-12-28 ambiguous; send last' });
  assert.equal(planReengagementStaffingApproval(payload([sendLast.id]), { leads: [sendLast] }, { now: NOW }).changes[0].verification, 'ambiguous send last');
});

test('RSA4. revoke returns the exact profile the move wrote; an approved lead is unchanged by a second approve', () => {
  const lead = rsLead();
  const approved = { ...lead, campaign_notes: planReengagementStaffingApproval(payload([lead.id]), { leads: [lead] }, { now: NOW }).changes[0].patch.campaign_notes };
  const again = planReengagementStaffingApproval(payload([lead.id]), { leads: [approved] }, { now: NOW });
  assert.deepEqual([again.changes.length, again.unchanged[0].reason], [0, 'already SEND_READY']);
  const revoke = planReengagementStaffingApproval(payload([lead.id], { action: 'revoke', approved_by: '' }), { leads: [approved] }, { now: NOW });
  const [change] = revoke.changes;
  assert.deepEqual([change.from, change.to], [REVIEW_STATUS.SEND, REVIEW_STATUS.REVIEW]);
  assert.equal(change.patch.campaign_notes, lead.campaign_notes, 'byte-for-byte the unapproved profile');
  assert.doesNotMatch(change.patch.campaign_notes, /approved_/);
  assert.equal(reengagementStaffingCampaignNotesRefusal(approved, change.patch.campaign_notes), null);
  // Revoke is allowed even when the lead has since replied or been held: it only takes approval away.
  const heldApproved = { ...approved, emailStatus: 'replied', notes: `${approved.notes} [MANUAL HOLD]` };
  assert.equal(planReengagementStaffingApproval(payload([lead.id], { action: 'revoke' }), { leads: [heldApproved] }, { now: NOW }).changes.length, 1);
  assert.equal(planReengagementStaffingApproval(payload([lead.id], { action: 'revoke' }), { leads: [lead] }, { now: NOW }).unchanged[0].reason, 'already REVIEW_READY');
});

test('RSA5. the write guard: only approve or revoke, nothing else in the profile, never onto a stopped lead', () => {
  const lead = rsLead();
  const approve = extra => reengagementStaffingReviewedProfile({ ...lead, ...extra }, { action: 'approve', approvedBy: 'owner', approvedAt: '2026-12-14T18:00:00.000Z' });
  const approvedNotes = approve();
  assert.match(reengagementStaffingCampaignNotesRefusal({ ...lead, emailStatus: 'replied' }, approvedNotes), /changed only by the owner's approve or revoke/);
  assert.match(reengagementStaffingCampaignNotesRefusal({ ...lead, stage: 'Review' }, approvedNotes), /approve or revoke/);
  assert.match(reengagementStaffingCampaignNotesRefusal({ ...lead, notes: `${lead.notes} [MANUAL HOLD]` }, approvedNotes), /approve or revoke/);
  // Approval that also changes the copy, the metro or the email is refused.
  const profile = readReengagementStaffingProfile(lead).profile;
  for (const field of ['copy_metro', 'copy_first_name', 'email', 'company']) {
    const tampered = serializeReengagementStaffingProfile({ ...profile, [field]: `${profile[field]}x`, review_status: REVIEW_STATUS.SEND,
      approved_at: '2026-12-14T18:00:00.000Z', approved_by: 'owner' });
    assert.match(reengagementStaffingCampaignNotesRefusal(lead, tampered), /approve or revoke/, field);
  }
  // SEND_READY without both approval fields cannot even be written.
  assert.throws(() => serializeReengagementStaffingProfile({ ...profile, review_status: REVIEW_STATUS.SEND }));
  assert.throws(() => serializeReengagementStaffingProfile({ ...profile, review_status: REVIEW_STATUS.REVIEW, approved_by: 'owner', approved_at: '2026-12-14T18:00:00.000Z' }));
  // Statuses other than the two are never reached through this path.
  assert.equal(statusOf(approvedNotes), REVIEW_STATUS.SEND);
  assert.equal(statusOf(lead.campaign_notes), REVIEW_STATUS.REVIEW);
});

test('RSA6. dry run by default writes nothing; a live run writes the planned changes through the compare-and-set', async () => {
  const leads = [rsLead(), rsLead(), rsLead({ stage: 'Review' })];
  const ids = leads.map(lead => lead.id);
  let applied = null;
  const deps = {
    readCorpus: async () => ({ leads, suppressedEmails: new Set() }),
    applyChanges: async changes => { applied = changes; return changes.map(change => ({ leadId: change.leadId, status: 'succeeded' })); },
    now: NOW,
  };
  const dry = await approveReengagementStaffingLeads({ payload: payload(ids), ...deps });
  assert.deepEqual([dry.dryRun, dry.planned, dry.refused, dry.written, applied], [true, 2, 1, 0, null]);
  assert.deepEqual(dry.byVerification, { valid: 2 });
  assert.deepEqual(dry.byVerifiedOn, { '2026-12-28': 2 });
  assert.equal(dry.plannedIdsMd5, idsFingerprint(ids.slice(0, 2)));
  assert.equal(JSON.stringify(dry).includes('@'), false, 'the response carries no email addresses');
  const live = await approveReengagementStaffingLeads({ payload: payload(ids), dryRun: false, ...deps });
  assert.deepEqual([live.dryRun, live.written], [false, 2]);
  assert.deepEqual(applied.map(change => [change.leadId, Object.keys(change.patch)]), [[ids[0], ['campaign_notes']], [ids[1], ['campaign_notes']]]);
  assert.ok(applied.every(change => change.expectedState.campaign_notes && change.expectedState.stage));
  await assert.rejects(() => approveReengagementStaffingLeads({ payload: payload(ids) }), /requires readCorpus and applyChanges/);
});

test('RSA7. the route: canonical-only, dry run unless dry_run is false, applyLeadChanges per row; status shows the journey', () => {
  const server = read('server.js');
  const start = server.indexOf("app.post('/api/reengagement-staffing/leads/approve'");
  assert.ok(start > 0);
  const route = server.slice(start, server.indexOf('\n});', start));
  assert.match(route, /requireAuth/);
  assert.match(route, /const dryRun = body\.dry_run !== false;/);
  assert.match(route, /outreachStateMode\(\) !== 'primary' \|\| outreachWriteAuthority\(\) !== 'supabase'/);
  assert.match(route, /applyLeadChanges\(/);
  assert.match(route, /expectedState: change\.expectedState/);
  assert.match(route, /lead identity is not exactly one ColdEmail row/);
  assert.match(server, /journey: \{[^}]*armed: journey\.armed/s);
});
