'use strict';

// Bounce → lead (2026-12-02). Since 9253897 (2026-09-08) the observer's
// bounce rows never reached the lead: runBounceCheckPass read a map nothing
// filled. These pin the replacement: the lead write is planned from the
// committed ledger, a hard bounce and a policy refusal each leave their own
// note, and Stage Done comes only from an automation stage.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { planDeliveryLeadOutcomes, BOUNCED_TAG, DELIVERY_BLOCKED_TAG, OUTCOME } = require('../integrations/delivery-lead-outcome');
const { DELIVERY_CLASS, DELIVERY_FAILED_EVENT, BOUNCE_RETRACTED_EVENT, bounceRetractionEventId } = require('../integrations/delivery-status');

const lead = (id, extra = {}) => ({ id, email: `${id.toLowerCase()}@corp.com`, stage: 'Contacted', emailStatus: 'emailed', notes: '', ...extra });
const bounce = (id, at = '2026-11-20T15:00:00Z', extra = {}) => ({
  eventId: `gmail-bounce:primary:m-${id}:${id}`, leadId: `CE-${id}`, sourceLeadId: id, email: `${id.toLowerCase()}@corp.com`,
  eventType: 'email_bounced', occurredAt: at,
  metadata: JSON.stringify({ senderInboxId: 'primary', deliveryClass: DELIVERY_CLASS.RECIPIENT_INVALID, enhancedCode: '5.1.1', finalFailure: true }),
  ...extra,
});
const failure = (id, deliveryClass, { final = true, at = '2026-11-25T15:00:00Z', code = '5.7.1' } = {}) => ({
  eventId: `gmail-delivery:deniels:${deliveryClass}:${id}:sent:${code}`, leadId: `CE-${id}`, sourceLeadId: id,
  email: `${id.toLowerCase()}@corp.com`, eventType: DELIVERY_FAILED_EVENT, occurredAt: at,
  metadata: JSON.stringify({ senderInboxId: 'deniels', deliveryClass, enhancedCode: code, finalFailure: final }),
});
const plan = (leads, activities, noteOnly) => planDeliveryLeadOutcomes({ leads, activities, noteOnly });

test('a hard bounce on a live lead: [BOUNCED], emailStatus done, Stage Done', () => {
  const [only] = plan([lead('A')], [bounce('A')]);
  assert.equal(only.outcome, OUTCOME.BOUNCED);
  assert.deepEqual(only.patch, { notes: BOUNCED_TAG, emailStatus: 'done', stage: 'Done' });
  assert.deepEqual(only.from, { stage: 'Contacted', emailStatus: 'emailed' });
  assert.deepEqual(only.to, { stage: 'Done', emailStatus: 'done' });
  assert.equal(only.senderInboxId, 'primary');
  assert.deepEqual(only.expectedState, { stage: 'Contacted', emailStatus: 'emailed', notes: '' }, 'compare-and-set on the planned lead');
});

test('Stage Done only from Queued or Contacted, never from Archived, Done, Review or a held lead', () => {
  const leads = [lead('Q', { stage: 'Queued', emailStatus: '' }), lead('R', { stage: 'Archived' }), lead('D', { stage: 'Done', emailStatus: 'done' }),
    lead('V', { stage: 'Review' }), lead('H', { notes: '[MANUAL HOLD] call booked' })];
  const byId = new Map(plan(leads, leads.map(l => bounce(l.id))).map(p => [p.leadId, p]));
  assert.equal(byId.get('Q').patch.stage, 'Done');
  assert.equal(byId.get('R').patch.stage, undefined, 'Archived keeps its stage');
  assert.equal(byId.get('R').patch.emailStatus, 'done');
  assert.deepEqual(byId.get('D').patch, { notes: BOUNCED_TAG }, 'already done: the note alone');
  assert.equal(byId.get('V').patch.stage, undefined);
  assert.equal(byId.get('H').patch.stage, undefined, 'a human-owned (held) lead keeps its stage');
  assert.equal(byId.get('H').patch.notes, `${BOUNCED_TAG} [MANUAL HOLD] call booked`, 'the hold marker is kept');
});

test('a replied or other disposition status is never overwritten', () => {
  const [only] = plan([lead('A', { emailStatus: 'replied' })], [bounce('A')]);
  assert.equal(only.patch.emailStatus, undefined);
});

test('a note-only lead (offboarded client) takes the note and nothing else', () => {
  const [only] = plan([lead('J', { stage: 'Archived' })], [bounce('J')], l => l.id === 'J');
  assert.deepEqual(only.patch, { notes: BOUNCED_TAG });
  assert.deepEqual(only.to, { stage: 'Archived', emailStatus: 'emailed' });
});

test('a final policy refusal: [DELIVERY BLOCKED] and Stage Done; nothing else is a block', () => {
  const leads = [lead('P'), lead('T'), lead('U'), lead('N')];
  const plans = plan(leads, [
    failure('P', DELIVERY_CLASS.POLICY_REJECTION),
    failure('T', DELIVERY_CLASS.UNDELIVERED_TEMPORARY, { code: '4.4.4' }),
    failure('U', DELIVERY_CLASS.UNDELIVERED_UNSPECIFIED, { code: '' }),
    failure('N', DELIVERY_CLASS.POLICY_REJECTION, { final: false }),
  ]);
  assert.deepEqual(plans.map(p => p.leadId), ['P']);
  assert.equal(plans[0].outcome, OUTCOME.DELIVERY_BLOCKED);
  assert.deepEqual(plans[0].patch, { notes: DELIVERY_BLOCKED_TAG, emailStatus: 'done', stage: 'Done' });
  assert.equal(plans[0].deliveryClass, DELIVERY_CLASS.POLICY_REJECTION);
});

test('a retracted bounce, an already-recorded lead and a changed address plan nothing', () => {
  const retracted = bounce('R');
  const retraction = { eventId: bounceRetractionEventId(retracted.eventId), sourceLeadId: 'R', leadId: 'CE-R', eventType: BOUNCE_RETRACTED_EVENT,
    occurredAt: '2026-11-21T00:00:00Z', metadata: JSON.stringify({ retractsEventId: retracted.eventId, decision: 'retract_non_recipient_bounce',
      retractedBy: 'operator', deliveryClass: DELIVERY_CLASS.SENDER_AUTH_FAILURE }) };
  const leads = [lead('R'), lead('T', { notes: '[BOUNCED] earlier' }), lead('C', { email: 'new@corp.com' }),
    lead('B', { notes: DELIVERY_BLOCKED_TAG })];
  const plans = plan(leads, [retracted, retraction, bounce('T'), bounce('C'), failure('B', DELIVERY_CLASS.POLICY_REJECTION)]);
  assert.deepEqual(plans.map(p => p.leadId), [], JSON.stringify(plans));
});

test('a hard bounce after a policy refusal still records [BOUNCED]', () => {
  const [only] = plan([lead('B', { notes: DELIVERY_BLOCKED_TAG, stage: 'Done', emailStatus: 'done' })], [bounce('B')]);
  assert.equal(only.outcome, OUTCOME.BOUNCED);
  assert.deepEqual(only.patch, { notes: `${BOUNCED_TAG} ${DELIVERY_BLOCKED_TAG}` });
});

test('one plan per lead: a hard bounce outranks a policy refusal; newest failure first', () => {
  const plans = plan([lead('A'), lead('B')], [failure('A', DELIVERY_CLASS.POLICY_REJECTION), bounce('A', '2026-11-01T00:00:00Z'),
    bounce('B', '2026-11-30T00:00:00Z'), bounce('B', '2026-11-29T00:00:00Z', { eventId: 'gmail-bounce:primary:m2:B' })]);
  assert.deepEqual(plans.map(p => [p.leadId, p.outcome]), [['B', OUTCOME.BOUNCED], ['A', OUTCOME.BOUNCED]]);
  assert.equal(plans[0].eventId, 'gmail-bounce:primary:m2:B', 'the earliest row of a kind names it');
});

test('a ledger row for a lead outside the corpus is ignored', () => {
  assert.deepEqual(plan([lead('A')], [bounce('Z')]), []);
});

// ── agent wiring (source pins: the agent is a script, not a module) ──────────
const agentSrc = fs.readFileSync(path.join(__dirname, '..', 'outreach-agent.js'), 'utf8');
const passSrc = agentSrc.slice(agentSrc.indexOf('async function runBounceCheckPass('), agentSrc.indexOf('// ── SELECTION ──'));

test('agent: the bounce pass reads the committed ledger, not a map nothing fills', () => {
  assert.match(agentSrc, /await runBounceCheckPass\(all, ownershipActivities\);/);
  assert.doesNotMatch(agentSrc, /bouncesByLead/);
  assert.match(passSrc, /planDeliveryLeadOutcomes\(\{ leads, activities, noteOnly: deliveryOutcomeNoteOnly \}\)/);
  assert.doesNotMatch(passSrc, /checkForBounce\(/, 'no per-lead Gmail search');
  assert.doesNotMatch(passSrc, /addSuppression\(/, 'the observer already suppressed; a policy block suppresses nothing');
});

test('agent: writes are compare-and-set, batched, bounded per pass and never stop a run', () => {
  assert.match(passSrc, /applyLeadChanges\(resolvable\.map\(plan => \(\{\n\s+leadId: plan\.leadId, patch: plan\.patch, row: rowsById\.get\(plan\.leadId\)\[0\], expectedState: plan\.expectedState,/);
  assert.match(passSrc, /const limit = CHECK_ONLY \? BOUNCE_LEAD_WRITES_PER_CHECK : BOUNCE_LEAD_WRITES_PER_SEND_RUN;/);
  assert.match(agentSrc, /const BOUNCE_LEAD_WRITES_PER_SEND_RUN = 10;/);
  assert.match(passSrc, /\}\)\.catch\(error => \{/);
  assert.match(passSrc, /if \(DRY_RUN\) \{[\s\S]*?nothing written[\s\S]*?return;/);
});

test('agent: the log line counts what was recorded, not "0 bounces found"', () => {
  assert.doesNotMatch(agentSrc, /bounces? found \//);
  assert.match(passSrc, /bounce\(s\) and \$\{count\(landed, 'delivery_blocked'\)\} delivery block\(s\) `/);
});

test('agent: an offboarded client\'s lead takes the note alone', () => {
  assert.match(agentSrc, /return !owner\.ok \|\| OFFBOARDED_CLIENT_IDS\.has\(owner\.clientId\);/);
});

test('agent: a lead that keeps failing to write is summarised, not printed every pass', () => {
  assert.match(passSrc, /for \(const plan of landed\) console\.log\(`  ⚠ \$\{describe\(plan\)\}`\);/);
  assert.match(passSrc, /console\.warn\(`\[BounceCheck\] \$\{ids\.length\} not written \(\$\{reason\}\): /);
  assert.doesNotMatch(passSrc, /for \(const plan of failed\) \{\n\s+const result = statusOf\.get\(plan\.leadId\) \|\| \{\};\n\s+console\.warn/);
});
