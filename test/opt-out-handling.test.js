'use strict';

// Opt-out handling (owner request 2026-11-29).
//
// Production, October to November 2026: four prospects asked us to stop and
// were not suppressed, because the deterministic rule knew "unsubscribe" and
// "remove me" but not the shapes they actually sent:
//
//   "unsuscribe"                                        (a typo)
//   "STOP\nTom Gillis\nWestern Refractory Construction"  (a bare command and a signature)
//   "stop\n\nRegards,\n\n*Justin Sofman*\n..."            (the same)
//   "Stop Sent from my iPhone"                          (iPhone Mail: HTML only, flattened)
//
// Each fell through to "needs human" and no Suppression row was written. The
// fixtures below keep those exact words; names and addresses are placeholders.
//
// Rules under test:
//   1. these are an unsubscribe, decided before any model is asked;
//   2. an unsubscribe is a global suppression, ends the sequence and is never answered;
//   3. "stop" inside a sentence, and our own quoted footer, are not an opt-out;
//   4. the reply watchdog treats an archived lead, a hand-corrected classification
//      and a suppressed lead as a disposition, and marks earlier alerts resolved;
//   5. the stored-reply scan is read only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  classifyReplyText, explicitOptOutSignal, bareOptOutCommand, isUnsubscribeTypo,
  hasExplicitUnsubscribePhrase, hasExplicitNegativePhrase, REPLY_STATE,
} = require('../integrations/canonical-reply');
const { deterministicReplyCategory, failSafeReplyCategory, classifyReplyDetailed } = require('../integrations/reply-classifier');
const { interpretInboundReply, ROUTE } = require('../integrations/reply-decision');
const {
  recordedTerminalReply, terminalIntentFromText, shouldCallReplyModel, suppressionForCanonical,
} = require('../integrations/inbound-reply-guard');
const { planMailboxEvents, ownReplyText } = require('../integrations/mailbox-observation-events');
const { classifyScaleLabReply, observationForIntent } = require('../integrations/scalelab-response-classification');
const { needsScaleLabModel } = require('../integrations/scalelab-reply-haiku');
const { evaluateFreshSendSafety } = require('../integrations/send-safety-revalidate');
const { sendSuppressionReason } = require('../integrations/pipeline-state');
const {
  orphanedHumanReplies, watchedHumanReplies, resolvedWatchdogAlerts, watchdogAlertEvent, watchdogResolutionEvent,
  DISPOSITION, RESOLVED_EVENT,
} = require('../integrations/reply-watchdog');
const { scanStoredOptOuts } = require('../integrations/opt-out-scan');

const root = path.join(__dirname, '..');
const b64 = text => Buffer.from(text, 'utf8').toString('base64url');
const SUBJECT = 'Re: More employer accounts for Fixture Staffing';
const isOptOut = (text, options = {}) => classifyReplyText(text, options).reason === 'unsubscribe_request';

// The four production messages, as stored.
const PRODUCTION = {
  typo: 'unsuscribe',
  stopWithSignature: 'STOP\nPat Fixture\nFixture Refractory Construction',
  stopWithRegards: 'stop\n\nRegards,\n\n*Pat Fixture*\nCo-Founder of Fixture Placement Recruiting\n*5.0* ★★★★★ *Google Reviews*\n*Next Personal Days Off: Major Holidays*',
  iphone: 'Stop Sent from my iPhone',
};

// ── 1. The rule ──────────────────────────────────────────────────────────────

test('O1. the four production messages are an unsubscribe', () => {
  for (const [name, text] of Object.entries(PRODUCTION)) {
    const verdict = classifyReplyText(text, { subject: SUBJECT });
    assert.equal(verdict.state, REPLY_STATE.NEGATIVE, name);
    assert.equal(verdict.reason, 'unsubscribe_request', name);
    assert.equal(verdict.confidence, 'high', name);
    assert.equal(deterministicReplyCategory(text, { subject: SUBJECT }), 'UNSUBSCRIBE', name);
    assert.equal(failSafeReplyCategory(text, { subject: SUBJECT }), 'UNSUBSCRIBE', name);
    assert.equal(hasExplicitUnsubscribePhrase(text, { subject: SUBJECT }), true, name);
    assert.equal(hasExplicitNegativePhrase(text, { subject: SUBJECT }), false, `${name}: an opt-out is not a mere rejection`);
  }
  assert.equal(explicitOptOutSignal(PRODUCTION.typo), 'unsubscribe_misspelled');
  assert.equal(explicitOptOutSignal(PRODUCTION.stopWithSignature), 'bare_stop');
  assert.equal(explicitOptOutSignal(PRODUCTION.stopWithRegards), 'bare_stop');
  assert.equal(explicitOptOutSignal(PRODUCTION.iphone), 'bare_stop');
});

test('O2. "stop" and "remove" alone are an opt-out, case-insensitive, with or without a signature', () => {
  const messages = [
    'STOP', 'stop', 'Stop.', 'Stop!', 'STOP!!!', '*STOP*', 'Please stop', 'stop please', 'Stop it', 'pls stop', 'Stop. Thanks',
    'Stop\nSent from my iPhone', 'Stop Sent from my iPhone', 'STOP\r\n\r\nSent from my Galaxy',
    'Stop\nGet Outlook for iOS<https://aka.ms/o0ukef>', 'Hello,\nStop\nThanks',
    'Remove', 'remove', 'REMOVE.', 'Please remove', 'Remove\nSent from my iPhone', 'Remove\nPat Fixture\nOffice Manager',
  ];
  for (const text of messages) assert.equal(isOptOut(text, { subject: SUBJECT }), true, JSON.stringify(text));
  assert.equal(bareOptOutCommand('Remove\nPat Fixture'), 'bare_remove');
  assert.equal(bareOptOutCommand('STOP'), 'bare_stop');
});

test('O3. the named phrases are an opt-out anywhere in the prospect\'s words', () => {
  const messages = [
    'stop emailing', 'Stop emailing me', 'Please stop e-mailing us', 'stop spamming', 'Stop sending me emails',
    'stop sending these', 'please stop sending me these emails', 'remove me', 'Remove me please',
    'Please remove me from your list', 'Remove from list', 'remove from your mailing list', 'Please remove my email',
    'please remove this email from your list', 'unsubscribe', 'Unsubscribe', 'UNSUBSCRIBE', 'Unsubscribe Pat Fixture',
    'opt out', 'Opt-out', 'optout', 'opting out', 'please opt me out', 'take me off', 'Take me off your list',
    'take my name off', 'Not interested. Take me off.',
  ];
  for (const text of messages) assert.equal(isOptOut(text, { subject: SUBJECT }), true, JSON.stringify(text));
});

test('O4. misspellings and variants of "unsubscribe" are an opt-out', () => {
  for (const word of ['unsuscribe', 'unsubcribe', 'unsubscibe', 'unsubsribe', 'unsubscrbe', 'Unsuscribe', 'UNSUBCRIBE', 'unsubscirbe']) {
    assert.equal(isUnsubscribeTypo(word), true, word);
    assert.equal(isOptOut(word, { subject: SUBJECT }), true, word);
    assert.equal(isOptOut(`Please ${word} me. Thanks`, { subject: SUBJECT }), true, word);
  }
  for (const text of ['un-subscribe', 'Un-Subscribe me', 'un subscribe', 'unsub', 'Unsubscribed', 'unsubscribing now']) {
    assert.equal(isOptOut(text, { subject: SUBJECT }), true, text);
  }
  // A word must start "un" or "us" and be within two edits: nothing ordinary qualifies.
  for (const word of ['subscribe', 'subscribed', 'subscriber', 'describe', 'unsure', 'understand', 'unscheduled', 'substitute', 'unsubstantiated']) {
    assert.equal(isUnsubscribeTypo(word), false, word);
  }
});

test('O5. "stop" and "remove" inside a sentence are not an opt-out', () => {
  const messages = [
    'Stop by our office on Tuesday and we can talk', 'Could you stop by next week?',
    'We had to stop hiring in Q3, but send me pricing', 'We stopped using agencies last year',
    'We had to stop sending candidates to that client', 'It is hard to stop a moving train',
    'Non-stop growth here, let us talk', 'Our one-stop shop does this in house',
    'Can you remove the second paragraph and resend?', 'I never subscribed to this, who are you?',
    'Subscribe me to your newsletter', 'Yes, I am interested.', 'Send me your rate sheet and I will review.',
    'I am not the guy', 'Right now we are in pretty good shape.  Thanks for checking', 'Thanks',
    'If you only get paid for meetings I would like more info please',
    // A bare first line followed by more than a signature is a message, not a command.
    `Stop\n${'We reviewed this internally and have several follow-up points to raise with you. '.repeat(12)}`,
  ];
  for (const text of messages) {
    assert.equal(explicitOptOutSignal(text, { subject: SUBJECT }), '', JSON.stringify(text.slice(0, 60)));
    assert.equal(isOptOut(text, { subject: SUBJECT }), false, JSON.stringify(text.slice(0, 60)));
  }
  // A rejection that is not an opt-out keeps its own category.
  const rejection = classifyReplyText('Please stop contacting me', { subject: SUBJECT });
  assert.equal(rejection.reason, 'explicit_rejection');
});

test('O6. the subject counts as a bare command only when there is no body', () => {
  assert.equal(explicitOptOutSignal('', { subject: 'STOP' }), 'bare_stop');
  assert.equal(explicitOptOutSignal('', { subject: 'Re: Remove' }), 'bare_remove');
  assert.equal(explicitOptOutSignal('', { subject: 'Re: Stop losing candidates to faster agencies' }), '');
  assert.equal(explicitOptOutSignal('Sure, call me tomorrow', { subject: 'stop' }), '');
  assert.equal(explicitOptOutSignal('', { subject: SUBJECT }), '');
  assert.equal(explicitOptOutSignal('', { subject: '' }), '');
});

// ── 2. Decided before any model ──────────────────────────────────────────────

test('O7. no model is called for an opt-out, on either reply path', async () => {
  const lead = { id: 'lead-o7', email: 'pat@fixture-staffing.test', company: 'Fixture Staffing' };
  for (const [name, text] of Object.entries(PRODUCTION)) {
    assert.equal(shouldCallReplyModel({ text, subject: SUBJECT }), false, name);
    const detail = await classifyReplyDetailed({ lead, subject: SUBJECT, plainTextReply: text, apiKey: 'unused',
      createMessage: async () => { throw new Error('the model must not be called for an explicit opt-out'); } });
    assert.equal(detail.classification, 'UNSUBSCRIBE', name);
    assert.equal(detail.source, 'rule', name);
    assert.equal(detail.modelStatus, 'not_called', name);
    // The ScaleLab route: a deterministic opt_out verdict that needs no model.
    const verdict = classifyScaleLabReply({ text, subject: SUBJECT, currentEmail: lead.email });
    assert.equal(verdict.intent, 'opt_out', name);
    assert.equal(needsScaleLabModel(verdict, text), false, name);
    const canonical = observationForIntent(verdict, classifyReplyText(text, { subject: SUBJECT }));
    assert.equal(canonical.reason, 'unsubscribe_request', name);
    assert.deepEqual(suppressionForCanonical(canonical, lead), { email: lead.email, reason: 'unsubscribe', company: lead.company }, name);
  }
});

test('O8. an automatic reply is still not opted out by wording alone on the ScaleLab route', () => {
  // Autoresponders carry their own list wording; a person reviews these.
  const verdict = classifyScaleLabReply({ text: 'We received your message. Click here to unsubscribe.',
    subject: 'Acknowledgment', autoSubmitted: 'auto-generated' });
  assert.equal(verdict.intent, 'automated_acknowledgment');
});

// ── 3. Unsubscribe = global suppression + sequence ends + no reply ───────────

test('O9. an opt-out routes to unsubscribe: suppression planned, nothing sent', async () => {
  const lead = { id: 'lead-o9', email: 'pat@fixture-staffing.test', company: 'Fixture Staffing',
    leadNiche: 'industrial_staffing', campaign: 'Industrial Campaign 3', stage: 'Contacted', notes: '' };
  for (const [name, text] of Object.entries(PRODUCTION)) {
    const message = { messageId: `in-${name}`, threadId: 'thread-o9', subject: SUBJECT, occurredAt: '2026-11-24T18:37:39.000Z' };
    const canonical = classifyReplyText(text, { subject: SUBJECT, currentEmail: lead.email });
    const { decision } = await interpretInboundReply({
      lead, message, replyText: text, ruleCanonical: canonical, maySend: true,
      now: new Date('2026-11-24T18:45:00.000Z'), ruleCategory: deterministicReplyCategory,
      classify: () => classifyReplyDetailed({ lead, subject: SUBJECT, plainTextReply: text, apiKey: '', messageId: message.messageId }),
    });
    assert.equal(decision.finalClassification, 'UNSUBSCRIBE', name);
    assert.equal(decision.route, ROUTE.UNSUBSCRIBE, name);
    assert.equal(decision.policySend, false, `${name}: an opt-out is never answered`);
    const terminal = terminalIntentFromText(text, { subject: SUBJECT });
    assert.deepEqual(terminal, { classification: 'UNSUBSCRIBE', suppressionReason: 'unsubscribe', crmStage: 'Unsub',
      crmStatus: 'done', notesTag: '[REPLY: Unsubscribed]', autoSend: false }, name);
  }
});

test('O10. the observer plans the global suppression for an HTML-only iPhone "Stop"', async () => {
  // iPhone Mail: multipart/alternative with text/html only; the signature sits
  // in its own <div>, the quoted thread in <blockquote type="cite">.
  const html = '<html class="apple-mail-supports-explicit-dark-mode"><head><meta http-equiv="content-type" content="text/html; charset=utf-8"></head>'
    + '<body dir="auto">Stop<br id="lineBreakAtBeginningOfSignature"><div dir="ltr">Sent from my iPhone</div>'
    + '<div dir="ltr"><br><blockquote type="cite">On Nov 24, 2026, at 10:35 AM, Deniels &lt;deniels@scalelabai.ca&gt; wrote:<br><br></blockquote></div>'
    + '<blockquote type="cite"><div dir="ltr"><p>Hi Pat,</p><p>We only get paid for the meetings we book.</p>'
    + '<p>This is a commercial email. Not relevant? Reply &quot;unsubscribe&quot; and I won\'t follow up again.</p><p>Ref: SA-48271</p></div></blockquote></body></html>';
  const payload = { mimeType: 'multipart/alternative', headers: [
    { name: 'From', value: 'Pat Fixture <pat@fixture-staffing.test>' }, { name: 'To', value: 'Deniels <deniels@scalelabai.ca>' },
    { name: 'Subject', value: SUBJECT }, { name: 'Message-Id', value: '<fixture-o10@fixture-staffing.test>' },
  ], parts: [{ mimeType: 'text/html', body: { data: b64(html) } }] };
  const own = ownReplyText(payload, 'Stop Sent from my iPhone On Nov 24, 2026, at 10:35 AM');
  assert.match(own, /^Stop\s+Sent from my iPhone$/);
  assert.ok(!own.includes('unsubscribe'), 'our quoted footer never reaches the classifier');

  const sentAt = '2026-11-24T18:35:00.000Z';
  const at = '2026-11-24T18:37:39.000Z';
  const lead = { id: 'lead-o10', clientId: 'scalelab', company: 'Fixture Staffing', email: 'pat@fixture-staffing.test',
    stage: 'Contacted', emailStatus: 'emailed', emailStep: '1', notes: '', lastEmailedAt: sentAt,
    leadNiche: 'industrial_staffing', campaign: 'Industrial Campaign 3', senderInboxId: 'deniels' };
  const sent = { sourceLeadId: lead.id, leadId: `CE-${lead.id}`, eventId: 'gmail:out-o10', eventType: 'initial_email_sent',
    occurredAt: sentAt, email: lead.email, content: 'Hi Pat,',
    metadata: JSON.stringify({ senderInboxId: 'deniels', gmailThreadId: 'thread-o10', gmailMessageId: 'out-o10', clientId: 'scalelab' }) };
  const observation = { messages: [{ id: 'in-o10', threadId: 'thread-o10', internalDate: String(Date.parse(at)),
    labelIds: ['INBOX'], snippet: 'Stop Sent from my iPhone', payload }], unavailable: [], recovered: false };
  const gmail = { users: { threads: { get: async () => { throw new Error('unexpected Gmail read'); } } } };
  for (const scaleLab of [null, { mode: 'apply', since: Date.parse(sentAt), owns: () => true }]) {
    const plan = await planMailboxEvents({ observation, gmail, leads: [lead], activities: [sent], now: new Date('2026-11-24T18:40:00.000Z'),
      senderInboxId: 'deniels', senderEmail: 'deniels@scalelabai.ca', scaleLab });
    const label = scaleLab ? 'ScaleLab route' : 'legacy route';
    assert.equal(plan.suppressions.length, 1, label);
    assert.equal(plan.suppressions[0].email, lead.email, label);
    assert.equal(plan.suppressions[0].reason, 'unsubscribe', label);
    const event = plan.events.find(row => row.eventId === 'gmail-reply:in-o10');
    assert.equal(event.eventType, 'unsubscribe_reply', label);
    const metadata = JSON.parse(event.metadata);
    assert.equal(metadata.reason, 'unsubscribe_request', label);
    // A terminal reply is handed to the unsubscribe handler in the same pass.
    assert.equal(plan.replies.length, 1, label);
    if (scaleLab) {
      assert.equal(metadata.scalelabReply.intent, 'opt_out');
      assert.equal(metadata.scalelabReply.requiresModel, false);
      assert.equal(metadata.responsePending, true, 'an opt-out is not parked for a model or a person');
    }
  }
});

test('O11. once unsubscribed, every send purpose is refused', () => {
  const lead = { id: 'lead-o11', email: 'pat@fixture-staffing.test', company: 'Fixture Staffing', stage: 'Unsub',
    emailStatus: 'done', notes: '[REPLY: Unsubscribed]' };
  for (const purpose of ['cold', 'sequence', 'warm']) {
    const tagged = evaluateFreshSendSafety(lead, lead, new Set(), { purpose });
    assert.equal(tagged.allowed, false, purpose);
    assert.equal(tagged.code, 'unsubscribed', purpose);
  }
  // The global list alone suppresses too: it outlives the lead row.
  const clean = { ...lead, stage: 'Contacted', emailStatus: 'emailed', notes: '' };
  assert.equal(sendSuppressionReason(clean, { suppressedEmails: new Set([lead.email]) }), 'suppression-list');
  assert.equal(evaluateFreshSendSafety(clean, clean, new Set([lead.email]), { purpose: 'cold' }).allowed, false);
});

// ── 4. Stored replies: replay and scan ───────────────────────────────────────

const storedReply = (id, leadId, content, extra = {}) => ({
  eventId: `gmail-reply:${id}`, sourceLeadId: leadId, leadId: `CE-${leadId}`, eventType: 'needs_human_reply',
  occurredAt: '2026-11-24T18:37:39.000Z', subject: SUBJECT, content,
  metadata: JSON.stringify({ gmailMessageId: id, gmailThreadId: `thread-${id}`, senderInboxId: 'deniels',
    genuineHuman: true, canonicalState: 'needs_human' }), ...extra });
const APPLE_QUOTED = '<html class="apple-mail-supports-explicit-dark-mode"><head></head><body dir="auto">If you only get paid for meetings I would like more info please&nbsp;'
  + '<div dir="ltr"><br><blockquote type="cite">On Sep 25, 2026, at 12:32 PM, Scalelabai &lt;deins@scalelabai.ca&gt; wrote:<br><br></blockquote></div>'
  + '<blockquote type="cite"><div dir="ltr"><p>Not relevant? Reply &quot;unsubscribe&quot; and I won\'t follow up again.</p></div></blockquote></body></html>';

test('O12. the replay of a stored reply reads the new rule, and still never our quoted footer', () => {
  for (const [name, text] of Object.entries(PRODUCTION)) {
    const recorded = recordedTerminalReply(storedReply(name, 'lead-o12', text), { currentEmail: 'pat@fixture-staffing.test' });
    assert.equal(recorded.unsubscribe, true, name);
    assert.equal(recorded.canonical.reason, 'unsubscribe_request', name);
  }
  // Stored before HTML replies were quote-stripped: typed as an opt-out our footer produced.
  const contaminated = recordedTerminalReply(storedReply('html', 'lead-o12', APPLE_QUOTED, { eventType: 'unsubscribe_reply' }),
    { currentEmail: 'pat@fixture-staffing.test' });
  assert.equal(contaminated.unsubscribe, false);
  assert.equal(contaminated.recordedTypeTrusted, false);
});

test('O13. the scan finds every stored opt-out, says which leads still need suppressing, and reads only prospect text', () => {
  const lead = (id, extra = {}) => ({ id, email: `${id}@fixture-staffing.test`, company: `Fixture ${id}`, clientId: 'scalelab',
    campaign: 'Industrial Campaign 3', stage: 'Contacted', notes: '', ...extra });
  const leads = [
    lead('typo', { clientId: 'jole', campaign: 'jole-btx-employer-acquisition', stage: 'Archived', notes: '[ARCHIVED: client_offboarded]' }),
    lead('signature', { stage: 'Archived', notes: '[ARCHIVED: manual_archive] [MANUAL HOLD]' }),
    lead('iphone', { stage: 'Done', notes: '[REPLY: Not Interested]' }),
    lead('done', { stage: 'Unsub', notes: '[REPLY: Unsubscribed]' }),
    lead('interested'), lead('html'), lead('corrected'), lead('notext'),
  ];
  const activities = [
    storedReply('m-typo', 'typo', PRODUCTION.typo),
    storedReply('m-signature', 'signature', PRODUCTION.stopWithRegards),
    storedReply('m-iphone', 'iphone', PRODUCTION.iphone),
    storedReply('m-done', 'done', 'Unsubscribe', { eventType: 'unsubscribe_reply' }),
    storedReply('m-done', 'done', 'Unsubscribe', { eventType: 'unsubscribe_reply' }), // the same message twice
    storedReply('m-interested', 'interested', 'Yes, I am interested. Stop by Tuesday?'),
    storedReply('m-html', 'html', APPLE_QUOTED, { eventType: 'unsubscribe_reply' }),
    storedReply('m-notext', 'notext', ''),
    // A hand-corrected classification is stored as a reply event whose text is
    // the person's own note: it has no provider message and is never scanned.
    { eventId: 'corrected:reply:2026-11-25T05:55:18.627Z', sourceLeadId: 'corrected', leadId: 'CE-corrected',
      eventType: 'negative_reply', occurredAt: '2026-11-25T05:55:18.627Z', subject: 'Reply type corrected',
      content: 'unsubscribe. clearly said stop', metadata: JSON.stringify({ canonicalState: 'negative', genuineHuman: true }) },
    storedReply('m-ghost', 'no-such-lead', 'unsubscribe'),
  ];
  const before = JSON.stringify({ leads, activities });
  const report = scanStoredOptOuts({ leads, activities,
    suppressedEmails: new Set(['iphone@fixture-staffing.test', 'done@fixture-staffing.test']) });
  assert.equal(JSON.stringify({ leads, activities }), before, 'the scan changes nothing');
  assert.equal(report.scanned, 7);
  assert.equal(report.withText, 6);
  assert.equal(report.withoutText, 1);
  assert.equal(report.unmatched, 1);
  assert.equal(report.optOutReplies, 4);
  assert.deepEqual(report.items.map(item => [item.leadId, item.signal, item.action]).sort(), [
    ['done', 'unsubscribe', 'none'], ['iphone', 'bare_stop', 'none'],
    ['signature', 'bare_stop', 'suppress'], ['typo', 'unsubscribe_misspelled', 'suppress'],
  ]);
  assert.deepEqual([...report.leadsNeedingSuppression].sort(), ['signature', 'typo']);
  assert.equal(report.needSuppression, 2);
  const typo = report.items.find(item => item.leadId === 'typo');
  assert.equal(typo.clientId, 'jole');
  assert.equal(typo.archived, true);
  assert.equal(typo.excerpt, 'unsuscribe');
});

test('O14. the scan route is read only and fails closed', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const route = server.match(/app\.get\('\/api\/ops\/opt-out-scan'[\s\S]*?\n}\);/);
  assert.ok(route, 'GET /api/ops/opt-out-scan exists');
  assert.match(route[0], /requireAuth/);
  assert.match(route[0], /readSuppressionStrict\(\)/, 'an unreadable Suppression list is an error, not an empty list');
  assert.match(route[0], /status\(503\)/);
  for (const write of ['applyLeadChange', 'addSuppression', 'appendColdCallActivities', 'values.append', 'values.update', 'batchUpdate']) {
    assert.ok(!route[0].includes(write), `the scan route must not call ${write}`);
  }
  assert.ok(!/app\.(?:post|put|patch|delete)\('\/api\/ops\/opt-out-scan'/.test(server), 'there is no mutating scan route');
  const scan = fs.readFileSync(path.join(root, 'integrations/opt-out-scan.js'), 'utf8');
  assert.ok(!/require\('(?:\.\/outreach-state|googleapis|\.\/send-|\.\/gmail-)/.test(scan), 'the scan module has no storage or provider dependency');
});

// ── 5. The reply watchdog ────────────────────────────────────────────────────

const NOW = '2026-11-30T00:00:00.000Z';
const watchLead = (extra = {}) => ({ id: 'lead-w', company: 'Fixture Staffing', email: 'pat@fixture-staffing.test',
  clientId: 'scalelab', leadNiche: 'industrial_staffing', stage: 'Contacted', notes: '', ...extra });
const watchReply = (id = 'gm-w', leadId = 'lead-w', receivedAt = '2026-11-24T18:37:39.000Z') => ({
  eventId: `gmail-reply:${id}`, sourceLeadId: leadId, leadId: `CE-${leadId}`, eventType: 'needs_human_reply', occurredAt: receivedAt,
  metadata: JSON.stringify({ gmailMessageId: id, gmailThreadId: `thread-${id}`, senderInboxId: 'deniels',
    genuineHuman: true, canonicalState: 'needs_human' }) });
// As POST /api/leads/:id/reply-override stores it from the Analytics reply list.
const override = ({ at = '2026-11-25T05:55:18.627Z', leadId = 'CE-lead-w', providerMessageId = null, eventId = 'override-1',
  status = 'active', reverses } = {}) => ({
  eventId, leadId, sourceLeadId: '', eventType: 'reply_classification_override', occurredAt: at, subject: 'Reply type corrected', content: '',
  metadata: JSON.stringify({ kind: 'reply_classification_override', status, leadId, providerMessageId, by: 'crm_user', at,
    previous: { state: 'needs_human', reason: null }, next: { state: 'negative', reason: 'clearly said stop. not interested' },
    ...(reverses ? { reverses } : {}) }) });

test('O15. an orphan is still an orphan: nothing here hides a live reply', () => {
  const orphans = orphanedHumanReplies({ leads: [watchLead()], activities: [watchReply()], now: NOW });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].alertId, 'reply-orphan:scalelab:deniels:lead-w:gm-w');
  assert.ok(!('disposition' in orphans[0]), 'the orphan shape is unchanged');
  // A manual hold is not a disposition: a held reply still waits for a person.
  assert.equal(orphanedHumanReplies({ leads: [watchLead({ notes: '[MANUAL HOLD] [REPLY: Needs human]', stage: 'Review' })],
    activities: [watchReply()], now: NOW }).length, 1);
  // Another lead's suppression, archive or override changes nothing for this one.
  assert.equal(orphanedHumanReplies({ leads: [watchLead(), watchLead({ id: 'other', email: 'other@fixture-staffing.test', notes: '[ARCHIVED: manual_archive]' })],
    activities: [watchReply(), override({ leadId: 'CE-other' })], now: NOW,
    suppressedEmails: new Set(['other@fixture-staffing.test']) }).length, 1);
});

test('O16. an archived lead is a disposition', () => {
  for (const lead of [
    watchLead({ stage: 'Archived', notes: '[ARCHIVED: client_offboarded] [CLIENT REPLY: needs_review]', clientId: 'jole', leadNiche: 'jole_employer' }),
    watchLead({ stage: 'Archived', notes: '[ARCHIVED: manual_archive] [MANUAL HOLD]' }),
  ]) {
    assert.equal(orphanedHumanReplies({ leads: [lead], activities: [watchReply()], now: NOW }).length, 0);
    assert.equal(watchedHumanReplies({ leads: [lead], activities: [watchReply()], now: NOW })[0].disposition, DISPOSITION.ARCHIVED);
  }
});

test('O17. a hand-corrected classification is a disposition, until it is reversed', () => {
  const lead = watchLead();
  const corrected = { leads: [lead], activities: [watchReply(), override()], now: NOW };
  assert.equal(orphanedHumanReplies(corrected).length, 0);
  assert.equal(watchedHumanReplies(corrected)[0].disposition, DISPOSITION.CLASSIFICATION_CORRECTED);
  // Naming this message, or made from the lead panel on the outreach id.
  assert.equal(orphanedHumanReplies({ ...corrected, activities: [watchReply(), override({ providerMessageId: 'gm-w', leadId: 'lead-w' })] }).length, 0);
  // A correction of a different message, or one made before this reply arrived, says nothing about it.
  assert.equal(orphanedHumanReplies({ ...corrected, activities: [watchReply(), override({ providerMessageId: 'gm-other' })] }).length, 1);
  assert.equal(orphanedHumanReplies({ ...corrected, activities: [watchReply(), override({ at: '2026-11-20T00:00:00.000Z' })] }).length, 1);
  // Reversed: the reply is unowned again.
  const reversal = override({ eventId: 'override-1-reversed', status: 'reversed', reverses: 'override-1', at: '2026-11-26T00:00:00.000Z' });
  assert.equal(orphanedHumanReplies({ ...corrected, activities: [watchReply(), override(), reversal] }).length, 1);
});

test('O18. a suppressed lead is a disposition: by tag or by the Suppression list', () => {
  for (const notes of ['[REPLY: Unsubscribed]', '[REPLY: Not Interested] earlier note', '[BOUNCED: hard]']) {
    const input = { leads: [watchLead({ notes, stage: 'Done' })], activities: [watchReply()], now: NOW };
    assert.equal(orphanedHumanReplies(input).length, 0, notes);
    assert.equal(watchedHumanReplies(input)[0].disposition, DISPOSITION.SUPPRESSED, notes);
  }
  const listed = { leads: [watchLead()], activities: [watchReply()], now: NOW, suppressedEmails: new Set(['pat@fixture-staffing.test']) };
  assert.equal(orphanedHumanReplies(listed).length, 0);
  assert.equal(orphanedHumanReplies({ ...listed, suppressedEmails: ['pat@fixture-staffing.test'] }).length, 0, 'an array works as well as a Set');
});

test('O19. an earlier alert whose reply now has a disposition is marked resolved once', () => {
  const lead = watchLead();
  const reply = watchReply();
  const orphan = orphanedHumanReplies({ leads: [lead], activities: [reply], now: NOW })[0];
  const alert = watchdogAlertEvent(orphan, '2026-11-24T19:01:00.000Z');
  // Still an orphan: nothing to resolve.
  assert.deepEqual(resolvedWatchdogAlerts({ leads: [lead], activities: [reply, alert], now: NOW }), []);
  // Suppressed now: one resolution, with a stable id and the reason.
  const suppressed = { leads: [watchLead({ notes: '[REPLY: Unsubscribed]', stage: 'Unsub' })], now: NOW };
  const resolved = resolvedWatchdogAlerts({ ...suppressed, activities: [reply, alert] });
  assert.equal(resolved.length, 1);
  const event = watchdogResolutionEvent(resolved[0], '2026-11-30T00:15:00.000Z');
  assert.equal(event.eventType, RESOLVED_EVENT);
  // Bookkeeping, never a message: no reader that looks for "reply" in an event
  // type may mistake it for an inbound reply, and its text is not an opt-out.
  assert.ok(!/reply|meeting_requested|email_bounced/.test(event.eventType));
  assert.equal(recordedTerminalReply(event).unsubscribe, false);
  assert.equal(recordedTerminalReply(event).rejection, false);
  assert.equal(event.eventId, 'reply-orphan-resolved:scalelab:deniels:lead-w:gm-w');
  assert.equal(event.sourceLeadId, 'lead-w');
  const metadata = JSON.parse(event.metadata);
  assert.equal(metadata.disposition, DISPOSITION.SUPPRESSED);
  assert.equal(metadata.alertId, alert.eventId);
  assert.equal(metadata.gmailMessageId, 'gm-w');
  // Recorded: never marked again, and a reply that was never alerted is never marked.
  assert.deepEqual(resolvedWatchdogAlerts({ ...suppressed, activities: [reply, alert, event] }), []);
  assert.deepEqual(resolvedWatchdogAlerts({ ...suppressed, activities: [reply] }), []);
  // A reply a person answered is resolved the same way.
  const answered = { eventId: 'gmail-outbound:out-w', sourceLeadId: 'lead-w', eventType: 'human_response_sent',
    occurredAt: '2026-11-25T02:39:18.000Z', metadata: JSON.stringify({ gmailThreadId: 'thread-gm-w' }) };
  const human = resolvedWatchdogAlerts({ leads: [lead], activities: [reply, alert, answered], now: NOW });
  assert.equal(human.length, 1);
  assert.equal(human[0].disposition, DISPOSITION.HUMAN_RESPONSE);
});

test('O20. the agent and the health panel give the watchdog the Suppression list; the agent records resolutions', () => {
  const agent = fs.readFileSync(path.join(root, 'outreach-agent.js'), 'utf8');
  assert.match(agent, /const watch = \{ leads: all, activities: replyLedger, suppressedEmails: SUPPRESSED_EMAILS \};/);
  assert.match(agent, /const orphans = orphanedHumanReplies\(watch\);/);
  assert.match(agent, /await withAuth\(\(\) => recordMailboxActivities\(resolved\.map\(item => watchdogResolutionEvent\(item\)\)\)\);/);
  const health = fs.readFileSync(path.join(root, 'integrations/crm-health.js'), 'utf8');
  assert.match(health, /orphanedHumanReplies\(\{ leads, activities: \[\.\.\.index\.activityByLead\.values\(\)\]\.flat\(\), now,\s+suppressedEmails \}\)/);
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.equal((server.match(/suppressionReason:\s?lead\s?=>\s?sendSuppressionReason\(lead,\s?\{\s?suppressedEmails\s?\}\),\s+suppressedEmails,/g) || []).length, 2,
    'both health builds pass the Suppression list');
});
