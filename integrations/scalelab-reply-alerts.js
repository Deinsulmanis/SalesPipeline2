'use strict';
// Fast reply mode: queue routed ScaleLab replies for the reply screen, attach
// a draft, and alert the owner (Telnyx SMS + optional ntfy push). At most one
// SMS per reply; quiet hours 21:00–06:00 Pacific queue the alert for 06:00.
// Every failure is logged and retried once; nothing here can block or change
// reply processing, and nothing here sends email.
const { ALERT_INTENTS, NEEDS_YOU_INTENT, needsYouAlert, fastReplyConfig, nextAlertTime, replyLink, smsText, smsLeaksPersonal,
  isRecent } = require('./scalelab-fast-reply');
const { isInsuranceMarked } = require('./insurance-campaign');

// Insurance Campaign 1 sample request (INSURANCE_SAMPLE_LIST_ENABLED): the
// reply alert waits for the sample flow, which replaces its text with
// "Sample list ready for ..." or "... couldn't build the list, ...". If the
// flow never reports, the ordinary alert goes out after this hold.
const SAMPLE_ALERT_HOLD_MS = 10 * 60 * 1000;
const holdsForInsuranceSample = (intent, lead, env) => intent === 'sample_list_request' && Boolean(lead)
  && isInsuranceMarked(lead) && env.INSURANCE_SAMPLE_LIST_ENABLED === 'true';

function namesFor(lead = {}) {
  let notes = {};
  try { notes = String(lead.campaign_notes || '').trim().startsWith('{') ? JSON.parse(lead.campaign_notes) : {}; } catch (_) { notes = {}; }
  return {
    firstName: notes.var_first_name || notes.first_name || String(lead.contactName || lead.contact_name || '').trim().split(/\s+/)[0] || '',
    company: notes.var_company || lead.company || '',
  };
}

/**
 * Called after the ScaleLab routing step. records: routing rows (action_id,
 * lead_id, message_id, mailbox_id, received_at, step, verdict); threads: by
 * action id, { threadId, text } of the inbound (text only feeds the drafter).
 */
async function queueRoutedReplies({ records, leads, threads, store, drafter = null, meetingTimes = null, now = new Date(),
  env = process.env, log = () => {} }) {
  const config = fastReplyConfig(env);
  if (!config.enabled) return [];
  const byLead = new Map(leads.map(lead => [lead.id, lead]));
  const queued = [];
  for (const record of records) {
    if (record.mode !== 'apply' || !isRecent(record.received_at, now)) continue;
    const thread = threads.get(record.action_id);
    // A routed buyer reply alerts with its intent and a draft; a reply that
    // ended in human review alerts as "needs you", without a draft.
    const routed = record.step === 'complete' && ALERT_INTENTS.includes(record.verdict?.intent);
    const intent = routed ? record.verdict.intent : needsYouAlert(record, thread?.text, env) ? NEEDS_YOU_INTENT : null;
    if (!intent) continue;
    if (!thread?.threadId) continue;
    // Already answered (a human reply went out after this inbound): nothing to alert.
    if (thread.answered) continue;
    try {
      const { firstName, company } = namesFor(byLead.get(record.lead_id));
      const sampleHold = holdsForInsuranceSample(intent, byLead.get(record.lead_id), env);
      const sendAfter = sampleHold ? new Date(Math.max(nextAlertTime(now).getTime(), now.getTime() + SAMPLE_ALERT_HOLD_MS))
        : nextAlertTime(now);
      let row = await store.enqueue({ action_id: record.action_id, lead_id: record.lead_id, message_id: record.message_id,
        thread_id: thread.threadId, mailbox_id: record.mailbox_id, intent, received_at: record.received_at,
        first_name: firstName, company, state: thread.state || null,
        alert_status: config.smsEnabled || env.OWNER_PUSH_URL ? 'pending' : 'disabled',
        alert_send_after: sendAfter.toISOString(), ...(sampleHold ? { alert_detail: { awaiting: 'insurance_sample' } } : {}) });
      // The insurance sample's Gmail draft (with the PDF) is the reply: no placeholder draft.
      if (row && !row.draft_text && drafter && intent !== NEEDS_YOU_INTENT && !sampleHold) {
        try {
          // An Insurance Campaign 1 reply gets a placeholder draft, never staffing wording.
          const offer = isInsuranceMarked(byLead.get(record.lead_id)) ? 'insurance' : undefined;
          // Two specific times from the booking calendar (read-only); the link alone on any failure.
          const times = meetingTimes ? await meetingTimes({ now, lead: byLead.get(record.lead_id) || {} }).catch(() => null) : null;
          const draft = await drafter({ intent, inboundText: thread.text || '', firstName, company, times,
            ...(offer ? { offer } : {}) });
          if (draft?.text) {
            row = (await store.transition(record.action_id, { status: 'pending', draft_text: null },
              { draft_text: draft.text, draft_source: draft.source || 'drafter_v0', draft_updated_at: now.toISOString() })) || row;
          }
        } catch (error) { log(`draft failed for ${record.action_id}: ${error.message}`); }
      }
      queued.push(row);
    } catch (error) {
      log(`reply queue unavailable for ${record.action_id}: ${error.message}`);
    }
  }
  return queued;
}

/**
 * Send the owner alerts that are due. Claim (pending|queued -> sending) by
 * compare-and-set so one SMS per reply even with two workers; on failure
 * retry once, then mark failed. The push goes out with the SMS attempt.
 */
async function dispatchDueAlerts({ store, sendSms, notify, now = new Date(), env = process.env, log = () => {} }) {
  const config = fastReplyConfig(env);
  if (!config.enabled) return [];
  const results = [];
  let due;
  try { due = await store.listAlertsDue(now); } catch (error) { log(`alert queue unavailable: ${error.message}`); return results; }
  for (const row of due) {
    const sendAfter = Date.parse(row.alert_send_after || '');
    if (Number.isFinite(sendAfter) && sendAfter > now.getTime()) continue;
    if (nextAlertTime(now).getTime() > now.getTime()) {   // quiet hours: hold until 06:00
      if (row.alert_status === 'pending') await store.transition(row.action_id, { alert_status: 'pending' },
        { alert_status: 'queued', alert_send_after: nextAlertTime(now).toISOString() }).catch(() => null);
      continue;
    }
    const claimed = await store.transition(row.action_id, { alert_status: row.alert_status, alert_attempts: row.alert_attempts },
      { alert_status: 'sending', alert_attempts: (row.alert_attempts || 0) + 1 }).catch(() => null);
    if (!claimed) continue;
    // An insurance sample alert carries its own text ("Sample list ready for ...").
    const sample = row.alert_detail?.sample?.text ? { text: String(row.alert_detail.sample.text), status: row.alert_detail.sample.status } : null;
    const text = sample ? sample.text
      : smsText({ firstName: row.first_name, company: row.company, intent: row.intent, link: replyLink(config.dashboardUrl, row.action_id) });
    if (smsLeaksPersonal(text, {})) {
      await store.transition(row.action_id, { alert_status: 'sending' }, { alert_status: 'failed', alert_detail: { reason: 'sms_text_refused' } }).catch(() => null);
      continue;
    }
    let sms = { sent: false, reason: 'sms_disabled' };
    if (config.smsEnabled) {
      sms = await sendSms(text);
      if (!sms.sent) { log(`sms failed for ${row.action_id}: ${sms.reason}; retrying once`); sms = await sendSms(text); }
    }
    const push = env.OWNER_PUSH_URL ? await notify({ title: sample ? 'Sample list' : 'ScaleLab reply', message: text }).catch(() => ({ sent: false })) : { sent: false, reason: 'push_unconfigured' };
    const delivered = sms.sent || push.sent;
    const final = await store.transition(row.action_id, { alert_status: 'sending' }, {
      alert_status: delivered ? 'sent' : 'failed',
      alert_detail: { sms: sms.sent ? 'sent' : sms.reason, smsId: sms.id || null, push: push.sent ? 'sent' : (push.reason || 'failed'), at: now.toISOString(),
        ...(sample ? { sample } : {}) },
    }).catch(() => null);
    if (!delivered) log(`owner alert failed for ${row.action_id}: sms ${sms.reason}, push ${push.reason || 'failed'}`);
    results.push(final || { action_id: row.action_id, alert_status: delivered ? 'sent' : 'failed' });
  }
  return results;
}

/**
 * The insurance sample flow's owner alert, through the same queue, quiet hours
 * and single-SMS claim as every reply alert. The routed reply's row (held by
 * queueRoutedReplies) gets the sample text and becomes due now (06:00 Pacific
 * in quiet hours); without a row one is added. Returns { status }:
 * 'queued' (dispatch sends it), 'already_alerted' (the ordinary alert went out
 * before the sample finished; the caller may send the sample text itself),
 * or 'disabled'.
 */
async function setSampleAlert({ store, action, lead, text, status, now = new Date(), env = process.env }) {
  const config = fastReplyConfig(env);
  if (!config.enabled) return { status: 'disabled' };
  const sample = { text: String(text), status, at: now.toISOString() };
  const row = await store.get(action.id);
  if (row) {
    if (['sending', 'sent', 'failed'].includes(row.alert_status)) return { status: 'already_alerted', row };
    if (row.alert_status === 'disabled') return { status: 'disabled', row };
    const updated = await store.transition(action.id, { alert_status: row.alert_status, alert_attempts: row.alert_attempts },
      { alert_detail: { ...(row.alert_detail || {}), awaiting: null, sample }, alert_send_after: nextAlertTime(now).toISOString() });
    return updated ? { status: 'queued', row: updated } : { status: 'already_alerted', row };
  }
  const { firstName, company } = namesFor(lead);
  const saved = await store.enqueue({ action_id: action.id, lead_id: action.leadId, message_id: action.messageId,
    thread_id: action.threadId, mailbox_id: action.mailboxId, intent: 'sample_list_request',
    received_at: action.receivedAt || now.toISOString(), first_name: firstName, company,
    alert_status: config.smsEnabled || env.OWNER_PUSH_URL ? 'pending' : 'disabled',
    alert_send_after: nextAlertTime(now).toISOString(), alert_detail: { sample } });
  return { status: saved?.alert_status === 'disabled' ? 'disabled' : 'queued', row: saved };
}

module.exports = { SAMPLE_ALERT_HOLD_MS, namesFor, queueRoutedReplies, dispatchDueAlerts, setSampleAlert };
