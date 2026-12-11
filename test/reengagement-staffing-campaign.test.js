'use strict';

// Re-engagement Staffing Campaign (owner brief 2026-12-10, option A 2026-12-11).
// Pins: the identity and registry entry, the sealed profile, the move (one
// compare-and-set per V1 row writing exactly four columns, every exclusion
// re-checked, fingerprinted pool, dry run by default), the campaign_notes and
// queue guards, and that a moved lead is held on every send path, for every
// purpose, at least wherever V1's completion held it before the move.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const campaign = require('../integrations/reengagement-staffing-campaign');
const profileModule = require('../integrations/reengagement-staffing-profile');
const move = require('../integrations/reengagement-staffing-move');
const { CAMPAIGN_VERSIONS, activeVersionForLead, coldSendAttribution, resolveLeadFamily } = require('../integrations/campaign-versions');
const { routedLeadReady, validateRoute } = require('../integrations/campaign-routing');
const { queueSelectedLeads } = require('../integrations/outreach-queue');
const { evaluateFreshSendSafety } = require('../integrations/send-safety-revalidate');
const { outreachBlockForLead, retiredOfferBlock, completedCampaignFor } = require('../integrations/lead-archive');
const { staffingV2CampaignNotesRefusal, staffingCampaignFor, STAFFING_CAMPAIGN } = require('../integrations/staffing-campaign');
const { staffingSendBlockReason } = require('../integrations/staffing-launch-gate');

const {
  REENGAGEMENT_STAFFING, isReengagementStaffingMarked, reengagementStaffingSendBlock, reengagementStaffingQueueBlock,
  reengagementStaffingHold, reengagementStaffingCopyState, reengagementStaffingCampaignNotesRefusal, reengagementStaffingQueueRefusal,
} = campaign;

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const ACTIVATED = { STAFFING_LAUNCH_ACTIVATED_AT: '2026-09-01T00:00:00.000Z' };
const NOW = () => '2026-12-11T09:00:00.000Z';
const V1_ID = STAFFING_CAMPAIGN.id;
const C3_ID = 'industrial_staffing_campaign_3';

// A V1 row as the first staffing campaign left it, invented values.
let seq = 0;
function v1Lead(extra = {}) {
  seq += 1;
  return {
    id: `rsfix${seq}`, email: `dana${seq}@fixturestaff${seq}.com`, contactName: 'Dana Smith', company: `Fixture Staff ${seq}`,
    website: `https://fixturestaff${seq}.com`, city: 'Columbus, OH', tradeType: 'Industrial Staffing',
    stage: 'Done', emailStatus: 'done', emailStep: '3', lastEmailedAt: '2026-10-14T15:02:00.000Z',
    notes: 'cohort=CORE_ICP; buyer=Director, Business Development; Apollo work email verified; catch-all=no',
    campaign: STAFFING_CAMPAIGN.name, campaign_notes: 'ScaleLab staged staffing sourcing batch (fixture)',
    leadNiche: 'industrial_staffing', senderInboxId: 'scalelabaiteam', emailTemplateId: STAFFING_CAMPAIGN.emailTemplateId,
    routingRequired: 'true', intendedCampaignVersion: V1_ID, clientId: 'scalelab', ...extra,
  };
}
const event = (lead, eventType, occurredAt, meta = {}) => ({
  eventId: `ev-${lead.id}-${eventType}-${occurredAt}`, leadId: `CE-${lead.id}`, sourceLeadId: lead.id, email: lead.email,
  eventType, occurredAt, metadata: JSON.stringify(meta),
});
const sends = lead => [
  event(lead, 'initial_email_sent', '2026-09-30T15:00:00.000Z', { campaignVersion: V1_ID, gmailMessageId: `m1-${lead.id}` }),
  event(lead, 'follow_up_sent', '2026-10-14T15:02:00.000Z', { campaignVersion: V1_ID, gmailMessageId: `m2-${lead.id}` }),
];
const payloadFor = (ids, extra = {}) => ({
  schema: move.MOVE_SCHEMA, pool_run_id: 'reengagement-pool-2026-12-11', pool_ids_md5: move.idsFingerprint(ids),
  copy_version: 'v1', lead_ids: ids, ...extra,
});
function movedLead(extra = {}) {
  const lead = v1Lead(extra);
  const plan = move.planReengagementStaffingMove(payloadFor([lead.id]), { leads: [lead], activities: sends(lead) }, { now: NOW });
  assert.equal(plan.moves.length, 1, JSON.stringify(plan.refusals));
  return { before: lead, after: { ...lead, ...plan.moves[0].patch }, item: plan.moves[0] };
}

test('RS1. its own id, label and template, a staffing-family draft with no send path, registered apart from V1', () => {
  assert.equal(REENGAGEMENT_STAFFING.id, 'reengagement_staffing_campaign_1');
  assert.equal(REENGAGEMENT_STAFFING.name, 'Re-engagement Staffing Campaign');
  assert.equal(REENGAGEMENT_STAFFING.owner, 'scalelab');
  const version = CAMPAIGN_VERSIONS[REENGAGEMENT_STAFFING.id];
  assert.equal(version.status, 'draft');
  assert.equal(version.queueOpen, false);
  assert.equal(version.family, 'industrial_staffing');
  assert.equal(version.emailTemplateId, 'reengagement-staffing-campaign-1');
  const { after } = movedLead();
  assert.equal(resolveLeadFamily(after).family, 'industrial_staffing');
  // Not a staffing version, not V1, not the completed V1 campaign.
  assert.equal(staffingCampaignFor(after), null);
  assert.equal(completedCampaignFor(after), null);
  // Nothing can be attributed to it while it is a draft, and it never falls back to V1.
  assert.throws(() => activeVersionForLead(after), /not active/);
  assert.throws(() => coldSendAttribution(after, 1), /not active/);
  assert.throws(() => activeVersionForLead({ ...after, intendedCampaignVersion: V1_ID }), /go only together|not active|incompatible/);
});

test('RS2. the profile is sealed: provenance, V1 snapshot, lead fields and copy; tampering fails closed', () => {
  const { before, after, item } = movedLead();
  const readBack = profileModule.readReengagementStaffingProfile(after, { campaignId: REENGAGEMENT_STAFFING.id });
  assert.equal(readBack.ok, true);
  const p = readBack.profile;
  assert.equal(p.source_campaign, V1_ID);
  assert.equal(p.original_lead_id, before.id);
  assert.equal(p.original_last_touch_date, '2026-10-14');
  assert.equal(p.reengagement, 'true');
  assert.equal(p.original_stage, 'Done');
  assert.equal(p.original_email_step, '3');
  assert.equal(p.original_sender_inbox_id, 'scalelabaiteam');
  assert.equal(p.original_campaign_notes, before.campaign_notes);
  assert.equal(p.original_template_id, STAFFING_CAMPAIGN.emailTemplateId);
  assert.deepEqual([p.first_name, p.last_name, p.title, p.city, p.state, p.metro, p.domain],
    ['Dana', 'Smith', 'Director, Business Development', 'Columbus', 'OH', 'columbus', `fixturestaff${before.id.slice(5)}.com`]);
  assert.deepEqual([p.copy_status, p.copy_variant, p.copy_version, p.review_status, p.copy_first_name, p.copy_metro],
    ['ASSIGNED', 'sequence_1', 'v1', 'REVIEW_READY', 'Dana', 'columbus']);
  assert.equal(p.verification_status, 'NOT_VERIFIED');
  assert.equal(item.rendered[0].subject, 'employer meetings in q1');
  assert.match(item.rendered[0].core, /^hey Dana,\n\nreached out in the fall/);
  assert.match(item.rendered[1].core, /not sure there's enough demand in columbus\?/);
  const parsed = JSON.parse(after.campaign_notes);
  for (const tampered of [{ ...parsed, review_status: 'SEND_READY' }, { ...parsed, original_lead_id: 'other' }, { ...parsed, extra: 'x' }]) {
    const result = profileModule.readReengagementStaffingProfile({ campaign_notes: JSON.stringify(tampered) });
    assert.equal(result.ok, false);
    assert.equal(result.reason, profileModule.RS_PROFILE_INTEGRITY_FAILED);
  }
  assert.throws(() => profileModule.serializeReengagementStaffingProfile({ ...p, reengagement: 'false' }), /reengagement/);
});

test('RS3. the move writes exactly four columns on the same row and guards every snapshot field', () => {
  const { before, item } = movedLead();
  assert.deepEqual(Object.keys(item.patch).sort(), ['campaign', 'campaign_notes', 'emailTemplateId', 'intendedCampaignVersion']);
  assert.equal(item.leadId, before.id);
  assert.equal(item.patch.campaign, REENGAGEMENT_STAFFING.name);
  assert.equal(item.patch.intendedCampaignVersion, REENGAGEMENT_STAFFING.id);
  for (const field of ['stage', 'emailStatus', 'emailStep', 'lastEmailedAt', 'senderInboxId', 'notes', 'campaign', 'campaign_notes',
    'intendedCampaignVersion', 'emailTemplateId', 'email']) {
    assert.equal(item.expectedState[field], String(before[field] ?? ''), field);
  }
  // The planner never writes crm_events: it returns patches only.
  assert.doesNotMatch(read('integrations/reengagement-staffing-move.js'), /appendActivit|appendMissingEvents|crm_events'?\)/);
});

test('RS4. a moved lead is held everywhere V1 was: universal stop, final gate for every purpose, provider gate, routing', () => {
  const { before, after } = movedLead({ stage: 'Contacted', emailStatus: 'emailed', emailStep: '2' });
  // Before the move V1's completion held it; after the move this campaign does.
  assert.equal(retiredOfferBlock(before).code, 'campaign_completed');
  assert.equal(retiredOfferBlock(after).code, campaign.CAMPAIGN_NOT_LIVE);
  assert.equal(outreachBlockForLead(after).code, campaign.CAMPAIGN_NOT_LIVE);
  assert.match(staffingSendBlockReason(after, ACTIVATED), /awaiting the owner's SEND_READY approval/);
  for (const purpose of ['cold', 'sequence', 'warm', 'reengagement_staffing', undefined]) {
    const verdict = evaluateFreshSendSafety(after, after, new Set(), { purpose, env: ACTIVATED });
    assert.equal(verdict.allowed, false, purpose);
    assert.equal(verdict.code, purpose === 'warm' ? 'reengagement_staffing_reply_by_person' : 'reengagement_staffing_held', purpose);
  }
  // The owner answering a prospect on the reply screen is the one other path (2026-12-11):
  // this campaign's hold lets human_reply through; nothing automated is.
  const human = evaluateFreshSendSafety(after, after, new Set(), { purpose: 'human_reply', env: ACTIVATED });
  assert.notEqual(human.code, 'reengagement_staffing_held');
  assert.notEqual(human.code, campaign.CAMPAIGN_NOT_LIVE);
  assert.equal(outreachBlockForLead(after, { purpose: 'human_reply' }), null);
  assert.equal(reengagementStaffingSendBlock(after, { purpose: 'human_reply' }), null);
  assert.equal(outreachBlockForLead(after, { purpose: 'cold' }).code, campaign.CAMPAIGN_NOT_LIVE);
  const stale = { id: after.id, email: after.email, stage: 'Contacted', clientId: 'scalelab' };
  assert.equal(evaluateFreshSendSafety(stale, after, new Set(), { purpose: 'cold', env: ACTIVATED }).code, 'reengagement_staffing_held');
  assert.equal(routedLeadReady(after, ACTIVATED).ok, false);
  assert.equal(routedLeadReady({ ...after, routingRequired: '' }, ACTIVATED).ok, false);
  // Even a SEND_READY profile with complete identity has no path but its own journey.
  const approved = { ...after, campaign_notes: profileModule.reengagementStaffingReviewedProfile(after,
    { action: 'approve', approvedBy: 'owner', approvedAt: '2026-12-11T09:00:00.000Z' }) };
  assert.equal(reengagementStaffingSendBlock(approved), campaign.NO_OTHER_PATH);
  assert.equal(reengagementStaffingQueueBlock(approved), 'Re-engagement Staffing Campaign is not open for queueing');
  for (const purpose of ['cold', 'sequence']) {
    assert.equal(evaluateFreshSendSafety(approved, approved, new Set(), { purpose, env: ACTIVATED }).code, 'reengagement_staffing_held');
  }
  // Its journey is not armed by default: refused there too.
  assert.match(reengagementStaffingSendBlock(approved, { purpose: 'reengagement_staffing', env: ACTIVATED, step: 1, senderInboxId: 'primary' }),
    /only from its chosen inboxes/);
  // Any field naming the campaign holds the lead, even with the rest stripped.
  for (const partial of [{ campaign: REENGAGEMENT_STAFFING.name }, { intendedCampaignVersion: REENGAGEMENT_STAFFING.id },
    { emailTemplateId: REENGAGEMENT_STAFFING.emailTemplateId }, { campaign_notes: after.campaign_notes }]) {
    const lead = { id: 'p1', email: after.email, clientId: 'scalelab', ...partial };
    assert.equal(isReengagementStaffingMarked(lead), true);
    assert.ok(reengagementStaffingSendBlock(lead));
    assert.equal(reengagementStaffingHold(lead).code, campaign.CAMPAIGN_NOT_LIVE);
  }
  // Every other lead is untouched by this campaign's gates.
  assert.equal(reengagementStaffingSendBlock(before), null);
  assert.equal(reengagementStaffingHold(before), null);
  assert.equal(reengagementStaffingHold(null), null);
  const gate = read('integrations/send-safety-revalidate.js');
  assert.match(gate, /const reengagement = reengagementStaffingSendBlock\(lead, campaignOptions\);\s+if \(reengagement\) return \{ allowed: false, code: reengagementCode/);
  assert.match(gate, /const reengagementNow = reengagementStaffingSendBlock\(current, campaignOptions\);\s+if \(reengagementNow\) return \{ allowed: false, code: reengagementCode/);
});

test('RS5. it cannot be queued: queue route, routing, the lead-write path and the full-row edit all refuse', async () => {
  const { after } = movedLead();
  let wrote = false;
  const result = await queueSelectedLeads({ ids: [after.id], senderInboxId: 'primary', emailTemplateId: REENGAGEMENT_STAFFING.emailTemplateId,
    campaignVersionId: REENGAGEMENT_STAFFING.id }, {
    loadState: async () => ({ leads: [after], activities: [] }),
    validateSelection: () => ({ ok: true }), assignSenders: () => ({ assignments: new Map() }),
    applyChanges: async () => { wrote = true; return []; }, appendActivity: async () => { wrote = true; }, appendActivities: async () => { wrote = true; },
  });
  assert.equal(result.status, 422);
  assert.equal(result.code, 'reengagement_staffing_held');
  assert.equal(wrote, false);
  const route = validateRoute({ niche: after.leadNiche, senderInboxId: 'primary', emailTemplateId: STAFFING_CAMPAIGN.emailTemplateId,
    campaignVersionId: V1_ID, inboxes: [{ id: 'primary', email: 'a@scalelabai.ca', sendEligible: true, deliveryImplemented: true }], lead: after });
  assert.equal(route.ok, false);
  assert.match(reengagementStaffingQueueRefusal(after, { stage: 'Queued' }), /^reengagement_staffing_queue_refused: /);
  assert.match(reengagementStaffingQueueRefusal({ id: 'x', email: 'x@y.com' }, { stage: 'Queued', campaign: REENGAGEMENT_STAFFING.name }), /^reengagement_staffing_queue_refused: /);
  assert.equal(reengagementStaffingQueueRefusal(after, { stage: 'Done' }), null);
  assert.equal(reengagementStaffingQueueRefusal({ id: 'x', email: 'x@y.com', campaign: 'Other' }, { stage: 'Queued' }), null);
  assert.match(read('integrations/outreach-state.js'), /const reengagementQueueRefusal = reengagementStaffingQueueRefusal\(current\.lead, patch\);\s+if \(reengagementQueueRefusal\) \{[\s\S]*?return \{ ok: false, refused: true, conflicts, reason: reengagementQueueRefusal \};/);
  assert.match(read('server.js'), /const reengagementQueue = reengagementStaffingQueueRefusal\(current, Object\.fromEntries\(CE_EDITABLE_COLUMNS\.map\(\(col, i\) => \[col, vals\[0\]\[i\]\]\)\)\);\s+if \(reengagementQueue\) return res\.status\(422\)/);
});

test('RS6. campaign_notes: only the move writes the profile, onto the V1 row it describes; afterwards it is read-only', () => {
  const { before, after } = movedLead();
  assert.equal(reengagementStaffingCampaignNotesRefusal(before, after.campaign_notes), null);
  assert.equal(staffingV2CampaignNotesRefusal(before, after.campaign_notes), null);
  // Read-only once moved, through the chained guard every write path runs.
  assert.match(staffingV2CampaignNotesRefusal(after, 'edited'), /reengagement_staffing_profile_read_only/);
  assert.equal(staffingV2CampaignNotesRefusal(after, after.campaign_notes), null);
  // Never onto another lead, a changed row, a stopped lead, or as SEND_READY.
  const refused = [
    { ...before, id: 'someone-else' },
    { ...before, email: 'other@fixture.com' },
    { ...before, stage: 'Contacted' },
    { ...before, emailStep: '2' },
    { ...before, senderInboxId: 'primary' },
    { ...before, campaign_notes: 'changed' },
    { ...before, notes: `${before.notes} [REPLY: Interested]` },
    { ...before, notes: `[MANUAL HOLD] ${before.notes}` },
    { ...before, campaign: 'Industrial Campaign 3', intendedCampaignVersion: C3_ID },
  ];
  for (const current of refused) {
    assert.match(String(staffingV2CampaignNotesRefusal(current, after.campaign_notes)), /_profile_read_only/, JSON.stringify(current).slice(0, 80));
  }
  const sendReady = profileModule.reengagementStaffingReviewedProfile(after,
    { action: 'approve', approvedBy: 'owner', approvedAt: '2026-12-11T09:00:00.000Z' });
  assert.match(String(staffingV2CampaignNotesRefusal(before, sendReady)), /reengagement_staffing_profile_read_only/);
  // A SEND_READY profile without who approved it and when is unreadable.
  const p = JSON.parse(after.campaign_notes);
  delete p.profile_digest;
  assert.throws(() => profileModule.serializeReengagementStaffingProfile({ ...p, review_status: 'SEND_READY' }), /names who approved it and when/);
});

test('RS7. the planner re-checks every exclusion and refuses with a reason; nothing is inferred', () => {
  const ok = v1Lead();
  const retracted = v1Lead();
  const replied = v1Lead();
  const bounced = v1Lead();
  const unsub = v1Lead();
  const archivedEvent = v1Lead();
  const holdDomain = v1Lead();
  const canadaCity = v1Lead({ city: 'Mississauga, Ontario' });
  const canadaTld = v1Lead({ email: 'x@fixtureca.ca', website: 'https://fixtureca.ca' });
  const notSent = v1Lead();
  const archivedStage = v1Lead({ stage: 'Archived' });
  const held = v1Lead({ notes: '[MANUAL HOLD] buyer=Owner;' });
  const listed = v1Lead();
  const replyMarker = v1Lead({ notes: '[REPLY: Not Interested] buyer=Owner;' });
  const c3 = v1Lead({ campaign: 'Industrial Campaign 3', intendedCampaignVersion: C3_ID });
  const jole = v1Lead({ clientId: 'jole' });
  const twinA = v1Lead();
  const twinB = { ...v1Lead(), email: twinA.email };
  const noName = v1Lead({ contactName: 'J', city: '' });
  const leads = [ok, retracted, replied, bounced, unsub, archivedEvent, holdDomain, canadaCity, canadaTld, notSent, archivedStage, held,
    listed, replyMarker, c3, jole, twinA, twinB, noName];
  const holdNeighbour = { email: `someone@${holdDomain.email.split('@')[1]}`, id: 'c3lead' };
  const activities = [
    ...[ok, retracted, replied, bounced, unsub, archivedEvent, holdDomain, canadaCity, canadaTld, archivedStage, held, listed, replyMarker,
      c3, jole, twinA, twinB, noName].flatMap(sends),
    event(retracted, 'email_bounced', '2026-10-04T10:00:00.000Z'), event(retracted, 'email_bounce_retracted', '2026-10-06T10:00:00.000Z'),
    event(replied, 'gmail_reply_evaluated', '2026-10-15T10:00:00.000Z'),
    event(bounced, 'email_bounced', '2026-10-15T10:00:00.000Z'),
    event(unsub, 'unsubscribe_reply', '2026-10-15T10:00:00.000Z'),
    event(archivedEvent, 'lead_archived', '2026-11-01T10:00:00.000Z'),
    event(holdNeighbour, 'initial_email_sent', '2026-12-08T15:00:00.000Z', { campaignVersion: C3_ID, gmailMessageId: 'c3m' }),
  ];
  const ids = leads.map(lead => lead.id);
  const plan = move.planReengagementStaffingMove(payloadFor(ids), { leads, activities, suppressedEmails: new Set([listed.email]) }, { now: NOW });
  const code = lead => (plan.refusals.find(r => r.leadId === lead.id) || {}).code || (plan.moves.find(m => m.leadId === lead.id) ? 'moved' : '?');
  assert.deepEqual(Object.fromEntries(leads.map((lead, i) => [i, code(lead)])), {
    0: 'moved', 1: 'moved', 2: 'replied', 3: 'bounced', 4: 'unsubscribed', 5: 'archived', 6: 'domain_hold', 7: 'canada', 8: 'canada',
    9: 'not_sent', 10: 'stage', 11: 'manual_hold', 12: 'suppressed', 13: 'terminal_marker',
    // A ScaleLab V1 label on a row that names another client is a conflict, never moved.
    14: 'not_v1', 15: 'ownership_conflict', 16: 'duplicate_email', 17: 'duplicate_email', 18: 'moved',
  });
  const fallback = plan.moves.find(m => m.leadId === noName.id);
  assert.equal(fallback.greetingFallback, true);
  assert.equal(fallback.metroFallback, true);
  assert.match(fallback.rendered[0].core, /^hey there,\n\n/);
  assert.match(fallback.rendered[1].core, /enough demand in your area\?/);
  // Unknown ids, and the activity log missing, refuse; nothing falls back.
  const missing = move.planReengagementStaffingMove(payloadFor(['nope']), { leads, activities }, { now: NOW });
  assert.equal(missing.refusals[0].code, 'no_lead');
  assert.throws(() => move.planReengagementStaffingMove(payloadFor([ok.id]), { leads, activities: null }, { now: NOW }), /activity log/);
});

test('RS8. the request is fingerprinted, bounded and dry run by default; a repeat is a no-op', async () => {
  const lead = v1Lead();
  assert.throws(() => move.validatePayload(payloadFor([lead.id], { pool_ids_md5: '0'.repeat(32) })), /does not match/);
  assert.throws(() => move.validatePayload({ ...payloadFor([lead.id]), schema: 'x' }), /schema/);
  assert.throws(() => move.validatePayload(payloadFor([lead.id, lead.id])), /repeat/);
  assert.throws(() => move.validatePayload(payloadFor([lead.id], { copy_version: 'v9' })), /does not exist/);
  let applied = null;
  const deps = { readCorpus: async () => ({ leads: [lead], activities: sends(lead), suppressedEmails: new Set() }),
    applyChanges: async changes => { applied = changes; return changes.map(c => ({ leadId: c.leadId, status: 'succeeded' })); }, now: NOW };
  const dry = await move.moveReengagementStaffingLeads({ payload: payloadFor([lead.id], { preview_ids: [lead.id] }), ...deps });
  assert.equal(dry.dryRun, true);
  assert.equal(applied, null);
  assert.equal(dry.planned, 1);
  assert.equal(dry.written, 0);
  assert.equal(dry.previews[0].emails.length, 3);
  assert.equal(dry.previews[0].emails[0].subject, 'employer meetings in q1');
  const live = await move.moveReengagementStaffingLeads({ payload: payloadFor([lead.id]), dryRun: false, ...deps });
  assert.equal(live.written, 1);
  assert.equal(applied.length, 1);
  assert.deepEqual(Object.keys(applied[0]).sort(), ['expectedState', 'leadId', 'patch']);
  // Re-run against the moved row: already moved, nothing to write.
  const movedRow = { ...lead, ...applied[0].patch };
  applied = null;
  const again = await move.moveReengagementStaffingLeads({ payload: payloadFor([lead.id]), dryRun: false, ...deps,
    readCorpus: async () => ({ leads: [movedRow], activities: sends(lead), suppressedEmails: new Set() }) });
  assert.equal(again.alreadyMoved, 1);
  assert.equal(again.planned, 0);
  assert.equal(applied, null);
  // The dashboard state of a moved lead.
  assert.equal(reengagementStaffingCopyState(movedRow).state, 'Copy assigned, awaiting approval');
  assert.equal(reengagementStaffingCopyState(lead), null);
  // The live route requires canonical authority and defaults to a dry run.
  const server = read('server.js');
  assert.match(server, /app\.post\('\/api\/reengagement-staffing\/leads\/move', requireAuth, async \(req, res\) => \{\s+const body = req\.body \|\| \{\};\s+const dryRun = body\.dry_run !== false;\s+if \(outreachStateMode\(\) !== 'primary' \|\| outreachWriteAuthority\(\) !== 'supabase'\)/);
});

test('RS9. the title comes only from the V1 buyer note; Canada signals are explicit', () => {
  assert.equal(move.titleFromNotes('cohort=CORE_ICP; buyer=President & CEO; Apollo work email verified'), 'President & CEO');
  assert.equal(move.titleFromNotes('buyer=Owner'), 'Owner');
  assert.equal(move.titleFromNotes('tier=A; no buyer here'), '');
  assert.deepEqual(move.canadaSignals({ email: 'a@b.com', city: 'Calgary, Alberta' }), ['location_canada_or_province']);
  assert.deepEqual(move.canadaSignals({ email: 'a@b.ca', website: 'b.ca' }), ['email_tld_ca', 'website_tld_ca']);
  assert.deepEqual(move.canadaSignals({ email: 'a@b.com', city: 'Columbus, OH', website: 'https://b.com' }), []);
});
