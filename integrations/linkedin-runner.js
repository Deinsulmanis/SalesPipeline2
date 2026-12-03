'use strict';
/**
 * linkedin-runner.js: the LinkedIn outreach operations, over injected I/O.
 * ScaleLab only. Nothing here sends email, a LinkedIn message or an InMail.
 *
 *   loadList        queue a reviewed list (never pushes)
 *   runDailyPush    push today's quota to HeyReach: caps first, then leads
 *   runAutoPush     the unattended weekday push: one retry, owner text on any problem
 *   runSweep        email-side stops (take the lead out of its HeyReach
 *                   campaign), requests not accepted after 14 days, and the
 *                   InMail recommendations
 *   trackEvent      what a HeyReach webhook event changes on a lead's row
 *   markInmailSent  record an InMail the owner sent by hand
 *   markStoppedByHand  record that the owner stopped a lead in HeyReach
 *   testAdd / testStop / testEvents
 *                   test mode: one named profile in the test campaign, outside
 *                   the caps and the lead tables
 *   buildSummary    the daily summary
 *
 * deps: { store, leadMapStore, getClient, readCorpus, readLeadStates,
 *         readSuppressedStrict, sendSms, notify, env, now, log }
 *
 * Order of safety in a push: the plan is made from canonical state read at that
 * moment; quota is spent in the ledger BEFORE anything goes to HeyReach; each
 * lead is claimed (queued -> pushed) by compare-and-set before it is sent, so
 * no lead is pushed twice and no run can exceed a cap. Only a definite refusal
 * from HeyReach puts leads back in the queue and returns their quota.
 */

const { heyreachConfig, HeyReachError, MAX_LEADS_PER_REQUEST } = require('./heyreach-client');
const { linkedinConfig, pushQuota, inmailCredits, dayKeyOf } = require('./linkedin-config');
const { loadNoteConfig, noteProblem } = require('./linkedin-notes');
const { profileKey, profileUrlFromKey } = require('./heyreach-events');
const { vancouverDayStart } = require('./sequence-timing');
const { planLoad } = require('./linkedin-list');
const { ACTIVE_STATUSES, MAX_STOP_ATTEMPTS, emailStop, planDailyPush, heyreachLead, eventPatch, agingPlan, inmailPlan, summarize,
  stopOwed, needsManualStop, manualStopText, campaignAcceptsLeads } = require('./linkedin-outreach');
const { fastReplyConfig, nextAlertTime, smsLeaksPersonal } = require('./scalelab-fast-reply');

// Owner alerts for manual stops in one pass: a long HeyReach outage must not become a burst of texts.
const MAX_MANUAL_STOP_ALERTS_PER_PASS = 10;
const short = error => String((error && (error.code || error.message)) || 'failed').replace(/[\r\n\x00-\x1f]+/g, ' ').replace(/\S+@\S+/g, '[email]').slice(0, 200);
const refusal = (message, code, status = 409) => Object.assign(new Error(message), { code, status });

/** Queue a list. Dry run unless apply is true. The result names lines and reasons, never people. */
async function loadList({ rows, deps, apply = false, defaultArm = '', batch = '' }) {
  const [corpus, existing] = await Promise.all([deps.readCorpus(), deps.store.listIdentities()]);
  const plan = planLoad({ rows, leads: corpus.leads, suppressedEmails: corpus.suppressedEmails, existing, defaultArm, batch, now: deps.now().getTime() });
  if (!apply) return { dryRun: true, queued: 0, summary: plan.summary, skipped: plan.skipped };
  let queued = 0;
  for (let offset = 0; offset < plan.load.length; offset += 200) {
    queued += (await deps.store.insertQueued(plan.load.slice(offset, offset + 200))).length;
  }
  deps.log(`list loaded: ${queued} queued, ${plan.skipped.length} skipped`);
  return { dryRun: false, queued, summary: plan.summary, skipped: plan.skipped };
}

/** The HeyReach campaign of each arm, verified when the integration is on. */
async function resolveCampaigns({ config, deps, enabled }) {
  const notes = [];
  const campaigns = { side_by_side: null, re_engage: null };
  const wanted = Object.entries(config.campaignIds).filter(([, id]) => id);
  if (!wanted.length) notes.push('no HeyReach campaign id is configured for either arm');
  if (!enabled) {
    // Off: nothing is asked of HeyReach, so a campaign cannot be verified. The dry run still shows the plan.
    for (const [arm, id] of wanted) campaigns[arm] = { id, name: '(not verified: integration is off)', status: 'unverified' };
    return { campaigns, notes, verified: false };
  }
  if (!wanted.length) return { campaigns, notes, verified: true };
  const all = await deps.getClient().listCampaigns();
  for (const [arm, id] of wanted) {
    const found = all.find(item => String(item.id) === String(id));
    if (found) campaigns[arm] = { id: found.id, name: found.name, status: found.status };
    else notes.push(`HeyReach has no campaign ${id} (${arm})`);
    if (found && !campaignAcceptsLeads(campaigns[arm])) notes.push(`campaign ${id} (${arm}) is ${found.status || 'not running'}: nothing is pushed to it until it is running`);
  }
  return { campaigns, notes, verified: true };
}

/** Everything the daily plan is made from, read once. */
async function readPushState(deps) {
  const env = deps.env;
  const config = linkedinConfig(env);
  const now = deps.now();
  const todayKey = dayKeyOf(now.getTime());
  const enabled = heyreachConfig(env).enabled;
  const dayStart = new Date(vancouverDayStart(todayKey)).toISOString();
  const [ledger, rows, pushedRows, corpus, resolved] = await Promise.all([
    deps.store.listLedger(), deps.store.listRows({ statuses: ['queued'] }), deps.store.listPushedSince(dayStart), deps.readCorpus(),
    resolveCampaigns({ config, deps, enabled }),
  ]);
  const quota = pushQuota({ config, todayKey, ledger, env });
  // What each arm already used of its share today.
  const pushedToday = { side_by_side: 0, re_engage: 0 };
  for (const row of pushedRows) {
    if (row.pushed_at && dayKeyOf(Date.parse(row.pushed_at)) === todayKey && pushedToday[row.arm] !== undefined) pushedToday[row.arm] += 1;
  }
  const leadsById = new Map(corpus.leads.map(lead => [String(lead.id), lead]));
  const plan = planDailyPush({ rows, leadsById, activitiesByLead: corpus.activitiesByLead, suppressedEmails: corpus.suppressedEmails,
    quota, config, campaigns: resolved.campaigns, noteConfig: loadNoteConfig(), pushedToday, now: now.getTime(), env });
  return { config, now, todayKey, enabled, quota, plan, resolved };
}

let pushRunning = false;

/**
 * Push today's quota. Dry run unless apply is true; a manual real run must
 * carry the digest of the dry run it follows (`confirm`), the weekday job
 * passes `unattended`. Returns counts and lead ids, never names.
 */
async function runDailyPush({ deps, apply = false, confirm = '', unattended = false }) {
  const state = await readPushState(deps);
  const { config, plan, quota, resolved, todayKey } = state;
  const report = { date: todayKey, quota, campaigns: resolved.campaigns, notes: resolved.notes, summary: plan.summary, digest: plan.digest,
    push: plan.push.map(item => ({ leadId: item.leadId, arm: item.arm, originalArm: item.originalArm, score: item.score, campaignId: item.campaignId,
      noteVariant: item.noteVariant, emailStep: item.emailStep, emailDay: item.emailDay })),
    move: plan.move, waiting: plan.waiting, suppress: plan.suppress };
  if (!apply) return { dryRun: true, pushed: 0, ...report };
  if (!state.enabled) throw refusal('HeyReach integration is disabled (HEYREACH_ENABLED is not "true"). Nothing was pushed.', 'INTEGRATION_DISABLED', 503);
  if (config.errors.length) throw refusal(`LinkedIn configuration error: ${config.errors.join('; ')}. Nothing was pushed.`, 'configuration');
  if (!unattended && String(confirm) !== plan.digest) {
    throw Object.assign(refusal('The plan is not the one the dry run showed. Run the dry run again and confirm its digest.', 'plan_changed'), { digest: plan.digest });
  }
  if (pushRunning) throw refusal('a LinkedIn push is already running', 'push_running');
  pushRunning = true;
  const stamp = state.now.toISOString();
  const totals = { suppressed: 0, moved: 0, reserved: 0, claimed: 0, pushed: 0, added: 0, updated: 0, failed: 0, returnedToQueue: 0, uncertain: 0, shortfall: 0, requests: 0 };
  const errors = [];
  try {
    // Queued leads that may never be pushed leave the queue. Nothing is sent for them.
    for (const item of plan.suppress) {
      const done = await deps.store.transition(item.leadId, { status: 'queued' },
        { status: 'suppressed', suppressed_reason: item.reason, suppressed_at: stamp }).catch(() => null);
      if (done) totals.suppressed += 1;
    }
    // A side_by_side lead whose email sequence ended without a push joins the re_engage pool.
    // Its row keeps the arm it was loaded with (original_arm).
    for (const item of plan.move) {
      const done = await deps.store.transition(item.leadId, { status: 'queued', arm: item.from }, { arm: item.to, arm_moved_at: stamp }).catch(() => null);
      if (done) totals.moved += 1;
    }
    if (!plan.push.length) return { dryRun: false, pushed: 0, totals, errors, ...report };

    // Caps first: the quota is spent in the ledger before anything is sent.
    const reserved = await deps.store.reservePushes({ todayKey, wanted: plan.push.length, config, env: deps.env });
    totals.reserved = reserved.granted;
    const chosen = plan.push.slice(0, reserved.granted);
    let unused = 0;
    const noteField = loadNoteConfig().customField;
    const byCampaign = new Map();
    for (const item of chosen) {
      if (!byCampaign.has(item.campaignId)) byCampaign.set(item.campaignId, []);
      byCampaign.get(item.campaignId).push(item);
    }
    for (const [campaignId, items] of byCampaign) {
      for (let offset = 0; offset < items.length; offset += MAX_LEADS_PER_REQUEST) {
        const claimed = [];
        for (const item of items.slice(offset, offset + MAX_LEADS_PER_REQUEST)) {
          // Claimed before it is sent: a lead another run already took is not sent again.
          // The claim names the pool the lead is pushed from, so a row can never be pushed under one arm and counted under the other.
          const row = await deps.store.transition(item.leadId, { status: 'queued', arm: item.arm }, { status: 'pushed', pushed_at: stamp,
            heyreach_campaign_id: campaignId, note_variant: item.noteVariant, note_text: item.noteText });
          if (row) claimed.push(item); else unused += 1;
        }
        totals.claimed += claimed.length;
        if (!claimed.length) continue;
        // Leads HeyReach certainly did not take go back to the queue, and their quota is returned.
        const returnToQueue = async () => {
          for (const item of claimed) {
            const back = await deps.store.transition(item.leadId, { status: 'pushed', pushed_at: stamp },
              { status: 'queued', pushed_at: null, heyreach_campaign_id: '', note_variant: '', note_text: '' }).catch(() => null);
            if (back) { totals.returnedToQueue += 1; unused += 1; }
          }
        };
        try {
          const result = await deps.getClient().addLeadsToCampaign(campaignId, claimed.map(item => heyreachLead(item, noteField)),
            { linkedInAccountId: config.linkedInAccountId || null });
          totals.requests += result.requests;
          const accounted = result.added + result.updated;
          if (accounted === 0 && result.failed === 0) {
            // "OK" with nothing added: what a campaign that is not running answers. Nothing reached it.
            errors.push(`campaign ${campaignId}: HeyReach accepted the request but added none of ${claimed.length} lead(s)`);
            await returnToQueue();
            continue;
          }
          totals.pushed += claimed.length;
          totals.added += result.added; totals.updated += result.updated; totals.failed += result.failed;
          if (accounted < claimed.length) {
            // HeyReach does not say which ones; they stay pushed (never resent blind) and the owner is told.
            totals.shortfall += claimed.length - accounted;
            errors.push(`campaign ${campaignId}: HeyReach added ${result.added}, updated ${result.updated}, failed ${result.failed} of ${claimed.length}`);
          }
          await deps.leadMapStore.upsertLeadMap(claimed.map(item => ({ profile_key: item.profileKey, lead_id: item.leadId, email: item.email,
            heyreach_campaign_id: campaignId, heyreach_campaign_name: item.campaignName, source: 'push', batch_id: `daily-${todayKey}` })))
            .catch(error => errors.push(`profile mapping not stored for ${claimed.length} lead(s): ${short(error)}; their events match by email`));
        } catch (error) {
          const definite = error instanceof HeyReachError && !error.retryable;
          errors.push(`campaign ${campaignId}: ${short(error)}`);
          if (!definite) { totals.uncertain += claimed.length; continue; }   // may have arrived: stays pushed, quota stays spent
          await returnToQueue();
        }
      }
    }
    if (unused) await deps.store.releasePushes(todayKey, unused).catch(error => errors.push(`quota not returned: ${short(error)}`));
    deps.log(`daily push ${todayKey}: reserved=${totals.reserved} pushed=${totals.pushed} added=${totals.added} updated=${totals.updated} failed=${totals.failed} shortfall=${totals.shortfall} returned=${totals.returnedToQueue} uncertain=${totals.uncertain} suppressed=${totals.suppressed} moved=${totals.moved}`);
    return { dryRun: false, pushed: totals.pushed, totals, errors, ...report };
  } finally {
    pushRunning = false;
  }
}

/** Apply an event's patch under compare-and-set, then raise the ledger counters it names. */
async function applyPatch(store, leadId, row, result) {
  const expect = { status: row.status };
  for (const column of ['request_sent_at', 'accepted_at', 'message_sent_at', 'inmail_sent_at', 'inmail_refunded_at', 'replied_at']) {
    if (Object.prototype.hasOwnProperty.call(result.patch, column)) expect[column] = null;
  }
  const saved = await store.transition(leadId, expect, result.patch);
  if (!saved) return null;
  if (result.effects.sent) await store.bump(result.effects.sent, 'requests_sent', 1);
  if (result.effects.inmailUsed) await store.bump(result.effects.inmailUsed, 'inmail_credits_used', 1);
  if (result.effects.inmailRefunded) await store.bump(result.effects.inmailRefunded, 'inmail_credits_refunded', 1);
  return saved;
}

/**
 * What a HeyReach event changes on a lead's row: 'no_row' (the lead is not in
 * LinkedIn outreach), 'unchanged', or the new status. Safe to repeat: a
 * timestamp is set once, and a counter is raised only by the write that set it.
 */
async function trackEvent({ store, leadId, type, at, memberId = '' }) {
  for (let tries = 0; tries < 4; tries += 1) {
    const row = await store.getRow(leadId);
    if (!row) return 'no_row';
    const result = eventPatch(row, { type, at, memberId });
    if (!result) return 'unchanged';
    const saved = await applyPatch(store, leadId, row, result);
    if (saved) return saved.status;
  }
  throw new Error('the LinkedIn outreach row kept changing');
}

/** An InMail the owner sent by hand: status inmail_sent, one credit used. */
async function markInmailSent({ store, leadId, now }) {
  const row = await store.getRow(leadId);
  if (!row) throw refusal('this lead is not in LinkedIn outreach', 'not_found', 404);
  if (row.inmail_sent_at) return { ok: true, already: true, status: row.status };
  if (['suppressed', 'replied', 'inmail_replied'].includes(row.status)) throw refusal(`the lead is ${row.status}; no InMail is recorded for it`, 'not_eligible');
  const status = await trackEvent({ store, leadId, type: 'inmail_sent', at: now.toISOString() });
  return { ok: true, already: false, status };
}

/**
 * Stop one lead in one campaign. HeyReach requires the lead's member id, so it
 * is read from HeyReach's own record of the profile; the id a webhook supplied
 * is the fallback when that lookup cannot be made. Throws when there is no id:
 * a passing failure keeps its retryable mark, so the stop is tried again.
 */
async function stopInHeyReach(client, { campaignId, leadUrl, memberId = '' }) {
  let id = '';
  let lookupError = null;
  try { id = (await client.getLead(leadUrl)).memberId; } catch (error) { lookupError = error; }
  id = id || String(memberId || '').trim();
  if (!id) throw lookupError || new HeyReachError('HeyReach has no member id for this profile', { code: 'MEMBER_ID_UNKNOWN' });
  await client.stopLeadInCampaign({ campaignId, leadUrl, leadMemberId: id });
  return { memberId: id };
}

/**
 * Tell the owner which leads to stop in HeyReach by hand. The same switches and
 * 21:00 to 06:00 Pacific quiet hours as reply alerts. A lead is claimed before
 * its alert is sent, so it is alerted once; a claim whose alert was not
 * delivered is released and tried again on the next pass.
 */
async function alertManualStops({ deps, rows, now }) {
  if (nextAlertTime(now).getTime() > now.getTime()) return { alerted: 0, waiting: 'quiet_hours' };
  const config = fastReplyConfig(deps.env);
  const leads = await deps.readLeadStates(rows.map(row => row.lead_id)).catch(() => new Map());
  let alerted = 0;
  let waiting = '';
  for (const row of rows.slice(0, MAX_MANUAL_STOP_ALERTS_PER_PASS)) {
    const lead = leads.get(String(row.lead_id)) || {};
    const text = manualStopText({ name: lead.contactName, company: lead.company, reason: row.suppressed_reason, link: `${config.dashboardUrl}/#linkedin` });
    if (smsLeaksPersonal(text, { email: lead.email || '' })) { waiting = 'alert_text_refused'; continue; }
    const claimed = await deps.store.transition(row.lead_id, { status: 'suppressed', manual_stop_alert_at: null }, { manual_stop_alert_at: now.toISOString() }).catch(() => null);
    if (!claimed) continue;
    let delivered = false;
    let why = 'sms_disabled';
    try {
      const sms = config.smsEnabled && deps.sendSms ? await deps.sendSms(text) : { sent: false, reason: 'sms_disabled' };
      const push = deps.env.OWNER_PUSH_URL && deps.notify ? await deps.notify({ title: 'ScaleLab LinkedIn: stop by hand', message: text }).catch(() => ({ sent: false })) : { sent: false };
      delivered = Boolean(sms.sent || push.sent);
      why = sms.reason || 'not_delivered';
    } catch (error) { why = short(error); }
    if (delivered) { alerted += 1; continue; }
    waiting = why;
    await deps.store.transition(row.lead_id, { status: 'suppressed' }, { manual_stop_alert_at: null }).catch(() => null);
  }
  if (waiting) deps.log(`manual stop alert not delivered: ${waiting}; it stays on the dashboard and is retried`);
  return { alerted, waiting };
}

/** The owner stopped the lead in HeyReach: the stop is no longer owed. */
async function markStoppedByHand({ store, leadId, now }) {
  const row = await store.getRow(leadId);
  if (!row) throw refusal('this lead is not in LinkedIn outreach', 'not_found', 404);
  if (row.heyreach_stopped_at) return { ok: true, already: true };
  if (!stopOwed(row)) throw refusal('no HeyReach stop is owed for this lead', 'not_eligible');
  const saved = await store.transition(leadId, { status: 'suppressed', heyreach_stopped_at: null },
    { heyreach_stopped_at: now.toISOString(), heyreach_stop_error: 'stopped by hand' });
  return { ok: true, already: !saved };
}

/**
 * The periodic pass. Dry run unless apply is true.
 *  1. Email-side stops: a lead in HeyReach whose email shows a reply, opt-out,
 *     bounce, booking or hold becomes `suppressed` and is stopped in its
 *     HeyReach campaign. A stop HeyReach did not confirm is retried on later
 *     passes; one it refuses, or still cannot do after MAX_STOP_ATTEMPTS, is
 *     handed to the owner: one SMS naming the lead, to stop it by hand.
 *  2. Requests not accepted after 14 days become `not_accepted`.
 *  3. InMail recommendations, capped at the credits left this month.
 */
async function runSweep({ deps, apply = false }) {
  const env = deps.env;
  const config = linkedinConfig(env);
  const now = deps.now();
  const stamp = now.toISOString();
  const todayKey = dayKeyOf(now.getTime());
  const enabled = heyreachConfig(env).enabled;
  const [all, ledger, suppressedEmails] = await Promise.all([deps.store.listRows(), deps.store.listLedger(), deps.readSuppressedStrict()]);
  const active = all.filter(row => ACTIVE_STATUSES.includes(row.status));
  const leadsById = await deps.readLeadStates(active.map(row => row.lead_id));
  const result = { date: todayKey, applied: apply, suppressed: [], stopped: 0, stopsOwed: 0, stopErrors: [], manualStops: { owed: all.filter(needsManualStop).length, alerted: 0, waiting: '' },
    notAccepted: [], inmail: null };

  // 1. Email-side stops.
  const stopNow = [];
  for (const row of active) {
    const reason = emailStop(leadsById.get(String(row.lead_id)) || null, { suppressedEmails, now: now.getTime() });
    if (!reason) continue;
    result.suppressed.push({ leadId: row.lead_id, reason, was: row.status });
    if (!apply) continue;
    const saved = await deps.store.transition(row.lead_id, { status: row.status }, { status: 'suppressed', suppressed_reason: reason, suppressed_at: stamp });
    if (saved) stopNow.push(saved);
  }
  // Stops still owed from earlier passes (HeyReach was off, or refused, or unreachable).
  const owed = all.filter(row => stopOwed(row) && !needsManualStop(row));
  result.stopsOwed = owed.length + (apply ? 0 : result.suppressed.filter(item => item.was !== 'queued').length);
  if (apply && enabled) {
    for (const row of [...stopNow, ...owed]) {
      if (!row.pushed_at || !row.heyreach_campaign_id) continue;
      try {
        const { memberId } = await stopInHeyReach(deps.getClient(), { campaignId: row.heyreach_campaign_id, leadUrl: row.linkedin_url, memberId: row.heyreach_member_id });
        await deps.store.transition(row.lead_id, { status: 'suppressed' }, { heyreach_stopped_at: stamp, heyreach_stop_error: null, heyreach_member_id: memberId });
        result.stopped += 1;
      } catch (error) {
        result.stopErrors.push(short(error));
        // A refusal will not change on a retry: no further tries, the owner stops it by hand.
        const definite = error instanceof HeyReachError && !error.retryable;
        await deps.store.transition(row.lead_id, { status: 'suppressed' },
          { heyreach_stop_attempts: definite ? MAX_STOP_ATTEMPTS : (row.heyreach_stop_attempts || 0) + 1, heyreach_stop_error: short(error) }).catch(() => null);
      }
    }
    // What the API could not do is the owner's: one alert per lead, naming it.
    const manual = (await deps.store.listRows({ statuses: ['suppressed'] })).filter(row => needsManualStop(row) && !row.manual_stop_alert_at);
    result.manualStops = { owed: manual.length, alerted: 0, waiting: '' };
    if (manual.length) Object.assign(result.manualStops, await alertManualStops({ deps, rows: manual, now }));
  }

  // 2. Requests not accepted after 14 days.
  const suppressedIds = new Set(result.suppressed.map(item => String(item.leadId)));
  const remaining = all.filter(row => !suppressedIds.has(String(row.lead_id)));
  for (const item of agingPlan({ rows: remaining, now: now.getTime() })) {
    result.notAccepted.push(item.leadId);
    if (apply) await deps.store.transition(item.leadId, { status: item.status }, { status: 'not_accepted', not_accepted_at: stamp });
  }

  // 3. InMail recommendations. A flag only.
  const aged = new Set(result.notAccepted.map(String));
  const credits = inmailCredits({ config, todayKey, ledger });
  const plan = inmailPlan({ rows: remaining.filter(row => !aged.has(String(row.lead_id))), population: all, leadsById, suppressedEmails,
    creditsRemaining: credits.remaining, now: now.getTime() });
  result.inmail = { creditsRemaining: credits.remaining, alreadyRecommended: plan.pending, recommended: plan.recommend.map(item => item.leadId),
    overCredits: plan.overCredits, scoreNeeded: Number.isFinite(plan.threshold) ? plan.threshold : null };
  if (apply) {
    for (const item of plan.recommend) {
      await deps.store.transition(item.leadId, { status: 'request_sent' }, { status: 'inmail_recommended', inmail_recommended_at: stamp });
    }
  }
  if (apply && (result.suppressed.length || result.notAccepted.length || plan.recommend.length || result.stopErrors.length || result.manualStops.alerted)) {
    deps.log(`sweep ${todayKey}: suppressed=${result.suppressed.length} stopped=${result.stopped} stopErrors=${result.stopErrors.length} manualStopAlerts=${result.manualStops.alerted} notAccepted=${result.notAccepted.length} inmailRecommended=${plan.recommend.length}`);
  }
  return result;
}

/** The daily summary: counts, results by arm and by note variant, and today's InMail candidates. */
async function buildSummary({ deps }) {
  const env = deps.env;
  const config = linkedinConfig(env);
  const todayKey = dayKeyOf(deps.now().getTime());
  const [rows, ledger] = await Promise.all([deps.store.listRows(), deps.store.listLedger()]);
  const quota = pushQuota({ config, todayKey, ledger, env });
  const credits = inmailCredits({ config, todayKey, ledger });
  const candidateIds = rows.filter(row => row.status === 'inmail_recommended' || needsManualStop(row)).map(row => row.lead_id);
  // Names come from canonical state. If it cannot be read the list still shows URL, title and score.
  const leadsById = candidateIds.length ? await deps.readLeadStates(candidateIds).catch(() => new Map()) : new Map();
  return { ...summarize({ rows, ledger, quota, credits, leadsById, todayKey }),
    config: { enabled: heyreachConfig(env).enabled, autoPush: config.autoPushEnabled, notes: config.notesEnabled,
      notePlaceholder: loadNoteConfig().placeholder, campaignIds: config.campaignIds, errors: config.errors } };
}

// ── The unattended weekday push ─────────────────────────────────────────────

const AUTO_PUSH_RETRY_MS = 2 * 60 * 1000;
// Refusals a retry cannot change: the configuration, the switch, another run in progress.
const NO_RETRY = new Set(['configuration', 'INTEGRATION_DISABLED', 'push_running']);

/** What went wrong in an unattended push, in short lines with counts and campaign ids only: never a person. */
function autoPushProblems({ result, failure }) {
  if (!result) return [`did not run: ${short(failure)}`];
  const problems = [...(result.errors || [])];
  const inactive = {};
  for (const item of result.waiting || []) if (item.reason === 'campaign_not_active') inactive[item.arm] = item.detail || 'not running';
  for (const [arm, status] of Object.entries(inactive)) {
    const id = result.campaigns && result.campaigns[arm] ? result.campaigns[arm].id : '';
    problems.push(`campaign ${id} (${arm}) is ${status}`);
  }
  for (const note of result.notes || []) if (/^HeyReach has no campaign /.test(note)) problems.push(note);
  const quota = result.quota || {};
  if (!quota.block && quota.allowed > 0 && result.pushed === 0 && !problems.length) problems.push('no lead was ready to push today');
  return problems;
}

/** One owner text for an unattended push that needs attention: the same SMS switch and push channel as reply alerts. */
async function alertAutoPush({ deps, date, pushed, allowed, problems }) {
  const config = fastReplyConfig(deps.env);
  const head = `ScaleLab LinkedIn auto push ${date}: pushed ${pushed}${allowed ? ` of ${allowed}` : ''}.`;
  let text = `${head} ${problems.join('; ')}`.replace(/\S+@\S+/g, '[email]').replace(/\s+/g, ' ');
  const link = ` Open: ${config.dashboardUrl}/#linkedin`;
  if (text.length + link.length > 320) text = `${text.slice(0, 320 - link.length - 1)}…`;
  text += link;
  let sms = { sent: false, reason: 'sms_disabled' };
  if (config.smsEnabled && deps.sendSms) sms = await deps.sendSms(text).catch(error => ({ sent: false, reason: short(error) }));
  const push = deps.env.OWNER_PUSH_URL && deps.notify
    ? await deps.notify({ title: 'ScaleLab LinkedIn auto push', message: text }).catch(() => ({ sent: false })) : { sent: false };
  return { text, sent: Boolean(sms.sent || push.sent), sms: sms.sent ? 'sent' : sms.reason };
}

/**
 * The weekday job. The same push as the manual one (caps, campaigns, notes,
 * claims), without a digest to confirm, plus what a person did by hand on the
 * first day: a run that fails is tried once more two minutes later (quota and
 * claims are durable, so a second try pushes only what is still owed), and the
 * owner is texted whenever the run fails, is blocked, pushes into a campaign
 * that is not running, or HeyReach adds fewer leads than it was sent.
 */
async function runAutoPush({ deps, retryMs = AUTO_PUSH_RETRY_MS }) {
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  let result = null;
  let failure = null;
  for (let attempt = 1; attempt <= 2 && !result; attempt += 1) {
    try {
      result = await runDailyPush({ deps, apply: true, unattended: true });
    } catch (error) {
      failure = error;
      if (attempt === 1 && !NO_RETRY.has(error.code)) {
        deps.log(`auto push failed (${short(error)}); trying once more in ${Math.round(retryMs / 1000)}s`);
        await sleep(retryMs);
      } else break;
    }
  }
  const problems = autoPushProblems({ result, failure });
  const date = result ? result.date : dayKeyOf(deps.now().getTime());
  const alert = problems.length
    ? await alertAutoPush({ deps, date, pushed: result ? result.pushed : 0, allowed: result ? result.quota.allowed : 0, problems })
    : null;
  return { result, failure: result ? null : short(failure), problems, alert };
}

// ── Test mode ────────────────────────────────────────────────────────────────
// One named LinkedIn profile, added to (or stopped in) the test campaign
// (HEYREACH_CAMPAIGN_ID_TEST), to prove the real API calls and the webhooks.
// Outside the caps and the lead tables: the ledger, linkedin_outreach and the
// profile mapping are never written, and the webhook pipeline records events
// from the test campaign without touching any lead.

/** The switch, the test campaign, and a profile that is not a lead's. */
async function testContext({ deps, linkedinUrl }) {
  const config = linkedinConfig(deps.env);
  if (config.testCampaignProblem) throw refusal(`${config.testCampaignProblem}.`, 'test_campaign_invalid');
  if (!config.testCampaignId) throw refusal('HEYREACH_CAMPAIGN_ID_TEST is not set.', 'test_campaign_unset');
  const key = profileKey(linkedinUrl);
  if (!key) throw refusal('Give one LinkedIn member profile URL (https://www.linkedin.com/in/...).', 'invalid_profile', 400);
  // Never a real lead: a profile in the outreach queue, or one a push or an event mapped to a lead, is refused.
  const [mapped, identities] = await Promise.all([
    deps.leadMapStore.getLeadMap(key),
    deps.store.listIdentities().catch(error => { if (/returned 404/.test(String(error.message))) return []; throw error; }),
  ]);
  if ((mapped && mapped.lead_id) || identities.some(row => row.profile_key === key)) {
    throw refusal('That profile belongs to a lead in LinkedIn outreach. Test mode takes only a profile that is not a lead.', 'profile_is_a_lead');
  }
  return { config, key, url: profileUrlFromKey(key), campaignId: config.testCampaignId, enabled: heyreachConfig(deps.env).enabled };
}

const testDisabled = () => refusal('HeyReach integration is disabled (HEYREACH_ENABLED is not "true"). Nothing was sent to HeyReach.', 'INTEGRATION_DISABLED', 503);

/** Add the named profile to the test campaign. Dry run unless apply is true. */
async function testAdd({ deps, linkedinUrl, firstName = '', lastName = '', company = '', note = '', apply = false }) {
  const ctx = await testContext({ deps, linkedinUrl });
  const clean = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const noteText = String(note || '').replace(/\s+/g, ' ').trim();
  if (noteText) {
    const problem = noteProblem(noteText);
    if (problem) throw refusal(`The test note cannot be sent: ${problem}.`, 'invalid_note', 400);
  }
  const noteField = loadNoteConfig().customField;
  const lead = heyreachLead({ profileUrl: ctx.url, firstName: clean(firstName), lastName: clean(lastName), company: clean(company), email: '',
    noteVariant: noteText ? 'test' : 'no_note', noteText }, noteField);
  const plan = { campaignId: ctx.campaignId, profileUrl: ctx.url, fields: lead.customUserFields.map(field => field.name), noteLength: noteText.length };
  if (!apply) return { dryRun: true, ...plan };
  if (!ctx.enabled) throw testDisabled();
  const client = deps.getClient();
  const campaign = (await client.listCampaigns()).find(item => String(item.id) === ctx.campaignId);
  if (!campaign) throw refusal(`HeyReach has no campaign ${ctx.campaignId}.`, 'test_campaign_missing');
  if (!campaignAcceptsLeads(campaign)) {
    throw refusal(`The test campaign is ${campaign.status || 'not running'}: HeyReach adds no leads to a campaign that is not running. Start it in HeyReach, then try again. Nothing was sent.`, 'test_campaign_not_active');
  }
  const result = await client.addLeadsToCampaign(ctx.campaignId, [lead], { linkedInAccountId: ctx.config.linkedInAccountId || null });
  deps.log(`test mode: one profile added to the test campaign (added=${result.added} updated=${result.updated} failed=${result.failed})`);
  return { dryRun: false, ...plan, campaign: { name: campaign.name, status: campaign.status }, added: result.added, updated: result.updated, failed: result.failed };
}

/** Stop the named profile in the test campaign: the same lookup and call a real stop makes. */
async function testStop({ deps, linkedinUrl, apply = false }) {
  const ctx = await testContext({ deps, linkedinUrl });
  const plan = { campaignId: ctx.campaignId, profileUrl: ctx.url };
  if (!apply) return { dryRun: true, ...plan };
  if (!ctx.enabled) throw testDisabled();
  const { memberId } = await stopInHeyReach(deps.getClient(), { campaignId: ctx.campaignId, leadUrl: ctx.url });
  deps.log('test mode: one profile stopped in the test campaign');
  return { dryRun: false, ...plan, stopped: true, memberId };
}

/** The webhook events received from the test campaign, newest first. */
async function testEvents({ deps, limit = 50 }) {
  const config = linkedinConfig(deps.env);
  if (!config.testCampaignId) throw refusal(config.testCampaignProblem ? `${config.testCampaignProblem}.` : 'HEYREACH_CAMPAIGN_ID_TEST is not set.', 'test_campaign_unset');
  const since = new Date(deps.now().getTime() - 30 * 86400000).toISOString();
  const rows = (await deps.leadMapStore.listEvents({ since, limit: 2000 })).filter(row => String(row.heyreach_campaign_id) === config.testCampaignId);
  return { campaignId: config.testCampaignId, count: rows.length, events: rows.slice(0, limit).map(row => ({ type: row.event_type, occurredAt: row.occurred_at,
    profileUrl: profileUrlFromKey(row.profile_key) || '', status: row.status, recordedAs: row.orphan_reason || (row.lead_id ? 'matched_a_lead' : ''), touchedALead: Boolean(row.lead_id) })) };
}

module.exports = { MAX_STOP_ATTEMPTS, AUTO_PUSH_RETRY_MS, loadList, resolveCampaigns, runDailyPush, runAutoPush, autoPushProblems, trackEvent, markInmailSent,
  markStoppedByHand, runSweep, buildSummary, stopInHeyReach, testAdd, testStop, testEvents };
