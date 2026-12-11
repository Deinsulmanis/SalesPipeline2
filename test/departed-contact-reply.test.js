'use strict';

// A "this person has left" mailbox notice is a contact change, not a referral.
//
// Production case (2026-12-10, a Campaign 4 lead): Email 1 was answered four
// seconds later by a mailbox notice saying the contact had moved on from the
// company as of January, that all mail is forwarded to the Controller, and
// giving two other addresses. The forwarding line plus the addresses read as a
// human referral (decision_maker_contact_supplied): an urgent watchdog alert,
// a "needs you" text and a pending reply-queue item, for a machine message.
// The message shape below keeps that structure with fictional names and domains.

const test = require('node:test');
const assert = require('node:assert/strict');
const { REPLY_STATE, AUTOMATED_SUBTYPE, NEEDS_HUMAN_REASON, classifyReplyText } = require('../integrations/canonical-reply');
const { classifyScaleLabReply, observationForIntent } = require('../integrations/scalelab-response-classification');
const { needsScaleLabModel } = require('../integrations/scalelab-reply-haiku');
const fast = require('../integrations/scalelab-fast-reply');
const { deriveAutomationOwnership, OWNER, BLOCKED_BY } = require('../integrations/automation-ownership');
const { deriveOperationalAction, REPLY_ACTION } = require('../integrations/reply-operations');
const { orphanedHumanReplies } = require('../integrations/reply-watchdog');
const { planMailboxEvents } = require('../integrations/mailbox-observation-events');

const CURRENT = 'jordanp@fixture-services.test';
const DEPARTED = 'Thank you for your email.\n\nPlease note that Jordan Pike has moved on from Fixture Services Inc as of 01/24/26. '
  + 'All emails are being forwarded to Robin Hale, Controller.\n\nFor general assistance with HR and payroll, please contact '
  + 'Robin Hale (rhale@fixture-services.test) or Casey Moss (cmoss@fixture-services.test).\n\nThank you,\nFixture Services Inc';
const SUBJECT = 'Re: Employer accounts for Fixture Services';

test('the production departure notice is a contact change, not a human referral', () => {
  const result = classifyReplyText(DEPARTED, { subject: SUBJECT, currentEmail: CURRENT });
  assert.equal(result.state, REPLY_STATE.CONTACT_CHANGE_REVIEW);
  assert.equal(result.subtype, AUTOMATED_SUBTYPE.CONTACT_DEPARTED);
  assert.notEqual(result.reason, NEEDS_HUMAN_REASON.DECISION_MAKER_CONTACT_SUPPLIED);
  assert.equal(result.genuineHuman, false, 'a mailbox wrote this, not a person');
  assert.deepEqual(result.signals, ['departed:moved_on', 'notice:mail_forwarded']);
  assert.equal(result.classifierVersion, 'reply_v5_unmonitored_mailbox');
});

test('the forwarding address is evidence only: never a proposed new address for this lead', () => {
  const result = classifyReplyText(DEPARTED, { subject: SUBJECT, currentEmail: CURRENT });
  assert.equal(result.proposedEmail, null, 'the address belongs to another person');
  assert.equal(result.suppliedContact, 'rhale@fixture-services.test');
  assert.equal(result.identityMutationAllowed, false);
});

test('ScaleLab reads it as contact_change / contact_departed, with no model call and no needs-you alert', () => {
  const verdict = classifyScaleLabReply({ text: DEPARTED, subject: SUBJECT, currentEmail: CURRENT });
  assert.equal(verdict.intent, 'contact_change');
  assert.equal(verdict.reason, 'contact_departed');
  assert.equal(needsScaleLabModel(verdict, DEPARTED), false);
  const baseline = classifyReplyText(DEPARTED, { subject: SUBJECT, currentEmail: CURRENT });
  assert.equal(observationForIntent(verdict, baseline).state, REPLY_STATE.CONTACT_CHANGE_REVIEW);
  const review = { action_id: 'a'.repeat(64), mode: 'apply', step: 'review', verdict,
    plan: { action: 'review', reason: 'contact_change' }, outcome: { reason: 'contact_change' } };
  assert.equal(fast.needsYouAlert(review, DEPARTED, {}), false);
  // A real referral still alerts, exactly as before.
  const referral = { ...review, verdict: { intent: 'referral', reason: 'decision_maker_referral' },
    plan: { action: 'review', reason: 'referral' }, outcome: { reason: 'referral' } };
  assert.equal(fast.needsYouAlert(referral, 'Please talk to our owner, Sam.', {}), true);
});

test('the lead stops: human-owned contact-change review, no cold step or sequence', () => {
  const lead = { id: 'L', company: 'Fixture Services', email: CURRENT, stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', notes: '' };
  const result = classifyReplyText(DEPARTED, { subject: SUBJECT, currentEmail: CURRENT });
  const event = { eventId: 'gmail-reply:m1', sourceLeadId: 'L', leadId: 'CE-L', eventType: 'wrong_person_reply',
    occurredAt: '2026-12-10T15:35:03.000Z', metadata: JSON.stringify({ gmailMessageId: 'm1', canonicalState: result.state,
      subtype: result.subtype, genuineHuman: false, suppliedContact: result.suppliedContact, proposedEmail: null }) };
  const own = deriveAutomationOwnership(lead, { activities: [event], suppressionReason: () => null,
    sendingEnabled: true, coldCadenceDue: true });
  assert.equal(own.owner, OWNER.HUMAN);
  assert.equal(own.blockedBy, BLOCKED_BY.CONTACT_CHANGE_REVIEW);
  assert.equal(own.sendAllowed, false);
  assert.equal(own.sequenceAllowed, false);
  assert.equal(own.evidence.proposedEmail, null, 'nothing to redirect a send to');
  const action = deriveOperationalAction(lead, { activities: [event] });
  assert.equal(action.action, REPLY_ACTION.CONTACT_CHANGE_REVIEW);
  assert.match(action.reason, /contact has left the company/);
});

test('the watchdog does not raise an urgent alert for it', () => {
  const lead = { id: 'lead-d', company: 'Fixture Services', email: CURRENT, clientId: 'scalelab',
    leadNiche: 'industrial_staffing', stage: 'Contacted', notes: '' };
  const reply = (meta, eventType) => ({ eventId: 'gmail-reply:gm-d', sourceLeadId: 'lead-d', leadId: 'CE-lead-d', eventType,
    occurredAt: '2026-12-10T15:35:03.000Z', metadata: JSON.stringify({ gmailMessageId: 'gm-d', gmailThreadId: 't-d',
      senderInboxId: 'merrick', ...meta }) });
  const now = '2026-12-10T16:00:00.000Z';
  assert.equal(orphanedHumanReplies({ leads: [lead], now, activities: [reply({ canonicalState: 'contact_change_review',
    subtype: 'contact_departed', genuineHuman: false }, 'wrong_person_reply')] }).length, 0);
  // The same message as it was classified before this fix did alert.
  assert.equal(orphanedHumanReplies({ leads: [lead], now, activities: [reply({ canonicalState: 'needs_human',
    reason: 'decision_maker_contact_supplied', genuineHuman: true }, 'needs_human_reply')] }).length, 1);
});

test('through the mailbox observer: one wrong_person_reply event, no human attention, no suppression', async () => {
  const lead = { id: 'lead-1', clientId: 'scalelab', company: 'Fixture Services', email: CURRENT,
    stage: 'Contacted', emailStatus: 'emailed', notes: '', lastEmailedAt: '2026-12-10T15:34:59.000Z' };
  const at = '2026-12-10T15:35:03.000Z';
  const observation = { unavailable: [], messages: [{ id: 'm1', threadId: 't1', internalDate: String(Date.parse(at)),
    payload: { mimeType: 'text/plain', body: { data: Buffer.from(DEPARTED).toString('base64url') },
      headers: [{ name: 'From', value: CURRENT }, { name: 'Subject', value: SUBJECT }] } }] };
  const sent = { sourceLeadId: lead.id, leadId: `CE-${lead.id}`, eventId: 'outbound', eventType: 'initial_email_sent',
    occurredAt: '2026-12-10T15:34:59.000Z', email: CURRENT, content: 'Is bringing in more employer accounts a focus right now?',
    metadata: JSON.stringify({ senderInboxId: 'scale-mailbox', gmailThreadId: 't1', gmailMessageId: 'out-1', clientId: 'scalelab' }) };
  const plan = await planMailboxEvents({ observation, leads: [lead], activities: [sent], now: new Date('2026-12-10T15:36:00.000Z'),
    senderInboxId: 'scale-mailbox', senderEmail: 'seller@example.com',
    scaleLab: { mode: 'apply', since: Date.parse('2026-12-01T00:00:00.000Z'), owns: () => true } });
  const replies = plan.events.filter(row => row.eventId === 'gmail-reply:m1');
  assert.equal(replies.length, 1);
  const meta = JSON.parse(replies[0].metadata);
  assert.equal(replies[0].eventType, 'wrong_person_reply');
  assert.equal(meta.canonicalState, REPLY_STATE.CONTACT_CHANGE_REVIEW);
  assert.equal(meta.subtype, 'contact_departed');
  assert.equal(meta.genuineHuman, false);
  assert.equal(meta.requiresHumanAttention, false);
  assert.equal(meta.scalelabReply.intent, 'contact_change');
  assert.equal(meta.autoSendAllowed, false);
  assert.equal(meta.identityMutationAllowed, false);
  assert.equal(plan.suppressions.length, 0, 'a departure is not an opt-out');
});

test('departure wording in other shapes, including an Outlook "Automatic reply" subject', () => {
  const cases = [
    ['Jordan is no longer with the company. Please contact Robin Hale at rhale@fixture-services.test.', {}],
    ['Jordan Pike no longer works here. For any questions, email office@fixture-services.test.', {}],
    ['Jordan Pike has left Fixture Services effective Jan 24. Your message has been forwarded to the office manager.', {}],
    ['Jordan has left the company. In her absence please reach out to hr@fixture-services.test.', { subject: 'Automatic reply: Employer accounts' }],
  ];
  for (const [text, extra] of cases) {
    const result = classifyReplyText(text, { currentEmail: CURRENT, ...extra });
    assert.equal(result.subtype, AUTOMATED_SUBTYPE.CONTACT_DEPARTED, text);
    assert.equal(classifyScaleLabReply({ text, currentEmail: CURRENT, ...extra }).intent, 'contact_change', text);
  }
});

test('refusals, opt-outs, buyers, questions and absences are never read as a departure', () => {
  const notDeparted = (text, extra = {}) => {
    const result = classifyReplyText(text, { currentEmail: CURRENT, ...extra });
    assert.notEqual(result.subtype, AUTOMATED_SUBTYPE.CONTACT_DEPARTED, text);
    return result;
  };
  // An opt-out wins, even inside a departure notice.
  assert.equal(notDeparted('Jordan has moved on from the company as of 01/24/26. Please remove us from your mailing list.').reason,
    'unsubscribe_request');
  assert.equal(classifyScaleLabReply({ text: 'Jordan has moved on from the company as of 01/24/26. Please remove us from your mailing list.' }).intent,
    'opt_out');
  // A successor who is interested is a buyer, not a mailbox notice.
  assert.equal(notDeparted('Jordan has left the company, I took over his accounts. Please send pricing to me directly.').state,
    REPLY_STATE.POSITIVE);
  assert.notEqual(classifyScaleLabReply({ text: 'Our recruiter has left the company. Can you call me to talk this week? Please contact me at 555-0100.' }).intent,
    'contact_change');
  // A refusal is a refusal.
  notDeparted('We have moved on to another vendor, thanks.');
  notDeparted('We no longer work with agencies. Please contact someone else.');
  // The contact's own out-of-office stays an out-of-office.
  assert.equal(notDeparted('I am out of the office until Monday. Jane has left the company; please contact Bob at bob@fixture-services.test.').state,
    REPLY_STATE.AUTOMATED_REPLY);
  // A departure with no notice line around it is left to the ordinary rules.
  notDeparted('Jordan has left the company.');
  // A human referral with an address is unchanged.
  assert.equal(notDeparted('I will forward this to our owner. You can reach him at owner@fixture-services.test.').reason,
    NEEDS_HUMAN_REASON.DECISION_MAKER_CONTACT_SUPPLIED);
  // "has left" about something other than the company.
  notDeparted('Robin has left early today. Please contact us tomorrow.');
});
