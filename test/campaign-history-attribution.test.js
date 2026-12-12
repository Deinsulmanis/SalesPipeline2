'use strict';

// Campaign statistics keep a completed campaign's history when its leads move
// to a new campaign (owner, 2026-12-11: moving 524 leads into the Re-engagement
// Staffing Campaign must not change the first staffing campaign's reply rate).
// Reporting only: no lead, event or profile is written. Invented leads only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const shared = require('../public/workspace-shared');
const { reengagementStaffingCopyState } = require('../integrations/reengagement-staffing-campaign');
const { reengagementJourneyStarted, stepEventId, journeyLeadId, RS_SEQUENCE_ID, EVENTS } = require('../integrations/reengagement-staffing-send');
const { rsLead } = require('../test-support/reengagement-staffing-fixture');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const V1 = 'Industrial Staffing Agency';
const RS = 'Re-engagement Staffing Campaign';

function campaignStats(leads) {
  const html = read('public/index.html');
  const start = html.indexOf('function buildCampaignStats(');
  const body = html.slice(start, html.indexOf('\n}\n', start) + 2);
  const context = {
    WorkspaceShared: shared, ceAllLeads: leads, ceLeads: [], ceOpensMap: new Map([['acme', 2], ['moved co', 3]]),
    ceCompanyKey: company => String(company || '').toLowerCase(), activeClientIsManaged: () => false, smartleadIntegration: null,
    GENUINE_REPLY_CATEGORIES: new Set(['positive', 'negative', 'needs_human', 'unclassified']),
    campaignGroupKey: lead => String(lead.campaign || '').trim() || 'Unlabeled',
  };
  vm.createContext(context);
  vm.runInContext(`${body}; result = buildCampaignStats();`, context);
  return Object.fromEntries(context.result.map(row => [row.name, row]));
}

const v1Row = (extra = {}) => ({ campaign: V1, emailStatus: 'done', company: 'Acme', replyCategory: '', bounced: false, ...extra });
const movedRow = (extra = {}) => ({ campaign: RS, emailStatus: 'done', company: 'Moved Co', replyCategory: '', bounced: false,
  sourceCampaign: V1, currentCampaignSent: false, ...extra });

test('CH1. the rule: a moved lead counts on its source campaign\'s row; its own row counts it, and its sends once it has sent', () => {
  const plain = { campaign: 'C3', emailStatus: 'done' };
  assert.deepEqual(shared.campaignStatsEntries(plain, 'C3'), [{ key: 'C3', lead: plain }]);
  const moved = movedRow({ replyCategory: 'positive', bounced: true });
  const [history, own] = shared.campaignStatsEntries(moved, RS);
  assert.deepEqual([history.key, history.lead], [V1, moved], 'before the new campaign sends, the whole history is the source campaign\'s');
  assert.deepEqual([own.key, own.lead.emailStatus, own.lead.replyCategory, own.lead.bounced, own.lead.noOpens], [RS, '', '', false, true]);
  const started = movedRow({ currentCampaignSent: true, replyCategory: 'positive', bounced: true });
  const [later, mine] = shared.campaignStatsEntries(started, RS);
  assert.deepEqual([later.key, later.lead.emailStatus, later.lead.replyCategory, later.lead.bounced], [V1, 'done', '', false],
    'the source campaign keeps its sends; a reply or bounce after the new campaign sent is the new campaign\'s');
  assert.equal(mine.lead, started);
  assert.equal(moved.emailStatus, 'done', 'the row itself is never changed');
  assert.deepEqual(shared.campaignStatsEntries(movedRow({ sourceCampaign: RS }), RS).length, 1, 'a source equal to its own campaign is one row');
});

test('CH2. the Campaigns panel: the completed campaign\'s numbers are those from before the move', () => {
  // Before the move: 6 V1 leads, 1 genuine reply, 1 bounce.
  const before = [
    v1Row({ replyCategory: 'positive' }), v1Row({ bounced: true }), v1Row(), v1Row(),
    v1Row({ company: 'Moved Co' }), v1Row({ company: 'Moved Co' }),
  ];
  const original = campaignStats(before)[V1];
  // After: the two non-repliers moved, the panel unchanged for V1.
  const after = [...before.slice(0, 4), movedRow(), movedRow()];
  const stats = campaignStats(after);
  for (const key of ['total', 'sent', 'delivered', 'bounced', 'replied', 'interested', 'replyRate', 'bounceRate', 'opens']) {
    assert.equal(stats[V1][key], original[key], key);
  }
  assert.deepEqual([stats[RS].total, stats[RS].sent, stats[RS].replied, stats[RS].opens], [2, 0, 0, 0], 'the new campaign has sent nothing');
  // Once the new campaign has sent, its reply is its own.
  const later = [...before.slice(0, 4), movedRow({ currentCampaignSent: true, replyCategory: 'negative' }), movedRow()];
  const next = campaignStats(later);
  assert.deepEqual([next[RS].sent, next[RS].replied, next[V1].replied, next[V1].sent], [1, 1, 1, 6]);
});

test('CH3. the server marks the moved rows from the sealed profile and the journey\'s own sends', () => {
  const lead = rsLead();
  assert.equal(reengagementStaffingCopyState(lead).sourceCampaign, V1);
  assert.equal(reengagementStaffingCopyState({ ...lead, campaign_notes: '{}' })?.sourceCampaign || '', '');
  assert.equal(reengagementJourneyStarted(lead, []), false);
  const reserved = { eventId: `${stepEventId(lead, 1)}:attempt:1`, leadId: journeyLeadId(lead), sourceLeadId: lead.id, eventType: EVENTS.SEND_RESERVED,
    occurredAt: '2027-01-05T17:00:00.000Z', metadata: JSON.stringify({ sequenceId: RS_SEQUENCE_ID, step: 1 }) };
  assert.equal(reengagementJourneyStarted(lead, [reserved]), false, 'a reservation is not a send');
  const v1Send = { eventId: 'v1-send', leadId: lead.id, eventType: 'initial_email_sent', occurredAt: '2026-10-01T15:00:00.000Z', metadata: '{}' };
  assert.equal(reengagementJourneyStarted(lead, [v1Send]), false, 'the earlier campaign\'s sends are not this journey\'s');
  const sent = { ...reserved, eventId: stepEventId(lead, 1), eventType: EVENTS.STEP_SENT, subject: 'employer meetings in q1',
    metadata: JSON.stringify({ sequenceId: RS_SEQUENCE_ID, step: 1, providerMessageId: 'gm-1' }) };
  assert.equal(reengagementJourneyStarted(lead, [sent]), true);

  const server = read('server.js');
  assert.match(server, /row\.sourceCampaign = reengagement\.sourceCampaign \|\| '';/);
  assert.match(server, /row\.currentCampaignSent = reengagementJourneyStarted\(lead, extras\.activities \|\| \[\]\);/);
  assert.match(server, /\{ bouncedLeadIds: bounceIds, activities: activitiesByLeadId\.get\(lead\.id\) \|\| \[\] \}/);
  // Clicking the completed campaign lists every lead it mailed, moved ones included.
  assert.match(server, /if \(campaign && campaignLabelFor\(row\) !== campaign && row\.sourceCampaign !== campaign\) return false;/);
  assert.match(server, /if \(row\.sourceCampaign && row\.sourceCampaign !== campaign\) tally\(facets\.campaigns, row\.sourceCampaign\);/);
  // The panel uses the shared rule and skips opens a lead's own campaign has not earned.
  const html = read('public/index.html');
  assert.match(html, /WorkspaceShared\.campaignStatsEntries\(l, key\)/);
  assert.match(html, /if \(l\.noOpens\) continue;/);
});

test('CH4. the client view\'s campaign filter counts a moved lead on both campaigns, as the filter lists it', () => {
  const { clientOutreachView } = require('../integrations/clients/outreach-view');
  const lead = (id, campaign) => ({ id, client_id: 'scalelab', campaign, stage: 'Done', email: `p${id}@example.test` });
  const leads = [lead('1', V1), lead('2', V1), lead('3', RS), lead('4', RS), lead('5', 'C3')];
  const rows = [
    { id: '1', campaign: V1 }, { id: '2', campaign: V1 },
    { id: '3', campaign: RS, sourceCampaign: V1 }, { id: '4', campaign: RS, sourceCampaign: V1 },
    { id: '5', campaign: 'C3', sourceCampaign: '' },
  ];
  const { campaigns } = clientOutreachView({ leads, rows, archivedRows: [], activities: [], replyRecords: [] }, 'scalelab').facets;
  assert.deepEqual(campaigns, { [V1]: 4, [RS]: 2, C3: 1 });
});
