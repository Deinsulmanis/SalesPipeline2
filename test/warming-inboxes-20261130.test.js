'use strict';

// The nine meetscaleawaylabai.com / scalelabaidigital.com / scalelabaipartners.com
// inboxes (connected 2026-11-30): ScaleLab's own, registered in warm-up, so
// they cannot send until the owner readies and activates them.

const test = require('node:test');
const assert = require('node:assert/strict');

const registry = require('../integrations/gmail-inbox-registry');
const { configuredSenders } = require('../integrations/gmail-sender-routing');
const { coldSenderVerdict } = require('../integrations/cold-delivery-policy');
const { markWarmupReady, activationBlockers } = require('../integrations/gmail-sender-lifecycle');

const DOMAINS = ['meetscaleawaylabai', 'scalelabaidigital', 'scalelabaipartners'];
const EXPECTED = DOMAINS.flatMap(domain => [
  [`${domain}_deins`, `deins@${domain}.com`, 'Deins Ulmanis'],
  [`${domain}_deniels`, `deniels@${domain}.com`, null],
  [`${domain}_ulmanis`, `ulmanis@${domain}.com`, 'Deins Ulmanis'],
]);
const IDS = EXPECTED.map(([id]) => id);
const TOKEN = JSON.stringify({ refresh_token: 'test-refresh-token' });
const ENV = Object.fromEntries(IDS.map(id => [`GMAIL_${id.toUpperCase()}_TOKEN_JSON`, TOKEN]));
const all = () => registry.withDefaultInboxes(registry.parseRegistry('[]', ENV), ENV);
const rows = () => all().filter(row => IDS.includes(row.id));

test('all nine registered once each, ScaleLab-owned, each with its own credential variable', () => {
  assert.deepEqual(rows().map(row => [row.id, row.email, row.clientId, row.tokenEnv, row.fromName || null]),
    EXPECTED.map(([id, email, fromName]) => [id, email, 'scalelab', `GMAIL_${id.toUpperCase()}_TOKEN_JSON`, fromName]));
  const every = all();
  for (const key of ['id', 'email', 'tokenEnv']) {
    assert.equal(new Set(every.map(row => row[key])).size, every.length, `no duplicate ${key}`);
  }
  for (const row of rows()) assert.equal((row.policyBlockers || []).length, 0, `${row.id} passes ScaleLab sender policy`);
});

test('warm-up mode: never send-eligible, even credentialed and outside any hold or pool', () => {
  for (const row of rows()) {
    assert.equal(row.status, 'warming');
    assert.equal(registry.sendEligibleFor(row, ENV), false);
    assert.equal(registry.assertDormant(row), true);
    assert.equal(row.observerEnabled, true, 'observed from now onward, so warm-up mail is never a reply');
  }
  const senders = configuredSenders({ ...ENV, COLD_SENDER_HOLDS: 'none', COLD_SENDER_POOL: 'all' }).filter(item => IDS.includes(item.id));
  assert.equal(senders.length, 9);
  for (const sender of senders) {
    assert.equal(sender.sendEligible, false, `${sender.id} cannot send`);
    assert.equal(coldSenderVerdict(sender, { COLD_SENDER_POOL: 'all', COLD_SENDER_HOLDS: 'none' }).allowed, false);
  }
});

test('when warm-up is done: Mark ready, then Activate works at 25/day and 3 per window with no code change', () => {
  for (const row of rows()) {
    assert.equal(row.dailyLimit, 25);
    assert.equal(row.perRunLimit, 3);
    const ready = markWarmupReady(row);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.sendEligible, false, 'ready is still not sending');
    const blockers = activationBlockers({ ...ready, credentialConfigured: true },
      { observer: { health: 'healthy', cursorState: 'present' }, senders: all(), env: { COLD_SENDER_HOLDS: 'none' } });
    assert.deepEqual(blockers, [], `${row.id}: ${blockers.join('; ')}`);
  }
});
