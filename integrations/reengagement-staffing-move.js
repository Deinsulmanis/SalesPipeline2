'use strict';

/**
 * Re-engagement Staffing Campaign move (owner decision 2026-12-11, option A).
 *
 * The database holds one row per address, so a lead of the first staffing
 * campaign (Industrial Staffing Agency, V1) cannot be imported a second time.
 * The move gives that ONE row the new campaign's identity instead: label,
 * version, template and a sealed profile holding the re-engagement provenance,
 * a snapshot of the V1 row, the lead's own fields and the owner's copy assigned
 * as REVIEW_READY. Same lead id, no second row (the pattern of the Campaign 3
 * conversion, staffing-campaign-3-convert.js).
 *
 * It writes exactly four columns: campaign, intendedCampaignVersion,
 * emailTemplateId and campaign_notes. Stage, email status and step, last send,
 * sender, notes and every other column stay as V1 left them, and crm_events is
 * never written, so V1's send, bounce and reply record keeps its attribution.
 *
 * The request names the verified pool by lead id with the MD5 of its sorted,
 * comma-joined ids. Every lead is re-checked here against the canonical row, the
 * Suppression list and the activity log, and refused (keeping its V1 state)
 * unless it is exactly one ScaleLab V1 row that was mailed, sits at Contacted or
 * Done, and has no reply, opt-out, bounce, archive, hold or Canadian location,
 * and no Campaign 3 / Campaign 4 send to its email domain (those wait for the
 * HOLD pass). Nothing is inferred and nothing falls back.
 *
 * Planning is pure. The caller commits each patch through applyLeadChanges (one
 * compare-and-set per lead, refused if any snapshot field moved) and mirrors it.
 * Nothing here queues, routes or sends.
 */

const crypto = require('node:crypto');
const { resolveLeadClient } = require('./clients/ownership');
const { DEFAULT_CLIENT_ID } = require('./clients/registry');
const { sendSuppressionReason } = require('./pipeline-state');
const { isArchivedLead, completedCampaignFor, outreachBlockForLead } = require('./lead-archive');
const { staffingCampaignFor, staffingV2CampaignNotesRefusal, STAFFING_CAMPAIGN_V4, STAFFING_CAMPAIGN_C4 } = require('./staffing-campaign');
const { attributionFromActivity } = require('./campaign-versions');
const {
  REENGAGEMENT_STAFFING, MOVABLE_STAGES, TERMINAL_MARKERS,
  isReengagementStaffingMarked, reengagementStaffingSendBlock, reengagementStaffingCampaignNotesRefusal,
} = require('./reengagement-staffing-campaign');
const {
  serializeReengagementStaffingProfile, readReengagementStaffingProfile, REVIEW_STATUS, COPY_STATUS, VERIFICATION_STATUS,
} = require('./reengagement-staffing-profile');
const {
  STEPS, METRO_FALLBACK, copyVersionText, currentCopyVersion, renderReengagementStaffingCopy,
  parseLocation, metroFromLocation, firstNameFromContactName,
} = require('./reengagement-staffing-copy');

const MOVE_SCHEMA = 'reengagement_staffing_move_v1';
const MAX_RECORDS = 600;
const MAX_PREVIEWS = 10;
const SEND_EVENTS = new Set(['initial_email_sent', 'follow_up_sent']);
// The owner's reply exclusions (brief 2026-12-10): any of these means the lead answered.
const REPLY_EVENTS = new Set(['gmail_reply_evaluated', 'reply_decision_recorded', 'needs_human_reply', 'positive_reply',
  'call_booked', 'closed_lost', 'sales_outcome_recorded', 'pipeline_promoted', 'stage_changed']);
// Sends by these campaigns put the whole email domain on the HOLD list (~Feb 2 pass).
const HOLD_DOMAIN_CAMPAIGNS = new Set([STAFFING_CAMPAIGN_V4.id, STAFFING_CAMPAIGN_C4.id]);
const CANADA = /\b(canada|ontario|quebec|québec|british columbia|alberta|manitoba|saskatchewan|nova scotia|new brunswick|newfoundland|prince edward island|yukon|nunavut|northwest territories)\b/i;

const text = value => (value === null || value === undefined ? '' : String(value).trim());
const normalizeEmail = value => text(value).toLowerCase();
const emailDomain = email => normalizeEmail(email).split('@')[1] || '';
const hostOf = value => {
  const raw = text(value).toLowerCase();
  if (!raw) return '';
  try { return new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
};
const idsFingerprint = ids => crypto.createHash('md5').update([...ids].sort().join(','), 'utf8').digest('hex');
const isoDay = value => { const at = Date.parse(text(value)); return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : ''; };

/** Canadian signals on a lead: location text, or a .ca email or website. Pure. */
function canadaSignals(lead = {}) {
  const signals = [];
  if (/\.ca$/.test(emailDomain(lead.email))) signals.push('email_tld_ca');
  if (/\.ca(\/|$|:)/.test(text(lead.website).toLowerCase())) signals.push('website_tld_ca');
  if (CANADA.test(text(lead.city))) signals.push('location_canada_or_province');
  return signals;
}

/** The exact buyer title the V1 sourcing recorded in the lead's notes ("buyer=<title>;"), or ''. Pure. */
function titleFromNotes(notes) {
  const match = /(?:^|;)\s*buyer=([^;\]]{1,120})/.exec(String(notes || ''));
  return match ? match[1].trim() : '';
}

function validatePayload(payload = {}) {
  const fail = message => { throw Object.assign(new Error(message), { code: 'invalid_payload' }); };
  if (!payload || typeof payload !== 'object') fail('payload must be an object');
  if (payload.schema !== MOVE_SCHEMA) fail(`schema must be ${MOVE_SCHEMA}`);
  if (!Array.isArray(payload.lead_ids) || !payload.lead_ids.length) fail('lead_ids must be a non-empty array');
  if (payload.lead_ids.length > MAX_RECORDS) fail(`at most ${MAX_RECORDS} lead ids per request`);
  const ids = payload.lead_ids.map(text);
  if (ids.some(id => !id)) fail('every lead id must be text');
  if (new Set(ids).size !== ids.length) fail('lead ids repeat');
  if (!text(payload.pool_run_id)) fail('pool_run_id is required');
  if (!/^[0-9a-f]{32}$/.test(text(payload.pool_ids_md5))) fail('pool_ids_md5 is required');
  if (idsFingerprint(ids) !== text(payload.pool_ids_md5)) fail('pool_ids_md5 does not match the lead ids sent');
  const copyVersion = text(payload.copy_version) || currentCopyVersion();
  if (!copyVersionText(copyVersion)) fail(`copy version ${copyVersion} does not exist`);
  const previewIds = Array.isArray(payload.preview_ids) ? payload.preview_ids.map(text).filter(Boolean).slice(0, MAX_PREVIEWS) : [];
  return { ids, poolRunId: text(payload.pool_run_id), poolIdsMd5: text(payload.pool_ids_md5), copyVersion, previewIds,
    movedBy: text(payload.moved_by) || 'owner' };
}

/** Per-lead and per-domain facts from the activity log. Pure. */
function indexActivities(activities) {
  const byKey = new Map();
  const holdDomains = new Map();
  const add = (key, row) => { if (key) byKey.set(key, [...(byKey.get(key) || []), row]); };
  for (const row of activities) {
    add(normalizeEmail(row.email), row);
    const sourceId = text(row.sourceLeadId);
    if (sourceId && sourceId !== normalizeEmail(row.email)) add(`id:${sourceId}`, row);
    if (SEND_EVENTS.has(text(row.eventType)) && HOLD_DOMAIN_CAMPAIGNS.has(attributionFromActivity(row).campaignVersion)) {
      const domain = emailDomain(row.email);
      const day = isoDay(row.occurredAt);
      if (domain && day > (holdDomains.get(domain) || '')) holdDomains.set(domain, day);
    }
  }
  return { byKey, holdDomains };
}

function activityFacts(lead, index) {
  const rows = [...new Map([...(index.byKey.get(normalizeEmail(lead.email)) || []), ...(index.byKey.get(`id:${text(lead.id)}`) || [])]
    .map(row => [row.eventId || JSON.stringify(row), row])).values()];
  const types = rows.map(row => text(row.eventType));
  const count = type => types.filter(t => t === type).length;
  const sends = rows.filter(row => SEND_EVENTS.has(text(row.eventType)));
  const sendIds = new Set(sends.map(row => { const m = attributionFromActivity(row); return m.sourceMessageId || row.eventId; }));
  return {
    sends: sendIds.size,
    lastTouchDay: sends.map(row => isoDay(row.occurredAt)).filter(Boolean).sort().pop() || '',
    replied: types.some(type => REPLY_EVENTS.has(type)),
    unsubscribed: types.includes('unsubscribe_reply'),
    bounced: count('email_bounced') > count('email_bounce_retracted'),
    archived: types.includes('lead_archived'),
  };
}

/** Plan the move. Returns per-lead changes, the leads already moved, and every refusal. */
function planReengagementStaffingMove(payload, { leads = [], suppressedEmails = new Set(), activities = null } = {}, {
  now = () => new Date().toISOString(),
} = {}) {
  const request = validatePayload(payload);
  if (!Array.isArray(activities)) throw Object.assign(new Error('the activity log is unavailable; nothing is moved without it'), { code: 'corpus_unavailable' });
  const byId = new Map();
  const byEmail = new Map();
  for (const lead of leads) {
    const id = text(lead.id);
    if (id) byId.set(id, [...(byId.get(id) || []), lead]);
    const email = normalizeEmail(lead.email);
    if (email) byEmail.set(email, [...(byEmail.get(email) || []), lead]);
  }
  const index = indexActivities(activities);
  const movedAt = now();
  const moves = [];
  const alreadyMoved = [];
  const refusals = [];
  request.ids.forEach((leadId, position) => {
    const refuse = (code, reason) => refusals.push({ position, leadId, code, reason });
    const matches = byId.get(leadId) || [];
    if (matches.length !== 1) return refuse(matches.length ? 'ambiguous_lead' : 'no_lead', matches.length ? 'this id names more than one lead' : 'no lead has this id');
    const [lead] = matches;
    const email = normalizeEmail(lead.email);
    const owner = resolveLeadClient(lead);
    if (!owner.ok) return refuse('ownership_conflict', owner.reason || 'lead ownership is unresolved');
    if (owner.clientId !== DEFAULT_CLIENT_ID || text(lead.clientId) !== DEFAULT_CLIENT_ID) return refuse('not_scalelab', 'lead is not explicitly a ScaleLab lead');
    if (isReengagementStaffingMarked(lead)) {
      const read = readReengagementStaffingProfile(lead, { campaignId: REENGAGEMENT_STAFFING.id });
      if (read.ok && read.profile.original_lead_id === leadId && normalizeEmail(read.profile.email) === email
        && text(lead.campaign) === REENGAGEMENT_STAFFING.name) {
        alreadyMoved.push({ position, leadId });
        return undefined;
      }
      return refuse('marked', 'lead already names the Re-engagement Staffing Campaign without a matching profile');
    }
    if (!REENGAGEMENT_STAFFING.sourceCampaignLabels.includes(text(lead.campaign))
      || text(lead.intendedCampaignVersion) !== REENGAGEMENT_STAFFING.sourceCampaignId) {
      return refuse('not_v1', `only an ${REENGAGEMENT_STAFFING.sourceCampaignLabels[0]} (V1) lead moves`);
    }
    if (!email || (byEmail.get(email) || []).length !== 1) return refuse('duplicate_email', 'this address is not exactly one lead');
    if (!MOVABLE_STAGES.includes(text(lead.stage))) return refuse('stage', `stage is ${text(lead.stage) || '(blank)'}, not Contacted or Done`);
    if (!text(lead.lastEmailedAt) || !(Number(lead.emailStep) > 0)) return refuse('not_sent', 'the lead row records no send');
    const notes = String(lead.notes || '');
    if (TERMINAL_MARKERS.test(notes)) return refuse('terminal_marker', 'lead carries a reply, bounce or archive marker');
    if (notes.includes('[MANUAL HOLD]')) return refuse('manual_hold', 'lead is on manual hold');
    const suppression = sendSuppressionReason(lead, { suppressedEmails });
    if (suppression || suppressedEmails.has(email)) return refuse('suppressed', `lead is suppressed (${suppression || 'suppression-list'})`);
    if (isArchivedLead(lead)) return refuse('archived', 'lead is archived');
    const canada = canadaSignals(lead);
    if (canada.length) return refuse('canada', `Canadian lead (${canada.join(', ')})`);
    const facts = activityFacts(lead, index);
    if (!facts.sends) return refuse('not_sent', 'the activity log records no Email 1 or follow-up');
    if (facts.bounced) return refuse('bounced', 'the activity log records a bounce that was not retracted');
    if (facts.unsubscribed) return refuse('unsubscribed', 'the activity log records an unsubscribe reply');
    if (facts.replied) return refuse('replied', 'the activity log records a reply');
    if (facts.archived) return refuse('archived', 'the activity log records an archive');
    const holdDay = index.holdDomains.get(emailDomain(email));
    if (holdDay) return refuse('domain_hold', `Campaign 3 / Campaign 4 mailed this domain (last ${holdDay}); it waits for the HOLD pass`);

    const location = parseLocation(lead.city);
    const metro = metroFromLocation(lead.city);
    const [first = '', ...rest] = text(lead.contactName).split(/\s+/);
    const profile = {
      campaign_id: REENGAGEMENT_STAFFING.id, reengagement: 'true', source_campaign: REENGAGEMENT_STAFFING.sourceCampaignId,
      original_lead_id: leadId, original_last_touch_date: facts.lastTouchDay || isoDay(lead.lastEmailedAt),
      original_campaign: String(lead.campaign ?? ''), original_template_id: String(lead.emailTemplateId ?? ''),
      original_stage: String(lead.stage ?? ''), original_email_status: String(lead.emailStatus ?? ''),
      original_email_step: String(lead.emailStep ?? ''), original_last_emailed_at: String(lead.lastEmailedAt ?? ''),
      original_sender_inbox_id: String(lead.senderInboxId ?? ''), original_campaign_notes: String(lead.campaign_notes ?? ''),
      email, first_name: first, last_name: rest.join(' '), title: titleFromNotes(notes), company: text(lead.company),
      domain: hostOf(lead.website) || emailDomain(email), city: location.city, state: location.state,
      metro: metro === METRO_FALLBACK ? '' : metro,
      verification_status: VERIFICATION_STATUS.NOT_VERIFIED, pool_run_id: request.poolRunId, moved_at: movedAt, moved_by: request.movedBy,
      copy_status: COPY_STATUS.ASSIGNED, copy_variant: 'sequence_1', copy_version: request.copyVersion,
      copy_first_name: firstNameFromContactName(lead.contactName), copy_metro: metro,
      review_status: REVIEW_STATUS.REVIEW, assigned_at: movedAt, assigned_by: request.movedBy,
    };
    let campaignNotes;
    try { campaignNotes = serializeReengagementStaffingProfile(profile); } catch (error) { return refuse('profile_refused', error.message); }
    const sealed = readReengagementStaffingProfile({ campaign_notes: campaignNotes }, { campaignId: REENGAGEMENT_STAFFING.id });
    if (!sealed.ok) return refuse('profile_integrity_failed', sealed.detail || sealed.reason);
    let rendered;
    try {
      rendered = STEPS.map(step => renderReengagementStaffingCopy({ copyVersion: request.copyVersion, step, vars: sealed.vars }));
    } catch (error) { return refuse('copy_refused', error.message); }
    const patch = {
      campaign: REENGAGEMENT_STAFFING.name, intendedCampaignVersion: REENGAGEMENT_STAFFING.id,
      emailTemplateId: REENGAGEMENT_STAFFING.emailTemplateId, campaign_notes: campaignNotes,
    };
    // The same guards the write path runs, so a dry run shows every refusal.
    const notesRefusal = reengagementStaffingCampaignNotesRefusal(lead, campaignNotes) || staffingV2CampaignNotesRefusal(lead, campaignNotes);
    if (notesRefusal) return refuse('notes_refused', notesRefusal);
    const after = { ...lead, ...patch };
    if (!isReengagementStaffingMarked(after) || staffingCampaignFor(after) || completedCampaignFor(after)) {
      return refuse('identity', 'moved lead does not resolve to the Re-engagement Staffing Campaign alone');
    }
    if (!reengagementStaffingSendBlock(after) || !outreachBlockForLead(after)) return refuse('not_held', 'moved lead would not be held');
    moves.push({
      position, leadId, email, originalStage: profile.original_stage, originalLastTouchDate: profile.original_last_touch_date,
      metroFallback: metro === METRO_FALLBACK, greetingFallback: !profile.copy_first_name, titleKnown: Boolean(profile.title),
      rendered, profile,
      expectedState: {
        email: String(lead.email ?? ''), campaign: String(lead.campaign ?? ''), campaign_notes: String(lead.campaign_notes ?? ''),
        intendedCampaignVersion: String(lead.intendedCampaignVersion ?? ''), emailTemplateId: String(lead.emailTemplateId ?? ''),
        stage: String(lead.stage ?? ''), emailStatus: String(lead.emailStatus ?? ''), emailStep: String(lead.emailStep ?? ''),
        lastEmailedAt: String(lead.lastEmailedAt ?? ''), senderInboxId: String(lead.senderInboxId ?? ''), notes,
      },
      patch,
    });
    return undefined;
  });
  const refusalsByCode = {};
  for (const refusal of refusals) refusalsByCode[refusal.code] = (refusalsByCode[refusal.code] || 0) + 1;
  return { request, moves, alreadyMoved, refusals, refusalsByCode };
}

const tally = (items, keyOf) => items.reduce((acc, item) => { const key = keyOf(item); acc[key] = (acc[key] || 0) + 1; return acc; }, {});

/** The move. `dryRun` (the default) writes nothing. */
async function moveReengagementStaffingLeads({ payload, dryRun = true, readCorpus, applyChanges, now } = {}) {
  if (!readCorpus || !applyChanges) throw new Error('Re-engagement Staffing move requires readCorpus and applyChanges');
  validatePayload(payload);
  const corpus = await readCorpus();
  const plan = planReengagementStaffingMove(payload, corpus, { now });
  let outcomes = [];
  if (!dryRun && plan.moves.length) {
    outcomes = await applyChanges(plan.moves.map(item => ({ leadId: item.leadId, patch: item.patch, expectedState: item.expectedState })));
  }
  const previews = plan.request.previewIds.map(id => {
    const item = plan.moves.find(move => move.leadId === id);
    if (!item) return { id, refused: (plan.refusals.find(r => r.leadId === id) || {}).code || 'not_planned' };
    return { id, firstName: item.profile.copy_first_name || '(none: "hey there,")', metro: item.profile.copy_metro,
      location: item.profile.city ? `${item.profile.city}${item.profile.state ? `, ${item.profile.state}` : ''}` : item.profile.state || '(none)',
      emails: item.rendered.map((email, i) => ({ step: STEPS[i], subject: email.subject, body: email.core })) };
  });
  return {
    dryRun: Boolean(dryRun), campaignId: REENGAGEMENT_STAFFING.id, campaign: REENGAGEMENT_STAFFING.name,
    templateId: REENGAGEMENT_STAFFING.emailTemplateId, poolRunId: plan.request.poolRunId, poolIdsMd5: plan.request.poolIdsMd5,
    copyVersion: plan.request.copyVersion, reviewStatus: REVIEW_STATUS.REVIEW,
    received: plan.request.ids.length, planned: plan.moves.length, alreadyMoved: plan.alreadyMoved.length,
    refused: plan.refusals.length, written: outcomes.filter(o => o.status === 'succeeded').length,
    byOriginalStage: tally(plan.moves, item => item.originalStage),
    metroFallback: plan.moves.filter(item => item.metroFallback).length,
    greetingFallback: plan.moves.filter(item => item.greetingFallback).length,
    titleKnown: plan.moves.filter(item => item.titleKnown).length,
    plannedIdsMd5: plan.moves.length ? idsFingerprint(plan.moves.map(item => item.leadId)) : '',
    leads: plan.moves.map(item => ({ id: item.leadId, originalStage: item.originalStage, originalLastTouchDate: item.originalLastTouchDate,
      metroFallback: item.metroFallback, greetingFallback: item.greetingFallback })),
    previews, outcomes, alreadyMovedLeads: plan.alreadyMoved, refusals: plan.refusals, refusalsByCode: plan.refusalsByCode,
  };
}

module.exports = {
  MOVE_SCHEMA, MAX_RECORDS, REPLY_EVENTS, HOLD_DOMAIN_CAMPAIGNS,
  idsFingerprint, canadaSignals, titleFromNotes, validatePayload, planReengagementStaffingMove, moveReengagementStaffingLeads,
};
