'use strict';

// The business clock is US Pacific (owner decision 2026-12-01,
// docs/business-clock-decision.md).
//
// British Columbia has been on UTC-7 all year since 2026-03-09. On timezone
// data from tz release 2026b onward, America/Vancouver is an hour ahead of US
// Pacific from early November to mid March; on older data the two are the
// same. The code used to name Vancouver, so its winter schedule depended on
// which data the Node binary carried: production (old data) sent at 15:00 to
// 19:30 UTC, and a runtime upgrade would have moved that to 14:00 to 18:30 UTC
// with no code change and no failing test.
//
// These tests state the winter schedule in UTC. They hold on old and on new
// timezone data, and they fail on new data if any of these clocks is pointed
// back at America/Vancouver.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { BUSINESS_TIMEZONE, OWNER_TIMEZONE, runtimeClockLine } = require('../integrations/business-clock');
const {
  SEND_WINDOWS, SEQUENCE_TIMING, nextSendWindowAt, addVancouverDays, vancouverDayStart,
} = require('../integrations/sequence-timing');
const { vancouverDayKey, sendCalendarVerdict } = require('../integrations/send-calendar');
const fastReply = require('../integrations/scalelab-fast-reply');
const meetingTimes = require('../integrations/meeting-times');
const { senderWorkload } = require('../integrations/sender-balance');
const { BUSINESS_TIMEZONE: pipelineStateZone } = require('../integrations/pipeline-state');
const { getClient } = require('../integrations/clients/registry');
const { utcOffsetMinutes, wallClockText } = require('../test-support/zone-clock');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8').split('\r\n').join('\n');
const at = iso => Date.parse(iso);
const iso = ms => new Date(ms).toISOString();

test('the business clock is US Pacific, and every module reads the one definition', () => {
  assert.equal(BUSINESS_TIMEZONE, 'America/Los_Angeles');
  assert.equal(SEND_WINDOWS.timezone, BUSINESS_TIMEZONE);
  assert.equal(SEQUENCE_TIMING.timezone, BUSINESS_TIMEZONE);
  assert.equal(pipelineStateZone, BUSINESS_TIMEZONE);
  assert.equal(getClient('scalelab').timezone, BUSINESS_TIMEZONE, "ScaleLab's own clock is the business clock");
  assert.equal(getClient('jole').timezone, 'America/Chicago', "Jole's clock is unchanged");
});

test('the owner clock is US Pacific too (owner decision 2026-12-01)', () => {
  // Quiet hours, offered meeting times, the no-show text and the digest hour.
  assert.equal(OWNER_TIMEZONE, BUSINESS_TIMEZONE);
  assert.equal(fastReply.TIMEZONE, OWNER_TIMEZONE);
  assert.equal(meetingTimes.OWNER_TZ, OWNER_TIMEZONE);
  const noShow = read('integrations/no-show-prompt.js');
  assert.match(noShow, /const OWNER_TZ = OWNER_TIMEZONE;/);
  // The text names the clock it quotes: 18:00 UTC in December is 10:00 am Pacific.
  const { noShowPromptText } = require('../integrations/no-show-prompt');
  assert.match(noShowPromptText({ start: '2026-12-01T18:00:00Z', dashboardUrl: 'https://dash.example' }), /^Booked call at 10:00 am Pacific time: did they show\?/);
});

test('winter send windows are 15:00 to 19:30 UTC on any timezone data', () => {
  // Tuesday 2026-12-01. 07:00 US Pacific is 15:00 UTC.
  assert.equal(iso(nextSendWindowAt(at('2026-12-01T00:00:00Z'))), '2026-12-01T15:00:00.000Z');
  assert.equal(iso(nextSendWindowAt(at('2026-12-01T14:00:00Z'))), '2026-12-01T15:00:00.000Z', 'nothing is scheduled at 14:00 UTC');
  assert.equal(iso(nextSendWindowAt(at('2026-12-01T15:01:00Z'))), '2026-12-01T15:30:00.000Z');
  assert.equal(iso(nextSendWindowAt(at('2026-12-01T19:01:00Z'))), '2026-12-01T19:30:00.000Z', 'the 11:30 window');
  assert.equal(iso(nextSendWindowAt(at('2026-12-01T19:31:00Z'))), '2026-12-02T15:00:00.000Z', 'then the next morning');
  // Summer is 14:00 to 18:30 UTC, as it always was.
  assert.equal(iso(nextSendWindowAt(at('2026-07-01T00:00:00Z'))), '2026-07-01T14:00:00.000Z');
  assert.equal(iso(nextSendWindowAt(at('2026-07-01T18:01:00Z'))), '2026-07-01T18:30:00.000Z');
});

test('the business day, the daily caps and the holiday calendar roll over at 08:00 UTC in winter', () => {
  assert.equal(vancouverDayKey(at('2026-12-02T07:59:00Z')), '2026-12-01', '23:59 US Pacific is still the 1st');
  assert.equal(vancouverDayKey(at('2026-12-02T08:00:00Z')), '2026-12-02');
  assert.equal(iso(vancouverDayStart('2026-12-02')), '2026-12-02T08:00:00.000Z');
  assert.equal(iso(vancouverDayStart('2026-07-02')), '2026-07-02T07:00:00.000Z', 'summer: 07:00 UTC');
  // Christmas Day is a blackout day from 08:00 UTC on the 25th to 08:00 UTC on the 26th.
  assert.equal(sendCalendarVerdict(at('2026-12-25T07:59:00Z'), { purpose: 'cold', step: 2 }, {}).reason.includes('2026-12-24'), true);
  assert.equal(sendCalendarVerdict(at('2026-12-25T08:00:00Z'), { purpose: 'cold', step: 2 }, {}).reason.includes('2026-12-25'), true);
  assert.equal(sendCalendarVerdict(at('2026-12-26T07:59:00Z'), { purpose: 'cold', step: 2 }, {}).code, 'send_blackout_day');
  assert.equal(sendCalendarVerdict(at('2026-12-28T16:00:00Z'), { purpose: 'cold', step: 2 }, {}).allowed, true);
});

test('the cadence keeps its time of day across the US clock change, in UTC terms too', () => {
  // US Pacific falls back on Sun 2026-11-01. Touch 1 Thu 10-29 10:00 PDT, Day 7 Thu 11-05 10:00 PST.
  const fall = at('2026-10-29T17:00:00Z');
  assert.equal(iso(addVancouverDays(fall, 7)), '2026-11-05T18:00:00.000Z', 'one hour longer in UTC');
  // And springs forward on Sun 2027-03-14. Thu 03-11 11:20 PST + 3 days is Sun 03-14 11:20 PDT.
  const spring = at('2027-03-11T19:20:00Z');
  assert.equal(iso(addVancouverDays(spring, 3)), '2027-03-14T18:20:00.000Z', 'one hour shorter in UTC');
});

test('a live refill at 15:40 UTC in November sees 07:40 on the ScaleLab clock and 09:40 in Chicago', () => {
  // The two clients are two hours apart all year. That is what the Jole
  // hand-off assumes: the shared 07:00 to 09:30 runs are Jole's 09:00 to 11:30.
  const now = at('2026-11-10T15:40:00Z');
  const sender = (id, dailyLimit, clientId, perRunLimit) => ({ id, email: `${id}@example.test`, status: 'active',
    sendEligible: true, credentialConfigured: true, dailyLimit, perRunLimit, clientId });
  const senders = [sender('primary', 45, 'jole', 5), sender('deniels', 30, 'jole', 3), sender('tryscalelabai', 60, 'scalelab', 6)];
  const workload = senderWorkload({ leads: [], activities: [], boardLeads: [], suppressedEmails: new Set(), lockedLeadIds: new Set(),
    senders, now, horizon: now, bufferRatio: 0, env: {} });
  assert.deepEqual(workload.senders.map(row => row.remainingCapacity), [20, 12, 48]);
  for (const day of ['2026-12-01T18:00:00Z', '2026-07-01T18:00:00Z']) {
    assert.equal(utcOffsetMinutes('America/Chicago', at(day)) - utcOffsetMinutes(BUSINESS_TIMEZONE, at(day)), 120);
  }
});

test('reply alerts are allowed 14:00 to 05:00 UTC in winter (06:00 to 21:00 on the owner clock)', () => {
  assert.equal(fastReply.inActiveHours(new Date('2026-12-01T13:59:00Z')), false);
  assert.equal(fastReply.inActiveHours(new Date('2026-12-01T14:00:00Z')), true);
  assert.equal(fastReply.inActiveHours(new Date('2026-12-02T04:59:00Z')), true);
  assert.equal(fastReply.inActiveHours(new Date('2026-12-02T05:00:00Z')), false);
  assert.equal(fastReply.nextAlertTime(new Date('2026-12-02T06:30:00Z')).toISOString(), '2026-12-02T14:00:00.000Z');
});

test('reply drafts offer 18:00 and 21:00 UTC in winter (10:00 and 13:00 on the owner clock)', () => {
  const slots = meetingTimes.candidateSlots({ now: new Date('2026-11-30T17:30:00Z'), env: {} });
  assert.deepEqual(slots.slice(0, 2).map(slot => iso(slot.start)), ['2026-12-01T18:00:00.000Z', '2026-12-01T21:00:00.000Z']);
});

// ── source pins ──────────────────────────────────────────────────────────────

function sourceFiles() {
  const out = ['server.js', 'outreach-agent.js', 'open-filter.js', 'public/index.html', 'index.html'];
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.js')) out.push(file);
    }
  };
  walk('integrations');
  walk('scripts');
  for (const entry of fs.readdirSync(root)) if (entry.endsWith('.js') && !out.includes(entry)) out.push(entry);
  return out.filter(file => fs.existsSync(path.join(root, file)));
}

test('no code names America/Vancouver as a clock, except the two reviewed places', () => {
  const quoted = /['"`]America\/Vancouver['"`]/g;
  const found = {};
  for (const file of sourceFiles()) {
    const count = (read(file).match(quoted) || []).length;
    if (count) found[file] = count;
  }
  assert.deepEqual(found, {
    // The boot line prints Vancouver's offset beside the business clock, for comparison only.
    'integrations/business-clock.js': 1,
    // The dashboard shows a call's time of day on the owner's own wall clock.
    'public/index.html': 1,
  });
  const page = read('public/index.html');
  const callWhen = page.slice(page.indexOf('function callWhen('), page.indexOf('function callChipHtml('));
  assert.match(callWhen, /timeZone: 'America\/Vancouver'/, 'the one place on the page is callWhen');
});

test('every scheduled job in server.js runs on a named clock, and only two on the owner clock', () => {
  const server = read('server.js');
  const zones = [...server.matchAll(/\btimezone: ([A-Za-z_']+[A-Za-z_/']*)/g)].map(match => match[1]);
  assert.ok(zones.length >= 15, `found ${zones.length} scheduled jobs`);
  assert.equal((server.match(/\bcron\.schedule\(/g) || []).length, zones.length, 'no job is scheduled without a clock');
  assert.deepEqual([...new Set(zones)].sort(), ["'America/Chicago'", 'BUSINESS_TIMEZONE', 'OWNER_TIMEZONE']);
  assert.equal(zones.filter(zone => zone === 'OWNER_TIMEZONE').length, 2);
  assert.equal(zones.filter(zone => zone === "'America/Chicago'").length, 1, "Jole's early Chicago windows");
  // The two owner-clock jobs are the reply probe (06:00 to 21:00) and the 18:00 digest.
  assert.match(server, /cron\.schedule\('\*\/2 6-20 \* \* \*',[\s\S]{0,2500}?\}, \{ timezone: OWNER_TIMEZONE \}\);/);
  assert.match(server, /cron\.schedule\('0 18 \* \* \*',[\s\S]{0,600}?timezone: OWNER_TIMEZONE,/);
  // The send windows are the business clock.
  assert.match(server, /cron\.schedule\('0,30 7-11 \* \* 1-5',[\s\S]{0,4000}?timezone: BUSINESS_TIMEZONE,/);
});

test('the database view groups by the business clock in its own migration', () => {
  const sql = read('supabase/migrations/20261201000000_landing_funnel_daily_business_clock.sql');
  assert.match(sql, /create or replace view public\.landing_funnel_daily with \(security_invoker = true\) as\nselect \(f\.sent_at at time zone 'America\/Los_Angeles'\)::date as sent_date,/);
  // Everything after the first select line is the original view, unchanged.
  const original = read('supabase/migrations/20260925000000_landing_link_attribution.sql');
  const body = text => text.slice(text.indexOf("::date as sent_date,"), text.indexOf(' group by 1, 2, 3, 4, 5, 6;'));
  assert.equal(body(sql), body(original.slice(original.indexOf('create or replace view public.landing_funnel_daily'))));
});

test('the boot log names the runtime and its timezone data, and the server prints it', () => {
  const line = runtimeClockLine(new Date('2026-12-01T18:00:00Z'));
  assert.ok(line.startsWith(`[runtime] node=${process.version} icu=${process.versions.icu} tz=${process.versions.tz} `), line);
  assert.match(line, /business_clock=America\/Los_Angeles \(GMT-08:00\)/);
  assert.match(line, /owner_clock=America\/Los_Angeles \(GMT-08:00\)/);
  assert.match(line, / America\/Vancouver=GMT-0[78]:00$/, 'Vancouver is printed for comparison: -08:00 on old data, -07:00 on new');
  assert.doesNotThrow(() => runtimeClockLine(new Date(NaN)));
  assert.match(read('server.js'), /console\.log\(runtimeClockLine\(\)\);/);
});

test('before British Columbia stopped changing clocks, the two zones read the same', () => {
  // Why the pin changes nothing on data older than tz 2026b: the zones only
  // differ after 2026-11-01, and only on newer data.
  for (const day of ['2025-01-15T12:00:00Z', '2025-07-15T12:00:00Z', '2025-11-02T09:30:00Z', '2026-02-10T03:00:00Z', '2026-03-08T10:30:00Z',
    '2026-06-20T18:00:00Z', '2026-10-31T23:00:00Z']) {
    assert.equal(wallClockText(BUSINESS_TIMEZONE, at(day)), wallClockText('America/Vancouver', at(day)), day);
  }
});
