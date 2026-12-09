'use strict';

// Industrial Staffing Agency (V1) completed on 2026-10-23 and Staffing Outreach
// Campaign 2 on 2026-12-09. Their leads keep every field and event; nothing may
// be sent for them by any path. Industrial Staffing Agency V2, Industrial
// Campaign 3, HOLD Company Test and every Jole campaign share the offer, niche,
// companies or senders and must be untouched. Nothing here contacts Google,
// Gmail or Supabase.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  COMPLETED_CAMPAIGNS, completedCampaignFor, completedCampaignByLabel, setCompletedCampaignsForTests,
  outreachBlockForLead, retiredOfferBlock, retiredOfferFor, retiredOfferById, isArchivedLead,
} = require('../integrations/lead-archive');
const { sendableNow } = require('../integrations/offer-retirement');
const { routedLeadReady } = require('../integrations/campaign-routing');
const { guardProviderSend } = require('../integrations/send-safety-revalidate');
const { googleRecipient } = require('../test-support/google-recipient');
const { deriveAutomationOwnership, OWNER, BLOCKED_BY } = require('../integrations/automation-ownership');
const { sequenceAllowedForLead } = require('../integrations/stage-sequences');
const { isActiveOutreachLead, scopeLeads } = require('../integrations/analytics-scope');
const { STAFFING_CAMPAIGN, STAFFING_CAMPAIGN_2, STAFFING_CAMPAIGN_V2, STAFFING_CAMPAIGN_V4 } = require('../integrations/staffing-campaign');

const root = path.join(__dirname, '..');
const readSource = file => fs.readFileSync(path.join(root, file), 'utf8').split('\r\n').join('\n');
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-10-23T06:00:00.000Z');
const STAFFING_ENV = Object.freeze({ STAFFING_LAUNCH_ACTIVATED_AT: '2026-09-01T00:00:00.000Z' });
const SEND_ENV = Object.freeze({
  SENDING_ENABLED: 'true', SEND_AUTHORIZED_ENV: 'test', RAILWAY_ENVIRONMENT: 'test',
  SEND_AUTHORIZED_TOKEN: 'token', SEND_WORKER_ROLE: 'outreach-sender', SEND_LOCK_ENABLED: 'true', ...STAFFING_ENV,
});
const gate = (snapshot, current = snapshot, purpose = 'cold') => guardProviderSend(snapshot,
  { env: SEND_ENV, classifyRecipient: googleRecipient, loadFreshState: async () => ({ current, suppressedEmails: new Set() }) }, { purpose });

let seq = 0;
// Production shape of a routed V1 lead (outreach_leads, 2026-10-23).
const v1Lead = (extra = {}) => {
  seq += 1;
  return { id: `v1-${seq}`, company: `Staffing Co ${seq}`, contactName: 'Alex', email: `s${seq}@staffing.test`,
    stage: 'Queued', emailStatus: '', emailStep: '', lastEmailedAt: '', notes: '', tradeType: 'B (skilled trades / construction labor)',
    leadNiche: 'industrial_staffing', campaign: STAFFING_CAMPAIGN.name, emailTemplateId: STAFFING_CAMPAIGN.emailTemplateId,
    intendedCampaignVersion: STAFFING_CAMPAIGN.id, siteContext: 'Your warehouse staffing team serves local manufacturers.',
    senderInboxId: 'primary', routingRequired: 'true', clientId: 'scalelab', sheetRow: seq, revision: 1, ...extra };
};
const followUpDue = lead => ({ ...lead, stage: 'Contacted', emailStatus: 'emailed', emailStep: '1',
  lastEmailedAt: new Date(NOW - 10 * DAY).toISOString() });
// Production shape of a Staffing Outreach Campaign 2 lead: imported, not yet routed.
const campaign2Lead = (extra = {}) => v1Lead({ campaign: 'Staffing Outreach Campaign 2', stage: 'Import',
  emailTemplateId: '', intendedCampaignVersion: '', senderInboxId: '', ...extra });

test('the completed campaigns are exactly V1 and Staffing Outreach Campaign 2, owned by ScaleLab', () => {
  assert.equal(COMPLETED_CAMPAIGNS.length, 2);
  const [completed, campaign2] = COMPLETED_CAMPAIGNS;
  assert.equal(completed.id, STAFFING_CAMPAIGN.id);
  assert.equal(completed.label, STAFFING_CAMPAIGN.name);
  assert.deepEqual([...completed.labels].sort(),
    [STAFFING_CAMPAIGN.name, STAFFING_CAMPAIGN.id, ...STAFFING_CAMPAIGN.legacyNames].sort());
  assert.equal(completed.clientId, 'scalelab');
  assert.equal(completed.completedAt, '2026-10-23');
  assert.ok(!completed.labels.includes(STAFFING_CAMPAIGN_V2.name));
  assert.ok(!completed.labels.includes('Staffing Outreach Campaign 2'));
  assert.equal(completedCampaignByLabel(STAFFING_CAMPAIGN.name), completed);

  assert.equal(campaign2.id, STAFFING_CAMPAIGN_2.id);
  assert.equal(campaign2.label, STAFFING_CAMPAIGN_2.name);
  assert.equal(campaign2.label, 'Staffing Outreach Campaign 2');
  assert.deepEqual([...campaign2.labels].sort(), [STAFFING_CAMPAIGN_2.name, STAFFING_CAMPAIGN_2.id].sort());
  assert.equal(campaign2.clientId, 'scalelab');
  assert.equal(campaign2.completedAt, '2026-12-09');
  for (const live of [STAFFING_CAMPAIGN_V2, STAFFING_CAMPAIGN_V4, { name: 'HOLD Company Test', id: 'hold_company_test_campaign_4' }]) {
    assert.ok(!campaign2.labels.includes(live.name), live.name);
    assert.ok(!campaign2.labels.includes(live.id), live.id);
    assert.equal(completedCampaignByLabel(live.name), null, live.name);
  }
  assert.equal(completedCampaignByLabel('Staffing Outreach Campaign 2'), campaign2);
});

test('a V1 lead in any state cannot be routed, sent, sequenced or refilled', async () => {
  const leads = [
    v1Lead(),
    followUpDue(v1Lead()),
    followUpDue(v1Lead({ campaign: STAFFING_CAMPAIGN.legacyNames[0] })),
    v1Lead({ stage: 'Import', emailTemplateId: '', intendedCampaignVersion: '', senderInboxId: '' }),
    v1Lead({ clientId: '' }),
  ];
  for (const lead of leads) {
    assert.equal(outreachBlockForLead(lead).code, 'campaign_completed', lead.id);
    assert.match(outreachBlockForLead(lead).reason, /Industrial Staffing Agency campaign was completed on 2026-10-23/);
    assert.equal(routedLeadReady(lead, STAFFING_ENV).code, 'campaign_completed', lead.id);
    for (const purpose of ['cold', 'sequence', 'warm']) {
      assert.equal((await gate(lead, lead, purpose)).code, 'campaign_completed', `${lead.id} ${purpose}`);
    }
    assert.equal(sequenceAllowedForLead('hot_stale_v1', lead).code, 'campaign_completed', lead.id);
    assert.equal(sendableNow(lead, { now: NOW }), false, lead.id);
  }
});

test('the final gate refuses on the lead as it is NOW, even from a stale sendable snapshot', async t => {
  // After Campaign 2's start, so only the completion can refuse.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-26T16:00:00.000Z') });
  const stale = followUpDue(campaign2Lead({ id: 'moved', emailTemplateId: STAFFING_CAMPAIGN.emailTemplateId }));
  const current = { ...stale, campaign: STAFFING_CAMPAIGN.name };
  assert.equal((await gate(stale, current)).code, 'campaign_completed');
});

test('reply automation is stopped, but a human or meeting owner is still reported truthfully', () => {
  const lead = v1Lead({ stage: 'Contacted', emailStatus: 'replied', emailStep: '1' });
  const auto = deriveAutomationOwnership(lead, { boardLead: { stage: 'hot' }, sendingEnabled: true,
    replyResponseDecision: { send: true, action: 'AUTO_BOOKING_RESPONSE' } });
  assert.equal(auto.owner, OWNER.NONE);
  assert.equal(auto.blockedBy, BLOCKED_BY.OFFER_RETIRED);
  assert.equal(auto.sendAllowed, false);
  const cold = deriveAutomationOwnership(followUpDue(v1Lead()), { sendingEnabled: true, coldCadenceDue: true });
  assert.equal(cold.owner, OWNER.NONE);
  assert.equal(cold.sendAllowed, false);
  const human = deriveAutomationOwnership(v1Lead({ stage: 'Contacted', emailStatus: 'replied', emailStep: '1' }),
    { boardLead: { stage: 'meeting_booked', meetingAt: '2026-10-28T17:00:00.000Z' }, sendingEnabled: true });
  assert.equal(human.sendAllowed, false);
  assert.notEqual(human.source, 'retired_offer', 'a person or meeting still owns it; completion does not overwrite that');
});

test('completion writes nothing to the lead: stage, outcome, notes and history stay as they were', () => {
  const lead = Object.freeze(v1Lead({ stage: 'Done', emailStatus: 'done', emailStep: '3',
    lastEmailedAt: '2026-10-10T16:00:00.000Z', notes: '[REPLY: Interested] asked about pricing' }));
  const before = JSON.stringify(lead);
  assert.ok(retiredOfferBlock(lead));
  assert.equal(JSON.stringify(lead), before);
  assert.equal(isArchivedLead(lead), false, 'completed leads are not archived');
  assert.equal(retiredOfferFor(lead), null, 'the staffing offer itself is not retired');
});

// Production shape of a Staffing Outreach Campaign 2 lead after its three touches (2026-12-09).
const campaign2Sent = (extra = {}) => campaign2Lead({ stage: 'Done', emailStatus: 'done', emailStep: '3',
  lastEmailedAt: '2026-11-06T16:00:00.000Z', emailTemplateId: STAFFING_CAMPAIGN_2.emailTemplateId,
  intendedCampaignVersion: STAFFING_CAMPAIGN_2.id, senderInboxId: 'primary', ...extra });

test('a Staffing Outreach Campaign 2 lead in any state cannot be routed, sent, sequenced or refilled', async t => {
  // After Campaign 2's start, so its start restriction cannot be what refuses.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T16:00:00.000Z') });
  const leads = [
    campaign2Lead(),
    campaign2Sent(),
    followUpDue(campaign2Sent()),
    campaign2Sent({ stage: 'Unsub', notes: '[REPLY: Unsubscribed]' }),
    campaign2Sent({ campaign: STAFFING_CAMPAIGN_2.id }),
    campaign2Sent({ clientId: '' }),
  ];
  for (const lead of leads) {
    assert.equal(completedCampaignFor(lead)?.id, STAFFING_CAMPAIGN_2.id, lead.id);
    assert.equal(isActiveOutreachLead(lead), false, lead.id);
    assert.equal(isArchivedLead(lead), false, `${lead.id}: completed leads are not archived`);
    assert.equal(retiredOfferFor(lead), null, 'the staffing offer itself is not retired');
    if (lead.stage === 'Unsub') continue; // the opt-out refuses first, as it should
    assert.equal(outreachBlockForLead(lead).code, 'campaign_completed', lead.id);
    assert.match(outreachBlockForLead(lead).reason, /Staffing Outreach Campaign 2 campaign was completed on 2026-12-09/);
    assert.equal(routedLeadReady(lead, STAFFING_ENV).code, 'campaign_completed', lead.id);
    for (const purpose of ['cold', 'sequence', 'warm']) {
      const verdict = await gate(lead, lead, purpose);
      assert.equal(verdict.allowed, false, `${lead.id} ${purpose}`);
      // A lead whose three touches are done is refused as terminal first; any other is refused as completed.
      const expected = lead.emailStatus === 'done' && purpose !== 'warm' ? 'terminal_state' : 'campaign_completed';
      assert.equal(verdict.code, expected, `${lead.id} ${purpose}`);
    }
    assert.equal(sendableNow(lead, { now: Date.now() }), false, lead.id);
  }
});

test('Campaign 2 completion writes nothing to the lead', () => {
  const lead = Object.freeze(campaign2Sent({ notes: '[REPLY: Out of Office] back Monday' }));
  const before = JSON.stringify(lead);
  assert.ok(retiredOfferBlock(lead));
  assert.equal(JSON.stringify(lead), before);
});

test('Industrial Campaign 3 and HOLD Company Test leads at Campaign 2 companies are untouched', () => {
  const c3 = v1Lead({ campaign: STAFFING_CAMPAIGN_V4.name, emailTemplateId: STAFFING_CAMPAIGN_V4.emailTemplateId,
    intendedCampaignVersion: STAFFING_CAMPAIGN_V4.id, company: 'Staffing Co shared' });
  const c4 = { ...c3, campaign: 'HOLD Company Test', intendedCampaignVersion: 'hold_company_test_campaign_4' };
  for (const lead of [c3, c4]) {
    assert.equal(completedCampaignFor(lead), null, lead.campaign);
    assert.equal(retiredOfferBlock(lead), null, lead.campaign);
  }
});

test('Industrial Staffing Agency V2 and every other tenant are untouched', () => {
  const v2 = v1Lead({ campaign: STAFFING_CAMPAIGN_V2.name, emailTemplateId: STAFFING_CAMPAIGN_V2.emailTemplateId,
    intendedCampaignVersion: STAFFING_CAMPAIGN_V2.id });
  assert.equal(completedCampaignFor(v2), null);
  const jole = { id: 'j-1', campaign: 'jole-btx-employer-acquisition', clientId: 'jole', leadNiche: 'jole_industrial_employer',
    emailTemplateId: 'jole-btx-employer-v1', stage: 'Queued', notes: '' };
  assert.equal(completedCampaignFor(jole), null);
  assert.equal(outreachBlockForLead(jole), null);
  assert.equal(completedCampaignFor({ ...v1Lead(), clientId: 'jole' }), null, 'the label is ScaleLab\'s; another tenant is not matched');
  assert.equal(completedCampaignFor({ id: 'x', campaign: '', clientId: 'scalelab' }), null);
});

test('history stays in historical analytics and leaves only the active scope', () => {
  const done = v1Lead({ stage: 'Done', emailStatus: 'done', emailStep: '3' });
  const c2Done = campaign2Sent();
  const other = v1Lead({ campaign: STAFFING_CAMPAIGN_V4.name, emailTemplateId: STAFFING_CAMPAIGN_V4.emailTemplateId,
    intendedCampaignVersion: STAFFING_CAMPAIGN_V4.id });
  assert.equal(isActiveOutreachLead(done), false);
  assert.equal(isActiveOutreachLead(c2Done), false);
  assert.deepEqual(scopeLeads([done, c2Done, other]).map(lead => lead.id), [other.id]);
  assert.deepEqual(scopeLeads([done, c2Done, other], 'historical').map(lead => lead.id), [done.id, c2Done.id, other.id]);
});

test('with V1 and Campaign 2 completed, Industrial Campaign 3 is the current live staffing campaign', () => {
  const { liveCampaignVersions, currentLiveCampaignVersion } = require('../integrations/analytics-scope');
  assert.ok(!liveCampaignVersions().includes(STAFFING_CAMPAIGN.id));
  assert.ok(!liveCampaignVersions().includes(STAFFING_CAMPAIGN_2.id));
  assert.equal(currentLiveCampaignVersion(), STAFFING_CAMPAIGN_V4.id);
});

test('completion is not a bulk archive: the offer-retirement migration cannot target it', () => {
  assert.equal(retiredOfferById(STAFFING_CAMPAIGN.id), null);
  assert.equal(retiredOfferById('staffing'), null);
});

test('the dashboard lists completed campaigns apart from active ones, and their mapping is read-only', () => {
  const server = readSource('server.js');
  assert.match(server, /res\.json\(\{ active: ACTIVE_CAMPAIGN_VERSION, current: \{ industrial_staffing: currentLiveCampaignVersion\(\) \},\s+versions: CAMPAIGN_VERSIONS, completedCampaigns: completedCampaigns\(\) \}\);/);
  assert.match(server, /const completed = completedCampaignByLabel\(internalCampaignId\);\n  if \(completed\) return res\.status\(409\)/);
  const html = readSource('public/index.html');
  assert.match(html, /if \(completed\) \{ completedRows\.push\(\{ \.\.\.row, completed \}\); return false; \}/,
    'a completed campaign never reaches the active table or cards');
  assert.match(html, /<h3>Completed campaigns<\/h3>/);
  assert.match(html, /<\/table>` \+ completedHtml \+ archivedHtml;/);
});

test('completion lives in source, so no worker or data write can reactivate it', () => {
  const src = readSource('integrations/lead-archive.js');
  assert.match(src, /const COMPLETED_CAMPAIGNS = Object\.freeze\(\[/);
  for (const file of ['server.js', 'outreach-agent.js']) {
    assert.ok(!/setCompletedCampaignsForTests/.test(readSource(file)), `${file} must never override completion`);
  }
  setCompletedCampaignsForTests([]);
  assert.equal(outreachBlockForLead(v1Lead()), null);
  setCompletedCampaignsForTests(null);
  assert.equal(outreachBlockForLead(v1Lead()).code, 'campaign_completed');
});
