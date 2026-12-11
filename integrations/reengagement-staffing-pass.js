'use strict';

/**
 * One run of the Re-engagement Staffing journey (reengagement-staffing-send.js
 * has the rules). The agent calls it after the stage journeys, before the
 * ordinary cold pass, with every read already made and every I/O injected:
 * it plans each lead, then attempts the sends in order until today's share,
 * the cap or the window is used.
 *
 * Per attempt, in this order, and nothing is written before the checks pass:
 *   inbox (Email 1: a chosen inbox with room; Emails 2-3: Email 1's inbox),
 *   Email 1's thread proven in that inbox (Emails 2-3), the copy renders,
 *   the recipient-provider gate, the final gate (purpose reengagement_staffing),
 *   Gmail is the lead's provider;
 * then the enrolment (Email 1) and a durable delivery reservation are recorded,
 * the provider is called through the send lock, and the step is recorded.
 * A definite refusal before delivery records SEND_FAILED (retryable later);
 * an uncertain outcome leaves the reservation unresolved, which holds the step
 * for a person: never resend on uncertainty.
 *
 * deps: {
 *   senderAvailable(sender) -> { ok, reason }   observer healthy, window and run quota open
 *   senderSentToday(senderId) -> number
 *   globalRoom() -> boolean                     the global daily limit has room
 *   verifyThread({ sender, threadId, recipientEmail }) -> { ok, reason, rfcMessageId }
 *   appendFooter(body) -> body                  ScaleLab compliance footer
 *   deliveryGate({ lead, sender }) -> { allowed, code, reason }
 *   finalGate({ lead, sender, step }) -> { allowed, code, reason }
 *   assertGmailProvider(lead)                   throws when Gmail is not the lead's provider
 *   recordActivity(row)                         strict durable write; throws on failure
 *   messageIdFor(eventId, senderEmail) -> string
 *   ownership(lead, sender) -> object
 *   send({ lead, to, subject, body, sender, messageId, sendAction, threadId?, inReplyTo?, references? }) -> result
 *   isDefinitePreDeliveryFailure(error) -> boolean
 *   onDelivered(sender)                         consume window, quota and counters
 *   confirmReservation(actionId)
 *   now() -> Date
 *   log(line)
 * }
 */

const { REENGAGEMENT_STAFFING, isReengagementStaffingMarked } = require('./reengagement-staffing-campaign');
const { readReengagementStaffingProfile } = require('./reengagement-staffing-profile');
const { sendCalendarDay } = require('./send-calendar');
const {
  RS_SEQUENCE_ID, RS_ACTION_TYPE, EVENTS,
  activityBelongs, journeyLeadId, enrollmentEventId, stopEventId,
  planReengagementStep, orderReengagementCandidates, chooseStep1Inbox, renderReengagementStep,
  reengagementShare, reengagementSendsToday,
} = require('./reengagement-staffing-send');

const text = value => String(value == null ? '' : value).trim();
const bareId = lead => text(lead.id).replace(/^CE-/, '');

function activityRow(lead, eventType, { eventId, occurredAt, subject = '', content = '', metadata = {} }) {
  return {
    eventId, leadId: journeyLeadId(lead), sourceLeadId: bareId(lead), email: text(lead.email), company: text(lead.company),
    eventType, occurredAt, subject, content, metadata: JSON.stringify({ sequenceId: RS_SEQUENCE_ID, campaignId: REENGAGEMENT_STAFFING.id, ...metadata }),
  };
}

async function runReengagementStaffingPass({
  leads = [], activities = [], suppressedEmails = new Set(), dayKey, config, senders = [],
  scalelabDailyCap = 0, insuranceAllowance = 0, deps = {},
} = {}) {
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const now = () => (typeof deps.now === 'function' ? deps.now() : new Date());
  const summary = { armed: Boolean(config?.armed), dayKey, allowance: 0, sentToday: 0, sent: 0, stopped: 0,
    planned: {}, refused: {}, reason: '' };
  const tallyPlan = key => { summary.planned[key] = (summary.planned[key] || 0) + 1; };
  const tallyRefusal = code => { summary.refused[code] = (summary.refused[code] || 0) + 1; };

  if (!config?.armed) {
    summary.reason = `not armed: ${config?.reason || 'no configuration'}`;
    log(`[ReengagementStaffing] ${summary.reason}; nothing sent.`);
    return summary;
  }
  const calendar = sendCalendarDay(dayKey);
  if (calendar.blackout) {
    summary.reason = `blackout day (${calendar.blackout})`;
    log(`[ReengagementStaffing] day=${dayKey} ${summary.reason}; nothing sent.`);
    return summary;
  }
  const share = reengagementShare(config, scalelabDailyCap, insuranceAllowance);
  summary.allowance = share.allowance;
  summary.sentToday = reengagementSendsToday(activities, dayKey);
  log(`[ReengagementStaffing] day=${dayKey} scalelabCap=${share.cap} share=${share.share} allowance=${share.allowance}`
    + ` sentToday=${summary.sentToday} inboxes=${config.inboxes.join(',')}${share.reason ? ` | ${share.reason}` : ''}`);
  if (summary.sentToday >= share.allowance) {
    summary.reason = `daily share used (${summary.sentToday}/${share.allowance})`;
    return summary;
  }

  // Plan every lead of the campaign once, from this run's snapshot. The final
  // gate re-reads each row before any provider call.
  const seen = new Set();
  const candidates = [];
  for (const lead of leads) {
    if (!lead || !isReengagementStaffingMarked(lead) || seen.has(bareId(lead))) continue;
    seen.add(bareId(lead));
    const mine = activities.filter(row => activityBelongs(row, lead));
    const plan = planReengagementStep(lead, { activities: mine, suppressedEmails, config, dayKey });
    tallyPlan(plan.action === 'send' ? `send_email_${plan.step}` : plan.action);
    if (plan.action === 'stop') {
      const eventId = stopEventId(lead, plan.reason);
      if (!activities.some(row => row.eventId === eventId)) {
        try {
          const row = activityRow(lead, EVENTS.STOPPED, { eventId, occurredAt: now().toISOString(), metadata: { reason: plan.reason } });
          await deps.recordActivity(row);
          activities.push(row);
          summary.stopped += 1;
        } catch (error) { log(`[ReengagementStaffing] stop checkpoint failed for ${bareId(lead)}: ${error.message}`); }
      }
      continue;
    }
    if (plan.action === 'send') candidates.push({ lead, plan, mine });
  }

  const ordered = orderReengagementCandidates(candidates);
  for (const candidate of ordered) {
    if (summary.sentToday >= share.allowance) break;
    if (typeof deps.globalRoom === 'function' && !deps.globalRoom()) { summary.reason = 'global daily limit reached'; break; }
    const outcome = await attempt(candidate);
    if (outcome.sent) { summary.sent += 1; summary.sentToday += 1; }
    else tallyRefusal(outcome.code);
  }
  log(`[ReengagementStaffing] ${summary.sent} sent; planned ${JSON.stringify(summary.planned)}; refused ${JSON.stringify(summary.refused)}`);
  return summary;

  async function attempt({ lead, plan, mine }) {
    const id = bareId(lead);
    const refuse = (code, reason) => { log(`[ReengagementStaffing] ${id} Email ${plan.step} held: ${code}: ${reason}`); return { sent: false, code }; };
    // The inbox: Email 1 chooses among the chosen inboxes; Emails 2-3 use Email 1's.
    let sender;
    if (plan.step === 1) {
      const choice = chooseStep1Inbox({ config, senders, available: deps.senderAvailable, sentToday: deps.senderSentToday });
      sender = choice.sender;
      if (!sender) return refuse('no_inbox_available', choice.refused.map(item => `${item.id}: ${item.reason}`).join('; ') || 'no chosen inbox');
    } else {
      sender = senders.find(item => item.id === plan.senderInboxId) || null;
      if (!sender || sender.sendEligible !== true) return refuse('inbox_unavailable', `Email 1's inbox ${plan.senderInboxId} is not delivery eligible`);
      if (!config.inboxes.includes(sender.id)) return refuse('inbox_not_chosen', `Email 1's inbox ${sender.id} is no longer a chosen inbox`);
      const available = deps.senderAvailable(sender);
      if (!available.ok) return refuse('inbox_unavailable', available.reason || 'unavailable');
    }

    let thread = null;
    if (plan.step > 1) {
      const verified = await deps.verifyThread({ sender, threadId: plan.thread.threadId, recipientEmail: lead.email });
      if (!verified?.ok) return refuse('thread_not_proven', verified?.reason || 'Email 1\'s thread is not proven in its inbox');
      thread = { threadId: plan.thread.threadId, rfcMessageId: text(verified.rfcMessageId) };
    }

    let email;
    try {
      email = renderReengagementStep(lead, plan.step, { appendFooter: deps.appendFooter, threadSubject: plan.thread?.subject });
    } catch (error) { return refuse('render_failed', error.message); }

    const delivery = await deps.deliveryGate({ lead, sender });
    if (!delivery?.allowed) return refuse(delivery?.code || 'delivery_gate', delivery?.reason || 'recipient provider gate refused');
    const gate = await deps.finalGate({ lead, sender, step: plan.step });
    if (!gate?.allowed) return refuse(gate?.code || 'final_gate', gate?.reason || 'final gate refused');
    try { deps.assertGmailProvider(lead); } catch (error) { return refuse('provider_not_gmail', error.message); }

    const at = now().toISOString();
    if (plan.step === 1) {
      const enrollId = enrollmentEventId(lead);
      if (!mine.some(row => row.eventId === enrollId) && !activities.some(row => row.eventId === enrollId)) {
        const row = activityRow(lead, EVENTS.ENROLLED, { eventId: enrollId, occurredAt: at,
          metadata: { enrollmentMode: 'automatic', authorization: 'owner_send_ready_approval', senderInboxId: sender.id, gmailThreadId: '' } });
        try { await deps.recordActivity(row); activities.push(row); mine.push(row); }
        catch (error) { return refuse('enrollment_not_recorded', error.message); }
      }
    }
    const messageId = deps.messageIdFor(plan.eventId, sender.email);
    const attempts = plan.state.reservationsFor(plan.eventId).length;
    const reservationEventId = `${plan.eventId}:attempt:${attempts + 1}`;
    const reservation = activityRow(lead, EVENTS.SEND_RESERVED, { eventId: reservationEventId, occurredAt: at, subject: email.subject,
      metadata: { step: plan.step, stepEventId: plan.eventId, senderInboxId: sender.id, gmailThreadId: thread?.threadId || '', rfcMessageId: messageId } });
    try { await deps.recordActivity(reservation); activities.push(reservation); mine.push(reservation); }
    catch (error) { return refuse('reservation_not_recorded', error.message); }

    const sendAction = { actionId: plan.eventId, leadId: id, actionType: RS_ACTION_TYPE, provider: 'gmail', ownership: deps.ownership(lead, sender) };
    let result;
    try {
      result = await deps.send({
        lead, to: text(lead.email), subject: email.subject, body: email.body, sender, messageId, sendAction,
        ...(thread ? { threadId: thread.threadId, inReplyTo: thread.rfcMessageId || undefined, references: thread.rfcMessageId || undefined } : {}),
      });
    } catch (error) {
      if (error && error.code === 'durable_checkpoint_failed') {
        result = error.providerResult;
      } else if (deps.isDefinitePreDeliveryFailure(error)) {
        const failure = activityRow(lead, EVENTS.SEND_FAILED, { eventId: `${reservationEventId}:failed`, occurredAt: now().toISOString(),
          subject: email.subject, metadata: { step: plan.step, stepEventId: plan.eventId, reservationEventId, senderInboxId: sender.id,
            error: text(error?.message).slice(0, 300) } });
        try { await deps.recordActivity(failure); activities.push(failure); mine.push(failure); }
        catch (checkpointError) { log(`[ReengagementStaffing] ${id} failure checkpoint failed; the reservation stays unresolved: ${checkpointError.message}`); }
        return refuse('refused_before_delivery', text(error?.message) || 'provider refused before delivery');
      } else {
        return refuse('delivery_uncertain', `${text(error?.message) || 'unknown error'}; the reservation stays unresolved until a person confirms it`);
      }
    }

    deps.onDelivered(sender);
    const data = result?.data || result || {};
    const read = readReengagementStaffingProfile(lead);
    const sent = activityRow(lead, EVENTS.STEP_SENT, { eventId: plan.eventId, occurredAt: now().toISOString(), subject: email.subject, content: email.body,
      metadata: {
        step: plan.step, maxSteps: 3, sequenceVersion: 'v1', provider: 'gmail', senderInboxId: sender.id,
        providerMessageId: text(data.id || data.providerMessageId), gmailMessageId: text(data.id || data.providerMessageId),
        gmailThreadId: text(data.threadId || thread?.threadId), rfcMessageId: text(data.rfcMessageId || messageId),
        repliedInThread: Boolean(thread), campaignVersion: REENGAGEMENT_STAFFING.id, campaignFamily: REENGAGEMENT_STAFFING.family,
        templateId: REENGAGEMENT_STAFFING.emailTemplateId, copyVersion: read.ok ? read.copyVersion : '', offerVersion: REENGAGEMENT_STAFFING.offerVersion,
        sequenceStep: plan.step,
      } });
    try {
      await deps.recordActivity(sent);
      activities.push(sent); mine.push(sent);
      await Promise.resolve(deps.confirmReservation(sendAction.actionId)).catch(error => log(`[ReengagementStaffing] ${id} reservation confirm failed: ${error.message}`));
      log(`  [ReengagementStaffing] Email ${plan.step} -> ${id} from ${sender.id}`);
    } catch (error) {
      log(`[ReengagementStaffing] ${id} Email ${plan.step} delivered but not recorded (${error.message}); its reservation holds the step, nothing will resend`);
    }
    return { sent: true };
  }
}

module.exports = { runReengagementStaffingPass };
