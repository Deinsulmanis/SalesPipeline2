'use strict';
// 2026-12-02: a ScaleLab buyer's qualifying question ("May I know what industry
// you are targeting.") was downgraded to human review with no draft and no
// owner SMS. The gate now accepts qualifying questions about the offer, every
// downgrade says which check failed, and a reply that still ends in human
// review gets a "needs you" SMS. Synthetic fixtures only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateScaleLabModel, buyerSignal } = require('../integrations/scalelab-reply-haiku');
const fast = require('../integrations/scalelab-fast-reply');
const { queueRoutedReplies, dispatchDueAlerts } = require('../integrations/scalelab-reply-alerts');

const context = [{ id: 'turn1', actor: 'scalelab', text: 'We book meetings with employers for staffing agencies.' }];
const asked = (quote, current = quote, extra = {}) => validateScaleLabModel({ intent: 'information_request', confidence: 0.92,
  recommendation: 'human_follow_up', buyerInterest: true, evidence: [{ ref: 'inbound', quote }], ...extra },
{ current, context, firstPass: {} });

const QUALIFYING = [
  'May I know what industry you are targeting.',
  'Which industries do you work with?',
  'What industries are you targeting?',
  'Who do you work with?',
  'Who are your clients?',
  'What kind of employers would you introduce us to?',
  'Which roles are you targeting?',
  'What areas do you cover?',
  'Which locations does your service reach for us?',
  'How do you find the employers?',
  'Can you explain how it works for us?',
  'Do you work with manufacturing companies?',
  'Are you targeting healthcare employers?',
];

test('a qualifying question about the offer is a buyer signal and routes as an information request', () => {
  for (const quote of QUALIFYING) {
    assert.equal(buyerSignal(quote), true, quote);
    const verdict = asked(quote, `Hi Deins,\n\n${quote}\n\nThanks`);
    assert.equal(verdict.intent, 'information_request', quote);
    assert.equal(verdict.reason, 'verified_model_evidence', quote);
    assert.equal(verdict.buyerInterest, true, quote);
  }
});

test('the Key2Source message routes when the model reports buyer interest; otherwise the reason names the check', () => {
  const quote = 'May I know what industry you are targeting.';
  const current = `Hi Denis, ${quote} Thank you, Pat Example CEO`;
  assert.equal(asked(quote, current).intent, 'information_request');
  const noInterest = asked(quote, current, { buyerInterest: false });
  assert.equal(noInterest.intent, 'unclear');
  assert.equal(noInterest.reason, 'routing_evidence_insufficient:buyer_interest_false');
  assert.equal(noInterest.buyerInterest, false);
  assert.equal(noInterest.proposedIntent, 'information_request');
  assert.equal(noInterest.modelRecommendation, 'human_follow_up');
  const mismatch = asked(quote, current, { recommendation: 'human_review' });
  assert.equal(mismatch.reason, 'routing_evidence_insufficient:recommendation_mismatch');
  assert.deepEqual(mismatch.failedChecks, ['recommendation_mismatch']);
});

test('declines, unsubscribes, reverse pitches and mixed "not interested, but" replies still end in human review', () => {
  const declines = [
    'Not interested. What industry are you targeting anyway?',
    'Not interested right now, but what industries do you target?',
    'Please remove me from your list. Which industries do you target?',
    'Unsubscribe. Who do you work with?',
    'Stop emailing me. Do you work with manufacturing companies?',
  ];
  for (const current of declines) {
    const quote = current.split(/(?<=[.?!])\s+/).find(part => buyerSignal(part));
    const verdict = asked(quote, current);
    assert.equal(verdict.intent, 'unclear', current);
    assert.equal(verdict.recommendation, 'human_review', current);
    assert.equal(verdict.reason, 'routing_evidence_insufficient:explicit_decline', current);
  }
  // A reverse pitch or an objection asks the same questions; its intent keeps it in review.
  const pitch = 'Do you work with staffing software vendors? We built a platform that books meetings for agencies.';
  const reverse = validateScaleLabModel({ intent: 'reverse_pitch', confidence: 0.97, recommendation: 'human_review',
    buyerInterest: false, evidence: [{ ref: 'inbound', quote: 'Do you work with staffing software vendors?' }] }, { current: pitch, context, firstPass: {} });
  assert.equal(reverse.intent, 'unclear');
  assert.equal(reverse.reason, 'routing_evidence_insufficient:intent_needs_review');
  assert.deepEqual(reverse.failedChecks, ['intent_needs_review', 'buyer_interest_false']);
  const objection = validateScaleLabModel({ intent: 'objection', confidence: 0.95, recommendation: 'human_review',
    buyerInterest: false, evidence: [{ ref: 'inbound', quote: 'Which industries do you target? We already have a vendor.' }] },
  { current: 'Which industries do you target? We already have a vendor.', context, firstPass: {} });
  assert.equal(objection.intent, 'unclear');
  // The 0.90 floor is unchanged, and the downgrade keeps what the model said.
  const low = asked('May I know what industry you are targeting.', undefined, { confidence: 0.89 });
  assert.equal(low.reason, 'low_confidence');
  assert.equal(low.buyerInterest, true);
  assert.equal(low.proposedIntent, 'information_request');
  // No buyer signal at all.
  const thanks = asked('Thanks for the note.');
  assert.equal(thanks.reason, 'routing_evidence_insufficient:no_buyer_signal');
});

test('the qualifying-question signal does not fire on out-of-office, opt-out or plain decline text', () => {
  for (const text of ['I am out of the office until Monday.', 'Stop', 'Please unsubscribe me.', 'We are not hiring.',
    'Thanks, but no.', 'Which company is this?', 'Received, thank you.']) {
    assert.equal(buyerSignal(text), false, text);
  }
});

// ── needs-you SMS ────────────────────────────────────────────────────────────
const ENV = { SCALELAB_FAST_REPLY_ENABLED: 'true', SCALELAB_REPLY_SMS_ENABLED: 'true' };
const pacificNow = (y, mo, d, h, mi = 0) => { for (let t = Date.UTC(y, mo - 1, d, h + 6, mi); ; t += 3600000) {
  const p = fast.pacificParts(new Date(t)); if (p.day === d && p.hour === h && p.minute === mi) return new Date(t); } };
const DAY = pacificNow(2026, 12, 2, 10);
const NIGHT = pacificNow(2026, 12, 2, 22, 30);
const ACTION = 'e'.repeat(64);
const review = (extra = {}) => ({ action_id: ACTION, mode: 'apply', step: 'review', lead_id: 'L1', message_id: 'M1',
  mailbox_id: 'outreachplateau_merrick', received_at: DAY.toISOString(), plan: { action: 'review', reason: 'unclear' },
  outcome: { reason: 'unclear' }, verdict: { intent: 'unclear', reason: 'routing_evidence_insufficient:no_buyer_signal',
    proposedIntent: 'information_request' }, ...extra });
const leads = [{ id: 'L1', company: 'Example Staffing', email: 'pat@agency.example',
  campaign_notes: JSON.stringify({ var_first_name: 'Pat', var_company: 'Example Staffing' }) }];
const BODY = 'Hi Denis, May I know what industry you are targeting. Thank you, Pat';
const threadsFor = (text = BODY, extra = {}) => new Map([[ACTION, { threadId: 'T1', text, ...extra }]]);
function memoryQueue() {
  const rows = new Map();
  return { rows,
    async get(id) { return rows.get(id) || null; },
    async enqueue(row) { if (!rows.has(row.action_id)) rows.set(row.action_id, { status: 'pending', alert_attempts: 0, draft_text: null, ...row }); return rows.get(row.action_id); },
    async listAlertsDue(now) { return [...rows.values()].filter(r => ['pending', 'queued'].includes(r.alert_status)
      && (!r.alert_send_after || Date.parse(r.alert_send_after) <= now.getTime())); },
    async transition(id, expect, patch) {
      const row = rows.get(id);
      if (!row || Object.entries(expect).some(([k, v]) => (row[k] ?? null) !== v)) return null;
      Object.assign(row, patch); return { ...row };
    },
  };
}

test('which human-review replies alert: not opt-outs, out of office, automated mail or stale messages', () => {
  assert.equal(fast.needsYouAlert(review(), BODY, ENV), true);
  for (const intent of ['opt_out', 'out_of_office', 'automated_acknowledgment', 'delivery_failure', 'calendar_notice']) {
    assert.equal(fast.needsYouAlert(review({ verdict: { intent } }), 'x', ENV), false, intent);
    assert.equal(fast.needsYouAlert(review({ verdict: { intent: 'unclear', proposedIntent: intent } }), 'x', ENV), false, `proposed ${intent}`);
  }
  for (const text of ['Stop', 'STOP.', 'Please remove me from your list.', 'Unsubscribe', 'Do not email me again.', 'opt out']) {
    assert.equal(fast.needsYouAlert(review(), text, ENV), false, text);
  }
  assert.equal(fast.needsYouAlert(review({ plan: { action: 'review', reason: 'stale_or_recovered_message' } }), BODY, ENV), false);
  assert.equal(fast.needsYouAlert(review({ step: 'complete' }), BODY, ENV), false);
  assert.equal(fast.needsYouAlert(review({ mode: 'shadow' }), BODY, ENV), false);
  assert.equal(fast.needsYouAlert(review(), BODY, { ...ENV, SCALELAB_NEEDS_YOU_SMS_ENABLED: 'false' }), false);
  // A buyer reply whose routing stopped (e.g. a board conflict) also needs the owner.
  assert.equal(fast.needsYouAlert(review({ verdict: { intent: 'information_request' }, plan: { action: 'review', reason: 'board_identity_conflict' } }), BODY, ENV), true);
  // A decline closes quietly since 2026-12-11 (owner decision): no needs-you text.
  assert.equal(fast.needsYouAlert(review({ verdict: { intent: 'explicit_rejection' }, plan: { action: 'review', reason: 'explicit_rejection' } }), 'No thanks.', ENV), false);
});

test('a human-review reply is queued as "needs you" with no draft, and its SMS carries no message text or address', async () => {
  const store = memoryQueue();
  let drafted = 0;
  const drafter = async () => { drafted += 1; return { text: 'should not be used' }; };
  const meetingTimes = async () => { throw new Error('calendar must not be read for a needs-you row'); };
  const queued = await queueRoutedReplies({ records: [review()], leads, threads: threadsFor(), store, drafter, meetingTimes, now: DAY, env: ENV });
  assert.equal(queued.length, 1);
  const row = store.rows.get(ACTION);
  assert.equal(row.intent, 'needs_review');
  assert.equal(row.draft_text, null);
  assert.equal(drafted, 0);
  const texts = [];
  await dispatchDueAlerts({ store, sendSms: async text => { texts.push(text); return { sent: true, id: 's1' }; },
    notify: async () => ({ sent: false }), now: DAY, env: ENV });
  assert.equal(texts.length, 1);
  assert.match(texts[0], /^Pat at Example Staffing replied \(needs you\)\. Open: https:\/\/\S+#replies\?id=e{64}$/);
  assert.equal(fast.smsLeaksPersonal(texts[0], { email: 'pat@agency.example', body: BODY }), false);
  // One SMS per reply.
  await dispatchDueAlerts({ store, sendSms: async text => { texts.push(text); return { sent: true }; }, notify: async () => ({ sent: false }), now: DAY, env: ENV });
  assert.equal(texts.length, 1);
});

test('needs-you SMS keeps quiet hours, skips answered threads and opt-outs, and leaves routed buyer replies unchanged', async () => {
  const night = memoryQueue();
  await queueRoutedReplies({ records: [review({ received_at: NIGHT.toISOString() })], leads, threads: threadsFor(), store: night, now: NIGHT, env: ENV });
  let sent = 0;
  await dispatchDueAlerts({ store: night, sendSms: async () => { sent += 1; return { sent: true }; }, notify: async () => ({ sent: false }), now: NIGHT, env: ENV });
  assert.equal(sent, 0);
  assert.equal(night.rows.get(ACTION).alert_send_after, pacificNow(2026, 12, 3, 6).toISOString(), 'held until 06:00 Pacific');
  // The owner already replied in the thread (the Key2Source case): nothing is queued or sent.
  const answered = memoryQueue();
  assert.deepEqual(await queueRoutedReplies({ records: [review()], leads, threads: threadsFor(BODY, { answered: true }), store: answered, now: DAY, env: ENV }), []);
  assert.equal(answered.rows.size, 0);
  const optOut = memoryQueue();
  await queueRoutedReplies({ records: [review()], leads, threads: threadsFor('Stop'), store: optOut, now: DAY, env: ENV });
  assert.equal(optOut.rows.size, 0);
  // A routed buyer reply still queues with its own intent.
  const routed = memoryQueue();
  await queueRoutedReplies({ records: [review({ step: 'complete', verdict: { intent: 'information_request' } })], leads,
    threads: threadsFor(), store: routed, now: DAY, env: ENV });
  assert.equal(routed.rows.get(ACTION).intent, 'information_request');
});

test('the reply queue accepts needs_review and the reply screen labels it', () => {
  const migration = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations',
    '20261202120000_scalelab_reply_queue_needs_review_intent.sql'), 'utf8');
  assert.match(migration, /'sample_list_request', 'needs_review'\)/);
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /needs_review: 'Needs you'/);
  assert.equal(fast.smsText({ firstName: 'Pat', company: 'X', intent: 'needs_review', link: 'L' }), 'Pat at X replied (needs you). Open: L');
});
