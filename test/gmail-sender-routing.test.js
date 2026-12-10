'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { configuredSenders, chooseSender, pinnedSenderId, senderCountsToday } = require('../integrations/gmail-sender-routing');

const env = {
  FROM_EMAIL: 'a@example.com', GMAIL_TOKEN_JSON: '{}', GMAIL_PRIMARY_DAILY_LIMIT: '20',
  GMAIL_INBOX_REGISTRY_JSON: JSON.stringify([{ id: 'b', email: 'b@example.com', status: 'active', tokenEnv: 'GMAIL_B_TOKEN_JSON', dailyLimit: 20 }]),
  GMAIL_B_TOKEN_JSON: '{}',
};
const dental = { id: 'L', tradeType: 'Dental' };
const activity = (senderInboxId, type = 'initial_email_sent') => ({ eventType: type, sourceLeadId: 'L', occurredAt: '2026-09-01T17:00:00Z', metadata: JSON.stringify({ senderInboxId }) });

test('both independently credentialed active senders are eligible for dental', () => assert.deepEqual(configuredSenders(env).filter(s => (s.clientId || 'scalelab') === 'scalelab' && !/^(?:outreachplateau|scalelabaigroup|meetscaleawaylabai|scalelabaidigital|scalelabaipartners)_/.test(s.id)).map(s => [s.id,s.sendEligible]), [['primary',true],['b',true],['scalelabaiteam',false],['deniels',false],['deniels_tryscalelabai',false]]));
test('least-used policy deterministically distributes new dental leads', () => assert.equal(chooseSender({ lead:dental,senders:configuredSenders(env),sendsToday:new Map([['primary',2],['b',1]]) }).sender.id, 'b'));
test('first successful sender evidence pins all follow-ups', () => assert.equal(chooseSender({ lead:dental,activities:[activity('b')],senders:configuredSenders(env),step:2 }).sender.id, 'b'));
test('follow-up cannot migrate when its sender is exhausted', () => assert.equal(chooseSender({ lead:dental,activities:[activity('b')],senders:configuredSenders(env),sendsToday:new Map([['b',20]]),step:2 }).sender, null));
test('follow-up cannot migrate when its sender window bucket is exhausted', () => {
  const result = chooseSender({
    lead:dental, activities:[activity('b')], senders:configuredSenders(env), step:2,
    windowRemainingBySender:new Map([['primary',5],['b',0]]),
  });
  assert.equal(result.sender, null);
  assert.equal(result.pinned, true);
  assert.match(result.reason, /scheduled-window/);
});
test('new unassigned lead can use the inbox whose window bucket remains open', () => assert.equal(chooseSender({
  lead:dental, senders:configuredSenders(env), sendsToday:new Map([['primary',0],['b',10]]),
  windowRemainingBySender:new Map([['primary',0],['b',1]]),
}).sender.id, 'b'));
test('missing follow-up sender fails closed', () => assert.throws(() => chooseSender({ lead:dental,senders:configuredSenders(env),step:2 }), /no proven sender/));
test('cross-sender ownership evidence is a hard conflict', () => assert.throws(() => pinnedSenderId(dental,[activity('primary'),activity('b','follow_up_sent')]), /conflict/));
test('successful-send accounting is independent per inbox', () => assert.deepEqual([...senderCountsToday([activity('primary'),activity('b')],'2026-09-01')], [['primary',1],['b',1]]));
// Owner decision 2026-12-10: every ScaleLab lead type may use any active inbox,
// not only staffing and dental (the rule this replaces kept the rest on primary).
test('any lead type takes the least-used active inbox, never an inactive one', () => {
  const senders = configuredSenders(env);
  for (const lead of [{ id:'R', tradeType:'Roofing' }, { id:'C', leadNiche:'commercial_roofing' }, { id:'X' }]) {
    assert.equal(chooseSender({ lead, senders, sendsToday:new Map([['primary',2],['b',1]]) }).sender.id, 'b', lead.id);
    assert.equal(chooseSender({ lead, senders, sendsToday:new Map([['primary',1],['b',2]]) }).sender.id, 'primary', lead.id);
    assert.equal(chooseSender({ lead, senders, sendsToday:new Map([['primary',20],['b',20]]) }).sender, null, lead.id);
  }
});
