'use strict';

// Re-engagement Staffing Campaign replies (owner request 2026-12-11, "#4"):
// "more info" and "yes" are interested and go to a person; "no" is the
// existing negative close. Recognition reads only the prospect's own words and
// only a bare answer; opt-outs and rejections are never relabelled; nothing
// for this campaign is answered automatically. Invented leads and replies.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  INTENT, reengagementReplyIntent, overlayReengagementReply, reengagementHumanReplyReason, reengagementReplyPolicy,
} = require('../integrations/reengagement-staffing-replies');
const { interpretInboundReply, CLASSIFICATION_SOURCE } = require('../integrations/reply-decision');
const { classifyReplyText } = require('../integrations/canonical-reply');
const { classifyReplyDetailed, deterministicReplyCategory } = require('../integrations/reply-classifier');
const { rsLead } = require('../test-support/reengagement-staffing-fixture');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const NOW = new Date('2027-01-12T18:05:00.000Z');
const message = { messageId: 'gm-r1', threadId: 'thr-r1', subject: 'Re: employer meetings in q1', occurredAt: '2027-01-12T18:00:00.000Z' };

async function interpret(lead, text) {
  const ruleCanonical = classifyReplyText(text, { subject: message.subject, currentEmail: lead.email, now: message.occurredAt });
  return interpretInboundReply({
    lead, message, replyText: text, ruleCanonical, maySend: true, now: NOW, ruleCategory: deterministicReplyCategory,
    classify: () => classifyReplyDetailed({ lead, subject: message.subject, plainTextReply: text, apiKey: '', createMessage: undefined, messageId: message.messageId }),
  });
}

test('RSR1. the bare answers the copy asks for, with a greeting or a signature around them', () => {
  const cases = {
    [INTENT.MORE_INFO]: ['more info', 'More info.', 'more info please', 'Hi Deins,\n\nmore info\n\nPat Lee\nOwner, Fixture Staff\n(555) 010-0000',
      'send me more information', 'yes more info thanks', 'More details please\n\nSent from my iPhone'],
    [INTENT.YES]: ['yes', 'Yes!', 'yes it is', 'Yep', 'absolutely', 'Hello,\nyes\nPat', 'yes please'],
    [INTENT.NO]: ['no', 'No.', 'no thanks', 'Nope', 'not a priority', 'not interested', 'Hi,\n\nno\n\nPat Lee'],
  };
  for (const [intent, replies] of Object.entries(cases)) {
    for (const reply of replies) assert.equal(reengagementReplyIntent(reply), intent, JSON.stringify(reply));
  }
});

test('RSR2. anything more than the bare answer, or any quoted text, is not recognised and goes to a person', () => {
  for (const reply of [
    '', 'maybe', 'yes, but what does it cost?', 'no, not until march', 'yes\nwhat do you charge for this?',
    'more info on pricing would help, we already use a vendor for this and want to compare', 'yes\n> reply "more info" and i\'ll show you',
    'no\nOn Tue, Jan 12, 2027 at 9:00 AM Deins wrote:', 'who is this?', 'yes we are hiring', 'not right now but maybe later',
    'yes\n' + Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n'),
    // An opt-out or an objection after the answer is never a signature (review 2026-12-11).
    'yes\nno more emails', 'Yes\nStop', 'yes\nnever contact me again', 'Yes\nLeave me alone', 'Sure\nwrong person',
    'no\nno more emails', 'yes\ntake me off your list', 'more info\nbut not now', 'yes\nplease don\u2019t email me', 'yes\nunsubscribe',
  ]) assert.equal(reengagementReplyIntent(reply), '', JSON.stringify(reply));
  // A real signature still passes.
  assert.equal(reengagementReplyIntent('yes\n\nPat Lee | Branch Manager\nFixture Staff, Columbus OH\nOffice 555-010-0000\nfixturestaff.example'), 'yes');
});

test('RSR3. the overlay: only for this campaign, never over an opt-out or a rejection', () => {
  const lead = rsLead();
  const more = overlayReengagementReply({ text: 'more info', lead, classification: 'QUESTION' });
  assert.deepEqual([more.classification, more.intent, more.confidence, more.canonical.state], ['INTERESTED', 'more_info', 95, 'positive']);
  const yes = overlayReengagementReply({ text: 'yes', lead, classification: 'NEEDS_HUMAN' });
  assert.deepEqual([yes.classification, yes.intent], ['INTERESTED', 'yes']);
  const no = overlayReengagementReply({ text: 'no', lead, classification: 'NEEDS_HUMAN' });
  assert.deepEqual([no.classification, no.intent, no.canonical.state], ['NOT_INTERESTED', 'no', 'negative']);
  assert.equal(overlayReengagementReply({ text: 'yes', lead, classification: 'UNSUBSCRIBE' }), null);
  assert.equal(overlayReengagementReply({ text: 'more info', lead, classification: 'NOT_INTERESTED' }), null);
  assert.equal(overlayReengagementReply({ text: 'maybe later', lead, classification: 'NEEDS_HUMAN' }), null);
  // Only an open label is relabelled: a wrong person, an already-handled note, an auto-reply or a meeting request keeps its own.
  for (const upstream of ['WRONG_PERSON', 'ALREADY_HANDLED', 'OUT_OF_OFFICE', 'MEETING_REQUEST', 'SOMETHING_NEW']) {
    assert.equal(overlayReengagementReply({ text: 'yes', lead, classification: upstream }), null, upstream);
    assert.equal(overlayReengagementReply({ text: 'no', lead, classification: upstream }), null, upstream);
  }
  for (const upstream of ['', 'NEEDS_HUMAN', 'QUESTION', 'INTERESTED', 'SEND_INFO']) {
    assert.equal(overlayReengagementReply({ text: 'more info', lead, classification: upstream })?.intent, 'more_info', upstream);
  }
  const v1 = { id: 'v1fx', email: 'lee@v1fixture.example', campaign: 'Industrial Staffing Agency', notes: '' };
  assert.equal(overlayReengagementReply({ text: 'yes', lead: v1, classification: 'NEEDS_HUMAN' }), null, 'other campaigns are unchanged');
});

test('RSR4. through the reply pass: the overlay decides "more info", "yes" and "no"; an opt-out stays an opt-out', async () => {
  const lead = rsLead();
  const more = await interpret(lead, 'more info');
  assert.equal(more.overlay.source, CLASSIFICATION_SOURCE.REENGAGEMENT_OVERLAY);
  assert.equal(more.decision.finalClassification, 'INTERESTED');
  const no = await interpret(lead, 'no thanks');
  assert.equal(no.decision.finalClassification, 'NOT_INTERESTED');
  const optOut = await interpret(lead, 'unsubscribe');
  assert.equal(optOut.decision.finalClassification, 'UNSUBSCRIBE');
  assert.equal(optOut.overlay, null);
  for (const reply of ['yes, but what does it cost?', 'Sure\nwrong person', 'yes\nno more emails', 'Yes\nLeave me alone']) {
    const result = await interpret(lead, reply);
    assert.notEqual(result.overlay?.source, CLASSIFICATION_SOURCE.REENGAGEMENT_OVERLAY, reply);
    assert.notEqual(result.decision.finalClassification, 'INTERESTED', reply);
  }
});

test('RSR5. the policy: every automated response for this campaign becomes human review with the next step', () => {
  const lead = rsLead();
  const auto = { action: 'SEND_INFO', send: true, reason: 'auto' };
  const more = reengagementReplyPolicy(lead, auto, { intent: INTENT.MORE_INFO });
  assert.deepEqual([more.action, more.send], ['HUMAN_REVIEW', false]);
  assert.match(more.reason, /how many employers are hiring their roles in columbus/);
  assert.match(reengagementReplyPolicy(lead, auto, { intent: INTENT.YES }).reason, /book the call/);
  assert.match(reengagementReplyPolicy(lead, auto).reason, /answered by a person/);
  const noSend = { action: 'CLOSE', send: false, reason: 'negative' };
  assert.equal(reengagementReplyPolicy(lead, noSend), noSend, 'a non-send policy is untouched');
  const v1 = { id: 'v1fx', email: 'lee@v1fixture.example', campaign: 'Industrial Staffing Agency', notes: '' };
  assert.equal(reengagementReplyPolicy(v1, auto), auto, 'other campaigns are unchanged');
  assert.match(reengagementHumanReplyReason(lead, ''), /no automated response is approved/);
});

test('RSR6. wiring: the reply pass, the question auto-answer and the positive automation all hand this campaign to a person', () => {
  const decision = read('integrations/reply-decision.js');
  assert.match(decision, /const reengagement = overlayReengagementReply\(\{ text: replyText, lead, classification: upstream \}\);/);
  assert.ok(decision.indexOf('overlayReengagementReply({') < decision.indexOf('overlayStaffingReplyClassification({ text: replyText'));
  const agent = read('outreach-agent.js');
  // A question becomes a draft for a person, unless the lead is suppressed in its own right (then blocked, as before).
  assert.match(agent, /if \(mode === 'auto' && isReengagementStaffingMarked\(lead\)\s*&& !sendSuppressionReason\(lead, \{ suppressedEmails: SUPPRESSED_EMAILS \}\)\) \{\s*mode = 'draft';\s*gateCode = 'reengagement_staffing_reply_by_person';/);
  assert.match(agent, /policy = reengagementReplyPolicy\(lead, policy, \{ intent: overlay\?\.intent \|\| '' \}\);/);
});
