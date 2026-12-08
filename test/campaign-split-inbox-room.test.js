'use strict';

// Sender-aware follow-up reserve (owner, 2026-12-07). A follow-up goes only
// from the inbox that sent Touch 1, so each inbox's due follow-ups hold at
// most the room that inbox has left today. Before this, every follow-up due
// held a slot of the whole cap: on Dec 2-4 primary and outreachplateau had more
// due than their caps, the Email 1 budget was 0 all day, and deniels sent 43,
// 43 and 39 of its 45.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const share = require('../integrations/campaign-4-share');

const split170 = share.campaignSplitFromEnv({}, 170);
const bucketOf = lead => lead.bucket;

// Dec 4: 192 Campaign 3 follow-ups due, nothing sent yet.
const DEC4_ROOM = { primary: 50, deniels: 45, outreachplateau_zoe: 25, outreachplateau_merrick: 25, outreachplateau_dave: 25 };
const DEC4_DUE = {
  primary: { c3: 60, c4: 0 }, deniels: { c3: 42, c4: 0 },
  outreachplateau_zoe: { c3: 30, c4: 0 }, outreachplateau_merrick: { c3: 30, c4: 0 }, outreachplateau_dave: { c3: 30, c4: 0 },
};
const DEC4_TODAY = { c3: { followUpsDue: 192, queuedEmail1: 200 }, c4: { queuedEmail1: 300 } };

test('R1. without inbox data the plan is exactly the old whole-cap reserve', () => {
  const old = share.planDailySplit(split170, DEC4_TODAY);
  assert.equal(old.followUpsToday, 192);
  assert.equal(old.followUpsClaim, 192);
  assert.equal(old.email1Budget, 0);
  assert.deepEqual(old.email1Allowance, { c3: 0, c4: 0 });
  assert.equal(old.followUpsBeyondInboxRoom, 0);
  assert.doesNotMatch(share.splitLogLine(old, '2026-12-04'), /beyond their inbox/);
  const busy = share.planDailySplit(split170, { c3: { followUpsDue: 80, queuedEmail1: 200 }, c4: { followUpsDue: 5, queuedEmail1: 383 } });
  assert.deepEqual(busy.email1Allowance, { c3: 50, c4: 35 }, 'C14 numbers unchanged');
});

test('R2. Dec 4: each inbox holds at most its own room, so deniels\'s spare room becomes Email 1 budget', () => {
  const plan = share.planDailySplit(split170, DEC4_TODAY, { room: DEC4_ROOM, followUpsDue: DEC4_DUE });
  // primary 50 + outreachplateau 75 + deniels 42 = 167; 25 follow-ups cannot go today anyway.
  assert.equal(plan.followUpsToday, 192);
  assert.equal(plan.followUpsClaim, 167);
  assert.equal(plan.followUpsBeyondInboxRoom, 25);
  assert.equal(plan.email1Budget, 3);
  assert.match(share.splitLogLine(plan, '2026-12-04'), /due c3=192 c4=0 \(25 beyond their inbox's room today, not reserved\) \| email1 budget=3 /);

  const throttle = share.createCampaignSplitThrottle({ plan, bucketOf });
  // Follow-ups first, each inbox up to its own room.
  for (const [id, room] of Object.entries(DEC4_ROOM)) {
    const n = Math.min(room, DEC4_DUE[id].c3);
    for (let i = 0; i < n; i += 1) assert.equal(throttle.reserve({ bucket: 'c3' }, 2, id).ok, true, `${id} follow-up ${i + 1}`);
  }
  assert.equal(throttle.usedTotal(), 167);
  // A full inbox gets no Email 1; deniels gets its 3 spare slots, then the cap is reached.
  assert.equal(throttle.reserve({ bucket: 'c3' }, 1, 'primary').ok, false);
  let deniels = 0;
  while (throttle.reserve({ bucket: deniels % 2 ? 'c4' : 'c3' }, 1, 'deniels').ok) deniels += 1;
  assert.equal(deniels, 3);
  assert.equal(throttle.usedTotal(), 170, 'the whole cap is used, never more');
});

test('R3. an Email 1 must leave its own inbox room for that inbox\'s due follow-ups', () => {
  const plan = share.planDailySplit(split170, { c3: { followUpsDue: 20, queuedEmail1: 200 }, c4: { queuedEmail1: 300 } },
    { room: { outreachplateau_zoe: 25, deniels: 45 }, followUpsDue: { outreachplateau_zoe: { c3: 20, c4: 0 } } });
  assert.equal(plan.followUpsClaim, 20);
  const throttle = share.createCampaignSplitThrottle({ plan, bucketOf });
  for (let i = 0; i < 5; i += 1) assert.equal(throttle.reserve({ bucket: 'c3' }, 1, 'outreachplateau_zoe').ok, true, `zoe Email 1 ${i + 1}`);
  const refused = throttle.reserve({ bucket: 'c3' }, 1, 'outreachplateau_zoe');
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /outreachplateau_zoe's remaining 20 slot\(s\) today are reserved for its own follow-ups due today/);
  assert.equal(throttle.reserve({ bucket: 'c3' }, 1, 'deniels').ok, true, 'another inbox still sends Email 1s');
  for (let i = 0; i < 20; i += 1) assert.equal(throttle.reserve({ bucket: 'c3' }, 2, 'outreachplateau_zoe').ok, true, `zoe follow-up ${i + 1}`);
  assert.deepEqual(throttle.inboxRoom('outreachplateau_zoe'), { room: 0, pending: 0 });
  // With nothing due an inbox is not held back by this rule.
  assert.equal(throttle.reserve({ bucket: 'c3' }, 1, 'deniels').ok, true);
});

test('R4. a follow-up with no proven inbox, or an inbox the plan does not list, still holds a slot in full', () => {
  const plan = share.planDailySplit(split170, { c3: { followUpsDue: 10, queuedEmail1: 50 }, c4: {} },
    { room: { primary: 2 }, followUpsDue: { primary: { c3: 6, c4: 0 }, retired_inbox: { c3: 1, c4: 0 } } });
  // primary: min(6, 2) = 2; the other 4 (1 on an unlisted inbox, 3 unproven) count in full.
  assert.equal(plan.unownedFollowUpsDue, 4);
  assert.equal(plan.followUpsClaim, 6);
  assert.equal(plan.followUpsBeyondInboxRoom, 4);
  // The claim never exceeds the follow-ups due, whatever the inputs.
  const odd = share.followUpInboxReserve({ room: { a: 50 }, followUpsDue: { a: { c3: 30, c4: 0 } } }, 10, false);
  assert.equal(odd.claimed, 10);
  for (let seed = 1; seed <= 200; seed += 1) {
    const rnd = n => (seed * 7919 + n * 104729) % 37;
    const room = { a: rnd(1), b: rnd(2), c: rnd(3) };
    const due = { a: { c3: rnd(4), c4: rnd(5) }, b: { c3: rnd(6), c4: 0 }, d: { c3: rnd(7), c4: 0 } };
    const total = due.a.c3 + due.a.c4 + due.b.c3 + due.d.c3 + rnd(8);
    const r = share.followUpInboxReserve({ room, followUpsDue: due }, total, false);
    assert.ok(r.claimed <= total, `seed ${seed}`);
    assert.ok(r.claimed >= due.d.c3 + rnd(8), `seed ${seed}: unproven and unlisted follow-ups keep their slots`);
  }
});

test('R5. a paused Campaign 4\'s follow-ups hold nothing, per inbox too', () => {
  const paused = share.campaignSplitFromEnv({ CAMPAIGN_4_DAILY_SENDS: 'x' }, 170);
  const plan = share.planDailySplit(paused, { c3: { followUpsDue: 10 }, c4: { followUpsDue: 9, queuedEmail1: 383 } },
    { room: { primary: 50 }, followUpsDue: { primary: { c3: 10, c4: 9 } } });
  assert.equal(plan.followUpsClaim, 10);
  assert.equal(plan.email1Budget, 160);
  assert.deepEqual(plan.inboxReserve.primary, { due: 10, room: 50 });
});

test('R6. the split stays inside the cap and every proven follow-up an inbox can send still goes', () => {
  for (let seed = 1; seed <= 100; seed += 1) {
    const rnd = (n, m) => (seed * 6007 + n * 15485863) % m;
    const room = { a: 20 + rnd(1, 40), b: 10 + rnd(2, 30), c: 5 + rnd(3, 25) };
    const due = { a: { c3: rnd(4, 70), c4: rnd(5, 10) }, b: { c3: rnd(6, 50), c4: 0 }, c: { c3: rnd(7, 40), c4: rnd(8, 5) } };
    const cap = Object.values(room).reduce((sum, n) => sum + n, 0);
    const split = share.campaignSplitFromEnv({}, cap);
    const sumDue = bucket => Object.values(due).reduce((sum, d) => sum + d[bucket], 0);
    const plan = share.planDailySplit(split, { c3: { followUpsDue: sumDue('c3'), queuedEmail1: 500 }, c4: { followUpsDue: sumDue('c4'), queuedEmail1: 500 } },
      { room, followUpsDue: due });
    const throttle = share.createCampaignSplitThrottle({ plan, bucketOf });
    const left = { ...room };
    // Interleave Email 1 attempts with follow-ups, as a window does.
    let followUps = 0;
    for (const id of Object.keys(room)) {
      for (const bucket of ['c3', 'c4']) {
        for (let i = 0; i < due[id][bucket] && left[id] > 0; i += 1) {
          if (throttle.reserve({ bucket: 'c3' }, 1, id).ok) left[id] -= 1;
          if (left[id] > 0 && throttle.reserve({ bucket }, 2, id).ok) { left[id] -= 1; followUps += 1; }
        }
      }
    }
    const canSend = Object.keys(room).reduce((sum, id) => sum + Math.min(room[id], due[id].c3 + due[id].c4), 0);
    assert.equal(followUps, canSend, `seed ${seed}: no follow-up lost to an Email 1`);
    assert.ok(throttle.usedTotal() <= cap, `seed ${seed}`);
  }
});

test('R8. a follow-up cold automation does not own (OOO review, a person owns the reply) holds no slot', () => {
  // Dec 7: three out-of-office leads with no return date (OOO review, owner
  // "human") were refused by the ownership gate in every window and still held
  // 3 slots of the reserve all day.
  const src = fs.readFileSync(path.join(__dirname, '..', 'outreach-agent.js'), 'utf8').split('\r\n').join('\n');
  const block = src.slice(src.indexOf('const dueByCadence = selectFollowUps('), src.indexOf('activeCampaignSplit = createCampaignSplitThrottle('));
  assert.ok(block.length > 0);
  assert.match(block, /const plannedGateContext = \{ \.\.\.ownershipContext, observationBySender: null \};/,
    'the same gate and context the send path uses, minus the observer-health branch');
  assert.match(block, /const gate = coldSendGate\(lead, plannedGateContext\);\n\s*return Boolean\(gate\.ownership\) && !gate\.verdict\.allowed;/,
    'only an ownership refusal releases a slot; a gate that fails closed for want of context keeps it');
  const at = needle => { const i = block.indexOf(needle); assert.ok(i >= 0, needle); return i; };
  assert.ok(at('const dueToday = ') < at('for (const lead of dueToday)'), 'excluded before the per-inbox count');
  assert.ok(at('const dueToday = ') < at("followUpsDue: count(dueToday, 'c3')"), 'excluded before the totals');
  assert.match(block, /console\.log\(`\[campaign-split\] \$\{notColdOwned\.length\} follow-up\(s\) due today hold no slot/);
  // Skipping the observer branch also skips the gate's only record call.
  const gateStart = src.indexOf('function coldSendGate(');
  const gate = src.slice(gateStart, src.indexOf('\n}\n', gateStart));
  const observer = gate.slice(gate.indexOf('if (context?.observationBySender) {'), gate.indexOf("const leadId = String(lead.id || '');"));
  assert.match(observer, /recordFollowUpBlocked\(/);
  assert.equal(gate.split('recordFollowUpBlocked(').length - 1, observer.split('recordFollowUpBlocked(').length - 1);
  assert.doesNotMatch(gate.slice(gate.indexOf("const leadId = String(lead.id || '');")), /record[A-Z]\w*\(|console\./, 'the ownership half is pure');
});

test('R7. the agent builds the inbox room from sender capacity and proven ownership, and reserves by sending inbox', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'outreach-agent.js'), 'utf8');
  assert.match(src, /sender\.sendEligible \? Math\.max\(0, Number\(sender\.dailyLimit\) - \(sendsBySender\.get\(sender\.id\) \|\| 0\)\) : 0/,
    'room = the inbox\'s daily limit minus its sends today; an inbox that cannot send has none');
  assert.match(src, /try \{ senderId = pinnedSenderId\(lead, ownershipActivities\); \} catch \(_\) \{ senderId = ''; \}/,
    'follow-ups are attributed by delivered-message evidence only');
  assert.match(src, /\}, \{ room: inboxRoom, followUpsDue: followUpsDueByInbox \}\);/);
  assert.match(src, /const splitSlot = campaignSplitSlot\(lead, step, sender\?\.id\);/);
  assert.match(src, /return activeCampaignSplit\.reserve\(lead, step, senderId\);/);
});
