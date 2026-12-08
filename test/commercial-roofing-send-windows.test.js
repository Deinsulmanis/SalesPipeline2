'use strict';

// Commercial Roofing lead-local send windows (owner brief 2026-12-08, Phase 2).
// Pins: the window verdict (weekends in lead-local AND Pacific time, Friday
// evening ends at 19:00 lead-local, DST, Arizona, Alaska, Hawaii); the timezone
// resolver; the seeded 50/50 assignment; the sealed-profile window group (old
// seals stay valid); the write guard and planner (uncontacted Import leads,
// campaign_notes only, never SEND_READY, dry run writes nothing); the dormant
// cron; and that Campaign 3 and Campaign 4 (pools, routing, per-inbox counts,
// split plan, timing) are exactly what they are without Commercial Roofing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const windows = require('../integrations/commercial-roofing-send-windows');
const profile = require('../integrations/commercial-roofing-profile');
const roofing = require('../integrations/commercial-roofing-campaign');
const crImport = require('../integrations/commercial-roofing-import');
const crAssign = require('../integrations/commercial-roofing-assign');
const crWindows = require('../integrations/commercial-roofing-windows-assign');
const crShare = require('../integrations/commercial-roofing-share');
const insShare = require('../integrations/insurance-campaign-1-share');
const share = require('../integrations/campaign-4-share');
const { chooseSender } = require('../integrations/gmail-sender-routing');
const { fairShareQueuedOrder } = require('../integrations/scheduled-slot-allocator');
const { JOLE_EARLY_CRON } = require('../integrations/clients/send-windows');

const { COMMERCIAL_ROOFING, isCommercialRoofingMarked, commercialRoofingCampaignNotesRefusal } = roofing;
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const NOW = () => '2026-12-08T18:00:00.000Z';
const SEED = 'cr-send-window-test-2026-12-08';

// ── fixtures (invented values) ───────────────────────────────────────────────
const row = (extra = {}) => ({
  email: 'sam@fixtureroofco.com', first_name: 'Sam', last_name: 'Ortiz', title: 'Owner', company_name: 'Fixture Roof Co',
  website: 'https://fixtureroofco.com', domain: 'fixtureroofco.com', city: 'Austin', state: 'TX', employee_band: '20 - 99',
  revenue_band: 'Not Available', segment: 'COMMERCIAL_ROOFING', focus_tag: 'COMMERCIAL_CORE', icp_reason_code: 'VERIFIED_COMMERCIAL_ROOFER',
  source_pool: 'P1', services: 'single_ply;metal', verticals: 'warehouse_industrial', multi_location: 'N',
  hiring_sales_or_estimator_90d: 'Y', google_ads_last_30d: 'not_checked', linkedin_url: '', email_status: 'valid', send_priority: '1',
  email_on_company_domain: 'Y', verified_at: '2026-12-05T10:00:00Z', jev_model: 'jev-1.14.0', contact_source: 'QuickEnrich', ...extra,
});
let ids = 0;
function crLead(rowExtra = {}) {
  const n = ++ids;
  const domain = `roof${n}.com`;
  const result = crImport.evaluateCommercialRoofingImport({ schema: crImport.CR_IMPORT_SCHEMA, campaign_id: COMMERCIAL_ROOFING.id,
    sourcing_run_id: 'roofing-full-2026-12-05', records: [{ row: row({ email: `sam@${domain}`, domain, website: `https://${domain}`,
      company_name: `Roof ${n}`, ...rowExtra }) }] }, {}, { now: NOW, newId: () => `crwin${n}` });
  assert.equal(result.accepted.length, 1, JSON.stringify(result.refusals));
  return result.accepted[0].lead;
}
function assigned(lead, opener = '7') {
  const plan = crAssign.planCommercialRoofingAssignment({ schema: crAssign.CR_ASSIGN_SCHEMA, assigned_by: 'owner', records: [{
    lead_id: lead.id, email: lead.email, copy_first_name: 'Sam', copy_metro: 'austin', copy_role: '', copy_opener_rule: opener, copy_condo_keyword: '',
  }] }, { leads: [lead] }, { now: NOW });
  assert.equal(plan.changes.length, 1, JSON.stringify(plan.refusals));
  return { ...lead, ...plan.changes[0].patch };
}
const windowsPayload = (extra = {}) => ({ schema: crWindows.CR_WINDOWS_SCHEMA, seed: SEED, assigned_by: 'owner', ...extra });
function windowed(leads, seed = SEED) {
  const plan = crWindows.planCommercialRoofingWindows(windowsPayload({ seed }), { leads });
  assert.equal(plan.refusals.length, 0, JSON.stringify(plan.refusals));
  const patches = new Map(plan.changes.map(change => [change.leadId, change.patch]));
  return leads.map(lead => ({ ...lead, ...(patches.get(lead.id) || {}) }));
}
const verdict = (group, timezone, iso, deadlineMinutes = 0) => windows.sendWindowVerdict({ group, timezone, now: Date.parse(iso), deadlineMinutes });

// ── window verdicts ──────────────────────────────────────────────────────────
test('W1. windows are 06:30-08:30 and 17:00-19:00 lead-local; a run must finish inside the window; nothing at or after the end', () => {
  assert.deepEqual(windows.SEND_WINDOWS, { MORNING: { start: [6, 30], end: [8, 30] }, EVENING: { start: [17, 0], end: [19, 0] } });
  // Monday 2026-12-14, New York (EST, UTC-5).
  assert.equal(verdict('MORNING', 'America/New_York', '2026-12-14T11:29:00Z').open, false, '06:29 not yet');
  assert.equal(verdict('MORNING', 'America/New_York', '2026-12-14T11:30:00Z').open, true, '06:30 opens');
  assert.equal(verdict('MORNING', 'America/New_York', '2026-12-14T13:21:00Z', 9).open, true, '08:21 + 9 min ends at 08:30');
  assert.equal(verdict('MORNING', 'America/New_York', '2026-12-14T13:25:00Z', 9).open, false, '08:25 + 9 min would run past 08:30');
  assert.equal(verdict('MORNING', 'America/New_York', '2026-12-14T13:29:00Z').open, true, 'final per-send check: 08:29 still open');
  assert.equal(verdict('MORNING', 'America/New_York', '2026-12-14T13:30:00Z').open, false, '08:30 is closed');
  assert.equal(verdict('EVENING', 'America/New_York', '2026-12-14T13:00:00Z').open, false, 'the other group is closed');
  assert.equal(verdict('EVENING', 'America/New_York', '2026-12-14T22:00:00Z').open, true, '17:00 opens');
  assert.equal(verdict('EVENING', 'America/New_York', '2026-12-15T00:00:00Z').open, false, '19:00 is closed');
  // Unknown group or timezone fails closed.
  assert.equal(verdict('', 'America/New_York', '2026-12-14T11:30:00Z').open, false);
  assert.equal(verdict('NIGHT', 'America/New_York', '2026-12-14T11:30:00Z').open, false);
  assert.equal(verdict('MORNING', 'Europe/London', '2026-12-14T11:30:00Z').open, false);
  assert.equal(verdict('MORNING', '', '2026-12-14T11:30:00Z').open, false);
});

test('W2. weekend rule: never Saturday or Sunday lead-local, never in Pacific time; Friday evening ends at 19:00 lead-local, nothing rolls into Saturday', () => {
  // Friday 2026-12-18.
  assert.equal(verdict('EVENING', 'America/New_York', '2026-12-18T23:50:00Z').open, true, 'Fri 18:50 ET');
  assert.equal(verdict('EVENING', 'America/New_York', '2026-12-18T23:55:00Z', 9).open, false, 'Fri 18:55 ET + 9 runs past 19:00');
  assert.equal(verdict('EVENING', 'America/New_York', '2026-12-19T00:00:00Z').open, false, 'Fri 19:00 ET');
  assert.equal(verdict('EVENING', 'America/Los_Angeles', '2026-12-19T02:50:00Z', 9).open, true, 'Fri 18:50 PT + 9 = 18:59');
  assert.equal(verdict('EVENING', 'America/Los_Angeles', '2026-12-19T03:00:00Z').open, false, 'Fri 19:00 PT');
  assert.equal(verdict('EVENING', 'Pacific/Honolulu', '2026-12-19T03:30:00Z').open, true, 'Fri 17:30 HST is Fri 19:30 PT');
  // Saturday and Sunday: refused in Pacific time first, and lead-local.
  for (const iso of ['2026-12-19T11:30:00Z', '2026-12-19T22:30:00Z', '2026-12-20T11:30:00Z', '2026-12-20T22:30:00Z']) {
    for (const [group, tz] of [['MORNING', 'America/New_York'], ['EVENING', 'America/New_York'], ['EVENING', 'America/Chicago']]) {
      assert.equal(verdict(group, tz, iso).open, false, `${group} ${tz} ${iso}`);
    }
  }
  assert.equal(verdict('MORNING', 'America/New_York', '2026-12-19T11:30:00Z').reason, 'weekend in Pacific time');
  // Friday 21:30 PT is already Saturday 00:30 in New York: the lead-local weekend refuses it.
  assert.equal(verdict('MORNING', 'America/New_York', '2026-12-19T05:30:00Z').reason, "weekend in the lead's timezone");
  // Monday 06:35 ET is Monday 03:35 PT: open.
  assert.equal(verdict('MORNING', 'America/New_York', '2026-12-21T11:35:00Z', 9).open, true);
});

test('W3. daylight saving, Arizona, Alaska and Hawaii follow the lead\'s own clock', () => {
  // Winter (2026-12-14): Denver and Phoenix are both UTC-7.
  assert.equal(verdict('MORNING', 'America/Denver', '2026-12-14T13:30:00Z').open, true);
  assert.equal(verdict('MORNING', 'America/Phoenix', '2026-12-14T13:30:00Z').open, true);
  // Summer (2027-06-14): Denver is UTC-6, Phoenix stays UTC-7.
  assert.equal(verdict('MORNING', 'America/Denver', '2027-06-14T12:30:00Z').open, true, '06:30 MDT');
  assert.equal(verdict('MORNING', 'America/Phoenix', '2027-06-14T12:30:00Z').open, false, '05:30 MST');
  assert.equal(verdict('MORNING', 'America/Phoenix', '2027-06-14T13:30:00Z').open, true, '06:30 MST');
  // DST change day (Sunday 2027-03-14) is a weekend anyway; Monday after uses the new offset.
  assert.equal(verdict('MORNING', 'America/New_York', '2027-03-15T10:30:00Z').open, true, '06:30 EDT');
  assert.equal(verdict('MORNING', 'America/New_York', '2027-03-15T11:30:00Z').open, true, '07:30 EDT');
  assert.equal(verdict('MORNING', 'America/New_York', '2027-03-15T12:30:00Z').open, false, '08:30 EDT');
  // Alaska and Hawaii.
  assert.equal(verdict('EVENING', 'America/Anchorage', '2026-12-15T02:30:00Z').open, true, 'Mon 17:30 AKST');
  assert.equal(verdict('MORNING', 'Pacific/Honolulu', '2026-12-14T16:30:00Z').open, true, 'Mon 06:30 HST');
  assert.equal(verdict('MORNING', 'Pacific/Honolulu', '2026-12-14T16:29:00Z').open, false);
});

test('W4. the timezone resolver: state, split states by city, HQ state, and an Eastern-safe fallback flagged as such', () => {
  const tz = p => windows.resolveLeadTimezone(p);
  assert.deepEqual(tz({ state: 'NY', city: 'Albany' }), { timezone: 'America/New_York', source: 'state' });
  assert.deepEqual(tz({ state: 'ca' }), { timezone: 'America/Los_Angeles', source: 'state' });
  assert.deepEqual(tz({ state: 'AZ' }), { timezone: 'America/Phoenix', source: 'state' });
  assert.deepEqual(tz({ state: 'AK' }), { timezone: 'America/Anchorage', source: 'state' });
  assert.deepEqual(tz({ state: 'HI' }), { timezone: 'Pacific/Honolulu', source: 'state' });
  assert.deepEqual(tz({ state: '', hq_state: 'CO' }), { timezone: 'America/Denver', source: 'state' });
  assert.deepEqual(tz({ state: 'TX', city: 'El Paso' }), { timezone: 'America/Denver', source: 'split_state_city' });
  assert.deepEqual(tz({ state: 'TX', city: 'Austin' }), { timezone: 'America/Chicago', source: 'split_state_default' });
  assert.deepEqual(tz({ state: 'FL', city: 'Pensacola' }).timezone, 'America/Chicago');
  assert.deepEqual(tz({ state: 'FL', city: 'Miami' }).timezone, 'America/New_York');
  assert.deepEqual(tz({ state: '' }), { timezone: 'America/Chicago', source: 'fallback_no_state' });
  assert.deepEqual(tz({ state: 'N/A' }), { timezone: 'America/Chicago', source: 'fallback_no_state' });
  assert.deepEqual(tz({ state: 'ZZ' }), { timezone: 'America/Chicago', source: 'fallback_unknown_state' });
  // Every zone the resolver can return is one the verdict accepts.
  for (const zone of [...Object.values(windows.STATE_TIMEZONE), ...Object.values(windows.CITY_TIMEZONE), windows.FALLBACK_TIMEZONE]) {
    assert.ok(windows.isKnownTimezone(zone), zone);
  }
});

test('W5. the 50/50 assignment is seeded, stratified by state + opener rule, balanced, and independent of input order', () => {
  const rows = [];
  const states = ['TX', 'NY', 'CA', 'FL', 'IL', ''];
  for (let i = 0; i < 301; i += 1) rows.push({ leadId: `L${i}`, state: states[i % states.length], openerRule: String(1 + (i % 4)) });
  const a = windows.assignWindowGroups(rows, SEED);
  const b = windows.assignWindowGroups([...rows].reverse(), SEED);
  assert.deepEqual([...a].sort(), [...b].sort(), 'same rows + seed: same groups in any order');
  const totals = { MORNING: 0, EVENING: 0 };
  for (const group of a.values()) totals[group] += 1;
  assert.ok(Math.abs(totals.MORNING - totals.EVENING) <= 1, JSON.stringify(totals));
  for (const state of states) {
    const inState = rows.filter(r => r.state === state).map(r => a.get(r.leadId));
    const m = inState.filter(g => g === 'MORNING').length;
    assert.ok(Math.abs(m - (inState.length - m)) <= 4, `${state}: within one per stratum`);
  }
  const other = windows.assignWindowGroups(rows, 'another-seed-2026');
  assert.notDeepEqual([...a].sort(), [...other].sort(), 'the seed decides');
  assert.throws(() => windows.assignWindowGroups(rows, ''), /seed is required/);
});

// ── sealed profile ───────────────────────────────────────────────────────────
test('W6. old seals stay valid; a window is digested when present; partial, tampered or unknown values fail closed', () => {
  const lead = assigned(crLead());
  const before = profile.readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id });
  assert.equal(before.ok, true);
  assert.equal(before.window, null, 'a seal made before windows existed reads as no window');
  const imported = profile.readCommercialRoofingProfile(crLead());
  assert.equal(imported.ok, true);
  const [win] = windowed([lead]);
  const after = profile.readCommercialRoofingProfile(win, { campaignId: COMMERCIAL_ROOFING.id });
  assert.equal(after.ok, true);
  assert.deepEqual(after.window, { group: after.profile.send_window_group, timezone: 'America/Chicago', seed: SEED });
  for (const field of [...profile.IMPORTED_FIELDS, ...profile.COPY_VAR_FIELDS]) assert.equal(after.profile[field], before.profile[field], field);
  const parsed = JSON.parse(win.campaign_notes);
  const flipped = parsed.send_window_group === 'MORNING' ? 'EVENING' : 'MORNING';
  assert.equal(profile.readCommercialRoofingProfile({ campaign_notes: JSON.stringify({ ...parsed, send_window_group: flipped }) }).reason,
    profile.CR_PROFILE_INTEGRITY_FAILED, 'the digest covers the group');
  assert.equal(profile.readCommercialRoofingProfile({ campaign_notes: JSON.stringify({ ...parsed, send_timezone: 'America/New_York' }) }).reason,
    profile.CR_PROFILE_INTEGRITY_FAILED, 'the digest covers the timezone');
  const { send_window_seed: _seed, ...partial } = parsed;
  assert.equal(profile.readCommercialRoofingProfile({ campaign_notes: JSON.stringify(partial) }).ok, false, 'partial window');
  delete parsed.profile_digest;
  assert.throws(() => profile.serializeCommercialRoofingProfile({ ...parsed, send_window_group: 'NIGHT' }), /window group/);
  assert.throws(() => profile.serializeCommercialRoofingProfile({ ...parsed, send_timezone: 'Not/AZone' }), /zone|timezone/i);
  const { send_timezone: _tz, ...noTz } = parsed;
  assert.throws(() => profile.serializeCommercialRoofingProfile(noTz), /all present or all absent/);
});

test('W7. a copy re-assignment keeps the window; a window assignment keeps the copy', () => {
  const [win] = windowed([assigned(crLead(), '7')]);
  const before = profile.readCommercialRoofingProfile(win);
  const reassigned = assigned(win, '6');
  const after = profile.readCommercialRoofingProfile(reassigned);
  assert.equal(after.ok, true);
  assert.equal(after.vars.opener_rule, '6');
  assert.deepEqual(after.window, before.window);
});

test('W8. the write guard: a window re-seal only on an uncontacted Import lead; never SEND_READY, never imported fields', () => {
  const lead = assigned(crLead());
  const [win] = windowed([lead]);
  assert.equal(commercialRoofingCampaignNotesRefusal(lead, win.campaign_notes), null);
  assert.match(commercialRoofingCampaignNotesRefusal({ ...lead, stage: 'Queued' }, win.campaign_notes), /commercial_roofing_profile_read_only/);
  assert.match(commercialRoofingCampaignNotesRefusal({ ...lead, emailStep: '1' }, win.campaign_notes), /read_only/);
  assert.match(commercialRoofingCampaignNotesRefusal({ ...lead, lastEmailedAt: '2026-12-01T15:00:00Z' }, win.campaign_notes), /read_only/);
  const parsed = JSON.parse(win.campaign_notes);
  delete parsed.profile_digest;
  assert.match(commercialRoofingCampaignNotesRefusal(lead, profile.serializeCommercialRoofingProfile({ ...parsed, review_status: 'SEND_READY' })), /read_only/);
  assert.match(commercialRoofingCampaignNotesRefusal(lead, profile.serializeCommercialRoofingProfile({ ...parsed, state: 'NY' })), /read_only/);
  // Still never sendable or queueable.
  assert.ok(roofing.commercialRoofingSendBlock(win));
  assert.match(roofing.commercialRoofingQueueRefusal(win, { stage: 'Queued' }), /^commercial_roofing_queue_refused: /);
});

test('W9. the planner: every readable lead gets a window, patches are campaign_notes only, a repeat is a no-op, contacted and suppressed leads are refused, a dry run writes nothing', async () => {
  const leads = [assigned(crLead({ state: 'NY', city: 'Albany' })), assigned(crLead({ state: 'CA', city: 'Fresno' }), '6'),
    crLead({ state: '', city: '' }), assigned(crLead({ state: 'TX', city: 'El Paso' }))];
  const contacted = { ...assigned(crLead({ state: 'IL' })), emailStep: '1', lastEmailedAt: '2026-12-01T15:00:00Z' };
  const supp = assigned(crLead({ state: 'OH' }));
  const other = { id: 'c3lead', email: 'x@staffco.com', campaign: 'Campaign 3', campaign_notes: 'keep' };
  const all = [...leads, contacted, supp, other];
  const plan = crWindows.planCommercialRoofingWindows(windowsPayload(), { leads: all, suppressedEmails: new Set([supp.email]) });
  assert.equal(plan.roofingLeads, 6, 'the non-roofing lead is never considered');
  assert.equal(plan.assignments.length, 6);
  assert.equal(plan.changes.length, 4);
  assert.deepEqual(plan.refusals.map(r => r.code).sort(), ['lead_not_editable', 'suppressed']);
  for (const change of plan.changes) {
    assert.deepEqual(Object.keys(change.patch), ['campaign_notes']);
    assert.deepEqual(Object.keys(change.expectedState).sort(), ['campaign', 'campaign_notes', 'emailStep', 'senderInboxId', 'stage']);
  }
  const byId = new Map(plan.assignments.map(a => [a.leadId, a]));
  assert.equal(byId.get(leads[0].id).timezone, 'America/New_York');
  assert.equal(byId.get(leads[1].id).timezone, 'America/Los_Angeles');
  assert.deepEqual([byId.get(leads[2].id).timezone, byId.get(leads[2].id).timezoneSource], ['America/Chicago', 'fallback_no_state']);
  assert.equal(byId.get(leads[3].id).timezone, 'America/Denver');
  // Repeating the same request on the written leads is a no-op.
  const patches = new Map(plan.changes.map(c => [c.leadId, c.patch]));
  const written = all.map(lead => ({ ...lead, ...(patches.get(lead.id) || {}) }));
  const again = crWindows.planCommercialRoofingWindows(windowsPayload(), { leads: written, suppressedEmails: new Set([supp.email]) });
  assert.equal(again.changes.length, 0);
  assert.equal(again.unchanged, 4);
  // Payload validation.
  assert.throws(() => crWindows.validateWindowsPayload(windowsPayload({ schema: 'x' })), /schema/);
  assert.throws(() => crWindows.validateWindowsPayload(windowsPayload({ seed: 'short' })), /seed/);
  assert.throws(() => crWindows.validateWindowsPayload(windowsPayload({ assigned_by: '' })), /assigned_by/);
  assert.throws(() => crWindows.validateWindowsPayload(windowsPayload({ owner_approved_send_ready: true })), /never marks a lead SEND_READY/);
  // Dry run writes nothing; a real run writes through applyChanges only.
  let applied = 0;
  const run = dryRun => crWindows.assignCommercialRoofingWindows({ payload: windowsPayload(), dryRun,
    readCorpus: async () => ({ leads: all, suppressedEmails: new Set([supp.email]) }),
    applyChanges: async changes => { applied += changes.length; return changes.map(c => ({ leadId: c.leadId, status: 'succeeded' })); } });
  const dry = await run(true);
  assert.equal(dry.planned, 4); assert.equal(dry.written, 0); assert.equal(applied, 0);
  assert.equal(dry.byGroup.MORNING + dry.byGroup.EVENING, 6);
  const real = await run(false);
  assert.equal(real.written, 4); assert.equal(applied, 4);
  // The route is dry-run by default and needs canonical authority to write.
  const server = read('server.js');
  assert.match(server, /app\.post\('\/api\/commercial-roofing\/leads\/windows', requireAuth, async \(req, res\) => \{\s+const body = req\.body \|\| \{\};\s+const dryRun = body\.dry_run !== false;\s+if \(!dryRun && \(outreachStateMode\(\) !== 'primary' \|\| outreachWriteAuthority\(\) !== 'supabase'\)\)/);
  assert.match(server, /byWindowGroup: tally\(lead => windows\.get\(lead\)\?\.group \|\| 'no window'\)/);
});

// ── budget ───────────────────────────────────────────────────────────────────
test('W10. Commercial Roofing has its own budget: 0 by default, 0 while ScaleLab\'s cap is 170, split by group, window-gated, fail closed', () => {
  assert.deepEqual(crShare.commercialRoofingShareFromEnv({}, 170).byGroup, { MORNING: 0, EVENING: 0 });
  assert.equal(crShare.commercialRoofingShareFromEnv({ COMMERCIAL_ROOFING_DAILY_SENDS: '40' }, 170).allowance, 0, 'cap 170: Campaign 3 + 4 keep all of it');
  const s = crShare.commercialRoofingShareFromEnv({ COMMERCIAL_ROOFING_DAILY_SENDS: '41' }, 260, { allowance: 30 });
  assert.deepEqual([s.allowance, s.byGroup.MORNING, s.byGroup.EVENING], [41, 21, 20]);
  assert.equal(crShare.commercialRoofingShareFromEnv({ COMMERCIAL_ROOFING_DAILY_SENDS: '41' }, 200, { allowance: 10 }).allowance, 20, 'only cap above 170 + insurance');
  assert.equal(crShare.commercialRoofingShareFromEnv({ COMMERCIAL_ROOFING_DAILY_SENDS: 'lots' }, 400).allowance, 0, 'invalid means 0');
  const throttle = crShare.createCommercialRoofingShareThrottle({ share: s, sent: { MORNING: 20, EVENING: 0, unknownGroup: 0 } });
  assert.equal(throttle.reserve({ group: 'MORNING', windowOpen: false }).ok, false, 'window closed');
  assert.equal(throttle.reserve({ group: '', windowOpen: true }).ok, false, 'no group');
  assert.equal(throttle.reserve({ group: 'MORNING', windowOpen: true }).ok, true);
  assert.match(throttle.reserve({ group: 'MORNING', windowOpen: true }).reason, /MORNING daily share reached \(21\/21\)/);
  assert.equal(throttle.reserve({ group: 'EVENING', windowOpen: true }).ok, true, 'EVENING keeps its own half');
  // A send whose group is unreadable counts against both halves.
  const strict = crShare.createCommercialRoofingShareThrottle({ share: s, sent: { MORNING: 0, EVENING: 0, unknownGroup: 20 } });
  assert.equal(strict.used('MORNING'), 20); assert.equal(strict.used('EVENING'), 20);
  const sent = crShare.commercialRoofingSendsToday([
    { eventId: 'a', eventType: 'initial_email_sent', leadId: 'CE-cr1', occurredAt: '2026-12-14T12:00:00.000Z' },
    { eventId: 'a', eventType: 'initial_email_sent', leadId: 'CE-cr1', occurredAt: '2026-12-14T12:00:00.000Z' },
    { eventId: 'b', eventType: 'initial_email_sent', leadId: 'CE-c3', occurredAt: '2026-12-14T16:00:00.000Z' },
    { eventId: 'c', eventType: 'follow_up_sent', leadId: 'CE-cr2', occurredAt: '2026-12-14T23:00:00.000Z' },
  ], '2026-12-14', id => ({ cr1: 'MORNING', cr2: 'EVENING' }[id] ?? null));
  assert.deepEqual(sent, { total: 2, MORNING: 1, EVENING: 1, unknownGroup: 0 });
});

// ── Campaign 3 / Campaign 4 unchanged ────────────────────────────────────────
const SENDERS = [
  { id: 'primary', dailyLimit: 50, sendEligible: true, status: 'active' },
  { id: 'deniels', dailyLimit: 45, sendEligible: true, status: 'active' },
  { id: 'outreachplateau', dailyLimit: 25, sendEligible: true, status: 'active' },
];
const c3c4Leads = () => Array.from({ length: 40 }, (_, i) => ({
  id: `s${i}`, email: `owner${i}@staffco${i}.com`, leadNiche: 'staffing', stage: 'Queued',
  senderInboxId: SENDERS[i % SENDERS.length].id, campaign: i % 3 === 0 ? 'HOLD Company Test' : 'Campaign 3',
  ...(i % 3 === 0 ? { campaignId: 'staffing_campaign_4_hold_test' } : {}),
}));
// The agent's bucket rule (outreach-agent.js campaignSplitBucket, pinned below), for ScaleLab leads.
const bucketOf = lead => (isCommercialRoofingMarked(lead) ? crShare.COMMERCIAL_ROOFING_BUCKET
  : (String(lead.campaignId || '') === 'staffing_campaign_4_hold_test' ? 'c4' : 'c3'));
function simulateRun(queuedPool, followUpPool) {
  const queued = [...queuedPool];
  const followUps = [...followUpPool];
  const taken = windows.takeCommercialRoofingCandidates([queued, followUps], {
    isCommercialRoofing: isCommercialRoofingMarked,
    windowOfLead: lead => profile.readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id }).window,
    now: Date.parse('2026-12-14T11:35:00Z'),
  });
  const newBatch = fairShareQueuedOrder(queued, id => ({ primary: 6, deniels: 5, outreachplateau: 3 }[id] || 0));
  const sendsToday = new Map();
  const routed = [];
  for (const lead of newBatch) {
    const choice = chooseSender({ lead, senders: SENDERS, sendsToday, step: 1 });
    if (!choice.sender) continue;
    sendsToday.set(choice.sender.id, (sendsToday.get(choice.sender.id) || 0) + 1);
    routed.push([lead.id, choice.sender.id]);
  }
  const count = (list, b) => list.filter(lead => bucketOf(lead) === b).length;
  const cap = 170;
  const ins = insShare.insuranceShareFromEnv({}, cap);
  const cr = crShare.commercialRoofingShareFromEnv({ COMMERCIAL_ROOFING_DAILY_SENDS: '60' }, cap, ins);
  const split = share.campaignSplitFromEnv({}, insShare.capForCampaignSplit(cap, ins) - cr.allowance);
  const plan = share.planDailySplit(split, {
    c3: { sent: 0, email1Sent: 0, followUpsDue: count([...followUpPool], 'c3'), queuedEmail1: count(newBatch, 'c3') },
    c4: { sent: 0, email1Sent: 0, followUpsDue: count([...followUpPool], 'c4'), queuedEmail1: count(newBatch, 'c4') },
  });
  return { queued: queued.map(l => l.id), followUps: followUps.map(l => l.id), newBatch: newBatch.map(l => l.id), routed,
    perInbox: Object.fromEntries([...sendsToday].sort()), plan, taken };
}

test('W11. Campaign 3 and Campaign 4 are unchanged by Commercial Roofing leads: pools, order, inbox routing, per-inbox counts and the split plan', () => {
  const base = c3c4Leads();
  const follow = base.slice(0, 6).map(lead => ({ ...lead, stage: 'Sent', emailStep: '1' }));
  // Commercial Roofing leads mixed into the very same pools (a state production cannot reach today: they are never queued).
  const roofers = windowed([assigned(crLead({ state: 'NY', city: 'Albany' })), assigned(crLead({ state: 'TX' })), assigned(crLead({ state: 'CA' }))])
    .map((lead, i) => ({ ...lead, stage: 'Queued', senderInboxId: SENDERS[i].id }));
  const mixedQueued = [roofers[0], ...base.slice(0, 20), roofers[1], ...base.slice(20), roofers[2]];
  const mixedFollow = [...follow.slice(0, 3), { ...roofers[1], emailStep: '1' }, ...follow.slice(3)];
  const without = simulateRun(base, follow);
  const withCr = simulateRun(mixedQueued, mixedFollow);
  assert.deepEqual(withCr.queued, without.queued, 'queued pool');
  assert.deepEqual(withCr.followUps, without.followUps, 'follow-up pool');
  assert.deepEqual(withCr.newBatch, without.newBatch, 'fair-share order');
  assert.deepEqual(withCr.routed, without.routed, 'every lead goes to the same inbox');
  assert.deepEqual(withCr.perInbox, without.perInbox, 'per-inbox send counts');
  assert.deepEqual(withCr.plan, without.plan, 'Campaign 3 / Campaign 4 plan');
  assert.deepEqual(without.plan.email1Allowance, share.planDailySplit(share.campaignSplitFromEnv({}, 170), {
    c3: { followUpsDue: 4, queuedEmail1: 26 }, c4: { followUpsDue: 2, queuedEmail1: 14 } }).email1Allowance, 'same as today\'s code');
  assert.equal(withCr.taken.open.length + withCr.taken.closed.length, 4, 'every Commercial Roofing lead was taken out');
  assert.equal(without.taken.open.length + without.taken.closed.length, 0);
  // Commercial Roofing sends are never counted as Campaign 3 or Campaign 4.
  const sent = share.campaignSendsToday([
    { eventId: 'a', eventType: 'initial_email_sent', leadId: 'CE-cr1', occurredAt: '2026-12-14T12:00:00.000Z', metadata: '{}' },
    { eventId: 'b', eventType: 'initial_email_sent', leadId: 'CE-c3a', occurredAt: '2026-12-14T16:00:00.000Z', metadata: '{}' },
  ], '2026-12-14', id => ({ cr1: crShare.COMMERCIAL_ROOFING_BUCKET, c3a: 'c3' }[id] ?? 'unknown'));
  assert.deepEqual(sent, { c3: 1, c4: 0, email1: { c3: 1, c4: 0 } });
  // A Commercial Roofing scoped run keeps only Commercial Roofing leads.
  const q = [...mixedQueued];
  const scoped = windows.takeCommercialRoofingCandidates([q], { isCommercialRoofing: isCommercialRoofingMarked,
    windowOfLead: () => null, scope: 'commercial_roofing' });
  assert.equal(q.length, 0);
  assert.equal(scoped.closed.length, 3);
});

test('W12. the agent takes Commercial Roofing out before admission, ordering, routing and the split; its slot fails closed; Campaign 3 / 4 code is untouched', () => {
  const agent = read('outreach-agent.js');
  const at = pattern => { const i = agent.search(pattern); assert.ok(i > 0, String(pattern)); return i; };
  const windowFilter = at(/if \(!clientSendWindowVerdict\(tenantOf\(pool\[i\]\), \{ scheduledClientScope: SCHEDULED_CLIENT_SCOPE \}\)\.allowed\) pool\.splice\(i, 1\);/);
  const take = at(/const commercialRoofingCandidates = takeCommercialRoofingCandidates\(\[queued, followUps\], \{/);
  const admission = at(/const providerAdmission = await admitByRecipientProvider\(\[\.\.\.queued, \.\.\.followUps\]/);
  const order = at(/const newBatch {4}= fairShareQueuedOrder\(queued,/);
  const plan = at(/const plan = planDailySplit\(split, \{/);
  assert.ok(windowFilter < take && take < admission && admission < order && order < plan, 'order of the run');
  assert.equal(agent.match(/takeCommercialRoofingCandidates\(/g).length, 1, 'one call site');
  assert.match(agent, /if \(bucket === COMMERCIAL_ROOFING_BUCKET\) \{\s+if \(!activeCommercialRoofingShare\) return \{ ok: false, reason: 'Commercial Roofing daily share unavailable' \};/);
  assert.match(agent, /if \(!SCHEDULED_CLIENT_SCOPE && !SCHEDULED_CAMPAIGN_SCOPE\) \{\s+await runStageSequencePass\(/);
  assert.match(agent, /const SCHEDULED_CAMPAIGN_SCOPE = process\.env\.SCHEDULED_CAMPAIGN_SCOPE === 'commercial_roofing' \? 'commercial_roofing' : '';/);
  // Campaign 3 / Campaign 4 logic is untouched.
  assert.match(agent, /if \(bucket !== 'c3' && bucket !== 'c4'\) continue;/);
  assert.match(agent, /activeCampaignSplit = createCampaignSplitThrottle\(\{ plan, bucketOf: campaignSplitBucket \}\);/);
  assert.match(read('integrations/campaign-4-share.js'), /const BUCKETS = Object\.freeze\(\['c3', 'c4'\]\);/);
  // There is still no Commercial Roofing send: the candidates are only logged.
  assert.match(agent, /sent: 0, note: 'no Commercial Roofing send path yet'/);
  assert.match(roofing.commercialRoofingSendBlock.toString(), /no send path yet/);
});

test('W13. timing: ScaleLab and Jole schedules and deadlines unchanged; the Commercial Roofing cron is dormant while paused and stays clear of every other run', () => {
  const server = read('server.js');
  assert.match(server, /cron\.schedule\('0,30 7-11 \* \* 1-5', async \(\) => \{/, 'ScaleLab send cron');
  assert.equal(JOLE_EARLY_CRON, '0,30 7-8 * * 1-5');
  assert.match(server, /SEND_RUN_DEADLINE_AT: new Date\(tick\.getTime\(\) \+ 25 \* 60000\)\.toISOString\(\),/, 'ScaleLab / Jole 25-minute deadline');
  assert.match(server, /cron\.schedule\('15,45 \* \* \* \*', async \(\) => \{/, 'check-only cron');
  assert.match(server, /cron\.schedule\('40,50 6 \* \* 1-5', \(\) => \{/, 'sender refill');
  // The Commercial Roofing cron: minutes 5 and 35 only, never a send or check-only minute.
  assert.equal(windows.COMMERCIAL_ROOFING_WINDOW_CRON, '5,35 3-19 * * 1-5');
  const minutes = windows.COMMERCIAL_ROOFING_WINDOW_CRON.split(' ')[0].split(',').map(Number);
  for (const busy of [0, 30, 15, 45]) assert.ok(!minutes.includes(busy), String(busy));
  assert.ok(windows.CR_RUN_DEADLINE_MINUTES < 10);
  // Paused: the tick returns before the reply lane, the Calendar sync or a spawn.
  const block = server.slice(server.indexOf('cron.schedule(COMMERCIAL_ROOFING_WINDOW_CRON'));
  const decide = block.indexOf('commercialRoofingTickDecision(');
  assert.ok(decide > 0 && decide < block.indexOf('waitForReplyLane(') && decide < block.indexOf('launchAutomationAfterCalendar('));
  assert.match(block, /if \(!decision\.spawn\) \{[\s\S]{0,260}?return;\s+\}/);
  assert.match(block, /SCHEDULED_CAMPAIGN_SCOPE: 'commercial_roofing',/);
  // The decision.
  const tick = (iso, extra = {}) => windows.commercialRoofingTickDecision({ now: Date.parse(iso), live: true, joleActive: true, ...extra });
  assert.equal(windows.commercialRoofingTickDecision({ now: Date.parse('2026-12-14T11:35:00Z'), live: false }).spawn, false, 'paused');
  assert.equal(tick('2026-12-14T11:35:00Z').spawn, true, 'Mon 03:35 PT');
  assert.equal(tick('2026-12-14T12:05:00Z').spawn, true, 'Mon 04:05 PT');
  assert.equal(tick('2026-12-14T12:35:00Z').spawn, false, '04:35: Jole refill at 04:40');
  assert.equal(tick('2026-12-14T12:35:00Z', { joleActive: false }).spawn, true, '04:35 with Jole inactive');
  assert.equal(tick('2026-12-14T13:05:00Z').spawn, false, '05:05: Jole tick at 05:30');
  assert.equal(tick('2026-12-14T14:35:00Z', { joleActive: false }).spawn, false, '06:35: ScaleLab refill at 06:40');
  for (let hour = 7; hour <= 11; hour += 1) {
    for (const minute of [5, 35]) {
      const iso = `2026-12-14T${String(hour + 8).padStart(2, '0')}:${minute}:00Z`;
      assert.equal(tick(iso, { joleActive: false }).spawn, false, `ScaleLab hours ${hour}:${minute}`);
    }
  }
  assert.equal(tick('2026-12-14T20:05:00Z').spawn, false, '12:05: late-reply pass at 12:15');
  assert.equal(tick('2026-12-14T20:35:00Z').spawn, true, '12:35');
  assert.equal(tick('2026-12-15T03:35:00Z').spawn, true, 'Mon 19:35 PT (Anchorage evening)');
  assert.equal(tick('2026-12-19T11:35:00Z').spawn, false, 'Saturday');
  // Every allowed tick leaves at least 25 minutes before the next protected mark.
  for (let hour = 3; hour <= 19; hour += 1) {
    for (const minute of [5, 35]) {
      const iso = `2026-12-${hour + 8 >= 24 ? 15 : 14}T${String((hour + 8) % 24).padStart(2, '0')}:${minute}:00Z`;
      if (!tick(iso).spawn) continue;
      const m = hour * 60 + minute;
      for (const mark of [...windows.PROTECTED_PACIFIC_MARKS.scalelab, ...windows.PROTECTED_PACIFIC_MARKS.jole]) {
        assert.ok(!(mark >= m && mark - m <= windows.PROTECTED_MARGIN_MINUTES), `${hour}:${minute} vs ${mark}`);
      }
    }
  }
});

test('W14. the send-event stamp records group, timezone, lead-local hour and weekday', () => {
  assert.deepEqual(windows.sendWindowStamp({ group: 'MORNING', timezone: 'America/New_York' }, Date.parse('2026-12-14T11:35:00Z')),
    { sendWindowGroup: 'MORNING', sendTimezone: 'America/New_York', sendLocalHour: 6, sendLocalWeekday: 1 });
  assert.deepEqual(windows.sendWindowStamp({ group: 'X', timezone: 'Mars/Base' }, Date.parse('2026-12-14T11:35:00Z')),
    { sendWindowGroup: '', sendTimezone: '', sendLocalHour: null, sendLocalWeekday: null });
});
