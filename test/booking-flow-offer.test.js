'use strict';
// Booking flow + offer consistency (owner, 2026-11-30): one offer wording
// everywhere, two specific times and the booking link in every reply draft,
// the sample-list "yes" alerts the owner, the fast-reply probe never drops a
// reply while a pass runs, a no-show prompt and a same-day rebook email, and
// "later" replies always get a dated follow-up task.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const read = path => readFileSync(join(__dirname, '..', path), 'utf8');
const guarantee = require('../guarantee');
const { OFFER_STATEMENT, PRICING_ANSWER, SETUP_FEE_PHRASE, offerWordingProblem } = guarantee;

const OWNER_WORDING = 'We start with a 30-day pilot: we test targeting and messaging for your market to find what books '
  + 'meetings with your ideal employers. You only pay for qualified meetings that actually take place. No-shows are free, '
  + "and there's no retainer or minimum.";

// ── offer wording ────────────────────────────────────────────────────────────
test('O1. the offer statement is the owner wording exactly; the setup fee is one phrase with no amount', () => {
  assert.equal(OFFER_STATEMENT, OWNER_WORDING);
  assert.equal(SETUP_FEE_PHRASE, 'a one-time setup fee, covered on the call');
  assert.equal(PRICING_ANSWER, `${OWNER_WORDING} There is also a one-time setup fee, covered on the call.`);
  assert.equal(guarantee.GUARANTEE_TEMPLATE, OWNER_WORDING);
  assert.equal(guarantee.hasIntactGuarantee(`Hi.\n\n${OWNER_WORDING}\n\nDeins`, 'Acme Staffing'), true);
  assert.equal(guarantee.hasIntactGuarantee('You only pay for the appointments booked through this system.', 'Acme'), false);
  assert.throws(() => guarantee.guaranteeFor(''), /company is required/);
});

test('O2. every offer surface carries the wording verbatim and none carries an amount or the old fee wording', () => {
  const { STAFFING_PRODUCT_FACTS } = require('../product-facts');
  const { OFFERS } = require('../integrations/offer-config');
  const { STAFFING_CLARIFICATION } = require('../integrations/staffing-reply-policy');
  const { pricingDeflection } = require('../booking');
  const surfaces = {
    productFacts: STAFFING_PRODUCT_FACTS,
    approvedClaims: OFFERS.industrial_staffing.approvedClaims.join('\n'),
    replyPolicy: STAFFING_CLARIFICATION,
    pricingDeflection: pricingDeflection('Acme Staffing', { family: 'industrial_staffing' }),
    rules: read('docs/skills/scalelab-reply-drafting/RULES.md'),
  };
  for (const [name, text] of Object.entries(surfaces)) {
    assert.ok(text.includes(OWNER_WORDING), `${name} carries the offer statement verbatim`);
    assert.doesNotMatch(text, /meeting fees|performance[- ]based|appointments booked through/i, `${name}: no old fee wording`);
    assert.doesNotMatch(text, /\$\s*\d|\b\d+\s*(?:usd|dollars?)\b/i, `${name}: no amount`);
  }
  assert.ok(OFFERS.industrial_staffing.approvedClaims.includes('There is also a one-time setup fee, covered on the call.'));
  // The reply-screen pricing answer and the warm pricing deflection are the same words.
  assert.ok(surfaces.pricingDeflection.startsWith(PRICING_ANSWER));
  // Agent v2 (shadow) fact wording follows the same terms.
  const { OFFER_FACTS } = require('../integrations/agent-v2-contract');
  assert.equal(OFFER_FACTS.F_PERFORMANCE_BASED, 'You only pay for qualified meetings that actually take place.');
  assert.equal(OFFER_FACTS.F_NO_MEETINGS_NO_FEES, "No-shows are free, and there's no retainer or minimum.");
});

test('O3. offerWordingProblem refuses amounts and paraphrases, and accepts the verbatim wording', () => {
  assert.equal(offerWordingProblem(`Thanks. ${PRICING_ANSWER}`), null);
  assert.equal(offerWordingProblem('Happy to set up a call.'), null);
  assert.equal(offerWordingProblem(`${OWNER_WORDING} It is $500 per meeting.`), 'offer_amount');
  assert.equal(offerWordingProblem('The setup is 1,200 dollars.'), 'offer_amount');
  assert.equal(offerWordingProblem('You only pay when a meeting happens, and no-shows are on us.'), 'offer_paraphrased');
  assert.equal(offerWordingProblem('It is performance-based.'), 'offer_paraphrased');
  assert.equal(offerWordingProblem('There is a setup fee.'), 'offer_paraphrased');
  assert.equal(offerWordingProblem(`${OWNER_WORDING.replace('qualified ', '')}`), 'offer_paraphrased');
});

test('O4. configured staffing pricing wording that is not the offer statement, or names an amount, is not used', () => {
  const { offerForLead } = require('../integrations/offer-config');
  const lead = { id: 'x', company: 'Acme Staffing', campaign: 'Industrial Campaign 3', email: 'a@acmestaffing.com',
    emailTemplateId: 'staffing-v4', clientId: 'scalelab', leadNiche: 'industrial_staffing' };
  assert.equal(offerForLead(lead, {}).id, 'industrial_staffing_employer_acquisition_v1');
  assert.equal(offerForLead(lead, { STAFFING_PRICING_APPROVED_WORDING: 'No meetings, no meeting fees.' }).pricing, null);
  assert.equal(offerForLead(lead, { STAFFING_PRICING_APPROVED_WORDING: `${PRICING_ANSWER} It is $300.` }).pricing, null);
  assert.equal(offerForLead(lead, { STAFFING_PRICING_APPROVED_WORDING: PRICING_ANSWER }).pricing.approvedWording, PRICING_ANSWER);
});

test('O5. staffingPricingProblem: the rule behind O4', () => {
  const { staffingPricingProblem } = require('../integrations/offer-config');
  assert.equal(staffingPricingProblem('No meetings, no meeting fees.'), 'offer_statement_missing');
  assert.equal(staffingPricingProblem(`${PRICING_ANSWER} About $300.`), 'offer_amount');
  assert.equal(staffingPricingProblem(PRICING_ANSWER), null);
});

// ── meeting times ────────────────────────────────────────────────────────────
const times = require('../integrations/meeting-times');
const MONDAY = new Date('2026-11-30T17:30:00Z');   // Monday morning, Vancouver
// Owner wall-clock time, from the runtime's own time-zone data (tzdata 2026e
// keeps Vancouver on UTC-7 all year; older data does not), so the test pins
// "10:00 and 13:00 owner time" rather than a UTC offset.
const ownerClock = ms => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Vancouver', hourCycle: 'h23',
  hour: '2-digit', minute: '2-digit' }).format(new Date(ms));

test('T1. candidates are business days at the owner hours, 16 h ahead, holidays skipped', () => {
  const slots = times.candidateSlots({ now: MONDAY, env: {} });
  assert.equal(slots[0].dayKey, '2026-12-01');
  assert.equal(ownerClock(slots[0].start), '10:00');
  assert.equal(ownerClock(slots[1].start), '13:00');
  assert.equal(slots[1].dayKey, '2026-12-01');
  assert.ok(!slots.some(slot => ['2026-12-05', '2026-12-06'].includes(slot.dayKey)), 'no weekend');
  const holiday = times.candidateSlots({ now: new Date('2026-12-23T18:00:00Z'), env: {} }).map(slot => slot.dayKey);
  for (const day of ['2026-12-24', '2026-12-25', '2026-12-31', '2027-01-01']) assert.ok(!holiday.includes(day), day);
  assert.deepEqual(times.slotHours({ SCALELAB_MEETING_SLOT_HOURS_PT: '9,15' }), [9, 15]);
  assert.deepEqual(times.slotHours({ SCALELAB_MEETING_SLOT_HOURS_PT: '3,22' }), [10, 13]);
});

test('T2. busy calendar time is skipped and the two times fall on different days', () => {
  const slots = times.candidateSlots({ now: MONDAY, env: {} });
  const iso = ms => new Date(ms).toISOString();
  const busy = times.busyIntervals([
    { start: { dateTime: iso(slots[0].start - 15 * 60000) }, end: { dateTime: iso(slots[0].start + 15 * 60000) } },
    { status: 'cancelled', start: { dateTime: iso(slots[1].start) }, end: { dateTime: iso(slots[1].end) } },
    { transparency: 'transparent', start: { date: '2026-12-02' }, end: { date: '2026-12-03' } },
  ]);
  const [a, b] = times.pickTwoSlots(slots, busy);
  assert.equal(a.start, slots[1].start, 'the 10:00 slot is busy; a cancelled event does not block 13:00');
  assert.equal(b.dayKey, '2026-12-02');
  assert.equal(times.pickTwoSlots(slots.slice(0, 1), []), null);
});

test('T3. the times read in the prospect time zone, from the agency state', () => {
  assert.equal(times.prospectTimeZone({ campaign_notes: JSON.stringify({ hq_state: 'Texas' }) }).tz, 'America/Chicago');
  assert.equal(times.prospectTimeZone({ city: 'Columbus, OH' }).tz, 'America/New_York');
  assert.equal(times.prospectTimeZone({}).tz, 'America/New_York');
  assert.equal(times.formatSlot(Date.parse('2026-12-01T18:00:00Z'), 'America/Chicago'), 'Tuesday, Dec 1 at 12:00 pm CT');
  assert.equal(times.formatSlot(Date.parse('2026-12-01T18:00:00Z'), 'America/Los_Angeles'), 'Tuesday, Dec 1 at 10:00 am PT');
});

test('T4. createMeetingTimes reads the calendar once and falls back to the link alone on any failure', async () => {
  const link = 'https://calendar.app.google/test-link';
  const calls = [];
  const ok = times.createMeetingTimes({ calendarId: 'cal', link, listEvents: async args => { calls.push(args); return []; } });
  const result = await ok({ now: MONDAY, lead: { campaign_notes: JSON.stringify({ state: 'TX' }) } });
  assert.equal(calls.length, 1);
  assert.equal(result.source, 'calendar');
  const [first, second] = result.slots;
  assert.equal(result.tz, 'America/Chicago');
  assert.equal(result.sentence, `Would ${times.formatSlot(first.start, 'America/Chicago')} or ${times.formatSlot(second.start, 'America/Chicago')}`
    + ` work for a quick 15-minute call? If neither suits, you can pick any time that does here: ${link}`);
  assert.match(result.sentence, /^Would Tuesday, Dec 1 at \d{1,2}:00 [ap]m CT or Wednesday, Dec 2 at \d{1,2}:00 [ap]m CT/);
  const failing = times.createMeetingTimes({ calendarId: 'cal', link, listEvents: async () => { throw new Error('403'); } });
  assert.equal((await failing({ now: MONDAY })).sentence, times.linkOnlySentence(link));
  const unconfigured = times.createMeetingTimes({ calendarId: '', link, listEvents: null });
  assert.equal((await unconfigured({ now: MONDAY })).reason, 'calendar_unconfigured');
  assert.throws(() => times.createMeetingTimes({ calendarId: 'cal' }), /booking link/);
});

// ── drafts ───────────────────────────────────────────────────────────────────
const drafter = require('../integrations/scalelab-reply-drafter');
const TIMES = { sentence: `Would Tuesday, Dec 1 at 1:00 pm ET or Wednesday, Dec 2 at 1:00 pm ET work for a quick 15-minute call? If neither suits, you can pick any time that does here: ${drafter.bookingLink()}` };

test('D1. every positive draft ends with two specific times and the booking link', async () => {
  const make = drafter.createReplyDrafter();
  for (const intent of ['interest', 'information_request', 'pricing_request', 'meeting_request', 'reschedule_request']) {
    const draft = await make({ intent, firstName: 'Pat', times: TIMES });
    assert.ok(draft.text.endsWith(`${TIMES.sentence}\n\nDeins`), intent);
    assert.equal(offerWordingProblem(draft.text), null, intent);
  }
  const noTimes = await make({ intent: 'interest', firstName: 'Pat' });
  assert.ok(noTimes.text.includes(times.linkOnlySentence(drafter.bookingLink())), 'the link alone without times');
});

test('D2. pricing is guarantee-led, never model text, with times and no amount', async () => {
  let engineCalls = 0;
  const make = drafter.createReplyDrafter({ engine: async () => { engineCalls += 1; return { text: 'It is $400 a meeting.', source: 'm' }; } });
  const draft = await make({ intent: 'pricing_request', firstName: 'Pat', times: TIMES });
  assert.equal(engineCalls, 0);
  assert.equal(draft.text, `Hi Pat,\n\nThanks for asking. ${PRICING_ANSWER}\n\n${TIMES.sentence}\n\nDeins`);
  assert.doesNotMatch(draft.text, /\[FILL/);
});

test('D3. a model draft that names an amount or paraphrases the offer is replaced by the template; its own calendar line is dropped', async () => {
  const amount = drafter.createReplyDrafter({ engine: async () => ({ text: 'Hi Pat,\n\nIt costs $500.\n\nDeins', source: 'm' }) });
  const a = await amount({ intent: 'interest', firstName: 'Pat', times: TIMES });
  assert.equal(a.source, 'template_v1');
  assert.doesNotMatch(a.text, /\$500/);
  const paraphrase = drafter.createReplyDrafter({ engine: async () => ({ text: 'Hi Pat,\n\nYou only pay when meetings happen.\n\nDeins', source: 'm' }) });
  assert.equal((await paraphrase({ intent: 'information_request', firstName: 'Pat', times: TIMES })).source, 'template_v1');
  const linked = drafter.createReplyDrafter({ engine: async () => ({ text: `Hi Pat,\n\nGreat question.\n\nBook here: ${drafter.bookingLink()}\n\nDeins`, source: 'm' }) });
  const l = await linked({ intent: 'interest', firstName: 'Pat', times: TIMES });
  assert.equal(l.text, `Hi Pat,\n\nGreat question.\n\n${TIMES.sentence}\n\nDeins`);
});

test('D4. the queue passes the lead to the meeting-times reader and the times into the draft', async () => {
  const { queueRoutedReplies } = require('../integrations/scalelab-reply-alerts');
  const seen = [];
  const rows = new Map();
  const store = { enqueue: async row => { rows.set(row.action_id, row); return { ...row, draft_text: null }; },
    transition: async (id, _f, patch) => { Object.assign(rows.get(id), patch); return rows.get(id); } };
  const lead = { id: 'L1', company: 'Acme Staffing', contactName: 'Pat Lee', campaign_notes: JSON.stringify({ state: 'TX' }) };
  await queueRoutedReplies({ records: [{ mode: 'apply', step: 'complete', action_id: 'a'.repeat(64), lead_id: 'L1', message_id: 'm1',
    mailbox_id: 'primary', received_at: '2026-11-30T17:00:00Z', verdict: { intent: 'meeting_request' } }], leads: [lead],
  threads: new Map([['a'.repeat(64), { threadId: 't1', text: 'Can we talk?' }]]), store, drafter: drafter.createReplyDrafter(),
  meetingTimes: async ({ lead: l }) => { seen.push(l.id); return TIMES; },
  now: new Date('2026-11-30T17:05:00Z'), env: { SCALELAB_FAST_REPLY_ENABLED: 'true' } });
  assert.deepEqual(seen, ['L1']);
  assert.ok(rows.get('a'.repeat(64)).draft_text.includes(TIMES.sentence));
});

// ── sample-list "yes": alert + reply screen ──────────────────────────────────
test('A1. a sample-list request alerts the owner and its reply-screen draft blocks Send', async () => {
  const { ALERT_INTENTS, smsText, hasPlaceholder } = require('../integrations/scalelab-fast-reply');
  assert.ok(ALERT_INTENTS.includes('sample_list_request'));
  assert.match(smsText({ firstName: 'Pat', company: 'Acme', intent: 'sample_list_request', link: 'L' }), /wants the sample list/);
  const draft = await drafter.createReplyDrafter()({ intent: 'sample_list_request', firstName: 'Pat', times: TIMES });
  assert.equal(draft.text, drafter.SAMPLE_LIST_NOTE);
  assert.equal(hasPlaceholder(draft.text), true);
  assert.match(read('supabase/migrations/20261130120000_scalelab_reply_queue_sample_list_intent.sql'),
    /'reschedule_request',\s+'sample_list_request'/);
  assert.match(read('public/index.html'), /sample_list_request: 'Wants the sample list'/);
});

// ── probe: no reply dropped while a pass runs ───────────────────────────────
test('P1. the probe keeps its position until the caller commits, so a deferred pass is retried', async () => {
  const { createReplyProbe } = require('../integrations/gmail-reply-probe');
  let history = '100';
  const gmail = { users: {
    getProfile: async () => ({ data: { historyId: '100' } }),
    history: { list: async ({ startHistoryId }) => (startHistoryId === history
      ? { data: { historyId: '101', history: [{ messagesAdded: [{ message: { labelIds: ['INBOX'] } }] }] } }
      : { data: { historyId: startHistoryId } }) },
  } };
  const probe = createReplyProbe({ listInboxes: () => [{ id: 'primary' }], gmailFor: () => gmail });
  await (await probe()).commit();                     // initialize
  assert.equal((await probe()).newInbound, 1);       // pass could not start: no commit
  const again = await probe();
  assert.equal(again.newInbound, 1, 'the same message is seen again');
  again.commit();
  history = 'none';
  assert.equal((await probe()).newInbound, 0, 'committed: not seen again');
});

test('P2. the server commits only when the check-only pass actually started', () => {
  const server = read('server.js');
  assert.match(server, /if \(spawnAgentCheckOnly\(\{ FAST_REPLY_TRIGGER: 'true' \}\)\) probe\.commit\(\);/);
  assert.match(server, /console\.log\('\[cron\] Agent already running — skipping check-only pass this tick'\);\n\s+return false;/);
});

// ── sample list draft ───────────────────────────────────────────────────────
test('S1. the sample list ask carries the times and the booking link, and no other link', () => {
  const sl = require('../integrations/scalelab-sample-list');
  const link = drafter.bookingLink();
  const employers = [{ company: 'Plant One', domain: 'plantone.com', city: 'Austin', state: 'TX', openRoles: 3, exampleRoles: ['Welder'] }];
  const body = sl.renderSampleListBody({ firstName: 'Pat', company: 'Acme', market: 'Texas', employers, cta: TIMES.sentence, link });
  assert.ok(body.includes(`Worth a quick call to walk through how we'd approach them? ${TIMES.sentence}`));
  assert.equal(sl.sampleListBodyProblem(body, { link }), null);
  assert.equal(sl.sampleListBodyProblem(body), 'sample list body contains a link or domain');
  assert.equal(sl.sampleListBodyProblem(`${body} https://evil.example`, { link }), 'sample list body contains a link or domain');
  assert.doesNotThrow(() => sl.renderSampleListHtml(body, employers, { link }));
  assert.throws(() => sl.renderSampleListBody({ firstName: 'Pat', company: 'Acme', market: 'Texas', employers, cta: 'Call me', link }), /booking link/);
  // Without a link the body is exactly as before.
  assert.match(sl.renderSampleListBody({ firstName: 'Pat', company: 'Acme', market: 'Texas', employers }), /Worth a 15-minute call to walk through how we'd approach them\?\n\nDeins$/);
});

// ── no-show ──────────────────────────────────────────────────────────────────
test('N1. one owner prompt 15 minutes after a booked call starts, with no prospect data; a reschedule prompts again', async () => {
  const { dueNoShowPrompts, noShowPromptText, createNoShowPrompter } = require('../integrations/no-show-prompt');
  const now = new Date('2026-12-01T18:20:00Z');
  const events = [
    { id: 'e1', start: { dateTime: '2026-12-01T18:00:00Z' }, attendees: [{ email: 'pat@acme.com' }] },      // 20 min ago: due
    { id: 'e2', start: { dateTime: '2026-12-01T18:10:00Z' } },                                               // 10 min ago: not yet
    { id: 'e3', start: { dateTime: '2026-12-01T16:00:00Z' } },                                               // too old
    { id: 'e4', status: 'cancelled', start: { dateTime: '2026-12-01T18:00:00Z' } },
  ];
  assert.deepEqual(dueNoShowPrompts(events, { now }).map(event => event.id), ['e1']);
  const text = noShowPromptText({ start: Date.parse('2026-12-01T18:00:00Z'), dashboardUrl: 'https://dash.example/' });
  assert.match(text, /^Booked call at \d{1,2}:00 [ap]m Vancouver time: did they show\? If not, mark No show on the Pipeline card to start the same-day rebook email\. https:\/\/dash\.example\/#pipeline$/);
  assert.doesNotMatch(text, /@|acme/i);
  const sent = [];
  let list = events;
  const prompter = createNoShowPrompter({ listEvents: async () => list, sendSms: async t => { sent.push(t); return { sent: true }; }, dashboardUrl: 'https://dash.example' });
  assert.equal((await prompter({ now })).prompted, 1);
  assert.equal((await prompter({ now })).prompted, 0, 'once per booking');
  list = [{ id: 'e1', start: { dateTime: '2026-12-01T19:00:00Z' } }];
  assert.equal((await prompter({ now: new Date('2026-12-01T19:16:00Z') })).prompted, 1, 'a rescheduled time is prompted');
});

test('N2. the no-show rebook email goes the same day and carries the booking link', () => {
  const seq = require('../integrations/stage-sequences');
  assert.equal(seq.SEQUENCE_TIMING.NO_SHOW_STEP_1_BUSINESS_DAYS, 0);
  assert.equal(seq.SEQUENCES.no_show_recovery_v1.delays[0], 0);
  assert.equal(seq.SEQUENCES.no_show_recovery_v1.requiresEnrollment, true, 'a person still enrolls it');
  const lead = { company: 'Acme Staffing', contactName: 'Pat Lee', campaign: 'Industrial Campaign 3', leadNiche: 'industrial_staffing' };
  const one = seq.SEQUENCE_COPY.no_show_recovery_v1[0](lead).body;
  assert.ok(one.includes('https://calendar.app.google/'), 'booking link');
  assert.equal(seq.SEQUENCE_COPY.no_show_recovery_v1[0](lead).body, one, 'deterministic: preview equals send');
  assert.doesNotMatch(one, /today/);
  assert.equal(seq.nextStepDueAt(seq.SEQUENCES.no_show_recovery_v1, { step: 0, enrolledAt: '2026-12-01T19:00:00Z' }), '2026-12-01T19:00:00Z');
  assert.match(read('server.js'), /if \(fastReplyConfig\(\)\.smsEnabled && calendarSyncReadiness\(\)\.configured\) \{\n\s+try \{\n\s+const result = await noShowPrompter\(\);/);
});

// ── "later" replies ─────────────────────────────────────────────────────────
test('L1. looser later wording gives a date; nothing gives 30 days out on a business day', () => {
  const { looseRecontactDate: loose, assumedRecontactDate } = require('../integrations/recontact-date');
  const now = '2026-11-30T17:00:00Z';
  const cases = [
    ['Reach out after the holidays', '2027-01-05'], ['maybe Q1', '2027-01-05'], ['try us next year', '2027-01-05'],
    ['in a few weeks', '2026-12-21'], ['in 2 weeks', '2026-12-14'], ['swamped until mid March', '2027-03-15'],
    ['check back in the spring', '2027-03-22'], ['after March', '2027-04-01'], ['in a couple of months', '2027-02-01'],
    ['not right now', ''], ['', ''],
  ];
  for (const [text, expected] of cases) assert.equal(loose(text, { now }), expected, text);
  assert.equal(assumedRecontactDate(now), '2026-12-30');
  assert.equal(assumedRecontactDate('2026-11-28T17:00:00Z'), '2026-12-28');   // Dec 28 2026 is a Monday
});

test('L2. a later reply with no date gets a task 30 days out, marked date assumed; a past stated date still goes to review', () => {
  const { planScaleLabRoute } = require('../integrations/scalelab-reply-router');
  const { VERSION } = require('../integrations/scalelab-response-classification');
  const lead = { id: 'lead-1', clientId: 'scalelab', company: 'Acme Staffing', email: 'buyer@example.com', stage: 'Contacted', notes: '' };
  const state = { lead, boards: [], suppressed: new Set() };
  const base = { id: 'x', leadId: 'lead-1', senderInboxId: 's', messageId: 'm', threadId: 't', eventId: 'gmail-reply:m',
    at: '2026-11-30T17:00:00.000Z', historical: false };
  const noDate = planScaleLabRoute({ ...base, verdict: { intent: 'future_contact', revisitDate: null, version: VERSION } }, state);
  assert.deepEqual([noDate.action, noDate.dueAt, noDate.dateAssumed], ['create_follow_up', '2026-12-30', true]);
  const dated = planScaleLabRoute({ ...base, verdict: { intent: 'future_contact', revisitDate: '2027-01-05', version: VERSION } }, state);
  assert.deepEqual([dated.dueAt, dated.dateAssumed], ['2027-01-05', undefined]);
  const past = planScaleLabRoute({ ...base, verdict: { intent: 'future_contact', revisitDate: '2026-11-01', version: VERSION } }, state);
  assert.deepEqual([past.action, past.reason], ['review', 'recontact_date_not_proven']);
  assert.match(read('integrations/scalelab-reply-router.js'), /dueAt: initial\.dueAt, \.\.\.\(initial\.dateAssumed \? \{ dateAssumed: true \} : \{\}\),/);
});

test('L3. the Haiku check reads a date from the prospect words when the strict rule found none', () => {
  const { validateScaleLabModel } = require('../integrations/scalelab-reply-haiku');
  const current = 'Interested, but we are slammed. Reach out after the holidays and we can talk.';
  const context = [{ id: 'turn1', text: 'We book employer meetings for staffing agencies.' }];
  const raw = { intent: 'future_contact', confidence: 0.95, recommendation: 'dated_follow_up', buyerInterest: true,
    evidence: [{ ref: 'inbound', quote: 'Reach out after the holidays' }] };
  const verdict = validateScaleLabModel(raw, { current, context, firstPass: { revisitDate: null }, occurredAt: '2026-11-30T17:00:00Z' });
  assert.equal(verdict.intent, 'future_contact');
  assert.equal(verdict.revisitDate, '2027-01-05');
});
