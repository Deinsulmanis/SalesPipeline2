'use strict';
/**
 * heyreach-webhook.js: what a HeyReach (LinkedIn) event does to the CRM.
 * ScaleLab only. Nothing here sends email or a LinkedIn message.
 *
 * Every write capability is injected (deps), so this file holds the order of
 * operations and nothing else:
 *
 *   1. One stored row per real-world event (heyreach_events, keyed by a hash of
 *      the event). A repeated delivery finds the row and does nothing twice.
 *   2. Match the lead by LinkedIn profile URL, then by email. No match: the
 *      event stays stored as an orphan and no lead is touched.
 *   3. A connection event is logged on the lead timeline (channel linkedin).
 *   4. A reply, in this order, each step recorded so a retry resumes:
 *        a. [MANUAL HOLD] on the lead, read back and verified. First, because
 *           it is the protective step: no ScaleLab campaign emails a held lead
 *           until a person releases the hold.
 *        b. classify the prospect's own words with the existing reply classifier;
 *        c. unsubscribe / not interested: the sticky reply tag on the lead and
 *           the address on the global Suppression list, as for an email reply;
 *        d. the reply on the timeline, and a human reply task;
 *        e. one owner alert, by the same SMS and quiet-hours rules as email replies.
 *
 * Fail closed: canonical state that cannot be read or written throws, the event
 * is marked failed and is retried; it is never treated as "no such lead".
 */

const {
  CLIENT_ID, OPT_OUT_CLASSIFICATIONS, REPLY_EVENTS, EVENT_TYPES,
  normalizeWebhookEvent, eventKey, timelineActivity, replyTaskActivity, alertIntent, profileUrlFromKey,
} = require('./heyreach-events');
const { linkedinConfig } = require('./linkedin-config');

// The orphan reason of an event from the test campaign (test mode): it never touches a lead.
const TEST_CAMPAIGN_REASON = 'test_campaign';
const { MAX_AUTO_ATTEMPTS } = require('./heyreach-store');
const { fastReplyConfig, nextAlertTime, smsText, smsLeaksPersonal } = require('./scalelab-fast-reply');
const { namesFor } = require('./scalelab-reply-alerts');
const { scaleLabOwner } = require('./scalelab-response-classification');
const { hasManualHold, applyHoldToNotes, resumeAtFromNotes, clearResumeFromNotes } = require('./pipeline-state');
const { isArchivedLead } = require('./lead-archive');

const STALE_PROCESSING_MS = 2 * 60 * 1000;
const SUPPRESSION_SOURCE = 'heyreach-linkedin';

const safeError = error => String((error && (error.code || error.message)) || 'processing failed')
  .replace(/[\r\n\x00-\x1f]+/g, ' ').replace(/\S+@\S+/g, '[email]').slice(0, 300);

// The sticky tags the email reply handlers write (outreach-state SAFETY_NOTE_MARKERS).
const OPT_OUT_TAG = Object.freeze({ unsubscribe: '[REPLY: Unsubscribed]', not_interested: '[REPLY: Not Interested]' });
const OPT_OUT_STAGE = Object.freeze({ unsubscribe: 'Unsub', not_interested: 'Done' });

/**
 * Notes that hold a lead until a person releases it. A scheduled resume
 * ([RESUME: <time>]) is removed with the hold applied: a past one would leave
 * the hold already released, and a future one would end it without anyone
 * deciding to. Removing it only ever reduces what automation may do.
 */
function holdPlan(notes) {
  const existing = String(notes || '');
  const resumeCleared = resumeAtFromNotes(existing) !== null || /\[RESUME:/i.test(existing);
  const held = applyHoldToNotes(resumeCleared ? clearResumeFromNotes(existing) : existing);
  return { notes: held, changed: held !== existing, resumeCleared };
}

/** Held with nothing scheduled to release it. */
function heldUntilCleared(notes) {
  return hasManualHold(notes) && resumeAtFromNotes(notes) === null && !/\[RESUME:/i.test(String(notes || ''));
}

/**
 * The two lead writes a LinkedIn reply can make, over an injected canonical
 * reader and writer (applyLeadChange). Each reads the lead as it is now, writes
 * only when something would change, and reads back to prove the result.
 */
function createLeadActions({ readLead, writeLead }) {
  async function holdLead(leadId) {
    let lead = await readLead(leadId);
    if (!lead) throw new Error('lead is no longer in canonical state');
    const plan = holdPlan(lead.notes);
    if (plan.changed) {
      await writeLead(leadId, { notes: plan.notes }, { resumeIntent: plan.resumeCleared });
      lead = await readLead(leadId);
    }
    if (!lead || !heldUntilCleared(lead.notes)) throw new Error('LinkedIn reply hold not verified');
    return lead;
  }

  /** kind: 'unsubscribe' | 'not_interested'. Same tag, stage and status as the email reply handlers. */
  async function markOptOut(leadId, kind) {
    const tag = OPT_OUT_TAG[kind];
    if (!tag) throw new Error(`unknown opt-out kind ${kind}`);
    let lead = await readLead(leadId);
    if (!lead) throw new Error('lead is no longer in canonical state');
    const notes = String(lead.notes || '');
    const archived = isArchivedLead(lead);
    // An archived lead keeps its stage and status: the tag alone is recorded.
    const settled = archived || (String(lead.stage) === OPT_OUT_STAGE[kind] && String(lead.emailStatus) === 'done');
    if (!notes.includes(tag) || !settled || !heldUntilCleared(notes)) {
      const plan = holdPlan(notes.includes(tag) ? notes : `${tag} ${notes}`.trim());
      await writeLead(leadId, archived ? { notes: plan.notes } : { stage: OPT_OUT_STAGE[kind], emailStatus: 'done', notes: plan.notes },
        { resumeIntent: plan.resumeCleared });
      lead = await readLead(leadId);
    }
    if (!lead || !String(lead.notes || '').includes(tag)) throw new Error('LinkedIn opt-out tag not verified');
    return lead;
  }

  return { holdLead, markOptOut };
}

/** The stored row for a normalised event. Everything a retry needs; the payload itself is not kept. */
function eventRow(key, event, now) {
  return {
    event_key: key, client_id: CLIENT_ID, event_type: event.type, occurred_at: event.occurredAt,
    received_at: new Date(now).toISOString(), correlation_id: event.correlationId, conversation_id: event.conversationId,
    heyreach_campaign_id: event.campaign.id, heyreach_campaign_name: event.campaign.name, heyreach_sender: event.sender.name,
    profile_key: event.lead.profileKey, profile_url: event.lead.profileUrl, lead_emails: event.lead.emails,
    lead_first_name: event.lead.firstName, lead_name: event.lead.fullName, lead_company: event.lead.company,
    reply_text: event.isReply ? event.replyText : null, status: 'received',
  };
}

/** The normalised event back from its stored row. */
function eventFromRow(row) {
  const type = String(row.event_type);
  return {
    supported: true, type, isReply: REPLY_EVENTS.includes(type), activityType: EVENT_TYPES[type],
    occurredAt: new Date(row.occurred_at).toISOString(), statedAt: new Date(row.occurred_at).toISOString(),
    correlationId: row.correlation_id || '', conversationId: row.conversation_id || '',
    campaign: { id: row.heyreach_campaign_id || '', name: row.heyreach_campaign_name || '' },
    sender: { id: '', name: row.heyreach_sender || '' },
    lead: { heyreachId: '', profileKey: row.profile_key || '', profileUrl: row.profile_url || profileUrlFromKey(row.profile_key),
      firstName: row.lead_first_name || '', lastName: '', fullName: row.lead_name || '', company: row.lead_company || '',
      emails: Array.isArray(row.lead_emails) ? row.lead_emails : [] },
    replyText: row.reply_text || '',
  };
}

/** LinkedIn URL first, then email. { lead, matchedBy } or { orphan: reason }. Throws when state is unreadable. */
async function matchLead(event, deps) {
  if (event.lead.profileKey) {
    const mapped = await deps.store.getLeadMap(event.lead.profileKey);
    if (mapped && mapped.lead_id) {
      const lead = await deps.getLeadById(mapped.lead_id);
      if (lead && scaleLabOwner(lead)) return { lead, matchedBy: 'linkedin_url' };
      // The mapped lead is gone or is not ScaleLab's any more: try the email.
    }
  }
  for (const email of event.lead.emails) {
    const lead = await deps.getLeadByEmail(email);
    if (!lead) continue;
    // One address on more than one lead: there is no telling whose event this is.
    if (lead.ambiguous) return { orphan: 'ambiguous_email' };
    return scaleLabOwner(lead) ? { lead, matchedBy: 'email' } : { orphan: 'not_scalelab' };
  }
  return { orphan: 'no_match' };
}

async function runSteps(row, deps, live = null) {
  const key = row.event_key;
  const event = eventFromRow(row);
  const now = deps.now();
  let steps = { ...(row.steps || {}) };
  // A retry may follow an append whose result was lost: it appends through an
  // id check, so a timeline row cannot land twice.
  const appendOnce = activity => deps.appendTimeline(activity, { checkExisting: (row.attempts || 0) > 1 });
  // Progress is saved as it happens, under the claim this worker holds.
  const save = async (patch = {}, done = {}) => {
    steps = { ...steps, ...done };
    const saved = await deps.store.transition(key, { status: 'processing' }, { ...patch, steps });
    if (!saved) throw new Error('HeyReach event claim was lost');
  };

  // Test mode: an event from the test campaign is recorded and nothing else happens.
  // No lead is looked up, held or suppressed, nothing is classified, nobody is alerted.
  const testCampaignId = linkedinConfig(deps.env || {}).testCampaignId;
  if (testCampaignId && String(event.campaign.id) === testCampaignId) {
    await save({ orphan: true, orphan_reason: TEST_CAMPAIGN_REASON, lead_id: null, matched_by: null, classification: null }, { match: TEST_CAMPAIGN_REASON });
    return { orphan: TEST_CAMPAIGN_REASON };
  }

  const match = await matchLead(event, deps);
  if (!match.lead) {
    // Unknown lead: stored, and nothing in the CRM is touched. An opt-out from
    // an unknown lead that names an address still reaches the global
    // Suppression list, so a later import of that address is refused.
    let classification = row.classification || '';
    if (event.isReply && !classification && event.replyText) classification = await deps.classify({ text: event.replyText, lead: {} });
    const optOut = OPT_OUT_CLASSIFICATIONS[classification] || '';
    if (optOut && steps.suppression !== optOut) {
      for (const email of event.lead.emails) await deps.addSuppression(email, optOut, event.lead.company, SUPPRESSION_SOURCE);
      if (event.lead.emails.length) await save({}, { suppression: optOut });
    }
    await save({ orphan: true, orphan_reason: match.orphan, lead_id: null, matched_by: null,
      classification: classification || null }, { match: 'orphan' });
    return { orphan: match.orphan };
  }

  const { lead, matchedBy } = match;
  const names = namesFor(lead);
  await save({ lead_id: lead.id, matched_by: matchedBy, orphan: false, orphan_reason: null,
    lead_first_name: names.firstName || row.lead_first_name || '', lead_company: names.company || row.lead_company || '' },
  { match: matchedBy });
  if (matchedBy === 'email' && event.lead.profileKey) {
    // Remember the profile for later events that carry no address. Never replaces a pushed mapping.
    await deps.store.insertLeadMapIfAbsent({ profile_key: event.lead.profileKey, lead_id: lead.id, email: String(lead.email || '').trim().toLowerCase(),
      heyreach_campaign_id: event.campaign.id, heyreach_campaign_name: event.campaign.name, source: 'webhook_email_match' })
      .catch(error => deps.log(`profile mapping not saved for event ${key.slice(0, 12)}: ${safeError(error)}`));
  }

  // The lead's LinkedIn outreach row, when it has one. Always the last step:
  // nothing that protects the lead waits on it, and a failure here is retried.
  // HeyReach's member id is only in the live payload, so a retry goes without it.
  const track = async () => {
    if (!deps.trackOutreach || steps.outreach === 'done') return;
    await deps.trackOutreach({ leadId: lead.id, type: event.type, at: event.occurredAt,
      memberId: (live && live.lead && live.lead.heyreachId) || '' });
    await save({}, { outreach: 'done' });
  };

  if (!event.isReply) {
    if (steps.timeline !== 'done') {
      await appendOnce(timelineActivity({ key, event, lead, matchedBy }));
      await save({}, { timeline: 'done' });
    }
    await track();
    return { leadId: lead.id, matchedBy };
  }

  // a. Hold first. holdLead returns the lead as it is now, with the hold verified.
  let current = lead;
  if (steps.hold !== 'verified') {
    current = await deps.holdLead(lead.id);
    await save({}, { hold: 'verified' });
  }

  // b. The prospect's own words only (heyreach-events ownReplyText).
  let classification = row.classification || '';
  if (!classification) {
    classification = event.replyText ? await deps.classify({ text: event.replyText, lead: current }) : 'NEEDS_HUMAN';
    await save({ classification });
  }

  // c. Opt-out or rejection: sticky tag on the lead, then the global list.
  const optOut = OPT_OUT_CLASSIFICATIONS[classification] || '';
  if (optOut && steps.suppression !== optOut) {
    await deps.markOptOut(lead.id, optOut);
    await deps.addSuppression(current.email, optOut, current.company, SUPPRESSION_SOURCE);
    await save({}, { suppression: optOut });
  }

  // d. Timeline entry and the human task. Stable ids: each is appended once.
  if (steps.timeline !== 'done') {
    await appendOnce(timelineActivity({ key, event, lead: current, matchedBy, classification, held: true, optOut }));
    await save({}, { timeline: 'done' });
  }
  if (steps.task !== 'done') {
    await appendOnce(replyTaskActivity({ key, event, lead: current, matchedBy, classification }));
    await save({ task_status: 'open' }, { task: 'done' });
  }

  // e. One owner alert. Queued here; dispatchLinkedInAlerts sends it.
  if (steps.alert !== 'queued') {
    const config = fastReplyConfig(deps.env);
    await save({ alert_status: config.smsEnabled || deps.env.OWNER_PUSH_URL ? 'pending' : 'disabled',
      alert_send_after: nextAlertTime(now).toISOString() }, { alert: 'queued' });
  }
  await track();
  return { leadId: lead.id, matchedBy, classification, optOut, reply: true };
}

/**
 * Process one stored event under a compare-and-set claim. Resolves
 * { status: 'processed' | 'already_processed' | 'in_progress', ... }; throws
 * when a step failed (the row is marked failed and is retried later).
 */
async function processStoredEvent(row, deps, { force = false, live = null } = {}) {
  const key = row.event_key;
  if (row.status === 'processed') return { status: 'already_processed', key };
  const stale = row.status === 'processing'
    && deps.now().getTime() - Date.parse(row.updated_at || row.received_at || 0) > STALE_PROCESSING_MS;
  if (!['received', 'failed'].includes(row.status) && !stale) return { status: 'in_progress', key };
  if (!force && row.attempts >= MAX_AUTO_ATTEMPTS) return { status: 'attempts_exhausted', key };
  const claimed = await deps.store.transition(key, { status: row.status, attempts: row.attempts },
    { status: 'processing', attempts: (row.attempts || 0) + 1, last_error: null });
  if (!claimed) return { status: 'in_progress', key };
  try {
    const outcome = await runSteps(claimed, deps, live);
    const done = await deps.store.transition(key, { status: 'processing' }, { status: 'processed', processed_at: deps.now().toISOString() });
    if (!done) throw new Error('HeyReach event claim was lost');
    return { status: 'processed', key, ...outcome };
  } catch (error) {
    await deps.store.transition(key, { status: 'processing' }, { status: 'failed', last_error: safeError(error) }).catch(() => null);
    throw error;
  }
}

/** A delivery from HeyReach. Unsupported event types are acknowledged and not stored. */
async function receiveHeyReachEvent(payload, deps) {
  const now = deps.now();
  const event = normalizeWebhookEvent(payload, { receivedAt: now });
  if (!event.supported) return { status: 'ignored', reason: 'unsupported_event' };
  const key = eventKey(event);
  return deps.locks.run(key, async () => {
    const { row } = await deps.store.insertEvent(eventRow(key, event, now));
    return processStoredEvent(row, deps, { live: event });
  });
}

/** Events that never finished (a crash, an outage). Each is retried under its own claim. */
async function retryUnfinishedEvents(deps, { limit = 20 } = {}) {
  const staleBefore = new Date(deps.now().getTime() - STALE_PROCESSING_MS).toISOString();
  const rows = await deps.store.listUnfinished({ staleBefore, limit });
  const results = [];
  for (const row of rows) {
    try {
      results.push(await deps.locks.run(row.event_key, async () => processStoredEvent(await deps.store.getEvent(row.event_key) || row, deps)));
    } catch (error) {
      deps.log(`event ${row.event_key.slice(0, 12)} still failing: ${safeError(error)}`);
      results.push({ status: 'failed', key: row.event_key });
    }
  }
  return results;
}

/**
 * Send the owner alerts that are due: the same switches (SCALELAB_FAST_REPLY_ENABLED
 * + SCALELAB_REPLY_SMS_ENABLED, OWNER_PUSH_URL), the same wording and the same
 * 21:00 to 06:00 Pacific quiet hours as email reply alerts. Claimed by
 * compare-and-set, so one alert per reply. Never the prospect's words or address.
 */
async function dispatchLinkedInAlerts({ store, sendSms, notify, now = new Date(), env = process.env, log = () => {} }) {
  const config = fastReplyConfig(env);
  const results = [];
  let due;
  try { due = await store.listAlertsDue(now); } catch (error) { log(`alert queue unavailable: ${safeError(error)}`); return results; }
  for (const row of due) {
    const key = row.event_key;
    const quietUntil = nextAlertTime(now);
    if (quietUntil.getTime() > now.getTime()) {
      if (row.alert_status === 'pending') await store.transition(key, { alert_status: 'pending' },
        { alert_status: 'queued', alert_send_after: quietUntil.toISOString() }).catch(() => null);
      continue;
    }
    const claimed = await store.transition(key, { alert_status: row.alert_status, alert_attempts: row.alert_attempts },
      { alert_status: 'sending', alert_attempts: (row.alert_attempts || 0) + 1 }).catch(() => null);
    if (!claimed) continue;
    const text = smsText({ firstName: row.lead_first_name || String(row.lead_name || '').split(/\s+/)[0], company: row.lead_company,
      intent: alertIntent(row.classification), link: `${config.dashboardUrl}/#linkedin` });
    const emails = Array.isArray(row.lead_emails) ? row.lead_emails : [];
    if (smsLeaksPersonal(text, { email: emails[0] || '', body: row.reply_text || '' })) {
      await store.transition(key, { alert_status: 'sending' }, { alert_status: 'failed', alert_detail: { reason: 'sms_text_refused' } }).catch(() => null);
      continue;
    }
    let sms = { sent: false, reason: 'sms_disabled' };
    if (config.smsEnabled) {
      sms = await sendSms(text);
      if (!sms.sent) { log(`sms failed for event ${key.slice(0, 12)}: ${sms.reason}; retrying once`); sms = await sendSms(text); }
    }
    const push = env.OWNER_PUSH_URL ? await notify({ title: 'ScaleLab LinkedIn reply', message: text }).catch(() => ({ sent: false }))
      : { sent: false, reason: 'push_unconfigured' };
    const delivered = sms.sent || push.sent;
    await store.transition(key, { alert_status: 'sending' }, { alert_status: delivered ? 'sent' : 'failed',
      alert_detail: { sms: sms.sent ? 'sent' : sms.reason, smsId: sms.id || null, push: push.sent ? 'sent' : (push.reason || 'failed'), at: now.toISOString() } })
      .catch(() => null);
    if (!delivered) log(`owner alert failed for event ${key.slice(0, 12)}: sms ${sms.reason}, push ${push.reason || 'failed'}`);
    results.push({ key, alert_status: delivered ? 'sent' : 'failed' });
  }
  return results;
}

module.exports = {
  STALE_PROCESSING_MS, SUPPRESSION_SOURCE, OPT_OUT_TAG, OPT_OUT_STAGE, TEST_CAMPAIGN_REASON, holdPlan, heldUntilCleared, createLeadActions,
  eventRow, eventFromRow, matchLead,
  processStoredEvent, receiveHeyReachEvent, retryUnfinishedEvents, dispatchLinkedInAlerts, safeError,
};
