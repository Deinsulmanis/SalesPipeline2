'use strict';
// 2026-12-11: an Email 1 was answered three seconds later by "From: <address> /
// Subject: Email not Monitored / This email is not monitored." The quote
// stripper cut the body at its first line, the empty reply was read as a
// person, the model was skipped, and the owner got a "needs you" text. Every
// needs-you text since Dec 2 had been machine mail. The reply workflow now
// texts only with evidence of a person, and Analytics shows the final verdict.
// Synthetic fixtures only.

const test = require('node:test');
const assert = require('node:assert/strict');
const { stripQuotedReply } = require('../integrations/reply-reconciliation');
const { classifyReplyText } = require('../integrations/canonical-reply');
const { classifyScaleLabReply, verifiedContext, machineReplySignals, observationForIntent } = require('../integrations/scalelab-response-classification');
const { validateScaleLabModel, needsScaleLabModel, MODEL_INTENTS } = require('../integrations/scalelab-reply-haiku');
const { runScaleLabReplyRouting } = require('../integrations/scalelab-reply-pass');
const { planMailboxEvents } = require('../integrations/mailbox-observation-events');
const fast = require('../integrations/scalelab-fast-reply');
const { queueRoutedReplies } = require('../integrations/scalelab-reply-alerts');
const { applyScaleLabVerdictsToReplyEvidence, verdictActivity, VERDICT_EVENT } = require('../integrations/scalelab-reply-evidence');
const { applyReplyDecisionsToReplyEvidence } = require('../integrations/reply-decision');
const { categoryFromEvidence } = require('../integrations/reply-analytics');

const SENT_AT = '2026-12-11T15:11:00.000Z';
const plus = seconds => new Date(Date.parse(SENT_AT) + seconds * 1000).toISOString();
const lead = { id: 'lead-x', clientId: 'scalelab', company: 'Example Works', email: 'pat@works.example',
  stage: 'Contacted', emailStatus: 'emailed', notes: '', lastEmailedAt: SENT_AT };
const NOTICE = [
  'From: pat@works.example',
  'Subject: Email not Monitored',
  '',
  'This email is not monitored.',
  '-------- Original Message --------',
  '> Hi Pat, do you place welders in Ohio?',
  '> Reply "unsubscribe" and I won\'t follow up again.',
].join('\n');

function sendRow(eventType = 'initial_email_sent', occurredAt = SENT_AT) {
  return { eventId: `send-${eventType}`, eventType, sourceLeadId: lead.id, leadId: `CE-${lead.id}`, email: lead.email,
    occurredAt, content: 'Hi Pat, do you place welders in Ohio?',
    metadata: JSON.stringify({ gmailThreadId: 'T1', senderInboxId: 'box', gmailMessageId: 'out-1', clientId: 'scalelab' }) };
}
const contextAt = (occurredAt, rows = [sendRow()]) => verifiedContext(rows,
  { leadId: lead.id, threadId: 'T1', senderInboxId: 'box', messageId: 'in-1', occurredAt });

// ── 1. Quote stripping keeps a notice's own words ───────────────────────────
test('a notice that opens with a header block keeps its own words; a quoted message still yields nothing', () => {
  assert.equal(stripQuotedReply(NOTICE), 'This email is not monitored.');
  assert.equal(stripQuotedReply('From: Sam <sam@seller.example>\nSent: Monday, December 8, 2026 7:11 AM\nTo: pat@works.example\n'
    + 'Subject: Welders\n\nHi Pat, do you place welders?'), '');
  assert.equal(stripQuotedReply('From: sam@seller.example\nDate: Mon, 8 Dec 2026 07:11\nSubject: Welders\n\nHi Pat'), '');
  assert.equal(stripQuotedReply('Sent from my iPhone\n\nOn Mon, Dec 8, 2026 at 7:11 AM Sam <sam@seller.example> wrote:\n> Hi'), '');
  assert.equal(stripQuotedReply('> Hi Pat'), '');
  // An inline reply keeps the prospect's lines and drops the quoted ones.
  assert.equal(stripQuotedReply('> Do you place welders?\nYes, mostly in Ohio.\n> Want a list?\nSure.\n\n'
    + 'On Mon, Dec 8, 2026 at 7:11 AM Sam <sam@seller.example> wrote:\n> older'), 'Yes, mostly in Ohio.\nSure.');
  // The ordinary case is unchanged.
  assert.equal(stripQuotedReply('Not interested, thanks.\n\nOn Mon, Dec 8, 2026 at 7:11 AM Sam <sam@seller.example> wrote:\n> Hi'),
    'Not interested, thanks.');
});

// ── 2. Machine evidence: wording, headers, timing ───────────────────────────
test('an unmonitored-mailbox notice is a contact-change review, not a person', () => {
  for (const text of ['This email is not monitored.', 'This mailbox is unmonitored.', 'Please note this is an unmonitored inbox.',
    'This email address isn\'t monitored.']) {
    const result = classifyReplyText(text);
    assert.equal(result.state, 'contact_change_review', text);
    assert.equal(result.genuineHuman, false, text);
  }
  assert.equal(classifyReplyText('', { subject: 'Email not Monitored' }).state, 'contact_change_review');
  // A person's ordinary words are not caught.
  assert.notEqual(classifyReplyText('We monitor this closely. Send pricing.').state, 'contact_change_review');
});

test('autoresponder headers and a reply seconds after our sequence send are machine evidence', () => {
  const ctx = contextAt(plus(3));
  assert.equal(ctx[0].sequenceSend, true);
  assert.deepEqual(machineReplySignals({ occurredAt: plus(3), context: ctx }), ['instant_reply']);
  assert.deepEqual(machineReplySignals({ occurredAt: plus(59), context: ctx }), ['instant_reply']);
  assert.deepEqual(machineReplySignals({ occurredAt: plus(106), context: contextAt(plus(106)) }), []);
  // A reply to a message the owner wrote by hand can be fast.
  const manual = contextAt(plus(30), [sendRow('human_response_sent')]);
  assert.equal(manual[0].sequenceSend, undefined);
  assert.deepEqual(machineReplySignals({ occurredAt: plus(30), context: manual }), []);
  for (const [headers, signal] of [[{ 'x-autoreply': 'yes' }, 'autoreply_header'], [{ 'x-autorespond': 'x' }, 'autoreply_header'],
    [{ precedence: 'auto_reply' }, 'precedence_header'], [{ precedence: 'junk' }, 'precedence_header'],
    [{ 'return-path': '<>' }, 'null_return_path'], [{ 'auto-submitted': 'auto-replied; owner-email=x' }, 'auto_submitted_header']]) {
    assert.deepEqual(machineReplySignals({ headers }), [signal], JSON.stringify(headers));
  }
  assert.deepEqual(machineReplySignals({ headers: { precedence: 'bulk', 'return-path': '<pat@works.example>', 'auto-submitted': 'no' } }), []);
});

test('the Dec 11 notice classifies as an unmonitored mailbox with no model call', () => {
  const verdict = classifyScaleLabReply({ text: NOTICE, subject: 'Email not Monitored', occurredAt: plus(3), context: contextAt(plus(3)) });
  assert.equal(verdict.intent, 'contact_change');
  assert.equal(verdict.reason, 'mailbox_not_monitored');
  assert.deepEqual(verdict.machineSignals, ['instant_reply']);
  assert.equal(needsScaleLabModel(verdict, stripQuotedReply(NOTICE)), false);
  assert.equal(observationForIntent(verdict, classifyReplyText(stripQuotedReply(NOTICE))).genuineHuman, false);
});

test('timing marks a fast "reply" automated, but an opt-out still wins and a slow reply is a person', () => {
  const fastNo = classifyScaleLabReply({ text: 'Not interested.', occurredAt: plus(3), context: contextAt(plus(3)) });
  assert.equal(fastNo.intent, 'automated_acknowledgment');
  assert.equal(fastNo.reason, 'instant_reply');
  const slowNo = classifyScaleLabReply({ text: 'Not interested.', occurredAt: plus(600), context: contextAt(plus(600)) });
  assert.equal(slowNo.intent, 'explicit_rejection');
  assert.equal(slowNo.machineSignals, undefined);
  const fastStop = classifyScaleLabReply({ text: 'stop', occurredAt: plus(3), context: contextAt(plus(3)) });
  assert.equal(fastStop.intent, 'opt_out');
  const headerAck = classifyScaleLabReply({ text: 'Thanks for reaching out, we will reply within 2 business days.',
    headers: { 'x-autoreply': 'yes' }, occurredAt: plus(600), context: contextAt(plus(600)) });
  assert.equal(headerAck.intent, 'automated_acknowledgment');
  assert.equal(headerAck.reason, 'autoreply_header');
});

test('the observer records the Dec 11 notice as a contact change, never a human reply', async () => {
  const message = { id: 'in-1', threadId: 'T1', internalDate: String(Date.parse(plus(3))),
    payload: { mimeType: 'text/plain', body: { data: Buffer.from(NOTICE).toString('base64url') },
      headers: [{ name: 'From', value: lead.email }, { name: 'Subject', value: 'Email not Monitored' }] } };
  const plan = await planMailboxEvents({ observation: { messages: [message], unavailable: [] }, leads: [lead],
    activities: [{ ...sendRow(), metadata: JSON.stringify({ gmailThreadId: 'T1', senderInboxId: 'box', gmailMessageId: 'out-1',
      clientId: 'scalelab' }) }], now: new Date(plus(5)), senderInboxId: 'box', senderEmail: 'sam@seller.example',
    scaleLab: { mode: 'apply', since: Date.parse(SENT_AT) - 60000, owns: () => true } });
  const reply = plan.events.find(row => row.eventId === 'gmail-reply:in-1');
  assert.ok(reply, 'reply event recorded');
  const meta = JSON.parse(reply.metadata);
  assert.equal(reply.eventType, 'wrong_person_reply');
  assert.equal(reply.content, 'This email is not monitored.');
  assert.equal(meta.genuineHuman, false);
  assert.equal(meta.scalelabReply.intent, 'contact_change');
  assert.equal(meta.scalelabReply.requiresModel, false);
  assert.equal(meta.requiresHumanAttention, false);
});

// ── 3. The model may say "no person wrote this"; a sure decline is final ────
const modelContext = [{ id: 'turn1', actor: 'scalelab', text: 'We book meetings with employers for staffing agencies.' }];
const judge = (raw, current) => validateScaleLabModel({ confidence: 0.95, recommendation: 'human_review', buyerInterest: false,
  ...raw }, { current, context: modelContext, firstPass: {} });

test('the model can answer automated_acknowledgment, and it never texts', () => {
  assert.ok(MODEL_INTENTS.includes('automated_acknowledgment'));
  assert.ok(MODEL_INTENTS.includes('out_of_office'));
  const current = 'Your ticket #4471 has been received. An agent will respond shortly.';
  const verdict = judge({ intent: 'automated_acknowledgment', evidence: [{ ref: 'inbound', quote: 'Your ticket #4471 has been received.' }] }, current);
  assert.equal(verdict.intent, 'automated_acknowledgment');
  assert.equal(verdict.reason, 'model_identified_automated');
  assert.deepEqual(verdict.machineSignals, ['model_automated']);
  const record = { mode: 'apply', step: 'review', verdict, plan: { action: 'review', reason: 'automated_acknowledgment' } };
  assert.equal(fast.needsYouAlert(record, current, {}), false);
  // Below the floor it is not settled, and the downgrade keeps what it saw.
  const low = judge({ intent: 'automated_acknowledgment', confidence: 0.7, evidence: [{ ref: 'inbound', quote: 'Your ticket #4471 has been received.' }] }, current);
  assert.equal(low.reason, 'low_confidence');
});

test('a decline the model is sure of is final; a mixed decline stays in review', () => {
  const stop = judge({ intent: 'explicit_rejection', confidence: 0.99, evidence: [{ ref: 'inbound', quote: 'Stop' }] }, 'Stop sending these.');
  assert.equal(stop.intent, 'explicit_rejection');
  assert.equal(stop.reason, 'model_identified_decline');
  assert.equal(stop.confidence, 'high');
  const mixed = 'Not interested. What industries do you target anyway?';
  assert.equal(judge({ intent: 'explicit_rejection', evidence: [{ ref: 'inbound', quote: 'Not interested.' }] }, mixed).intent, 'unclear');
  assert.equal(judge({ intent: 'explicit_rejection', buyerInterest: true, evidence: [{ ref: 'inbound', quote: 'Stop' }] }, 'Stop.').intent, 'unclear');
  assert.equal(judge({ intent: 'explicit_rejection', recommendation: 'human_follow_up', evidence: [{ ref: 'inbound', quote: 'Stop' }] }, 'Stop.').intent, 'unclear');
  assert.equal(judge({ intent: 'explicit_rejection', confidence: 0.85, evidence: [{ ref: 'inbound', quote: 'Stop' }] }, 'Stop.').reason, 'low_confidence');
});

// ── 4. Text only with evidence of a person ──────────────────────────────────
const review = (verdict, extra = {}) => ({ action_id: 'a'.repeat(64), mode: 'apply', step: 'review', lead_id: lead.id,
  message_id: 'in-1', mailbox_id: 'box', received_at: plus(3), plan: { action: 'review', reason: verdict.intent },
  outcome: { reason: verdict.intent }, verdict, ...extra });

test('needs-you texts need a person: words of their own and no machine evidence', () => {
  const env = {};
  const person = { intent: 'unclear', reason: 'routing_evidence_insufficient:no_buyer_signal' };
  assert.equal(fast.needsYouAlert(review(person), 'Who is this?', env), true);
  // Dec 11: the stripped text was empty and the model never ran.
  assert.equal(fast.needsYouAlert(review({ intent: 'unclear', reason: 'thread_evidence_unavailable' }), '', env), false);
  assert.equal(fast.needsYouAlert(review(person), '   ', env), false);
  for (const reason of ['mailbox_not_monitored', 'contact_departed', 'automated_contact_change', 'model_identified_automated']) {
    assert.equal(fast.needsYouAlert(review({ intent: 'contact_change', reason }), 'Some text', env), false, reason);
  }
  assert.equal(fast.needsYouAlert(review({ ...person, machineSignals: ['instant_reply'] }), 'Who is this?', env), false);
  assert.equal(fast.needsYouAlert(review({ intent: 'explicit_rejection', reason: 'model_identified_decline' }), 'Stop.', env), false);
  // A buyer reply whose routing stopped still reaches the owner.
  assert.equal(fast.needsYouAlert(review({ intent: 'information_request', reason: 'verified_model_evidence' },
    { plan: { action: 'review', reason: 'board_identity_conflict' } }), 'Send info please.', env), true);
});

test('the Dec 11 shape queues no alert end to end', async () => {
  const verdict = classifyScaleLabReply({ text: NOTICE, subject: 'Email not Monitored', occurredAt: plus(3), context: contextAt(plus(3)) });
  const record = review(verdict);
  const store = { enqueue: async () => assert.fail('a machine notice must not be queued'), transition: async () => null };
  const queued = await queueRoutedReplies({ records: [record], leads: [lead],
    threads: new Map([[record.action_id, { threadId: 'T1', text: 'This email is not monitored.' }]]), store,
    now: new Date(plus(60)), env: { SCALELAB_FAST_REPLY_ENABLED: 'true', SCALELAB_REPLY_SMS_ENABLED: 'true' } });
  assert.deepEqual(queued, []);
});

// ── 5. Analytics shows the final verdict ────────────────────────────────────
function inbound({ messageId = 'in-1', canonicalState = 'needs_human', reason = 'scalelab_interpretation_pending',
  scalelabReply = { intent: 'unclear', requiresModel: true }, eventType = 'needs_human_reply', clientId = 'scalelab' } = {}) {
  return { eventId: `gmail-reply:${messageId}`, eventType, sourceLeadId: lead.id, leadId: `CE-${lead.id}`, email: lead.email,
    occurredAt: plus(600), content: 'x', metadata: JSON.stringify({ clientId, gmailMessageId: messageId, gmailThreadId: 'T1',
      senderInboxId: 'box', canonicalState, reason, genuineHuman: true, scalelabReply, scalelabMode: 'apply' }) };
}
const candidate = { id: 'c'.repeat(64), leadId: lead.id, messageId: 'in-1', eventId: 'gmail-reply:in-1', at: plus(600) };
const stateOf = row => JSON.parse(row.metadata).canonicalState;

test('a final model verdict replaces the pending reading in Analytics; an unsettled one does not', () => {
  const decline = { source: 'haiku', intent: 'explicit_rejection', reason: 'model_identified_decline', modelConfidence: 0.99 };
  const row = verdictActivity(candidate, decline, lead);
  assert.equal(row.eventType, VERDICT_EVENT);
  assert.doesNotMatch(row.eventType, /reply/);
  assert.equal(JSON.parse(row.metadata).canonicalState, 'negative');
  assert.equal(verdictActivity(candidate, { source: 'haiku', intent: 'unclear', reason: 'low_confidence' }, lead), null);
  assert.equal(verdictActivity(candidate, { intent: 'pricing_request' }, lead), null, 'rule verdicts are already on the event');

  const [pending] = applyScaleLabVerdictsToReplyEvidence([inbound()]);
  assert.equal(stateOf(pending), 'needs_human');
  const [settled] = applyScaleLabVerdictsToReplyEvidence([inbound(), row]);
  assert.equal(stateOf(settled), 'negative');
  assert.equal(JSON.parse(settled.metadata).reason, 'explicit_rejection');
  assert.equal(JSON.parse(settled.metadata).observerCanonicalState, 'needs_human');
  assert.equal(categoryFromEvidence(lead, [inbound(), row]), 'negative');
  assert.equal(categoryFromEvidence(lead, [inbound()]), 'needs_human');
  const automated = verdictActivity(candidate, { source: 'haiku', intent: 'automated_acknowledgment', reason: 'model_identified_automated' }, lead);
  assert.equal(categoryFromEvidence(lead, [inbound(), automated]), 'automated_reply');
});

test('a rule verdict the router acted on is what Analytics shows; other clients are untouched', () => {
  const pricing = inbound({ scalelabReply: { intent: 'pricing_request', requiresModel: false } });
  assert.equal(stateOf(applyReplyDecisionsToReplyEvidence([pricing])[0]), 'positive');
  const pitch = inbound({ scalelabReply: { intent: 'reverse_pitch', requiresModel: false }, reason: 'reverse_pitch' });
  assert.equal(stateOf(applyScaleLabVerdictsToReplyEvidence([pitch])[0]), 'negative');
  const managed = inbound({ clientId: 'jole', scalelabReply: { intent: 'pricing_request', requiresModel: false } });
  const input = [managed];
  assert.equal(applyScaleLabVerdictsToReplyEvidence(input), input);
  // A human classification override still wins.
  const override = { eventId: 'ovr-1', eventType: 'reply_classification_override', sourceLeadId: lead.id, leadId: `CE-${lead.id}`,
    occurredAt: plus(900), metadata: JSON.stringify({ leadId: lead.id, status: 'active', at: plus(900), by: 'owner',
      previous: { state: 'negative' }, next: { state: 'positive', reason: 'manual' } }) };
  const decline = verdictActivity(candidate, { source: 'haiku', intent: 'explicit_rejection', reason: 'model_identified_decline' }, lead);
  assert.equal(categoryFromEvidence(lead, [inbound(), decline]), 'negative');
  assert.equal(categoryFromEvidence(lead, [inbound(), decline, override]), 'positive');
});

test('the routing pass records a final model verdict once and never fails over it', async () => {
  const firstPass = { version: 'scalelab_reply_v1', intent: 'unclear', requiresModel: true };
  const event = { eventId: 'gmail-reply:in-1', eventType: 'needs_human_reply', sourceLeadId: lead.id, leadId: `CE-${lead.id}`,
    email: lead.email, occurredAt: plus(600), content: 'Stop sending these.', metadata: JSON.stringify({ clientId: 'scalelab',
      matchedColdEmailId: lead.id, gmailMessageId: 'in-1', gmailThreadId: 'T1', senderInboxId: 'box', scalelabReply: firstPass,
      scalelabMode: 'apply' }) };
  const run = async ({ publishVerdict, classify }) => {
    let record;
    const errors = [];
    await runScaleLabReplyRouting({ config: { mode: 'apply', since: Date.parse(SENT_AT) - 1000 }, activities: [event], leads: [lead],
      owns: () => true, readState: async () => ({ lead, current: 'Stop sending these.', context: modelContext, boards: [], suppressed: new Set() }),
      store: { listSince: async () => [], claimClassification: async () => ({ acquired: true, record: { status: 'pending' } }),
        finishClassification: async (_, verdict) => verdict, record: async (_, plan) => { record = { plan, step: 'planned' }; return record; },
        get: async () => record, advance: async (_, step, outcome) => { record = { ...record, step, outcome }; return record; } },
      classify, hold: assert.fail, appendCard: assert.fail, publishTask: assert.fail, publishVerdict,
      onError: (_, error) => errors.push(error.message), now: new Date(plus(700)) });
    return { record, errors };
  };
  const decline = async () => judge({ intent: 'explicit_rejection', confidence: 0.99, evidence: [{ ref: 'inbound', quote: 'Stop' }] }, 'Stop sending these.');
  const published = [];
  const { record } = await run({ publishVerdict: async row => { published.push(row); }, classify: decline });
  assert.equal(record.step, 'review');
  assert.equal(record.plan.reason, 'explicit_rejection');
  assert.equal(published.length, 1);
  assert.equal(JSON.parse(published[0].metadata).intent, 'explicit_rejection');
  // A failed append is logged; routing still finishes.
  const failed = await run({ publishVerdict: async () => { throw new Error('sheets down'); }, classify: decline });
  assert.equal(failed.record.step, 'review');
  assert.match(failed.errors[0], /verdict not recorded: sheets down/);
  // A downgraded verdict adds nothing to record.
  const none = [];
  await run({ publishVerdict: async row => { none.push(row); }, classify: async () => judge({ intent: 'unclear',
    evidence: [{ ref: 'inbound', quote: 'Stop sending these.' }] }, 'Stop sending these.') });
  assert.equal(none.length, 0);
});
