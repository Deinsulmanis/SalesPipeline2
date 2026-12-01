'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ANALYTICS_CATEGORY,
  analyticsCategoryFor,
  categoriesFromNotes,
  leadHasReply,
  buildReplyMetrics,
  buildStoredClassificationMap,
  planReplyBackfill,
  applyBackfillPlan,
} = require('../integrations/reply-analytics');
const { queueEligibility } = require('../integrations/outreach-queue');

const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const browser = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const analyticsSource = fs.readFileSync(path.join(root, 'integrations', 'reply-analytics.js'), 'utf8');
const agentSource = fs.readFileSync(path.join(root, 'outreach-agent.js'), 'utf8');

function lead(id, notes = '', overrides = {}) {
  return { id, stage: 'Replied', emailStatus: 'replied', notes, ...overrides };
}

test('positive reply increments Positive and Total Replies', () => {
  const metrics = buildReplyMetrics([lead('p', '[REPLY: Interested]')]);
  assert.equal(metrics.totalReplies, 1);
  assert.equal(metrics.positive, 1);
});

test('negative reply increments Negative without requiring unsubscribe', () => {
  const row = lead('n', '[REPLY: Not Interested]', { stage: 'Done', emailStatus: 'done' });
  const before = structuredClone(row);
  const metrics = buildReplyMetrics([row]);
  assert.equal(metrics.negative, 1);
  assert.deepEqual(row, before);
  assert.doesNotMatch(row.notes, /Unsubscribed/);
});

test('question and ambiguous categories increment Needs Human', () => {
  const classificationsByLeadId = new Map([['a', ['ambiguous']]]);
  const metrics = buildReplyMetrics([
    lead('q', '[REPLY: Question — draft awaiting review]'),
    lead('a', ''),
  ], { classificationsByLeadId });
  assert.equal(metrics.needsHuman, 2);
});

test('existing Replies semantics count unique replying leads and exclude OOO-only rows', () => {
  const rows = [
    lead('same', '[REPLY: Interested]'),
    lead('same', '[REPLY: Interested]'),
    lead('status-only', ''),
    lead('ooo', '[REPLY: OOO — retry in 7d]', { emailStatus: 'emailed' }),
  ];
  assert.equal(leadHasReply(rows[2]), true);
  assert.equal(leadHasReply(rows[3]), false);
  assert.equal(buildReplyMetrics(rows).totalReplies, 2);
});

// ── Out-of-office markers ────────────────────────────────────────────────────
// handleOutOfOffice (outreach-agent.js) writes three marker forms and only two
// of them carry a separator. The label used to be matched whole, so the dated
// form "[REPLY: OOO until 2026-12-10]" read as an unclassified HUMAN reply
// while the other two were excluded.
const OOO_HANDLER_MARKERS = [
  '[REPLY: OOO until 2026-12-10]',
  '[REPLY: OOO — retry in 7d]',
  '[REPLY: OOO — no return date, review]',
];
const oooOnlyLead = (id, notes) => lead(id, notes, { stage: 'Contacted', emailStatus: 'emailed', email: `${id}@northfieldmechanical.com` });

test('the out-of-office markers under test are exactly the ones the OOO handler writes', () => {
  const handler = agentSource.slice(
    agentSource.indexOf('async function handleOutOfOffice'), agentSource.indexOf('async function handleWrongPerson'));
  const written = [...handler.matchAll(/[`'](\[REPLY: OOO[^`']*\])[`']/g)]
    .map(match => match[1].replace('${plan.statedReturnDate}', '2026-12-10'));
  // A fourth form must be added here, so it is checked by the tests below.
  assert.deepEqual(written, OOO_HANDLER_MARKERS);
});

test('no out-of-office marker counts as a human reply, whichever form the handler wrote', () => {
  for (const notes of OOO_HANDLER_MARKERS) {
    assert.equal(leadHasReply({ notes, emailStatus: 'emailed' }), false, notes);
    assert.deepEqual(categoriesFromNotes(notes), [ANALYTICS_CATEGORY.EXCLUDED], notes);
  }
  // The other out-of-office spellings in the codebase: the late-reply marker,
  // a bare tag, and the Smartlead status note.
  for (const notes of ['[REPLY: OOO — late]', '[REPLY: OOO]', '[REPLY: Out of office]']) {
    assert.equal(leadHasReply({ notes, emailStatus: 'emailed' }), false, notes);
  }
});

test('an out-of-office marker beside a real reply tag still counts as a reply', () => {
  const realReplies = [
    '[REPLY: Interested]', '[REPLY: Not Interested]', '[REPLY: Unsubscribed]',
    '[REPLY: Question — review required]', '[REPLY: Timing — hold for human review]', '[REPLY: Needs human]',
  ];
  for (const marker of OOO_HANDLER_MARKERS) {
    for (const reply of realReplies) {
      assert.equal(leadHasReply({ notes: `${marker} ${reply}`, emailStatus: 'emailed' }), true, `${marker} ${reply}`);
      assert.equal(leadHasReply({ notes: `${reply} ${marker}`, emailStatus: 'emailed' }), true, `${reply} ${marker}`);
    }
    // The emailStatus fallback is independent of the marker.
    assert.equal(leadHasReply({ notes: marker, emailStatus: 'replied' }), true, `${marker} with status replied`);
  }
});

test('out-of-office-only leads stay out of the reply counts; with a real tag they count once, in its category', () => {
  const oooOnly = OOO_HANDLER_MARKERS.map((notes, index) => oooOnlyLead(`ooo-${index}`, notes));
  const none = buildReplyMetrics(oooOnly);
  assert.equal(none.totalReplies, 0);
  assert.equal(none.genuineReplies, 0);
  assert.equal(none.unclassified, 0);
  assert.equal(none.reconciles, true);

  const mixed = buildReplyMetrics([...oooOnly, oooOnlyLead('real', '[REPLY: OOO until 2026-12-10] [REPLY: Interested]')]);
  assert.equal(mixed.totalReplies, 1);
  assert.equal(mixed.positive, 1);
  assert.equal(mixed.genuineReplies, 1);
  assert.equal(mixed.reconciles, true);

  // A recorded autoresponder is still reported, as automated and never as genuine.
  const activitiesByLeadId = new Map([['ooo-0', [{
    eventId: 'ooo-0:reply', sourceLeadId: 'ooo-0', leadId: 'CE-ooo-0', eventType: 'out_of_office_reply',
    occurredAt: '2026-12-01T15:00:00.000Z',
    metadata: JSON.stringify({ canonicalState: 'automated_reply', subtype: 'out_of_office', returnDate: '2026-12-10' }),
  }]]]);
  const recorded = buildReplyMetrics(oooOnly, { activitiesByLeadId });
  assert.equal(recorded.totalReplies, 1);
  assert.equal(recorded.automatedReply, 1);
  assert.equal(recorded.genuineReplies, 0);
  assert.equal(recorded.reconciles, true);
});

test('only out-of-office labels are excluded: every other reply label keeps its category', () => {
  const { POSITIVE, NEGATIVE, NEEDS_HUMAN, UNCLASSIFIED } = ANALYTICS_CATEGORY;
  const expected = [
    ['[REPLY: Interested]', POSITIVE], ['[REPLY: Meeting requested]', POSITIVE],
    ['[REPLY: Not Interested]', NEGATIVE], ['[REPLY: Not interested]', NEGATIVE], ['[REPLY: Unsubscribed]', NEGATIVE],
    ['[REPLY: Question — review required]', NEEDS_HUMAN], ['[REPLY: Question — not answered, gate refused]', NEEDS_HUMAN],
    ['[REPLY: Wrong Person — needs re-enrichment]', NEEDS_HUMAN], ['[REPLY: Needs human]', NEEDS_HUMAN],
    ['[REPLY: Timing — hold for human review]', UNCLASSIFIED],
    ['[REPLY: Timing — recontact 2027-01-15T16:00:00.000Z]', UNCLASSIFIED],
    ['[REPLY: Already handled]', UNCLASSIFIED],
    // Labels that only begin with the same letters are not out-of-office labels.
    ['[REPLY: OOOPS wrong thread]', UNCLASSIFIED], ['[REPLY: Out of stock]', UNCLASSIFIED],
    ['[REPLY: Outsourced to an agency]', UNCLASSIFIED],
  ];
  for (const [notes, category] of expected) {
    assert.deepEqual(categoriesFromNotes(notes), [category], notes);
    assert.equal(leadHasReply({ notes, emailStatus: 'emailed' }), true, notes);
  }
});

test('the queue refuses an out-of-office lead for the autoresponder, and a real reply as a genuine reply', () => {
  const queued = notes => ({
    id: 'Q1', email: 'pat@northfieldmechanical.com', company: 'Northfield Mechanical', contactName: 'Pat',
    stage: 'Queued', emailStatus: '', emailStep: '', lastEmailedAt: '', notes,
  });
  const verdict = notes => { const row = queued(notes); return queueEligibility(row, { leads: [row] }); };
  // Same verdict for all three forms: still not queueable, and a person decides
  // when the absence ends. It is no longer reported as a genuine reply.
  for (const notes of OOO_HANDLER_MARKERS) {
    const result = verdict(notes);
    assert.equal(result.ok, false, notes);
    assert.equal(result.reason, 'a person owns the next move (ooo_return_review)', notes);
  }
  for (const marker of OOO_HANDLER_MARKERS) {
    assert.deepEqual(verdict(`${marker} [REPLY: Interested]`), { ok: false, reason: 'genuine reply exists' }, marker);
  }
});

test('historical classified replies use stored classification directly', () => {
  const stored = buildStoredClassificationMap({
    drafts: [{ leadId: 'legacy', classification: 'positive', createdAt: '2026-01-01T00:00:00Z' }],
  });
  const metrics = buildReplyMetrics([lead('legacy', '')], { classificationsByLeadId: stored });
  assert.equal(metrics.positive, 1);
  assert.equal(metrics.unclassified, 0);
});

test('activity and provider classifications feed the same future metric path', () => {
  const stored = buildStoredClassificationMap({
    activities: [{ sourceLeadId: 'activity', eventType: 'meeting_requested', occurredAt: '2026-01-02T00:00:00Z' }],
    providerMappings: [{ internalLeadId: 'provider', normalizedStatus: 'Not interested', lastProviderEventAt: '2026-01-03T00:00:00Z' }],
  });
  const metrics = buildReplyMetrics([lead('activity'), lead('provider')], { classificationsByLeadId: stored });
  assert.equal(metrics.positive, 1);
  assert.equal(metrics.negative, 1);
});

test('legacy category aliases normalize consistently', () => {
  for (const value of ['positive', 'POSITIVE', 'interested', 'replied_positive']) {
    assert.equal(analyticsCategoryFor(value), ANALYTICS_CATEGORY.POSITIVE, value);
  }
  for (const value of ['negative', 'NOT_INTERESTED', 'wrong fit', 'already_solved', 'unsubscribed']) {
    assert.equal(analyticsCategoryFor(value), ANALYTICS_CATEGORY.NEGATIVE, value);
  }
  for (const value of ['needs human', 'NEUTRAL', 'question', 'wrong_person']) {
    assert.equal(analyticsCategoryFor(value), ANALYTICS_CATEGORY.NEEDS_HUMAN, value);
  }
});

test('historical unclassified reply text can be planned with canonical deterministic logic', () => {
  const plan = planReplyBackfill([{ replyId: 'r1', leadId: 'l1', replyText: 'No thanks, not interested' }]);
  assert.equal(plan.ready.length, 1);
  assert.equal(plan.ready[0].classification, 'NOT_INTERESTED');
});

test('backfill skips already-classified replies and duplicate records', () => {
  const row = { replyId: 'r1', leadId: 'l1', replyText: 'Yes please', classification: 'INTERESTED' };
  const plan = planReplyBackfill([row, row]);
  assert.equal(plan.alreadyClassified, 1);
  assert.equal(plan.duplicates, 1);
  assert.equal(plan.ready.length, 0);
});

test('backfill application is idempotent and writes classification metadata only through its callback', async () => {
  const plan = planReplyBackfill([{ replyId: 'r1', leadId: 'l1', replyText: 'Yes please' }]);
  const existingKeys = new Set();
  const writes = [];
  const writer = async item => writes.push(item);
  assert.deepEqual(await applyBackfillPlan(plan, { existingKeys, writeClassification: writer }), { written: 1, skipped: 0 });
  assert.deepEqual(await applyBackfillPlan(plan, { existingKeys, writeClassification: writer }), { written: 0, skipped: 1 });
  assert.equal(writes.length, 1);
});

test('unclassifiable or missing historical text is never guessed or sent to a model', () => {
  const plan = planReplyBackfill([
    { replyId: 'unclear', leadId: 'l1', replyText: 'Maybe later' },
    { replyId: 'empty', leadId: 'l2', replyText: '' },
  ]);
  assert.equal(plan.ready.length, 0);
  assert.equal(plan.requiresExternalClassification, 1);
  assert.equal(plan.noText, 1);
});

test('unsubscribe remains a negative analytic reply and its existing suppression tag is untouched', () => {
  const row = lead('u', '[REPLY: Unsubscribed]', { stage: 'Unsub', emailStatus: 'done' });
  const metrics = buildReplyMetrics([row]);
  assert.equal(metrics.negative, 1);
  assert.equal(row.notes, '[REPLY: Unsubscribed]');
});

test('new canonical reply tags automatically feed metrics', () => {
  const cases = [
    ['[REPLY: Interested]', 'positive'],
    ['[REPLY: Not Interested]', 'negative'],
    ['[REPLY: Needs human]', 'needsHuman'],
  ];
  for (const [notes, metric] of cases) assert.equal(buildReplyMetrics([lead(metric, notes)])[metric], 1);
});

test('metrics reconcile including Unclassified', () => {
  const metrics = buildReplyMetrics([
    lead('p', '[REPLY: Interested]'), lead('n', '[REPLY: Not Interested]'),
    lead('h', '[REPLY: Needs human]'), lead('u', ''),
  ]);
  assert.equal(metrics.totalReplies, 4);
  assert.equal(metrics.reconciles, true);
  // Lead 'u' carries no tag and no stored classification, so it is UNKNOWN
  // rather than Unclassified: nothing proves a message ever arrived.
  assert.equal(metrics.unknown, 1);
  assert.equal(metrics.totalReplies,
    metrics.positive + metrics.negative + metrics.needsHuman + metrics.unclassified + metrics.unknown);
});

test('Positive Reply Rate uses positive unique leads over delivered contacted leads', () => {
  const metrics = buildReplyMetrics([
    lead('p', '[REPLY: Interested]'),
    lead('n', '[REPLY: Not Interested]'),
    lead('sent', '', { stage: 'Contacted', emailStatus: 'emailed' }),
    lead('bounce', '[BOUNCED]', { stage: 'Done', emailStatus: 'done' }),
  ]);
  assert.equal(metrics.delivered, 3);
  assert.ok(Math.abs(metrics.positiveReplyRate - 100 / 3) < 1e-10);
});

test('existing Outreach counts remain in the compact stats response', () => {
  // The counts are now tallied once in the shared snapshot and served from it;
  // the response still carries the same fields the cards read.
  assert.match(server, /const counts = \{ queued: 0, emailed: 0, replied: metrics\.totalReplies, done: 0 \}/);
  assert.match(server, /replied: dataset\.metrics\.totalReplies,[\s\S]{0,60}replyMetrics: dataset\.metrics,/);
  assert.match(browser, /ce-stat-total/);
  assert.match(browser, /ce-stat-queued/);
  assert.match(browser, /ce-stat-emailed/);
  assert.doesNotMatch(browser, /ce-stat-demo-plays|ce-stat-warm/, 'the retired demo cards are gone');
  assert.doesNotMatch(browser, /id="ce-stat-opens"/);
});

test('reply analytics and backfill contain no send or stage/status mutation path', () => {
  assert.doesNotMatch(analyticsSource, /sendEmail\(|spreadsheets\.values|lead\.stage\s*=|lead\.emailStatus\s*=/i);
});

test('reply cards keep the existing visual system and show the WHOLE partition', () => {
  assert.match(browser, /\.reply-metrics-bar\s*\{[\s\S]*?grid-template-columns:\s*repeat\(6, minmax\(0, 1fr\)\)/);
  // Every bucket that the partition reconciles over must be visible, or the
  // cards silently fail to add up to the inbound total.
  for (const id of ['ce-stat-replied', 'ce-stat-genuine', 'ce-stat-positive', 'ce-stat-negative',
    'ce-stat-needs-human', 'ce-stat-unclassified', 'ce-stat-contact-change',
    'ce-stat-automated', 'ce-stat-unknown',
    'ce-stat-genuine-rate', 'ce-stat-positive-of-replies', 'ce-stat-positive-rate']) {
    assert.match(browser, new RegExp(`id="${id}"`), id);
  }
  // The three rates carry distinct labels — one label must never cover two
  // different denominators.
  for (const label of ['Genuine Reply Rate', 'Positive of Replies', 'Positive Reply Rate']) {
    assert.ok(browser.includes(label), label);
  }
});

test('mobile reply cards collapse to two columns without horizontal layout dependence', () => {
  const desktopRule = browser.indexOf('grid-template-columns: repeat(6, minmax(0, 1fr))');
  const effectiveMobileRule = browser.indexOf('.reply-metrics-bar { grid-template-columns: repeat(2, minmax(0, 1fr)); }', desktopRule);
  assert.ok(desktopRule >= 0);
  assert.ok(effectiveMobileRule > desktopRule, 'mobile override must follow the desktop rule in the cascade');
});
