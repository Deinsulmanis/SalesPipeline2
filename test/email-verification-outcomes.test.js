'use strict';

// Email verification outcomes (owner brief 2026-12-09). Pins: the result tag
// and its parser and send rank; a hold adds [MANUAL HOLD] once and makes the
// lead suppressed, send_last and record never do; an invalid result can only be
// held; only `notes` is ever patched, compare-and-set on the notes read; no
// marker is ever released; identity, campaign and request guards; the tag never
// reads as a suppression or reply marker; and the route is a dry run by
// default, canonical-only for writes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ev = require('../integrations/email-verification-outcomes');
const { sendSuppressionReason, MANUAL_HOLD_TAG } = require('../integrations/pipeline-state');

const root = path.join(__dirname, '..');

// Invented leads; no real address.
const lead = (extra = {}) => ({
  id: 'lead-1', email: 'pat@fixture-roofing.example', intendedCampaignVersion: 'commercial_roofing_campaign_1',
  notes: '', campaign_notes: '{"schema":"commercial_roofing_profile_v1"}', stage: 'Import', emailStatus: '', ...extra,
});
const record = (extra = {}) => ({
  email: 'pat@fixture-roofing.example', campaign_id: 'commercial_roofing_campaign_1', result: 'valid', catch_all: true, action: 'record', ...extra,
});
const payload = (records, extra = {}) => ({
  schema: ev.EMAIL_VERIFICATION_SCHEMA, provider: 'getleads', verified_on: '2026-12-09',
  job_ids: ['job-fixture-1'], applied_by: 'owner', records, ...extra,
});
const plan = (records, leads, extra) => ev.planEmailVerificationOutcomes(payload(records, extra), { leads });

test('E1 the result tag reads back exactly, and ranks in the owner\'s send order', () => {
  const cases = [
    [{ result: 'valid', catchAll: false, action: 'record' }, '[EMAIL VERIFY: getleads 2026-12-09 valid not catch-all]', 0],
    [{ result: 'valid', catchAll: true, action: 'record' }, '[EMAIL VERIFY: getleads 2026-12-09 valid catch-all]', 1],
    [{ result: 'ambiguous', catchAll: null, action: 'send_last' }, '[EMAIL VERIFY: getleads 2026-12-09 ambiguous; send last]', 2],
    [{ result: 'temp_error', catchAll: null, action: 'send_last' }, '[EMAIL VERIFY: getleads 2026-12-09 temp_error; send last]', 2],
    [{ result: 'invalid', catchAll: true, action: 'hold' }, '[EMAIL VERIFY: getleads 2026-12-09 invalid catch-all; excluded]', 3],
    [{ result: 'ambiguous', catchAll: false, action: 'hold' }, '[EMAIL VERIFY: getleads 2026-12-09 ambiguous not catch-all; excluded]', 3],
  ];
  for (const [input, tag, rank] of cases) {
    const built = ev.verificationTag({ provider: 'getleads', verifiedOn: '2026-12-09', ...input });
    assert.equal(built, tag);
    const read = ev.readEmailVerification({ notes: `Earlier note. ${built}` });
    assert.equal(read.result, input.result);
    assert.equal(read.catchAll, input.catchAll);
    assert.equal(read.sendLast, input.action === 'send_last');
    assert.equal(read.excluded, input.action === 'hold');
    assert.equal(ev.emailVerificationRank({ notes: built }), rank);
  }
  assert.equal(ev.readEmailVerification({ notes: 'no record' }), null);
  assert.equal(ev.emailVerificationRank({}), null);
  assert.equal(ev.readEmailVerification('[EMAIL VERIFY: getleads 2026-12-09 valid catch-all]').catchAll, true);
});

test('E2 a hold adds [MANUAL HOLD] once and the tag, keeps every earlier note, and patches notes only', () => {
  const before = 'Called once. [REPLY: Not Interested]';
  const result = plan([record({ result: 'invalid', action: 'hold' })], [lead({ notes: before })]);
  assert.equal(result.changes.length, 1);
  const change = result.changes[0];
  assert.deepEqual(Object.keys(change.patch), ['notes']);
  assert.ok(change.patch.notes.startsWith(MANUAL_HOLD_TAG));
  assert.ok(change.patch.notes.includes(before));
  assert.ok(change.patch.notes.endsWith('[EMAIL VERIFY: getleads 2026-12-09 invalid catch-all; excluded]'));
  assert.equal(change.patch.notes.split(MANUAL_HOLD_TAG).length - 1, 1);
  assert.deepEqual(change.expectedState, {
    notes: before, email: 'pat@fixture-roofing.example', intendedCampaignVersion: 'commercial_roofing_campaign_1',
  });
  // Already held: the hold is not stacked.
  const held = plan([record({ result: 'invalid', action: 'hold' })], [lead({ notes: `${MANUAL_HOLD_TAG} x` })]);
  assert.equal(held.changes[0].patch.notes.split(MANUAL_HOLD_TAG).length - 1, 1);
  assert.equal(held.changes[0].alreadyHeld, true);
});

test('E3 re-running is a no-op, and a newer result replaces the older tag', () => {
  const first = plan([record({ result: 'ambiguous', action: 'send_last' })], [lead({ notes: 'Note.' })]);
  const applied = lead({ notes: first.changes[0].patch.notes });
  const again = plan([record({ result: 'ambiguous', action: 'send_last' })], [applied]);
  assert.equal(again.changes.length, 0);
  assert.equal(again.unchanged, 1);
  const newer = ev.planEmailVerificationOutcomes(payload([record({ result: 'valid', catch_all: false })], { verified_on: '2026-12-20' }), { leads: [applied] });
  const notes = newer.changes[0].patch.notes;
  assert.equal((notes.match(/\[EMAIL VERIFY:/g) || []).length, 1);
  assert.ok(notes.includes('[EMAIL VERIFY: getleads 2026-12-20 valid not catch-all]'));
  assert.ok(notes.startsWith('Note.'));
});

test('E4 only a hold suppresses: send_last and record leave the lead sendable', () => {
  const kinds = [['hold', 'ambiguous'], ['send_last', 'ambiguous'], ['record', 'valid']];
  for (const [action, result] of kinds) {
    const change = plan([record({ action, result })], [lead()]).changes[0];
    const suppressed = sendSuppressionReason({ notes: change.patch.notes, email: 'pat@fixture-roofing.example' });
    if (action === 'hold') assert.ok(suppressed, 'a held lead must be suppressed');
    else assert.equal(suppressed, null, `${action} must not suppress`);
  }
});

test('E5 the tag never reads as a reply, bounce, opt-out, archive or hold marker', () => {
  for (const result of ev.RESULTS) {
    for (const action of ['send_last', 'record']) {
      if (result === 'invalid') continue;
      for (const catchAll of [true, false, null]) {
        const tag = ev.verificationTag({ provider: 'getleads', verifiedOn: '2026-12-09', result, catchAll, action });
        assert.doesNotMatch(tag, /\[REPLY:|\[(BOUNCED|SUPPRESS)|\[ARCHIVED|\[MANUAL HOLD\]|\[RESUME:/i);
        assert.equal(sendSuppressionReason({ notes: tag }), null);
      }
    }
  }
});

test('E6 no marker is ever released, and campaign_notes is never touched', () => {
  const markers = '[BOUNCED: hard] [REPLY: Unsubscribed] [MANUAL HOLD] [RESUME: 2099-01-01T00:00:00.000Z]';
  for (const action of ev.ACTIONS) {
    const result = action === 'hold' ? 'invalid' : 'ambiguous';
    const change = plan([record({ action, result })], [lead({ notes: markers })]).changes[0];
    for (const marker of ['[BOUNCED: hard]', '[REPLY: Unsubscribed]', '[MANUAL HOLD]', '[RESUME: 2099-01-01T00:00:00.000Z]']) {
      assert.ok(change.patch.notes.includes(marker), `${action} dropped ${marker}`);
    }
    assert.equal(change.patch.campaign_notes, undefined);
  }
});

test('E6b a hold that a past [RESUME: ...] would release is refused, never reported as held', () => {
  const released = `${MANUAL_HOLD_TAG} [RESUME: 2026-01-01T00:00:00.000Z]`;
  assert.equal(sendSuppressionReason({ notes: released }), null, 'fixture: the hold is released');
  const result = plan([record({ result: 'invalid', action: 'hold' })], [lead({ notes: released })]);
  assert.equal(result.changes.length, 0);
  assert.deepEqual(result.refusals.map(r => r.code), ['hold_not_effective']);
  // A future resume keeps the hold, so the hold is effective and goes ahead.
  const future = plan([record({ result: 'invalid', action: 'hold' })], [lead({ notes: `${MANUAL_HOLD_TAG} [RESUME: 2099-01-01T00:00:00.000Z]` })]);
  assert.equal(future.changes.length, 1);
});

test('E7 an invalid address can only be held', () => {
  for (const action of ['send_last', 'record']) {
    const result = plan([record({ result: 'invalid', action })], [lead()]);
    assert.equal(result.changes.length, 0);
    assert.deepEqual(result.refusals.map(r => r.code), ['invalid_must_be_held']);
  }
});

test('E8 identity, campaign and request guards refuse, one record at a time', () => {
  const other = lead({ id: 'lead-2', email: 'sam@fixture-guard.example', intendedCampaignVersion: 'security_firms_campaign_1' });
  const twinA = lead({ id: 'lead-3', email: 'twin@fixture.example' });
  const twinB = lead({ id: 'lead-4', email: 'twin@fixture.example' });
  const outside = lead({ id: 'lead-5', email: 'out@fixture.example', intendedCampaignVersion: 'staffing_outreach_campaign_2' });
  const leads = [lead(), other, twinA, twinB, outside];
  const cases = [
    [record({ email: 'nobody@fixture.example' }), 'lead_not_found'],
    [record({ email: 'twin@fixture.example' }), 'lead_not_found'],
    [record({ lead_id: 'lead-2' }), 'identity_mismatch'],
    [record({ email: '' }), 'identity_mismatch'],
    [record({ campaign_id: 'security_firms_campaign_1' }), 'campaign_mismatch'],
    [record({ email: 'out@fixture.example', campaign_id: 'staffing_outreach_campaign_2' }), 'campaign_not_allowed'],
    [record({ result: 'risky' }), 'invalid_record'],
    [record({ action: 'queue' }), 'invalid_record'],
    [record({ catch_all: 'maybe' }), 'invalid_record'],
  ];
  for (const [rec, code] of cases) {
    const result = plan([rec], leads);
    assert.equal(result.changes.length, 0, code);
    assert.deepEqual(result.refusals.map(r => r.code), [code]);
  }
  const dup = plan([record(), record({ result: 'ambiguous', action: 'send_last' })], leads);
  assert.equal(dup.changes.length, 1);
  assert.deepEqual(dup.refusals.map(r => r.code), ['duplicate_in_request']);
  // Email matching ignores case and whitespace; one lead per id even if the corpus repeats it.
  const ok = plan([record({ email: '  PAT@Fixture-Roofing.example ' })], [lead(), lead()]);
  assert.equal(ok.changes.length, 1);
});

test('E9 the payload is validated before anything is read', async () => {
  const bad = [
    payload([record()], { schema: 'x' }), payload([record()], { provider: 'bounceban' }),
    payload([record()], { verified_on: '12/09/2026' }), payload([record()], { job_ids: [] }),
    payload([record()], { applied_by: '' }), payload([]),
    payload(Array.from({ length: ev.MAX_RECORDS + 1 }, () => record())),
  ];
  for (const p of bad) {
    let read = false;
    await assert.rejects(ev.applyEmailVerificationOutcomes({ payload: p, readCorpus: async () => { read = true; return { leads: [] }; }, applyChanges: async () => [] }),
      error => error.code === 'invalid_payload');
    assert.equal(read, false);
  }
});

test('E10 a dry run writes nothing; a live run sends notes patches with expected state and no marker release', async () => {
  const calls = [];
  const corpus = async () => ({ leads: [lead(), lead({ id: 'lead-2', email: 'sam@fixture.example', notes: 'n' })], suppressedEmails: new Set() });
  const records = [record({ result: 'invalid', action: 'hold' }), record({ email: 'sam@fixture.example', result: 'valid', catch_all: true })];
  const dry = await ev.applyEmailVerificationOutcomes({ payload: payload(records), readCorpus: corpus, applyChanges: async c => { calls.push(c); return []; } });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.planned, 2);
  assert.equal(dry.newHolds, 1);
  assert.equal(calls.length, 0);
  const live = await ev.applyEmailVerificationOutcomes({
    payload: payload(records), dryRun: false, readCorpus: corpus,
    applyChanges: async changes => { calls.push(changes); return changes.map(c => ({ leadId: c.leadId, status: 'succeeded' })); },
  });
  assert.equal(calls.length, 1);
  assert.equal(live.written, 2);
  for (const change of calls[0]) {
    assert.deepEqual(Object.keys(change).sort(), ['expectedState', 'leadId', 'patch']);
    assert.deepEqual(Object.keys(change.patch), ['notes']);
    assert.equal(typeof change.expectedState.notes, 'string');
  }
  assert.deepEqual(live.byAction, { hold: 1, record: 1 });
});

test('E11 the route is a dry run by default, canonical-only for writes, and wired to the planner', () => {
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const start = server.indexOf("app.post('/api/email-verification/outcomes'");
  assert.ok(start > 0, 'route exists');
  const route = server.slice(start, server.indexOf('\n});', start));
  assert.match(route, /const dryRun = body\.dry_run !== false;/);
  assert.match(route, /outreachStateMode\(\) !== 'primary' \|\| outreachWriteAuthority\(\) !== 'supabase'/);
  assert.match(route, /applyEmailVerificationOutcomes\(/);
  assert.match(route, /readCorpus: readCampaign3ConvertCorpus/);
  assert.match(route, /applyLeadChanges\(/);
  assert.doesNotMatch(route, /releaseMarkers|campaign_notes|SEND_READY/);
});

test('E12 the Re-engagement Staffing Campaign is on the list (2026-12-11); a "send last" record leaves its lead sendable', () => {
  assert.ok(ev.CAMPAIGNS.includes('reengagement_staffing_campaign_1'));
  const rs = lead({ id: 'rs-1', email: 'pat@fixture-rs.example', intendedCampaignVersion: 'reengagement_staffing_campaign_1', stage: 'Done', notes: 'cohort=CORE_ICP' });
  const result = plan([
    record({ email: 'pat@fixture-rs.example', lead_id: 'rs-1', campaign_id: 'reengagement_staffing_campaign_1', result: 'ambiguous', catch_all: '', action: 'send_last' }),
  ], [rs], { verified_on: '2026-12-11' });
  assert.equal(result.refusals.length, 0);
  assert.equal(result.changes[0].patch.notes, 'cohort=CORE_ICP [EMAIL VERIFY: getleads 2026-12-11 ambiguous; send last]');
  assert.deepEqual(Object.keys(result.changes[0].patch), ['notes'], 'campaign_notes (the sealed profile) is never touched');
  assert.equal(sendSuppressionReason({ notes: result.changes[0].patch.notes, email: rs.email }), null);
  const held = plan([record({ email: 'pat@fixture-rs.example', campaign_id: 'reengagement_staffing_campaign_1', result: 'invalid', catch_all: false, action: 'hold' })], [rs]);
  assert.ok(sendSuppressionReason({ notes: held.changes[0].patch.notes, email: rs.email }));
});
