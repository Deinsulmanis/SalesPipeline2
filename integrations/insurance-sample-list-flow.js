'use strict';
// Insurance Campaign 1 sample list: the effectful steps, all dependency-injected.
//  - draftInsuranceSampleForAction: a routed sample_list_request reply on an
//    Insurance Campaign 1 lead. Build the list and the PDF, store them, create
//    a Gmail DRAFT reply in the same thread from the inbox that received the
//    reply, record it on the lead's timeline and release the owner alert
//    ("Sample list ready for ..."). On any failure or fewer than 8 employers:
//    no draft, and the owner alert says why. Never sends.
//  - generateInsuranceSampleForLead: the dashboard button. The same PDF and
//    draft for any Insurance Campaign 1 lead; no SMS.
const { randomUUID } = require('node:crypto');
const { eventIds, draftBlockReason, reSubject, REQUEST_MAX_AGE_MS, CLAIM_STALE_MS } = require('./scalelab-sample-list-flow');
const { CAMPAIGN_KEY, readySms, failedSms, leadInputs, sampleTitle } = require('./insurance-sample-list');
const { INSURANCE_CAMPAIGN_1, isInsuranceMarked } = require('./insurance-campaign');

const TIMELINE_EVENT = 'insurance_sample_list_generated';

const agencyOf = lead => {
  const inputs = leadInputs(lead);
  return (inputs.ok && inputs.agency) || String(lead?.company || '').trim() || 'a prospect';
};

function timelineContent(sample, { sampleId, draft, inbox }) {
  const freshness = sample.hook === 'hiring_growth'
    ? `postings checked live ${sample.freshness}`
    : `${sample.sourceLabel} data updated ${sample.freshness}, pulled ${sample.pulledOn}`;
  const drafted = draft ? `Gmail draft in ${inbox || 'the receiving inbox'}.` : 'No Gmail draft.';
  return `${sample.rowCount} employers, ${sample.area}. Data: ${freshness}. File: ${sample.filename} (sample ${sampleId}). ${drafted}`;
}

async function recordTimeline({ publishTask, lead, sample, sampleId, trigger, draft, mailboxId, inbox, threadId, actionId, now }) {
  await publishTask({
    eventId: `insurance-sample-list:${sampleId}`, eventType: TIMELINE_EVENT,
    leadId: `CE-${lead.id}`, sourceLeadId: lead.id, email: lead.email, company: lead.company, occurredAt: now.toISOString(),
    subject: `Sample list generated: ${sample.rowCount} employers`,
    content: timelineContent(sample, { sampleId, draft, inbox }),
    metadata: JSON.stringify({ clientId: 'scalelab', campaign: INSURANCE_CAMPAIGN_1.name, owner: 'human', autoSendAllowed: false,
      trigger, sampleId, file: `insurance_sample_lists/${sampleId}`, filename: sample.filename, rows: sample.rowCount,
      hook: sample.hook, area: sample.area, scope: sample.scope, dataSource: sample.sourceLabel, dataFreshness: sample.freshness,
      pulledOn: sample.pulledOn, gmailDraftId: draft?.id || null, senderInboxId: mailboxId || null, gmailThreadId: threadId || null,
      routingActionId: actionId || null }),
  });
}

/**
 * Reply trigger. action/inbound as for the staffing flow.
 * deps: { events, samples, build(lead, now), createDraft, publishTask, appendFooter, alertOwner({ action, lead, text, status }), log }
 */
async function draftInsuranceSampleForAction({ action, inbound, lead, suppressedEmails, now = new Date(), deps }) {
  const { events, samples, build, createDraft, publishTask, appendFooter, alertOwner, log = () => {} } = deps;
  if (!lead || lead.id !== action?.leadId || !inbound?.threadId) return { status: 'skipped', reason: 'identity_unavailable' };
  if (!isInsuranceMarked(lead)) return { status: 'skipped', reason: 'not_insurance' };
  const ids = eventIds(action.id);
  const agency = agencyOf(lead);
  const review = async (reason, detail = {}) => {
    const row = await events.logEvent({ kind: 'review', eventId: ids.review, actionId: action.id, leadId: action.leadId,
      messageId: action.messageId, mailboxId: action.mailboxId, detail: { reason, campaign: CAMPAIGN_KEY, ...detail },
      occurredAt: now.toISOString() });
    await alertOwner({ action, lead, status: 'failed', text: failedSms(agency, reason) });
    return { status: 'review', reason, row };
  };

  const prior = await events.getEvent(ids.draft);
  if (prior) {
    const claimedAt = Date.parse(prior.occurred_at);
    if (!prior.gmail_draft_id && prior.detail?.status === 'claimed' && now.getTime() - claimedAt > CLAIM_STALE_MS
        && !(await events.getEvent(ids.review))) {
      // The draft may exist without its id saved: never draft twice on uncertainty.
      return review('the Gmail draft could not be confirmed, check the thread', { prior: 'draft_outcome_unconfirmed' });
    }
    return { status: 'existing', row: prior };
  }
  if (await events.getEvent(ids.review)) return { status: 'existing', reason: 'already_in_review' };
  const receivedAt = Date.parse(action.receivedAt || '');
  if (!Number.isFinite(receivedAt) || now.getTime() - receivedAt > REQUEST_MAX_AGE_MS) return review('the request is more than 3 days old');
  const blocked = draftBlockReason(lead, suppressedEmails);
  if (blocked) return review(`the lead is suppressed (${blocked.replace(/^lead_suppressed:/, '')})`);

  const started = Date.now();
  const sample = await build(lead, now);
  const sampleId = randomUUID();
  if (sample.status !== 'ready') {
    try { await samples.save({ sampleId, leadId: lead.id, actionId: action.id, trigger: 'reply', sample }); }
    catch (error) { log(`failed sample not stored: ${error.message}`); }
    return review(sample.reason, { sampleId, hook: sample.hook || null });
  }
  // Stored before the draft: the timeline's file reference must exist.
  await samples.save({ sampleId, leadId: lead.id, actionId: action.id, trigger: 'reply', sample,
    mailboxId: action.mailboxId, threadId: inbound.threadId });
  const claimId = randomUUID();
  const summary = { campaign: CAMPAIGN_KEY, sampleId, count: sample.rowCount, hook: sample.hook, area: sample.area,
    scope: sample.scope, dataFreshness: sample.freshness, pulledOn: sample.pulledOn };
  const claim = await events.logEvent({ kind: 'drafted', eventId: ids.draft, actionId: action.id, leadId: action.leadId,
    messageId: action.messageId, threadId: inbound.threadId, mailboxId: action.mailboxId, market: sample.area, scope: sample.scope,
    state: sample.inputs?.state || null, employerDomains: [],
    detail: { status: 'claimed', claimId, ...summary, autoSendAllowed: false,
      verdict: { intent: action.verdict?.intent, confidence: action.verdict?.confidence, reason: action.verdict?.reason } },
    occurredAt: now.toISOString() });
  if (claim?.detail?.claimId !== claimId) return { status: 'existing', row: claim };

  const body = appendFooter(sample.body);
  const draft = await createDraft({ lead, inbound, mailboxId: action.mailboxId, subject: reSubject(inbound.subject), body,
    attachments: [{ filename: sample.filename, contentType: 'application/pdf', content: sample.pdf }] });
  if (!draft?.id) throw new Error('Gmail draft id missing');
  const row = await events.updateEvent(ids.draft, { gmail_draft_id: draft.id,
    detail: { ...claim.detail, status: 'ready', draftedAt: now.toISOString(), buildMs: Date.now() - started } });
  try { await samples.markDrafted(sampleId, { gmailDraftId: draft.id, mailboxId: action.mailboxId, threadId: inbound.threadId }); }
  catch (error) { log(`sample ${sampleId} draft id not recorded: ${error.message}`); }
  await recordTimeline({ publishTask, lead, sample, sampleId, trigger: 'reply', draft, mailboxId: action.mailboxId,
    inbox: draft.inbox, threadId: inbound.threadId, actionId: action.id, now });
  await alertOwner({ action, lead, status: 'ready', text: readySms(agency) });
  return { status: 'drafted', sampleId, draftId: draft.id, sample, body, row };
}

/**
 * Dashboard button: the same PDF and draft for any Insurance Campaign 1 lead.
 * thread: { threadId, rfcMessageId, subject, mailboxId } of the lead's latest
 * reply, or null. sender: the inbox to draft from (the receiving inbox, else
 * the lead's own sender, else none: the PDF is still built and stored).
 * deps: { samples, build, createDraft, publishTask, appendFooter, log }
 */
async function generateInsuranceSampleForLead({ lead, thread = null, sender = null, suppressedEmails, now = new Date(), deps }) {
  const { samples, build, createDraft, publishTask, appendFooter, log = () => {} } = deps;
  if (!lead || !isInsuranceMarked(lead)) return { status: 'refused', reason: 'Not an Insurance Campaign 1 lead.' };
  const blocked = draftBlockReason(lead, suppressedEmails);
  if (blocked) return { status: 'refused', reason: 'This lead is suppressed; no sample is drafted.' };
  const sample = await build(lead, now);
  const sampleId = randomUUID();
  if (sample.status !== 'ready') {
    try { await samples.save({ sampleId, leadId: lead.id, trigger: 'button', sample }); }
    catch (error) { log(`failed sample not stored: ${error.message}`); }
    return { status: 'failed', reason: `Couldn't build the list: ${sample.reason}.`, sampleId };
  }
  await samples.save({ sampleId, leadId: lead.id, trigger: 'button', sample, mailboxId: sender?.id || null,
    threadId: thread?.threadId || null });
  let draft = null;
  let draftNote = '';
  if (sender) {
    const subject = thread ? reSubject(thread.subject) : sampleTitle(sample.hook, sample.area);
    draft = await createDraft({ lead, sender, inbound: thread, subject, body: appendFooter(sample.body),
      attachments: [{ filename: sample.filename, contentType: 'application/pdf', content: sample.pdf }] });
    if (!draft?.id) throw new Error('Gmail draft id missing');
    try { await samples.markDrafted(sampleId, { gmailDraftId: draft.id, mailboxId: sender.id, threadId: thread?.threadId || null }); }
    catch (error) { log(`sample ${sampleId} draft id not recorded: ${error.message}`); }
    draftNote = thread ? `Draft reply created in ${sender.email}.` : `Draft created in ${sender.email} (new thread).`;
  } else {
    draftNote = 'No Gmail draft: this lead has no reply thread and no sender inbox yet. Download the PDF instead.';
  }
  await recordTimeline({ publishTask, lead, sample, sampleId, trigger: 'button', draft, mailboxId: sender?.id || null,
    inbox: sender?.email, threadId: thread?.threadId || null, now });
  return { status: draft ? 'drafted' : 'built', sampleId, draftId: draft?.id || null, draftNote,
    rows: sample.rowCount, area: sample.area, freshness: sample.freshness, filename: sample.filename };
}

module.exports = { TIMELINE_EVENT, draftInsuranceSampleForAction, generateInsuranceSampleForLead, timelineContent };
