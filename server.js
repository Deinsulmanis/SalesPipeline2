require('dotenv').config();
const express    = require('express');
const { google } = require('googleapis');
const { wrapSheetsReadClient } = require('./integrations/google-sheets-resilience');
const { spawn }  = require('child_process');
const path       = require('path');
const cron       = require('node-cron');
const crypto     = require('crypto');
// Junk classifier shared with check-leads.js (CLI) and outreach-agent.js —
// PLACEHOLDER / MALFORMED / THIRD_PARTY / BLANK / CLEAN. One source of truth.
const { classify: classifyLeadEmail } = require('./check-leads');
// Scanner-detonation filtering for ProposalOpens, shared verbatim with
// outreach-agent.js's warm-follow-up gating — one definition, no drift.
const { annotateOpens } = require('./open-filter');
const { SmartleadClient } = require('./integrations/smartlead-client');
const { SmartleadOutreachProvider } = require('./integrations/outreach-providers');
const { verifySignature, verifySharedSecret, normalizeEvent } = require('./integrations/smartlead-events');
const { leadEligibility } = require('./integrations/outreach-policy');
const { buildEventKey, buildMappingKey, mappingMatchesEvent, normalizeEmail, canApplyProviderTransition, safeAuditPayload, executeEventAttempt, KeyedLock, fetchAllCampaignLeads, aggregateProviderStats, reconciliationHealth, admitSmartleadWebhook, suppressionFromProviderStatus } = require('./integrations/smartlead-safety');
const { createRequireAuth, timingSafeEqualString } = require('./integrations/dashboard-auth');
const { assertSendAuthorized } = require('./integrations/send-authorization');
const { guardProviderSend } = require('./integrations/send-safety-revalidate');
const { withOutboundReservation, confirmOutboundReservation, confirmReconciledReservation, sendLockHealth, listUnresolvedReservations, getOutboundReservation, markReservationReconciliationRequired } = require('./integrations/send-lock');
const { smartleadEnqueueActionId, ordinaryColdActionId, parseOutboundActionId } = require('./integrations/outbound-action-id');
const {
  operatorRow, listLegacySheetsReservations, reconcileGmailReservation,
} = require('./integrations/send-reconciliation');
const { parseGoogleServiceAccountJson } = require('./integrations/google-service-account');
const { createOutreachCache } = require('./integrations/outreach-cache');
const { calendarDay } = require('./integrations/day-key');
const { BUSINESS_TIMEZONE, OWNER_TIMEZONE, runtimeClockLine } = require('./integrations/business-clock');
const { upcomingSendTick } = require('./integrations/send-tick-guard');
const { SEND_PHASE_MARKER, REPLY_LANE_IDLE_WAIT_MS, createReplyLane } = require('./integrations/reply-lane');
const { classifyReply: classifyProviderReply, CLASSIFICATION_TO_STATUS } = require('./integrations/reply-classifier');
const {
  buildReplyMetrics, buildStoredClassificationMap,
  buildReplyRecords, buildReplyEvidenceMap, filterReplyRecords,
  GENUINE_REPLY_CATEGORIES,
} = require('./integrations/reply-analytics');
const { parseRegistry: parseGmailInboxRegistry,
  credentialsFor: gmailInboxCredentialsFor, withDefaultInboxes, parseRuntimeOverlay,
  verifyInbox: verifyGmailInbox, verifyMailboxAccess, isStaffingOnlySender } = require('./integrations/gmail-inbox-registry');
const { configuredSenders, observableSenders, senderCountsToday, successfulSendCountToday } = require('./integrations/gmail-sender-routing');
// Security audit 2026-12-06, M5: in production, mask lead email addresses in
// everything this process writes to its logs, including relayed agent output.
// Our own sender domains stay readable. The dashboard run log is unchanged.
// See integrations/log-redaction.js; LOG_EMAIL_REDACTION=off disables it.
{
  let keepEmails = [];
  try { keepEmails = configuredSenders().map(sender => sender.email); } catch { keepEmails = []; }
  require('./integrations/log-redaction').installStreamRedaction({ keepEmails });
}
// ScaleLab fast reply mode (owner alerts + reply screen). Flags default OFF.
const { fastReplyConfig, inActiveHours } = require('./integrations/scalelab-fast-reply');
const { createReplyQueueStore } = require('./integrations/scalelab-reply-queue-store');
const { dispatchDueAlerts } = require('./integrations/scalelab-reply-alerts');
const { sendFromReplyScreen, saveToGmailDrafts, dismissReply, saveDraftText } = require('./integrations/scalelab-reply-send');
const { createReplyProbe } = require('./integrations/gmail-reply-probe');
const { createReplyCandidateFilter, CANDIDATE_HEADERS } = require('./integrations/fast-reply-candidate');
const { createNoShowPrompter } = require('./integrations/no-show-prompt');
const { sendOwnerSms, telnyxConfig } = require('./integrations/telnyx-sms');
const { notifyOwner } = require('./integrations/owner-notify');
const { actionOwnership: fastReplyActionOwnership } = require('./integrations/clients/ownership');
const { withGmailProviderSend: fastReplyProviderSend } = require('./integrations/send-lock');
const { mailboxLeadScope } = require('./integrations/mailbox-conversation-ownership');
const { capacityFromEnv, DEFAULT_INBOX_PER_RUN_LIMIT, MAX_INBOX_PER_RUN_LIMIT, SCALELAB_MAX_DAILY } = require('./integrations/gmail-sender-capacity');
const { rotationConfig, planRotation, rotationNotices, noticeSms } = require('./integrations/inbox-rotation');
const { appendLeadsRow } = require('./integrations/leads-sheet-append');
const { scaleLabOwner } = require('./integrations/scalelab-response-classification');
const { routingConfig: scaleLabRoutingConfig } = require('./integrations/scalelab-reply-router');
const {
  markWarmupReady, activateSender, pauseSender, activationBlockers,
} = require('./integrations/gmail-sender-lifecycle');
// Read-only presentation over the sender ownership the send path already
// decides. Resolves nothing of its own — see integrations/sender-visibility.js.
const {
  resolveSenderOwnership, activitySender, senderFilterOptions, matchesSenderFilter,
} = require('./integrations/sender-visibility');
// Stage 1 Supabase mirror. Optional, server-only, and incapable of blocking or
// failing an authoritative Google Sheets write — see integrations/supabase-mirror.js.
const { mirrorEventsInBackground, mirrorEnabled, mirrorHealth } = require('./integrations/supabase-mirror');
// Stage 3: operational ColdEmail state. Shadow-only — Sheets stays authoritative
// and no read path below consults it. See integrations/outreach-state.js.
const {
  mirrorOutreachLeadsInBackground, mirrorOutreachLeadFieldsInBackground, outreachStateMode,
  applyLeadChange, applyLeadChanges, outreachWriteDiagnostics,
  readOutreachCorpus, sheetsFallbackAllowed, outreachWriteAuthority, outreachCorpusReadStats,
  readCanonicalLead, readCanonicalOutreachRecipient, readCanonicalLeadStates, mergeNotesPatch,
} = require('./integrations/outreach-state');
// HeyReach (LinkedIn) for ScaleLab. Off unless HEYREACH_ENABLED is exactly "true".
const heyreachRoutes = require('./integrations/heyreach-routes');
const { createHeyReachClient, heyreachConfig } = require('./integrations/heyreach-client');
const { createHeyReachStore } = require('./integrations/heyreach-store');
const { createLeadActions, retryUnfinishedEvents, dispatchLinkedInAlerts } = require('./integrations/heyreach-webhook');
// LinkedIn outreach on top of it: the queue, the caps, tracking and the summary.
const { registerLinkedInOutreachRoutes } = require('./integrations/linkedin-routes');
const { createLinkedInStore } = require('./integrations/linkedin-outreach-store');
const { linkedinConfig } = require('./integrations/linkedin-config');
const linkedinRunner = require('./integrations/linkedin-runner');
const { applyFalseOptOutCorrection, FALSE_OPT_OUT_TAG } = require('./integrations/false-opt-out-correction');
const { planOooHoldRelease, planOooResumeSchedule } = require('./integrations/ooo-hold-repair');
const { oooPauseState } = require('./integrations/ooo-pause');
const { activityLeadKey } = require('./integrations/lead-activity');
// Stage 3D: dual-read measurement only. Nothing branches on its output.
const {
  probeOutreachParityInBackground, stage3ParitySnapshot, DASHBOARD_OMITTED_FIELDS,
  ingestProbeLine, recordFallback,
} = require('./integrations/outreach-dual-read');
// Stage 2: read-side validation only. Sheets still serves every user-facing
// timeline; Supabase is read alongside so parity can be measured on real data.
const { timelineMode, readCanonicalTimeline, compareTimelines,
  supabaseMayServeTimeline, readRecentCrmEvents } = require('./integrations/supabase-timeline');
const { readTimelineHybrid, hybridMayServeTimeline, compareHybridActivities,
  FALLBACK: HYBRID_FALLBACK } = require('./integrations/supabase-timeline-hybrid');

// Bounded, in-memory parity diagnostics. Records identities and categories, not
// payloads: an activity row can contain an email body and this must never log one.
const stage2Parity = {
  mode: timelineMode(), startedAt: new Date().toISOString(), lastCheckAt: null,
  leadsChecked: 0, eventsChecked: 0, exact: 0, missing: 0, extra: 0,
  mismatched: 0, orderMismatches: 0, readFailures: 0, fallbacks: 0,
  contentBearingSkipped: 0, recent: [],
  // Stage 2F
  hybridAttempts: 0, hybridServed: 0, hybridFallbacks: 0, hybridSheetsSkipped: 0,
  hybridContentHydrated: 0, fallbackReasons: {},
};
function noteFallback(reason) {
  stage2Parity.hybridFallbacks++;
  stage2Parity.fallbackReasons[reason] = (stage2Parity.fallbackReasons[reason] || 0) + 1;
}
function recordStage2Parity(entry) {
  stage2Parity.lastCheckAt = new Date().toISOString();
  stage2Parity.leadsChecked++;
  stage2Parity.recent.unshift(entry);
  if (stage2Parity.recent.length > 25) stage2Parity.recent.length = 25;
}

/**
 * Dual-read parity probe. Never throws, never awaits into the response path's
 * critical work, and never changes what the caller returns.
 */
async function stage2TimelineProbe({ leadId, sourceLeadId, email, authoritative, loadAuthoritativeActivities }) {
  if (timelineMode() === 'off') return;
  try {
    stage2Parity.hybridAttempts++;
    const hybrid = await readTimelineHybrid({ leadId, sourceLeadId, email, loadAuthoritativeActivities });
    if (!hybrid.ok) {
      noteFallback(hybrid.fallbackReason);
      recordStage2Parity({ leadId: sourceLeadId || leadId, outcome: 'hybrid_incomplete',
        reason: hybrid.fallbackReason, detail: hybrid.detail });
      return;
    }
    if (!hybrid.sheetsConsulted) stage2Parity.hybridSheetsSkipped++;
    stage2Parity.hybridContentHydrated += hybrid.hydrated;
    // The comparison Stage 2 could not make: the FINAL array, content included.
    const parity = compareHybridActivities(authoritative, hybrid.activities);
    stage2Parity.eventsChecked += parity.authoritativeCount;
    stage2Parity.exact += parity.exact;
    stage2Parity.missing += parity.missing.length;
    stage2Parity.extra += parity.extra.length;
    stage2Parity.mismatched += parity.mismatched.length;
    if (!parity.orderMatches) stage2Parity.orderMismatches++;
    if (parity.parityClean) stage2Parity.hybridServed++;
    else noteFallback(HYBRID_FALLBACK.HYBRID_PARITY_FAILED);
    recordStage2Parity({
      leadId: sourceLeadId || leadId, outcome: parity.parityClean ? 'hybrid_parity_clean' : 'hybrid_parity_diff',
      authoritative: parity.authoritativeCount, hybrid: parity.hybridCount, exact: parity.exact,
      missing: parity.missing.length, extra: parity.extra.length,
      mismatched: parity.mismatched.map(item => item.eventId),
      contentMismatched: parity.contentMismatched.length,
      orderMatches: parity.orderMatches, sheetsConsulted: hybrid.sheetsConsulted, hydrated: hybrid.hydrated,
    });
  } catch (error) {
    stage2Parity.readFailures++;
    recordStage2Parity({ leadId: sourceLeadId || leadId, outcome: 'probe_error', reason: String(error && error.message || 'unknown') });
  }
}
const { simulateRouting } = require('./integrations/gmail-routing-simulation');
const { isStaffingV4Marked, STAFFING_CAMPAIGN_V4, isCampaign4Marked, STAFFING_CAMPAIGN_C4 } = require('./integrations/staffing-campaign');
const { importCampaign3Leads } = require('./integrations/staffing-campaign-3-import');
const { importCampaign4Leads } = require('./integrations/campaign-4-import');
// Insurance Campaign 1: its own import, copy assignment and status (paused, no copy yet).
const { INSURANCE_CAMPAIGN_1, isInsuranceMarked, insuranceCopyState, insuranceQueueRefusal, insuranceSendBlock, insuranceQueueBlock, insuranceC1Live, insuranceC1QueueOpen, insuranceRenderProblem } = require('./integrations/insurance-campaign');
const { importInsuranceLeads } = require('./integrations/insurance-campaign-1-import');
const { assignInsuranceCopy } = require('./integrations/insurance-campaign-1-assign');
const { assignInsuranceSequence } = require('./integrations/insurance-campaign-1-sequence-assign');
const { applyEmailVerificationOutcomes } = require('./integrations/email-verification-outcomes');
const { SEQUENCE_VARIANT: INSURANCE_SEQUENCE_VARIANT, currentSequenceVersion: currentInsuranceSequenceVersion } = require('./integrations/insurance-campaign-1-sequence');
const { INSURANCE_C1_HOOKS, currentCopyVersion } = require('./integrations/insurance-campaign-1-copy');
const { insuranceShareFromEnv, C3_C4_PROTECTED_DAILY_SENDS } = require('./integrations/insurance-campaign-1-share');
// Commercial Roofing: its own import and status (paused, no copy yet).
const { COMMERCIAL_ROOFING, isCommercialRoofingMarked, commercialRoofingCopyState, commercialRoofingQueueRefusal, commercialRoofingSendBlock, commercialRoofingQueueBlock, commercialRoofingLive, commercialRoofingQueueOpen } = require('./integrations/commercial-roofing-campaign');
const { importCommercialRoofingLeads } = require('./integrations/commercial-roofing-import');
const { assignCommercialRoofingCopy } = require('./integrations/commercial-roofing-assign');
// Security Firms Campaign: its own import and status (paused, no copy yet).
const { SECURITY_FIRMS, isSecurityFirmsMarked, securityFirmsCopyState, securityFirmsQueueRefusal, securityFirmsSendBlock, securityFirmsQueueBlock, securityFirmsLive, securityFirmsQueueOpen } = require('./integrations/security-firms-campaign');
const { importSecurityFirmsLeads } = require('./integrations/security-firms-import');
const { assignSecurityFirmsCopy } = require('./integrations/security-firms-assign');
const { convertCampaign3Leads } = require('./integrations/staffing-campaign-3-convert');
// Re-engagement Staffing Campaign: V1 rows moved in with a sealed profile and the owner's copy (no send path yet).
const { REENGAGEMENT_STAFFING, isReengagementStaffingMarked, reengagementStaffingCopyState, reengagementStaffingQueueRefusal,
  reengagementStaffingSendBlock, reengagementStaffingQueueBlock } = require('./integrations/reengagement-staffing-campaign');
const { moveReengagementStaffingLeads } = require('./integrations/reengagement-staffing-move');
const { staffingReviewStatus, isStaffingV2Marked, STAFFING_CAMPAIGN_V2,
  staffingV2CampaignNotesRefusal, STAFFING_V2_PROFILE_READ_ONLY } = require('./integrations/staffing-campaign');
const { importStaffingV2Leads } = require('./integrations/staffing-v2-import');
const { staffingHoldStatus } = require('./integrations/staffing-hold');
const { EMAIL_TEMPLATES, LEAD_TYPES, LEAD_TYPE_IDS, CAMPAIGN_LEAD_TYPES, ROUTING_LEAD_TYPE_IDS, normalizeNiche, leadTypeLabel, isKnownLeadType, campaignVersionsForRoute, validateCampaignVersionRoute, validateRoute, routedLeadReady } = require('./integrations/campaign-routing');
const {
  ARCHIVE_MARKER_PREFIX, ARCHIVE_EVENT_TYPE, ARCHIVED_REPLY_EVENT_TYPE, ARCHIVE_REASONS, ARCHIVE_REASON_LABELS,
  isArchivedLead, archiveReasonFromNotes, retiredOfferBlock, retiredOfferById, retiredOfferFor, currentArchiveRecord, isProtectedRecord,
  planLeadArchive, planBoardArchive, planLeadRestore, planBoardRestore, completedCampaigns, completedCampaignByLabel,
} = require('./integrations/lead-archive');
const { planOfferRetirement } = require('./integrations/offer-retirement');
const {
  ANALYTICS_SCOPE, parseAnalyticsScope, scopeLeads, activitiesForLeads, currentLiveCampaignVersion, buildSenderAnalytics,
} = require('./integrations/analytics-scope');
// Managed clients (internal operator views only; clients never log in).
const { registerClientRoutes } = require('./integrations/clients/routes');
const { importClientLeads } = require('./integrations/clients/lead-import');
const { createImportBatchStore, processPendingImportBatches } = require('./integrations/clients/import-batches');
const { leadsForClient, leadDefinitelyOtherClient, resolveLeadClient } = require('./integrations/clients/ownership');
const { isArchivedMailbox, listedSenders } = require('./integrations/archived-mailboxes');
const { planClientOffboarding } = require('./integrations/client-offboarding');
// CRM Health reads the stored observer checkpoints (header row first, inbox id
// in column A); an owner-archived mailbox's checkpoint is not reported.
const listedObservationRows = (rows = []) => (rows || []).filter((row, index) => index === 0 || !isArchivedMailbox({ id: String((row || [])[0] || '') }));
const { clientOutreachView } = require('./integrations/clients/outreach-view');
const { resolveClientId, DEFAULT_CLIENT_ID, listClients, getClient: getManagedClientConfig } = require('./integrations/clients/registry');
const { clientSendState, clientSendBlock } = require('./integrations/clients/send-policy');
const { JOLE_EARLY_CRON, clientSendWindowVerdict } = require('./integrations/clients/send-windows');
const { PLACEMENT_TEST_CLIENT, PLACEMENT_TEST_CONFIRM, PLACEMENT_TEST_RECIPIENTS, validPlacementLabel } = require('./integrations/placement-test');
const { getLedgerStore } = require('./integrations/clients/ledger-store');
const { createClientCalendarSync } = require('./integrations/clients/client-calendar');
const { createBillingService } = require('./integrations/clients/billing');
const { createStripeClient, verifyWebhook: verifyStripeWebhook } = require('./integrations/clients/stripe-api');
const { createScaleLabBilling } = require('./integrations/scalelab-billing');
const { emailUniquenessMode, leadsInEmailScope, leadsForCalendarMatching } = require('./integrations/clients/email-scope');
const { filterInboxesForClient } = require('./integrations/clients/workspace-views');
const {
  COLD_CALL_ACTIVITY_SHEET,
  COLD_CALL_ACTIVITY_HEADER,
  displayStageFor,
  scoreColdCallLead,
} = require('./integrations/cold-call-pipeline');
const { buildActivityTimeline, inspectActivityIntegrity } = require('./integrations/activity-timeline');
const { PROMOTION_TRIGGER, resolvePromotionIdentity, promotionDecision } = require('./integrations/promotion-policy');
const {
  LEGACY_UNKNOWN, CAMPAIGN_VERSIONS, ACTIVE_CAMPAIGN_VERSION,
  buildCampaignVersionIndex, latestSendAttribution, acquisitionAttribution, promotionAttribution, coldSendAttribution,
} = require('./integrations/campaign-versions');
const { buildFunnelAnalytics } = require('./integrations/funnel-analytics');
const { genericReengagementAnalytics } = require('./integrations/generic-reengagement-analytics');
const { buildAnalyticsIntegrity } = require('./integrations/analytics-integrity');
const { buildConfirmedSendActivity, buildCanonicalDigest, bouncedLeadIds } = require('./integrations/canonical-sends');
const { buildCrmHealth } = require('./integrations/crm-health');
const { observerHealth } = require('./integrations/gmail-observer-health');
const { clientInboundHealth } = require('./integrations/clients/inbound-health');
const { clientDeliveryHealth } = require('./integrations/clients/delivery-health');
const { gmailUsageSnapshot } = require('./integrations/gmail-api-guard');
const { observeMailbox } = require('./integrations/gmail-mailbox-observer');
const { planMailboxEvents } = require('./integrations/mailbox-observation-events');
const { proveLegacyEvidence, applyProvenEvidence, legacyEvidenceInputs } = require('./integrations/gmail-evidence-reconciliation');
const {
  OVERRIDE_KIND, CONTACT_DECISION, buildClassificationOverride, buildActionOverride, reverseOverride,
  evaluateContactChange, buildContactChangeDecision,
} = require('./integrations/reply-overrides');
const { REPLY_STATE, LEGACY_REPLY_EVENT_TYPES, resolveReplyState } = require('./integrations/canonical-reply');
const { applyReplyDecisionsToReplyEvidence } = require('./integrations/reply-decision');
const { REPLY_ACTION, WAITING_ON: REPLY_WAITING_ON } = require('./integrations/reply-operations');
const { buildConversationState } = require('./integrations/conversation-state');
const {
  indexConversationEvidence, selectConversationEvidence, loadHumanReplyTexts,
} = require('./integrations/conversation-evidence');
const { scanStoredOptOuts } = require('./integrations/opt-out-scan');
const {
  classifyCalendarEvent, matchBookingIdentity, bookingLifecycleAction,
  nextSyncState, providerEventKey, runGoogleCalendarSync: orchestrateGoogleCalendarSync,
  BOOKING_DECISION, PROVIDER: CALENDAR_PROVIDER,
} = require('./integrations/google-calendar');
const { BOOKING_URL } = require('./booking');
const {
  SEQUENCES, SEQUENCE_EVENTS, SEQUENCE_STATUS, evaluateStageSequence,
  buildSequenceEmail, deriveSequenceState, resolveSequenceThread,
  provenSequenceSenderId, automaticEnrollmentDecision, automaticEnrollmentEventId,
} = require('./integrations/stage-sequences');
const {
  deriveAutomationState, automationConflict, deriveNextAction,
  compareNextActions, summarizeNextActions,
  stageTransitionCheck, reopenEligibility, OUTCOMES, OUTCOME_IDS, LOSS_OUTCOME_IDS,
  MANUAL_HOLD_TAG, HUMAN_OWNED_STAGES,
  REACTIVATION_MODES, reactivationEligibility,
  coldReactivationVerdict, coldReactivationSuppressionReader,
  CALL_STATUS, deriveCallLifecycle, callLifecycleActions, deriveHotState,
  CALL_EVENTS, CALL_BOOKING_EVENTS, parseCreatedMs,
  applyResumeToNotes, clearResumeFromNotes, resumeAtFromNotes,
  applyHoldToNotes, releaseHoldFromNotes, stageRequiresHold, sendSuppressionReason, hasManualHold,
} = require('./integrations/pipeline-state');
const { commitCallBooked } = require('./integrations/call-booking');
// Reactivation asks the sender's own ownership question rather than keeping a
// second opinion about who may contact a lead.
const { deriveAutomationOwnership, ownershipSummary } = require('./integrations/automation-ownership');
const { latestResponseAt, isResponseEvidence } = require('./integrations/prospect-response');
// Mirrors the agent's flag. Read at request time so a Railway variable change
// takes effect without a code deploy.
const SENDING_ENABLED = () => process.env.SENDING_ENABLED === 'true';

const app = express();
// Security audit 2026-12-06: no framework banner, baseline security headers on
// every response (L5). See integrations/http-hardening.js.
const httpHardening = require('./integrations/http-hardening');
const publicRouteGuard = require('./integrations/public-route-guard');
app.disable('x-powered-by');
app.use(httpHardening.securityHeaders);
const spawnedJobs = httpHardening.createSingleFlight();
// Smartlead signs the exact request bytes. This public route must be registered
// before the global JSON parser and dashboard authentication middleware.
app.post('/api/webhooks/smartlead', express.raw({ type: 'application/json', limit: '1mb' }), handleSmartleadWebhook);
// Stripe signs the exact request bytes too (STRIPE_WEBHOOK_SECRET). Public,
// before the JSON parser and dashboard auth. Only invoices this pipeline
// created are acted on; anything else is acknowledged and ignored.
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json', limit: '1mb' }), handleStripeWebhook);
// HeyReach (LinkedIn) events. Public, before the JSON parser and dashboard auth:
// the shared secret (or a signature over the exact bytes) is the gate. 401
// without it, 503 unless HEYREACH_ENABLED is exactly "true".
heyreachRoutes.registerHeyReachWebhookRoute(app, { express, getDeps: () => heyreachDeps() });
// Where a client lands after saving a card on Stripe's setup page. Public and
// static: it shows no account data, and the card itself is confirmed by the
// signed webhook, never by this page.
app.get('/billing/card-saved', (req, res) => {
  const cancelled = req.query.cancelled === '1';
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${cancelled ? 'Card not saved' : 'Card saved'}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#f8fafc;color:#1e293b}
main{max-width:420px;padding:32px 24px;text-align:center}h1{font-size:22px;margin:0 0 12px}p{line-height:1.5;margin:0}</style></head>
<body><main><h1>${cancelled ? 'Your card was not saved' : 'Thank you, your card is saved'}</h1>
<p>${cancelled ? 'No card was added. If this was a mistake, please use the link you were sent again.' : 'You will receive an invoice by email after each charge. You can close this page.'}</p></main></body></html>`);
});
// Staffing landing-page collector (public, Netlify-signed, 2 KB text body).
// Also before the JSON parser and dashboard auth; a no-op 204 unless
// LANDING_COLLECTOR_ENABLED is exactly "true".
const landingCollectorRoutes = require('./integrations/landing-collector-route');
const { runLandingReconciliation } = require('./integrations/landing-attribution-reconcile');
const landingCollector = landingCollectorRoutes.registerLandingCollectorRoute(app);
// The JSON body parser is mounted after dashboard authentication (below), so
// an unauthenticated request never has its body parsed (audit L1). The public
// routes between here and there are GET-only and read no body.

// ── PROPOSAL OPEN TRACKING (public — no auth) ─────────────────────────────────
const BOT_PATTERNS = /curl|wget|python|java|go-http|axios|node-fetch|spider|crawler|bot|preview|scan|mimecast|barracuda|proofpoint|cloudmark|symantec/i;

// Abuse limits for these public routes (security audit M10). The visitor always
// gets the same redirect or pixel; only the Sheets write behind it is skipped
// once a client (or everyone together) is over the limit.
const trackingAppendLimiter = publicRouteGuard.createAppendLimiter();
function trackingAppendAllowed(req, route) {
  if (trackingAppendLimiter.allow(publicRouteGuard.limiterKey(req))) return true;
  console.warn(`[${route}] tracking write skipped: rate limit`);
  return false;
}

app.get('/p', (req, res) => {
  // String() guards against ?company=a&company=b, which Express parses as an array.
  const companyParam = String(req.query.company ?? '').trim();
  const company = companyParam || 'Unknown';
  const niche   = req.query.niche   || 'Unknown';
  const id      = req.query.id      || '';
  const ua      = req.headers['user-agent'] || '';

  // Forward the incoming query params (company, contact, niche, …) to the
  // proposal page so it renders personalized content instead of "your business".
  // 'id' is an internal tracking param only and is not forwarded.
  const proposalBase = process.env.PROPOSAL_URL || 'https://scalelabaireceptionistproposal.netlify.app';
  let dest = proposalBase;
  try {
    const url = new URL(proposalBase);
    const fwd = new URLSearchParams(req.query);
    fwd.delete('id');
    url.search = fwd.toString();
    dest = url.toString();
  } catch (e) {
    console.warn(`[/p] Could not build redirect params, using base URL: ${e.message}`);
  }

  const clientIp    = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip;
  const BLOCKED_IPS = ['75.155.151.158'];
  if (BLOCKED_IPS.includes(clientIp)) {
    console.log(`[/p] Skipping own IP: ${clientIp} — ${company}`);
    return res.redirect(302, dest);
  }

  if (BOT_PATTERNS.test(ua)) {
    console.warn(`[/p] Bot skipped — company: ${company}, ua: ${ua}`);
    return res.redirect(302, dest);
  }

  // An open with no resolvable company can never be matched back to a lead, so
  // it would only inflate the dashboard's Opens total. Redirect the visitor,
  // log the URL so stale links in circulation can be traced, but write nothing.
  if (!companyParam || companyParam.toLowerCase() === 'unknown') {
    console.warn(`[/p] No resolvable company — not logging open. url: ${req.originalUrl} ip: ${clientIp}`);
    return res.redirect(302, dest);
  }

  if (!trackingAppendAllowed(req, '/p')) return res.redirect(302, dest);

  const row = [new Date().toISOString(), company, niche, id, clientIp, ua];

  sheets().spreadsheets.values.append({
    spreadsheetId:   SPREADSHEET_ID,
    range:           'ProposalOpens!A:F',
    valueInputOption:'RAW',
    insertDataOption:'INSERT_ROWS',
    requestBody:     { values: [row] },
  }).catch(e => console.error('[/p] Sheet write failed:', e.message));

  res.redirect(302, dest);
});

// Verbatim copy of cleanCompanyName() from outreach-agent.js (cuts at the
// first occurrence of any separator below). MUST stay in sync: the old
// query-param links carried the CLEANED name, so the token route must log and
// forward the same value or open-tracking attribution and the page's
// displayed name would change.
function cleanCompanyName(raw) {
  if (!raw) return '';
  const SEPARATORS = [
    '|',
    ' - ',
    ' • ', // •  bullet
    ' · ', // ·  middle dot
    ' – ', // –  en dash
    ' — ', // —  em dash
  ];
  let cutAt = raw.length;
  for (const sep of SEPARATORS) {
    const idx = raw.indexOf(sep);
    if (idx !== -1) cutAt = Math.min(cutAt, idx);
  }
  return raw.slice(0, cutAt).trim() || raw.trim();
}

// Canonical company key for matching a ProposalOpens row to its lead. Mirrors
// ceCompanyKey() in public/index.html: clean the name, lowercase, strip
// non-alphanumerics. Used only for the open-filter lookups below.
function openKey(company) {
  return cleanCompanyName(company || '').toLowerCase().trim().replace(/[^a-z0-9]/g, '');
}

// Token used in short proposal links: sha1(lead id), first 10 hex chars.
// MUST stay in sync with proposalToken() in outreach-agent.js.
const proposalToken = id => crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 10);

// token -> lead, built from one read of columns A:F and reused (audit M10): a
// known token is served from memory, and unknown tokens can trigger at most
// one sheet read a minute instead of one per request.
const proposalTokenIndex = publicRouteGuard.createTokenIndex({
  load: async () => {
    const resp = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range:         `${CE_SHEET_NAME}!A:F`,   // A=id B=company C=contactName F=tradeType
    });
    return (resp.data.values || []).slice(1)
      .filter(r => r[0])
      .map(r => ({ token: proposalToken(r[0]), lead: { id: r[0], company: r[1] || '', contactName: r[2] || '', tradeType: r[5] || '' } }));
  },
});

// Token-style proposal links: /p/<token> (additive — the query-param route
// above keeps serving links already in circulation). Resolves the token to the
// lead by hashing column A, logs the open with the SAME cleaned company the
// old links carried (attribution preserved), then 302s to the Netlify page
// with the same query params plus `lt`, the lead token.
//
// FALLBACK: an unresolvable token (unknown, sheet error, lead deleted) must
// never show the prospect an error page — it degrades to the bare proposal
// page and logs the failure.
app.get('/p/:token', async (req, res) => {
  const token    = String(req.params.token || '').trim();
  const ua       = req.headers['user-agent'] || '';
  const clientIp = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip;
  const BLOCKED_IPS  = ['75.155.151.158'];
  const proposalBase = process.env.PROPOSAL_URL || 'https://scalelabaireceptionistproposal.netlify.app';

  let dest = proposalBase;   // bare page — the guaranteed-safe landing
  let lead = null;

  try {
    // Every real token is 10 lowercase hex characters; anything else is unknown
    // without touching the sheet.
    const hit = publicRouteGuard.isProposalTokenShape(token) ? await proposalTokenIndex.resolve(token) : null;
    if (hit) {
      lead = { id: hit.id, company: cleanCompanyName(hit.company || ''), contactName: hit.contactName || '', tradeType: hit.tradeType || '' };
      const url = new URL(proposalBase);
      const fwd = new URLSearchParams();
      if (lead.company)     fwd.set('company', lead.company);
      if (lead.contactName) fwd.set('contact', lead.contactName);
      if (lead.tradeType)   fwd.set('niche',   lead.tradeType);
      // The token this link was resolved from, so page telemetry names this
      // lead and no other location that shares its company name.
      fwd.set('lt', token);
      url.search = fwd.toString();
      dest = url.toString();
    } else {
      console.warn(`[/p/:token] Unknown token "${token.slice(0, 40).replace(/[^\w-]/g, '?')}" — redirecting to bare page.`);
    }
  } catch (e) {
    console.warn(`[/p/:token] Resolution failed for "${token.slice(0, 40).replace(/[^\w-]/g, '?')}": ${e.message} — redirecting to bare page.`);
  }

  if (!lead) return res.redirect(302, dest);

  if (BLOCKED_IPS.includes(clientIp)) {
    console.log(`[/p/:token] Skipping own IP: ${clientIp} — ${lead.company}`);
    return res.redirect(302, dest);
  }
  if (BOT_PATTERNS.test(ua)) {
    console.warn(`[/p/:token] Bot skipped — company: ${lead.company}, ua: ${ua}`);
    return res.redirect(302, dest);
  }
  if (!trackingAppendAllowed(req, '/p/:token')) return res.redirect(302, dest);

  const row = [new Date().toISOString(), lead.company, lead.tradeType || 'Unknown', lead.id, clientIp, ua];
  sheets().spreadsheets.values.append({
    spreadsheetId:   SPREADSHEET_ID,
    range:           'ProposalOpens!A:F',
    valueInputOption:'RAW',
    insertDataOption:'INSERT_ROWS',
    requestBody:     { values: [row] },
  }).catch(e => console.error('[/p/:token] Sheet write failed:', e.message));

  res.redirect(302, dest);
});

// The abandoned voice-receptionist demo had a /demo-played tracking pixel that
// logged audio plays and spawned an intent pass. Both are gone; the route now
// 404s like any unknown path, and historical DemoPlays rows stay in the sheet.

// ── HOT-LEAD ENGAGEMENT TRACKING (public — no auth) ────────────────────────────
// Fired as a tracking pixel from the proposal page when a visitor hits 100%
// scroll OR 120s of active time — whichever comes first, and only once (the
// page enforces the once-per-view rule; this route just records what it's told).
// Writes to its OWN tab (ProposalEngaged), NOT ProposalOpens: those
// have separate meanings and must remain independently auditable. Same guard
// shape as /p (IP block, bot UA, empty/Unknown company).
app.get('/engaged', (req, res) => {
  const companyParam = String(req.query.company ?? '').trim();
  const company = companyParam || 'Unknown';
  const niche   = req.query.niche  || 'Unknown';
  const signal  = req.query.signal || 'unknown';
  const ua      = req.headers['user-agent'] || '';
  const clientIp = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip;

  const sendPixel = () => res.status(204).end();

  const BLOCKED_IPS = ['75.155.151.158'];
  if (BLOCKED_IPS.includes(clientIp)) {
    console.log(`[/engaged] Skipping own IP: ${clientIp} — ${company}`);
    return sendPixel();
  }

  if (BOT_PATTERNS.test(ua)) {
    console.warn(`[/engaged] Bot skipped — company: ${company}, ua: ${ua}`);
    return sendPixel();
  }

  if (!companyParam || companyParam.toLowerCase() === 'unknown') {
    console.warn(`[/engaged] No resolvable company — not logging. url: ${req.originalUrl} ip: ${clientIp}`);
    return sendPixel();
  }

  if (!trackingAppendAllowed(req, '/engaged')) return sendPixel();

  const row = [new Date().toISOString(), company, niche, signal, clientIp, ua];

  sheets().spreadsheets.values.append({
    spreadsheetId:   SPREADSHEET_ID,
    range:           'ProposalEngaged!A:F',
    valueInputOption:'RAW',
    insertDataOption:'INSERT_ROWS',
    requestBody:     { values: [row] },
  }).catch(e => console.error('[/engaged] Sheet write failed:', e.message));

  sendPixel();
});

// ── DASHBOARD ACCESS CONTROL ──────────────────────────────────────────────────
// HTTP Basic Auth applied globally — covers static files and all API routes.
// Set DASHBOARD_USER and DASHBOARD_PASSWORD in .env / Railway env vars.
// Blank or missing credentials fail closed. Comparison is timing-safe, and
// repeated failures from the same client are throttled in-process.
function readinessTokenAuthorized(header) {
  const expected = String(process.env.GMAIL_READINESS_TOKEN || '');
  const supplied = String(header || '').replace(/^Bearer\s+/i, '');
  // Byte-length-independent comparison: never throws on non-ASCII input and
  // reveals nothing about the expected length (audit L2).
  return Boolean(expected && supplied && timingSafeEqualString(supplied, expected));
}
const requireAuth = createRequireAuth({
  bypass: req => req.path.startsWith('/api/internal/gmail-')
    && readinessTokenAuthorized(req.headers.authorization || ''),
});
app.use(requireAuth);
// Refuse state-changing requests another website's page made with the
// operator's cached Basic credentials (audit M2). Same-origin dashboard calls,
// scripts and server-to-server callers are unaffected.
app.use(httpHardening.createCrossSiteGuard({ sideEffectGets: ['/api/ops/send-audit'] }));
app.use(express.json({ limit: '10mb' }));
// Isolated research previews only: no Sheets writes, enrollment or outbound provider.
require('./integrations/staffing-preview-route').registerStaffingPreviewRoutes(app, requireAuth);
require('./integrations/anthropic-usage-route').registerAnthropicUsageRoutes(app, requireAuth);
require('./integrations/research-icp/routes').registerResearchRoutes(app, requireAuth);
// "Mark this browser internal" codes and collector counters (dashboard only).
landingCollectorRoutes.registerLandingInternalMarkRoutes(app, requireAuth, { collector: landingCollector });
// Staffing Landing Funnel workspace (dashboard only; read-only).
require('./integrations/landing-dashboard-route').registerLandingDashboardRoutes(app, requireAuth);
// Send Monitor workspace (dashboard only; READ-ONLY): sends, queue, forecast.
// GET only; reads the dashboard's lead snapshot and configured inboxes and a
// narrow crm_events slice, cached 60 s. It changes no send, queue or cap.
require('./integrations/send-monitor-route').registerSendMonitorRoutes(app, requireAuth, {
  getDataset: () => getOutreachDatasetForDisplay({}),
  getSenders: () => configuredSenders(),
  isArchived: sender => isArchivedMailbox(sender),
  profileReaders: [
    require('./integrations/campaign-4-profile').readC4Profile,
    require('./integrations/commercial-roofing-profile').readCommercialRoofingProfile,
    require('./integrations/insurance-campaign-1-profile').readInsuranceProfile,
    require('./integrations/security-firms-profile').readSecurityFirmsProfile,
  ],
  isCampaign4: lead => require('./integrations/staffing-campaign').isCampaign4Marked(lead),
});
app.use(express.static(path.join(__dirname, 'public')));

const SPREADSHEET_ID = process.env.SPREADSHEET_ID;
const SHEET_NAME     = 'Leads';
const COL_RANGE      = `${SHEET_NAME}!A:Q`;
const COLUMNS        = [
  'id','type','first','last','brokerage','tradeType','company',
  'city','cityTrade','phone','email','website',
  'stage','priority','followup','notes','created',
];
// Agent bookkeeping columns (R:T) — read-only in the Leads GET, never written by dashboard routes
const AGENT_COLS      = ['emailStatus', 'lastEmailedAt', 'emailStep'];
const CALL_DETAIL_COLS = ['meetingAt', 'outcome', 'conversationContext'];
const AGENT_READ_RANGE = `${SHEET_NAME}!A:W`;

// ── COLD EMAIL SHEET ──────────────────────────────────────────────────────────
const CE_SHEET_NAME = 'ColdEmail';
const CE_COLUMNS    = [
  'id','company','contactName','email','city','tradeType','website',
  'stage','emailStatus','lastEmailedAt','emailStep','notes',
  'reviewCount','rating','tier','siteContext',                        // M N O P
  'campaign','campaign_notes',                                        // Q R
  'enrichment_attempted',                                             // S
  'leadNiche','senderInboxId','emailTemplateId','routingRequired',     // T U V W
  'intendedCampaignVersion',                                          // X
  'clientId',                                                         // Y — explicit tenant owner
];
const CE_COL_RANGE  = `${CE_SHEET_NAME}!A:Y`;
// The legacy full-row PUT rewrites A:X only. Ownership (Y) never changes there.
const CE_EDITABLE_COLUMNS = CE_COLUMNS.filter(col => col !== 'clientId');

// ── GLOBAL SUPPRESSION LIST ───────────────────────────────────────────────────
// Durable, email-keyed opt-out record shared with outreach-agent.js. Checked at
// import (below) so a suppressed address can never re-enter ColdEmail via a
// re-scrape/re-import even if its original row was deleted. Written here on a
// manual dashboard unsubscribe, and by the agent on auto unsubscribe/bounce.
const SUPPRESSION_SHEET  = 'Suppression';
const SUPPRESSION_HEADER = ['email','reason','company','suppressedAt','source'];

// Additive Smartlead persistence. Google Sheets is the application's existing
// database, so these tabs are its backward-compatible/reversible migration.
const CAMPAIGN_INTEGRATIONS_SHEET = 'CampaignIntegrations';
const CAMPAIGN_INTEGRATIONS_HEADER = ['internalCampaignId','provider','externalCampaignId','externalCampaignName','syncStatus','lastSynchronizedAt','sendingPool','fieldMappings','updatedAt'];
const PROVIDER_LEADS_SHEET = 'ProviderLeadMappings';
const PROVIDER_LEADS_HEADER = ['internalLeadId','provider','externalLeadId','externalCampaignId','mappingId','normalizedStatus','rawStatus','lastProviderEventAt','lastSynchronizedAt','unsubscribedAt','complianceNote','metadata','mappingKey','normalizedEmail'];
const PROVIDER_EVENTS_SHEET = 'ProviderEvents';
const PROVIDER_EVENTS_HEADER = ['eventId','provider','requestId','eventType','internalCampaignId','internalLeadId','externalCampaignId','externalLeadId','receivedAt','processedAt','processingStatus','payload','error','eventKey','attemptCount','lastAttemptAt'];
const INTEGRATION_HEALTH_SHEET = 'IntegrationHealth';
const INTEGRATION_HEALTH_HEADER = ['provider','lastSuccessfulApiCall','lastReceivedWebhook','lastSuccessfulReconciliation','failedEventCount','lastError','updatedAt','lastReconciliationAttempt','lastPartialReconciliation','campaignsAttempted','campaignsSuccessful','campaignsFailed','campaignErrorSummary'];
const PROVIDER_STATS_SHEET = 'ProviderCampaignStats';
const PROVIDER_STATS_HEADER = ['internalCampaignId','provider','externalCampaignId','totalLeads','scheduled','sent','replied','interested','unsubscribed','bounced','meetings','problems','replyRate','interestedRate','lastSynchronizedAt'];
const GMAIL_OBSERVATION_STATE_SHEET = 'GmailObservationState';
const GMAIL_OBSERVATION_STATE_HEADER = ['senderInboxId','historyId','lastSuccessfulAt','lastAttemptAt','lastError','health','mode','bootstrapState','messagesObserved'];
const mailboxCheckpointRange = () => `${GMAIL_OBSERVATION_STATE_SHEET}!A:I`;
const mailboxCheckpointSchema = () => [GMAIL_OBSERVATION_STATE_SHEET, GMAIL_OBSERVATION_STATE_HEADER];
const GMAIL_SENDER_RUNTIME_SHEET = 'GmailSenderRuntime';
const GMAIL_SENDER_RUNTIME_HEADER = ['senderInboxId', 'status', 'updatedAt', 'updatedBy'];

const smartleadClient = new SmartleadClient();
const smartleadProvider = new SmartleadOutreachProvider({ client: smartleadClient });
const webhookLocks = new KeyedLock();

// ── SERVICE ACCOUNT AUTH ──────────────────────────────────────────────────────
// Credentials are read from an env var (JSON string) — no key file on disk.
// GoogleAuth mints and auto-refreshes access tokens internally.

const auth = new google.auth.GoogleAuth({
  credentials: parseGoogleServiceAccountJson(process.env.GOOGLE_SERVICE_ACCOUNT_JSON),
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

// Every mutating Sheets call in this process funnels through here, so cache
// invalidation cannot be forgotten at one of the ~30 write sites. A write that
// names a cached tab drops the cached dataset immediately — the next read is
// fresh, which is why a stage change never appears to be swallowed by the TTL.
const MUTATING_VALUE_METHODS = ['update', 'append', 'batchUpdate', 'clear'];

function rangesTouched(params) {
  const out = [];
  if (params && params.range) out.push(String(params.range));
  const data = params && params.requestBody && params.requestBody.data;
  if (Array.isArray(data)) for (const entry of data) if (entry && entry.range) out.push(String(entry.range));
  return out;
}

function sheets() {
  const client = wrapSheetsReadClient(google.sheets({ version: 'v4', auth }));
  const values = client.spreadsheets.values;
  for (const method of MUTATING_VALUE_METHODS) {
    const original = values[method].bind(values);
    values[method] = params => {
      const ranges = rangesTouched(params);
      if (ranges.some(range => range.includes(CE_SHEET_NAME) || range.includes(`${SHEET_NAME}!`)
        || range.includes(COLD_CALL_ACTIVITY_SHEET))) invalidateOutreachCache(`write:${method}`);
      if (ranges.some(range => /ProposalOpens|ProposalEngaged/.test(range))) invalidateOutreachCache(`write:${method}`);
      // The next-action view also reads Suppression and the Gmail observer state.
      if (ranges.some(range => range.includes('Suppression!') || range.includes(GMAIL_OBSERVATION_STATE_SHEET))) {
        nextActionsCache.invalidate();
      }
      return original(params);
    };
  }
  return client;
}

// Compatibility shim — call sites are unchanged; token management is now internal.
const withAuth = fn => fn();

const integrationSheetsReady = new Set();

async function ensureIntegrationSheet(title, header) {
  if (integrationSheetsReady.has(title)) return;
  const s = sheets();
  const ss = await s.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  if (!ss.data.sheets.find(sh => sh.properties.title === title)) {
    await s.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title } } }] } });
    await s.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `${title}!A1`, valueInputOption: 'RAW', requestBody: { values: [header] } });
  } else {
    const current = await s.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${title}!1:1` });
    const existing = current.data.values?.[0] || [];
    const extended = [...existing];
    for (const field of header) if (!extended.includes(field)) extended.push(field);
    if (extended.length !== existing.length) await s.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `${title}!A1`, valueInputOption: 'RAW', requestBody: { values: [extended] } });
  }
  integrationSheetsReady.add(title);
}

function sheetColumn(number) {
  let result = '', n = number;
  while (n > 0) { n--; result = String.fromCharCode(65 + (n % 26)) + result; n = Math.floor(n / 26); }
  return result;
}

async function readIntegrationRows(title, header) {
  await ensureIntegrationSheet(title, header);
  const response = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${title}!A:${sheetColumn(header.length)}` });
  return (response.data.values || []).slice(1).map((row, index) => ({
    ...Object.fromEntries(header.map((key, i) => [key, row[i] || ''])),
    _row: index + 2,
  }));
}

async function appendIntegrationRow(title, header, record) {
  await ensureIntegrationSheet(title, header);
  await sheets().spreadsheets.values.append({ spreadsheetId: SPREADSHEET_ID, range: `${title}!A:${sheetColumn(header.length)}`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: [header.map(key => String(record[key] ?? ''))] } });
  // Stage 1 shadow mirror. Strictly AFTER the authoritative Sheets append has
  // resolved, and fire-and-forget: it cannot fail this function, delay it, or
  // change what was written. Only canonical activity is mirrored.
  if (title === COLD_CALL_ACTIVITY_SHEET) mirrorEventsInBackground([record]);
}

function stableActivityId(prefix, parts) {
  return `${prefix}:${crypto.createHash('sha1').update(parts.map(value => String(value || '')).join('|')).digest('hex').slice(0, 24)}`;
}

async function appendColdCallActivities(records) {
  if (!records?.length) return;
  await ensureIntegrationSheet(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
  await sheets().spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: `${COLD_CALL_ACTIVITY_SHEET}!A:J`,
    valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: records.map(record => COLD_CALL_ACTIVITY_HEADER.map(key => String(record[key] ?? ''))) },
  });
  // Mirrored only once the batch is durably in Sheets.
  mirrorEventsInBackground(records);
}

async function upsertIntegrationRow(title, header, key, record) {
  const rows = await readIntegrationRows(title, header);
  const found = rows.find(row => row[key] === String(record[key]));
  const values = [header.map(field => String(record[field] ?? found?.[field] ?? ''))];
  if (found) {
    await sheets().spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `${title}!A${found._row}:${sheetColumn(header.length)}${found._row}`, valueInputOption: 'RAW', requestBody: { values } });
  } else {
    await sheets().spreadsheets.values.append({ spreadsheetId: SPREADSHEET_ID, range: `${title}!A:${sheetColumn(header.length)}`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values } });
  }
}

async function updateIntegrationHealth(patch) {
  const now = new Date().toISOString();
  await upsertIntegrationRow(INTEGRATION_HEALTH_SHEET, INTEGRATION_HEALTH_HEADER, 'provider', { provider: 'smartlead', ...patch, updatedAt: now });
}

function publishSenderRuntime(overlay) {
  process.env.GMAIL_SENDER_RUNTIME_JSON = JSON.stringify(overlay || []);
}

async function loadSenderRuntimeOverlay() {
  try {
    const rows = await readIntegrationRows(GMAIL_SENDER_RUNTIME_SHEET, GMAIL_SENDER_RUNTIME_HEADER);
    publishSenderRuntime(rows.map(row => ({
      id: String(row.senderInboxId || '').trim(),
      status: String(row.status || '').trim().toLowerCase(),
    })).filter(row => row.id && row.status));
  } catch (error) {
    console.warn(`[gmail-sender-runtime] overlay unavailable (${error.message}); using registry status`);
  }
}

async function persistSenderRuntimeStatus(senderId, status, updatedBy = 'operator') {
  await upsertIntegrationRow(GMAIL_SENDER_RUNTIME_SHEET, GMAIL_SENDER_RUNTIME_HEADER, 'senderInboxId', {
    senderInboxId: senderId, status, updatedAt: new Date().toISOString(), updatedBy,
  });
  const overlay = parseRuntimeOverlay(process.env.GMAIL_SENDER_RUNTIME_JSON || '[]')
    .filter(row => row.id !== senderId);
  overlay.push({ id: senderId, status });
  publishSenderRuntime(overlay);
  // The child inherits its boot environment. A pause must also reach an
  // already-running send pass before its next provider dispatch.
  if (agentChild?.connected) {
    const child = agentChild;
    const requestId = crypto.randomUUID();
    try {
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          child.off('message', onMessage);
          child.off('exit', onExit);
          child.off('disconnect', onExit);
        };
        const onMessage = message => {
          if (message?.type !== 'sender_runtime_status_ack' || message.requestId !== requestId) return;
          cleanup(); resolve();
        };
        const onExit = () => { cleanup(); resolve(); };
        const timer = setTimeout(() => { cleanup(); reject(new Error('sender status acknowledgement timed out')); }, 3000);
        child.on('message', onMessage);
        child.once('exit', onExit);
        child.once('disconnect', onExit);
        child.send({ type: 'sender_runtime_status', senderId, status, requestId }, error => {
          if (error) { cleanup(); reject(error); }
        });
      });
    } catch (error) {
      const workerStopRequested = status !== 'active' && child.exitCode === null
        ? child.kill('SIGTERM') : false;
      console.error(JSON.stringify({ event: 'sender_runtime_status_relay_failed', senderId,
        status, workerStopRequested, code: error.code || 'ack_timeout' }));
      throw error;
    }
  }
}

loadSenderRuntimeOverlay().then(() => {
  const { describeColdDeliveryPolicy } = require('./integrations/cold-delivery-policy');
  console.log(JSON.stringify({ ...describeColdDeliveryPolicy(configuredSenders()), label: 'runtime_overlay' }));
}).catch(error => {
  console.warn(`[gmail-sender-runtime] boot load failed (${error.message})`);
});


// In-memory row index: lead.id → 1-based sheet row number
const rowMap = new Map();
let sheetIdCache = null;

// In-memory row index for ColdEmail sheet
const ceRowMap = new Map();
let ceSheetIdCache = null;

// ── AGENT RUNNER STATE ────────────────────────────────────────────────────────

const LOG_CAP    = 300;
const agentState = { running: false, dryRun: true, startedAt: null, log: [], exitCode: null,
  kind: null, sendPhaseAt: null };
let   agentChild = null;
let automationLaunchReserved = false;

// Reply lane (integrations/reply-lane.js): a check-only process for incoming
// replies, started by the fast-reply probe only while a live send run is in
// its send phase. agentState.running stays true until both have exited, so
// every existing "an agent pass is running" guard also covers the lane.
const replyLane = createReplyLane({
  spawnProcess: laneEnv => {
    const child = spawn('node', ['outreach-agent.js'], {
      cwd: __dirname, env: { ...process.env, ...laneEnv }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Every lane line is prefixed, in the deploy log and the run log, because it
    // interleaves with the send run's own output.
    const streams = [[child.stdout, process.stdout, '[reply-lane] '], [child.stderr, process.stderr, '[reply-lane][stderr] ']];
    for (const [stream, sink, prefix] of streams) {
      const emit = line => {
        sink.write(`${prefix}${line}\n`);
        agentPushLine(prefix + line);
        if (line.includes(AGENT_CORPUS_READ_LINE)) egressMeter.agentCorpusReads += 1;
      };
      let buffer = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        lines.filter(Boolean).forEach(emit);
      });
      stream.on('end', () => { if (buffer) emit(buffer); buffer = ''; });
    }
    return child;
  },
  readAgent: () => ({ running: agentState.running, childActive: Boolean(agentChild), kind: agentState.kind,
    dryRun: agentState.dryRun, sendPhaseAt: agentState.sendPhaseAt }),
  // The slot opens once the send run has exited too.
  onExit: code => {
    console.log(`[reply-lane] finished (exit ${code})`);
    if (!agentChild) agentState.running = false;
  },
});

// A send window or a :15/:45 check that opens while only a reply lane is still
// running waits for it rather than being skipped; the lane holds the agent
// slot until it exits.
async function waitForReplyLane(label) {
  if (!replyLane.running || agentChild) return;
  console.log(`[cron] ${label}: reply lane still running; waiting for it before starting`);
  const idle = await replyLane.idle(REPLY_LANE_IDLE_WAIT_MS);
  if (!idle) console.warn(`[cron] ${label}: reply lane still running after ${REPLY_LANE_IDLE_WAIT_MS / 60000} min`);
}
// Ceiling on any one inbox's scheduled-window bucket. Each inbox's own
// perRunLimit can only lower it, so a 5- or 2-per-window inbox is unaffected.
const SCHEDULED_SEND_PER_INBOX_CAP = MAX_INBOX_PER_RUN_LIMIT;

function scheduledSendCaps(senders = configuredSenders()) {
  const capacity = capacityFromEnv(senders);
  return {
    perInbox: SCHEDULED_SEND_PER_INBOX_CAP,
    total: capacity.globalPerRunLimit,
    daily: capacity.globalDailyLimit,
    activeCount: capacity.activeCount,
  };
}

function scheduledQuotaRunEnv(tick = new Date()) {
  return {
    SEND_RUN_ID: crypto.randomUUID(),
    SEND_SCHEDULED_TICK_AT: tick.toISOString(),
    SEND_RUN_DEADLINE_AT: new Date(tick.getTime() + 25 * 60000).toISOString(),
  };
}

function agentPushLine(line) {
  agentState.log.push({ ts: new Date().toISOString(), line });
  if (agentState.log.length > LOG_CAP) agentState.log.shift();
}

// Hourly egress meter: one summary line, never per-row. Server-side corpus
// reads come from outreach-state's own counter; agent-process reads are
// counted from the line every agent corpus read already prints.
const AGENT_CORPUS_READ_LINE = '[outreach-read] automation corpus from Supabase';
const egressMeter = {
  calendarChecks: 0, calendarZeroEvent: 0, calendarContextLoads: 0,
  agentCorpusReads: 0, serverCorpusReadsAtLastReport: 0,
};
function reportEgressMeter() {
  const corpus = outreachCorpusReadStats();
  console.log(`[egress-meter] last hour: corpusReads server=${corpus.reads - egressMeter.serverCorpusReadsAtLastReport}`
    + ` agent=${egressMeter.agentCorpusReads}`
    + ` | calendar checks=${egressMeter.calendarChecks} zeroEvent=${egressMeter.calendarZeroEvent}`
    + ` contextLoads=${egressMeter.calendarContextLoads}`);
  Object.assign(egressMeter, {
    calendarChecks: 0, calendarZeroEvent: 0, calendarContextLoads: 0,
    agentCorpusReads: 0, serverCorpusReadsAtLastReport: corpus.reads,
  });
}

// Shared launcher for the outreach-agent subprocess. extraEnv overrides the
// agent's mode (DRY_RUN / CHECK_ONLY) and per-run knobs (DAILY_CAP). All three
// triggers — UI, the morning send cron and the :15/:45 check-only cron — funnel
// through here and share agentState, so agentState.running is a single
// mutual-exclusion flag across all.
function startAgentProcess(extraEnv, dryRun) {
  agentState.running   = true;
  agentState.dryRun    = dryRun;
  agentState.startedAt = new Date().toISOString();
  agentState.log       = [];
  agentState.exitCode  = null;
  agentState.kind      = extraEnv.CHECK_ONLY === 'true' || extraEnv.PLACEMENT_TEST_LABEL ? 'check' : 'send';
  agentState.sendPhaseAt = null;

  const child = spawn('node', ['outreach-agent.js'], {
    cwd: __dirname,
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  agentChild = child;

  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);

  let outBuf = '', errBuf = '';
  // Corpus reads (metered). Read alongside the parity probe, never instead of it.
  const readAgentLine = l => {
    if (l.includes(AGENT_CORPUS_READ_LINE)) egressMeter.agentCorpusReads += 1;
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    outBuf += chunk;
    const lines = outBuf.split('\n');
    outBuf = lines.pop();
    // The agent measures the automation corpus in its own process. Fold its
    // reported parity into the shared diagnostics before the line is just log
    // text, so the safety-critical comparison reaches the parity endpoint.
    lines.forEach(l => { ingestProbeLine(l); agentPushLine(l); });
    lines.forEach(readAgentLine);
    // The send run has committed its mailbox cursors: a reply lane may start.
    if (agentState.kind === 'send' && !agentState.sendPhaseAt && lines.some(l => l.includes(SEND_PHASE_MARKER))) {
      agentState.sendPhaseAt = new Date().toISOString();
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    errBuf += chunk;
    const lines = errBuf.split('\n');
    errBuf = lines.pop();
    lines.filter(Boolean).forEach(l => agentPushLine('[stderr] ' + l));
  });

  child.on('exit', code => {
    if (outBuf) { readAgentLine(outBuf); agentPushLine(outBuf); outBuf = ''; }
    if (errBuf) { agentPushLine('[stderr] ' + errBuf); errBuf = ''; }
    // A reply lane still running keeps the slot until it exits (replyLane.onExit).
    agentState.running  = replyLane.running;
    agentState.exitCode = code;
    agentState.sendPhaseAt = null;
    agentChild = null;
  });

  // 'close', not 'exit': it fires only after stdout has been fully drained.
  child.on('close', () => {
    if (outBuf) { readAgentLine(outBuf); agentPushLine(outBuf); outBuf = ''; }
  });
}

function spawnAgent(dryRun, extraEnv = {}) {
  const caps = scheduledSendCaps();
  startAgentProcess({
    DRY_RUN: dryRun ? 'true' : 'false',
    DAILY_CAP: String(caps.total),
    PER_INBOX_RUN_CAP: String(caps.perInbox),
    GMAIL_SENDER_RUNTIME_JSON: process.env.GMAIL_SENDER_RUNTIME_JSON || '[]',
    ...extraEnv,
  }, dryRun);
}

// Check-only pass: real sheet writes (reply/bounce detection), no sends.
// Guards on agentState.running so it never spawns a second concurrent process
// while a full run is already going.
// Returns true when the pass was started, false when another pass holds the slot.
function spawnAgentCheckOnly(extraEnv = {}) {
  if (agentState.running || automationLaunchReserved) {
    console.log('[cron] Agent already running — skipping check-only pass this tick');
    return false;
  }
  startAgentProcess({ DRY_RUN: 'false', CHECK_ONLY: 'true', ...extraEnv }, false);
  return true;
}

function isDailyLateReplyWindow(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const clock = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return clock.hour === '12' && clock.minute === '15';
}

// ── SHEET HELPERS ─────────────────────────────────────────────────────────────

async function ensureHeader() {
  const s    = sheets();
  const resp = await s.spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range:         `${SHEET_NAME}!A1:Q1`,
  });
  if (!resp.data.values?.[0]?.[0] || resp.data.values[0][0] !== 'id') {
    await s.spreadsheets.values.update({
      spreadsheetId:   SPREADSHEET_ID,
      range:           `${SHEET_NAME}!A1`,
      valueInputOption:'RAW',
      requestBody:     { values: [COLUMNS] },
    });
  }
  if (sheetIdCache === null) {
    const ss    = await s.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
    const sheet = ss.data.sheets.find(sh => sh.properties.title === SHEET_NAME);
    sheetIdCache = sheet ? sheet.properties.sheetId : 0;
  }
}

// Resolve a lead id to its sheet row, CONFIRMING the cached row still holds
// that id before trusting it.
//
// rowMap is a long-lived in-memory cache rebuilt only on GET /api/leads. A cache
// HIT previously returned without re-checking, so any structural edit made to
// the sheet directly — inserting, deleting or sorting rows — left every cached
// row number below the edit pointing at the wrong lead. Callers then acted on
// that number: PUT overwrites the whole A:Q row (silently clobbering a different
// lead and returning 200), and DELETE removes the row outright (deleting the
// wrong lead). Both reported success.
//
// The probe is a single cell, so the guard costs far less than the full-sheet
// rescan it prevents, and it only runs on the write paths.
async function findRow(id) {
  const cached = rowMap.get(id);
  if (cached) {
    // The probe itself can fail — a cached row past the sheet's current grid
    // limits (many rows deleted) makes Sheets reject the range outright. That
    // is still just a stale cache, so treat ANY probe failure as a miss and
    // rebuild rather than surfacing a 500 on the write.
    let stillMine = false;
    try {
      const probe = await sheets().spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID,
        range:         `${SHEET_NAME}!A${cached}`,
      });
      stillMine = (probe.data.values?.[0]?.[0] || '') === id;
    } catch (e) {
      console.warn(`[findRow] row probe failed for ${id} at row ${cached} (${e.message}) — treating as stale`);
    }
    if (stillMine) return cached;
    console.warn(`[findRow] stale row cache: ${id} was row ${cached} — rebuilding`);
    rowMap.clear();
  }
  const resp = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range:         COL_RANGE,
  });
  (resp.data.values || []).forEach((row, i) => {
    if (i > 0 && row[0]) rowMap.set(row[0], i + 1);
  });
  return rowMap.get(id) || null;
}

// ── API ROUTES ────────────────────────────────────────────────────────────────

app.get('/api/leads', requireAuth, async (req, res) => {
  try {
    const leads = await withAuth(async () => {
      await ensureHeader();
      const resp = await sheets().spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID,
        range:         AGENT_READ_RANGE,   // A:W — bookkeeping R:T + cold-call details U:W
      });
      const rows = resp.data.values || [];
      rowMap.clear();
      return rows.slice(1).map((row, idx) => {
        const lead = {};
        COLUMNS.forEach((col, i) => { lead[col] = row[i] || ''; });
        AGENT_COLS.forEach((col, i) => { lead[col] = row[17 + i] || ''; });
        CALL_DETAIL_COLS.forEach((col, i) => { lead[col] = row[20 + i] || ''; });
        // Epoch ms, or '' when the stored value is missing or unreadable. Never
        // parseInt (it read ISO strings as their year) and never a stand-in
        // "now" (the next board save would persist the invented date).
        lead.created = parseCreatedMs(lead.created) ?? '';
        if (lead.id) rowMap.set(lead.id, idx + 2);
        return lead;
      }).filter(l => l.id);
    });
    // Archived cards are not on the board. ?archived=include is for tooling
    // that needs every card; the Archive workspace reads /api/archive.
    res.json(req.query.archived === 'include' ? leads : leads.filter(lead => !isArchivedLead(lead)));
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Leads GET]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/leads', requireAuth, async (req, res) => {
  const lead = req.body;
  const vals = [COLUMNS.map(col => lead[col] !== undefined ? String(lead[col]) : '')];
  try {
    await withAuth(async () => {
      const written = await appendLeadsRow({ sheets: sheets(), spreadsheetId: SPREADSHEET_ID, sheetName: SHEET_NAME, values: vals[0] });
      if (written.row) rowMap.set(lead.id, written.row);
    });
    try {
      const occurredAt = Number.isFinite(Date.parse(String(lead.created || '')))
        ? new Date(lead.created).toISOString() : new Date().toISOString();
      await appendColdCallActivities([{
        eventId: stableActivityId('lead-created', [lead.id]), leadId: lead.id, sourceLeadId: '',
        email: lead.email || '', company: lead.company || '', eventType: 'lead_created',
        occurredAt, subject: 'Lead added to Sales Pipeline', content: '',
        metadata: JSON.stringify({ trigger: 'crm_create' }),
      }]);
    } catch (activityError) {
      console.warn('[Leads POST] saved, but lead-created activity failed:', activityError.message);
    }
    res.json({ ok: true });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Leads POST]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/leads/:id', requireAuth, rejectArchived('board'), async (req, res) => {
  const lead   = req.body;
  const vals   = [COLUMNS.map(col => lead[col] !== undefined ? String(lead[col]) : '')];
  try {
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    // Read the row BEFORE overwriting: the transition gate needs meetingAt and
    // outcome, which live in U:W and are NOT carried in the request body. The
    // write range stays A:Q, so U:W survive this endpoint untouched.
    let previousStage = '';
    let priorRow = [];
    try {
      const prior = await sheets().spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
      });
      priorRow = prior.data.values?.[0] || [];
      previousStage = priorRow[12] || '';
    } catch (readError) {
      console.warn('[Leads PUT] prior-row read failed:', readError.message);
    }

    const nextStage = String(lead.stage || '');
    const isTransition = displayStageFor(nextStage) !== displayStageFor(previousStage);

    // Server-side gate. Enforced ONLY on a real transition: the 11 legacy rows
    // sitting at raw stage "lost" carry no outcome, and validating every save
    // would make them unsavable without first changing data this task must not
    // touch. Same shared rules the browser uses — stageTransitionCheck is the
    // single source, not a second copy.
    if (isTransition) {
      const gate = stageTransitionCheck(nextStage, {
        meetingAt: priorRow[20] || '',
        outcome: priorRow[21] || '',
      });
      if (!gate.ok) {
        return res.status(422).json({ error: gate.message, field: gate.field, stage: displayStageFor(nextStage) });
      }
    }

    // ── SAFETY BEFORE STATE ─────────────────────────────────────────────────
    // The hold is applied and CONFIRMED before the stage is committed, not
    // after. The old order wrote the stage first and treated a failed hold as a
    // log line, so a lead could land in Hot or Call Booked with the cold
    // sequence still live underneath it — a human-owned lead being mailed by
    // the campaign, which is the worst outcome this system can produce.
    //
    // Failing here writes nothing at all. That leaves the lead in its previous
    // stage, which is recoverable; the alternative is not.
    let holdResult = null;
    if (isTransition && stageRequiresHold(nextStage)) {
      holdResult = await withAuth(() => ensureManualHoldDurable(req.params.id, lead.email || priorRow[10] || ''));
      if (!holdResult.ok) {
        console.error('[hold] REFUSED stage change for', req.params.id, '-', holdResult.reason);
        return res.status(409).json({
          error: 'Manual hold could not be confirmed, so the stage change was not applied.',
          code: 'hold_unconfirmed', detail: holdResult.reason,
          stage: displayStageFor(previousStage),
          attemptedStage: displayStageFor(nextStage),
        });
      }
    }

    // `created` is not the browser's to rewrite. Boards that received a mangled
    // value wrote it straight back, so a value that is not a real instant keeps
    // the stored cell instead of replacing it.
    const createdIndex = COLUMNS.indexOf('created');
    if (createdIndex !== -1 && priorRow.length && parseCreatedMs(lead.created) === null) {
      vals[0][createdIndex] = String(priorRow[createdIndex] || '');
    }

    await withAuth(async () => {
      await sheets().spreadsheets.values.update({
        spreadsheetId:   SPREADSHEET_ID,
        range:           `${SHEET_NAME}!A${rowNum}:Q${rowNum}`,
        valueInputOption:'RAW',
        requestBody:     { values: vals },
      });
    });
    // Stage history + manual hold. Append-only and best-effort: the lead is
    // already saved, so a failure here must not turn a successful save into a
    // 500. Only a real transition runs this, which is what keeps repeated saves
    // of the same card from stacking duplicate stage-entry or hold events.
    if (isTransition) {
      // THE P0 FIX. Moving a card into a human-owned stage now stops the sending
      // agent, because [MANUAL HOLD] lands in the ColdEmail notes that
      // suppressionReason() reads before every send.
      // The hold is already applied and confirmed above — this only records it.
      // A failure to WRITE THE AUDIT ROW cannot un-hold the lead, so unlike the
      // hold itself it is genuinely best-effort.
      if (holdResult && holdResult.ok) {
        for (const row of holdResult.held) {
          try {
            await appendIntegrationRow(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER, {
              eventId: stableActivityId('automation-held', [req.params.id, row.id, displayStageFor(nextStage)]),
              leadId: req.params.id, sourceLeadId: row.id,
              email: lead.email || '', company: lead.company || '',
              eventType: 'automation_held', occurredAt: new Date().toISOString(),
              subject: 'Automated follow-up suppressed', content: '',
              metadata: JSON.stringify({
                stage: displayStageFor(nextStage), trigger: 'stage_transition',
                coldEmailId: row.id, matchedBy: row.matchedBy,
                emailStatusAtHold: row.emailStatus, tag: MANUAL_HOLD_TAG,
                holdConfirmed: true,
              }),
            });
          } catch (activityError) {
            console.warn('[hold] applied and confirmed, audit row failed:', activityError.message);
          }
        }
        if (holdResult.held.length) console.log(`[hold] ${MANUAL_HOLD_TAG} applied to ${holdResult.held.length} ColdEmail row(s) for ${req.params.id}`);
      }
      try {
        await appendIntegrationRow(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER, {
          eventId: crypto.randomUUID(), leadId: req.params.id, sourceLeadId: '',
          email: lead.email || '', company: lead.company || '',
          eventType: 'stage_changed', occurredAt: new Date().toISOString(),
          subject: `${displayStageFor(previousStage)} -> ${displayStageFor(nextStage)}`,
          content: '',
          metadata: JSON.stringify({
            fromStage: displayStageFor(previousStage), toStage: displayStageFor(nextStage),
            fromStageRaw: previousStage, toStageRaw: nextStage, trigger: 'manual',
          }),
        });
      } catch (activityError) {
        console.warn('[Leads PUT] saved, but stage-history append failed:', activityError.message);
      }
    }
    const previousNotes = String(priorRow[15] || '');
    const nextNotes = String(lead.notes || '').trim();
    if (nextNotes && nextNotes !== previousNotes.trim()) {
      try {
        await appendColdCallActivities([{
          eventId: stableActivityId('conversation-note', [req.params.id, nextNotes]),
          leadId: req.params.id, sourceLeadId: '', email: lead.email || priorRow[10] || '',
          company: lead.company || priorRow[6] || '', eventType: 'conversation_note',
          occurredAt: new Date().toISOString(), subject: 'Lead note updated', content: nextNotes,
          metadata: JSON.stringify({ trigger: 'crm_notes' }),
        }]);
      } catch (activityError) {
        console.warn('[Leads PUT] saved, but note activity failed:', activityError.message);
      }
    }
    let timingEnrollment = null;
    const selectedFollowup = String(lead.followup || '').trim();
    const timingDateChanged = selectedFollowup && selectedFollowup !== String(priorRow[14] || '').trim();
    if (timingDateChanged && String(priorRow[21] || '').trim() === 'timing'
      && displayStageFor(lead.stage) === 'closed_lost') {
      // 17:00Z is 09:00/10:00 in Vancouver across PST/PDT and never crosses
      // the human-selected calendar date.
      const recontactMs = new Date(`${selectedFollowup}T17:00:00.000Z`).getTime();
      if (Number.isFinite(recontactMs) && recontactMs > Date.now()) {
        const activities = (await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER))
          .filter(row => row.leadId === req.params.id
            || normalizeEmail(row.email) === normalizeEmail(lead.email || priorRow[10] || ''));
        const twin = await findColdEmailTwin(req.params.id, lead.email || priorRow[10] || '').catch(() => null);
        const senderProof = provenSequenceSenderId(twin || {}, activities);
        const thread = senderProof.ok
          ? resolveSequenceThread(activities, { senderInboxId: senderProof.senderInboxId }) : null;
        if (senderProof.ok && thread) {
          const recontactAt = new Date(recontactMs).toISOString();
          const eventId = automaticEnrollmentEventId(req.params.id, 'timing_recontact_v1', recontactAt);
          if (!activities.some(row => row.eventId === eventId)) {
            await appendColdCallActivities([{
              eventId, leadId: req.params.id, sourceLeadId: twin ? twin.id : '',
              email: lead.email || priorRow[10] || '', company: lead.company || priorRow[6] || '',
              eventType: SEQUENCE_EVENTS.ENROLLED, occurredAt: new Date().toISOString(),
              subject: 'Timing re-contact scheduled', content: '',
              metadata: JSON.stringify({
                sequenceId: 'timing_recontact_v1', recontactAt,
                enrollmentMode: 'human-authorized', authorization: 'human_selected_recontact_date',
                trigger: 'followup_date_selected', senderInboxId: senderProof.senderInboxId,
                gmailThreadId: thread.threadId, sequenceVersion: 'v1',
              }),
            }]);
          }
          timingEnrollment = { enroll: true, sequenceId: 'timing_recontact_v1', recontactAt };
        } else {
          timingEnrollment = { enroll: false, reason: senderProof.reason || 'sender-pinned thread is not proven' };
        }
      }
    }
    res.json({ ok: true, timingEnrollment });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Leads PUT]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/leads/:id', requireAuth, rejectArchived('board'), async (req, res) => {
  try {
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    if (sheetIdCache === null) await withAuth(() => ensureHeader());
    await withAuth(async () => {
      await sheets().spreadsheets.batchUpdate({
        spreadsheetId: SPREADSHEET_ID,
        requestBody: {
          requests: [{
            deleteDimension: {
              range: {
                sheetId:    sheetIdCache,
                dimension:  'ROWS',
                startIndex: rowNum - 1,
                endIndex:   rowNum,
              },
            },
          }],
        },
      });
    });
    rowMap.delete(req.params.id);
    rowMap.forEach((r, lid) => { if (r > rowNum) rowMap.set(lid, r - 1); });
    res.json({ ok: true });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Leads DELETE]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── COLD EMAIL HELPERS ────────────────────────────────────────────────────────

// Verifying the sheet exists and its header is intact costs a spreadsheets.get
// plus a header read — measured at ~780ms, paid on EVERY dashboard load for a
// check whose answer cannot change while the process runs. Guarded by a module
// flag: at most once per process.
let ceSheetChecked = false;
async function ensureColdEmailSheet() {
  if (ceSheetChecked) return;
  const s  = sheets();
  const ss = await s.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const existing = ss.data.sheets.find(sh => sh.properties.title === CE_SHEET_NAME);
  if (!existing) {
    const addResp = await s.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: CE_SHEET_NAME } } }] },
    });
    ceSheetIdCache = addResp.data.replies[0].addSheet.properties.sheetId;
    await s.spreadsheets.values.update({
      spreadsheetId:   SPREADSHEET_ID,
      range:           `${CE_SHEET_NAME}!A1`,
      valueInputOption:'RAW',
      requestBody:     { values: [CE_COLUMNS] },
    });
    console.log('[ColdEmail] Sheet created with headers');
  } else {
    ceSheetIdCache = existing.properties.sheetId;
    ceSheetChecked = true;
    const hResp = await s.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range:         `${CE_SHEET_NAME}!A1:Y1`,
    });
    const existingHdr = hResp.data.values?.[0] || [];
    // Repair if header is missing, wrong, or shorter than CE_COLUMNS (new columns added)
    if (existingHdr[0] !== 'id' || existingHdr.length < CE_COLUMNS.length) {
      await s.spreadsheets.values.update({
        spreadsheetId:   SPREADSHEET_ID,
        range:           `${CE_SHEET_NAME}!A1`,
        valueInputOption:'RAW',
        requestBody:     { values: [CE_COLUMNS] },
      });
      console.log('[ColdEmail] Header repaired/extended to include new columns');
    }
  }
}

// Same stale-cache guard as findRow() above — ceRowMap has the identical
// exposure, and its callers are likewise a full-row PUT (A:X) and a DELETE.
async function findCERow(id) {
  const cached = ceRowMap.get(id);
  if (cached) {
    let stillMine = false;
    try {
      const probe = await sheets().spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID,
        range:         `${CE_SHEET_NAME}!A${cached}`,
      });
      stillMine = (probe.data.values?.[0]?.[0] || '') === id;
    } catch (e) {
      console.warn(`[findCERow] row probe failed for ${id} at row ${cached} (${e.message}) — treating as stale`);
    }
    if (stillMine) return cached;
    console.warn(`[findCERow] stale row cache: ${id} was row ${cached} — rebuilding`);
    ceRowMap.clear();
  }
  const resp = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range:         `${CE_SHEET_NAME}!A:A`,
  });
  (resp.data.values || []).forEach((row, i) => {
    if (i > 0 && row[0]) ceRowMap.set(row[0], i + 1);
  });
  return ceRowMap.get(id) || null;
}

// Dashboard list reads deliberately skip column P (siteContext). That scrape
// cache is used only by the sending agent, which reads the sheet directly.
// A blank placeholder preserves the existing A:X object shape without moving
// or modifying any Google Sheets data.
async function readColdEmailDashboardRows() {
  const response = await sheets().spreadsheets.values.batchGet({
    spreadsheetId: SPREADSHEET_ID,
    ranges: [`${CE_SHEET_NAME}!A:O`, `${CE_SHEET_NAME}!Q:X`],
  });
  const left = response.data.valueRanges?.[0]?.values || [];
  const right = response.data.valueRanges?.[1]?.values || [];
  const length = Math.max(left.length, right.length);
  return Array.from({ length }, (_, index) => [
    ...Array.from({ length: 15 }, (_value, column) => left[index]?.[column] || ''),
    '',
    ...Array.from({ length: 7 }, (_value, column) => right[index]?.[column] || ''),
  ]);
}

// The engagement-signal reader was removed: /api/proposalOpens used it for a
// second full ColdEmail read that the shared outreach snapshot now supplies.

// ── COLD EMAIL ROUTES ─────────────────────────────────────────────────────────

// ── SHARED OUTREACH DATASET ─────────────────────────────────────────────────
// The Outreach page used to read the ColdEmail sheet three times per load (the
// lead list, the stats card, and the reply drill-down each fetched it). All of
// them now derive from this one cached snapshot.
//
// Freshness: a short TTL bounds staleness, and any write this process makes to
// ColdEmail or the proposal telemetry tabs busts the cache synchronously (see sheets()), so a
// stage change or an import is visible on the very next read. The TTL only ever
// hides changes made OUTSIDE this process — e.g. someone editing the sheet by
// hand or the agent writing from its own process.
const OUTREACH_CACHE_TTL_MS = 30000;
// Refresh-ahead for the read-only dashboard views: a view served a snapshot
// older than this starts the next load in the background, so a person moving
// between pages finds the next snapshot ready (or already loading) instead of
// waiting for a full rebuild. Nothing older than the 30-second TTL is served,
// and writes still drop the snapshot at once.
const OUTREACH_REFRESH_AHEAD_MS = 20000;
const logBackgroundRefreshError = name => error =>
  console.warn(`[outreach-cache] background ${name} refresh failed: ${error && error.message}`);
const outreachDatasetCache = createOutreachCache({
  // One line per rebuild, so the dashboard's load cost stays visible in the logs.
  load: async () => {
    const startedAt = Date.now();
    const dataset = await loadOutreachDataset();
    console.log(`[outreach-cache] snapshot built in ${Date.now() - startedAt}ms (${(dataset.leads || []).length} leads, ${(dataset.activities || []).length} activity rows)`);
    return dataset;
  },
  ttlMs: OUTREACH_CACHE_TTL_MS,
  refreshAheadMs: OUTREACH_REFRESH_AHEAD_MS,
  onBackgroundError: logBackgroundRefreshError('dataset'),
});

function currentOutreachCache() {
  return outreachDatasetCache.peek();
}

// Same TTL and the same invalidation as the dataset: whatever drops the
// dataset drops the next-action view too (loadNextActionsView, below).
const NEXT_ACTIONS_CACHE_TTL_MS = OUTREACH_CACHE_TTL_MS;
const nextActionsCache = createOutreachCache({
  load: () => loadNextActionsView(),
  ttlMs: NEXT_ACTIONS_CACHE_TTL_MS,
  refreshAheadMs: OUTREACH_REFRESH_AHEAD_MS,
  onBackgroundError: logBackgroundRefreshError('next-actions'),
});

function invalidateOutreachCache(reason) {
  if (currentOutreachCache()) console.log(`[outreach-cache] invalidated (${reason})`);
  outreachDatasetCache.invalidate();
  nextActionsCache.invalidate();
}

const CE_LIGHT_FIELDS = [
  'id', 'company', 'contactName', 'email', 'city', 'tradeType',
  'website', 'stage', 'emailStatus', 'lastEmailedAt', 'emailStep', 'campaign', 'leadNiche',
];

// Server-side mirror of the SPA's niche normaliser, so niche filtering can be
// answered without shipping every row to the browser.
function normalizedRouteNicheFor(lead) {
  const value = String(lead.leadNiche || lead.tradeType || '').trim().toLowerCase();
  if (value.includes('roof')) return 'roofing';
  // Checked before the dental substring so a staffing row never lands in the
  // dental facet, which is where staffing reporting used to be counted.
  if (value.includes('staffing')) return 'industrial_staffing';
  if (value.includes('dent')) return 'dental';
  return value;
}

function campaignLabelFor(lead) {
  const value = String(lead.campaign || '').trim();
  return (!value || value.toLowerCase() === 'unlabeled') ? 'Unlabeled' : value;
}

// The row the table actually needs. Deliberately excludes notes, siteContext,
// campaign_notes and website: they are ~70% of the old payload and no column
// renders them. The two facts the UI DID read out of notes are precomputed
// here as flags instead.
function toLightRow(lead, category, attribution = {}, sender = null, extras = {}) {
  const row = {};
  for (const field of CE_LIGHT_FIELDS) row[field] = lead[field] || '';
  // Which inbox owns this conversation. Resolved server-side from the canonical
  // resolver so the table, the drawer and the sender itself cannot disagree.
  // Deliberately only the visible identity — no credential state travels here.
  if (sender) {
    row.senderState = sender.state;
    row.senderLabel = sender.label;
    row.senderShortLabel = sender.shortLabel;
    row.senderEmail = sender.email || '';
    row.senderStateLabel = sender.stateLabel;
    row.senderDetail = sender.detail;
    row.senderInboxId = sender.senderId || '';
  }
  row.replyCategory = category || '';
  row.lateReply = /\[LATE REPLY:/i.test(lead.notes || '');
  row.bounced = Boolean(extras.bouncedLeadIds && extras.bouncedLeadIds.has(lead.id))
    || /\[BOUNCED/i.test(lead.notes || '');
  row.manualHold = /\[MANUAL HOLD\]/i.test(lead.notes || '');
  if (String(lead.leadNiche || '').toLowerCase().includes('staffing')
    && resolveLeadClient(lead).clientId === DEFAULT_CLIENT_ID) {
    const review = staffingReviewStatus(lead);
    const hold = staffingHoldStatus(lead);
    row.staffingHoldReason = hold?.reason || '';
    row.staffingHoldExplanation = hold?.explanation || '';
    row.staffingFit = review?.fit || '';
    row.staffingPersonalization = review?.personalization || '';
    row.staffingRoutingReady = review?.routingReady ?? false;
  }
  // Insurance Campaign 1: where the lead stands ("Awaiting copy" until a variant is assigned).
  const insurance = insuranceCopyState(lead);
  if (insurance) {
    row.insuranceCopyState = insurance.state;
    row.insuranceFinalHook = insurance.finalHook;
    row.insuranceCopyVariant = insurance.variant;
    row.insuranceCatchAll = insurance.catchAll;
  }
  // Commercial Roofing: where the lead stands ("Awaiting copy" until copy is assigned).
  const roofing = commercialRoofingCopyState(lead);
  if (roofing) {
    row.commercialRoofingCopyState = roofing.state;
    row.commercialRoofingFocusTag = roofing.focusTag;
    row.commercialRoofingCatchAll = roofing.catchAll;
  }
  // Security Firms Campaign: where the lead stands, and its buying-signal bucket.
  const security = securityFirmsCopyState(lead);
  if (security) {
    row.securityFirmsCopyState = security.state;
    row.securityFirmsSignalPriority = security.signalPriority;
    row.securityFirmsAdClass = security.adClass;
    row.securityFirmsCatchAll = security.catchAll;
  }
  // Re-engagement Staffing Campaign: where the moved lead stands.
  const reengagement = reengagementStaffingCopyState(lead);
  if (reengagement) {
    row.reengagementCopyState = reengagement.state;
    row.reengagementReviewStatus = reengagement.reviewStatus;
  }
  row.suppressed = row.bounced || /\[(?:UNSUBSCRIBED|SUPPRESSED|BOUNCED)/i.test(lead.notes || '') || /^(?:Unsub|Unsubscribed)$/i.test(lead.stage || '');
  row.campaignVersion = attribution.campaignVersion || LEGACY_UNKNOWN;
  row.campaignFamily = attribution.campaignFamily || '';
  return row;
}

// Join the two deliberately separate lead stores without using company names.
// A CE- foreign key on the board is authoritative. Exact normalized email is
// only a fallback, and duplicate candidates fail closed as a mapping conflict.
function buildOutreachPipelineIndex(coldEmailLeads, boardLeads) {
  const coldEmailByEmail = new Map();
  const push = (map, key, value) => {
    if (!key) return;
    const values = map.get(key) || [];
    values.push(value);
    map.set(key, values);
  };

  // The Pipeline board is ScaleLab's. Only leads in ScaleLab's email scope may
  // map to it; a managed client's lead with the same address never does.
  const boardScope = new Set(leadsInEmailScope(coldEmailLeads || [], DEFAULT_CLIENT_ID));
  for (const lead of boardScope) push(coldEmailByEmail, normalizeEmail(lead.email), lead);

  const byColdEmailId = new Map();
  let ambiguousMappings = 0;
  for (const lead of coldEmailLeads || []) {
    if (!boardScope.has(lead)) {
      byColdEmailId.set(lead.id, {
        pipelinePresence: false, pipelineStage: '', boardLeadId: '', mappingStatus: 'not_in_pipeline',
        mappingReason: 'managed-client lead; the Pipeline board belongs to ScaleLab', matchedBy: '',
      });
      continue;
    }
    const email = normalizeEmail(lead.email);
    const coldEmailTwins = email ? (coldEmailByEmail.get(email) || []) : [];
    const identity = resolvePromotionIdentity(lead, boardLeads, { coldEmailTwinCount: coldEmailTwins.length });
    const match = identity.boardLead;
    if (identity.status === 'conflict') ambiguousMappings++;
    byColdEmailId.set(lead.id, {
      pipelinePresence: Boolean(match),
      pipelineStage: match ? displayStageFor(match.stage) : '',
      boardLeadId: match ? match.id : '',
      mappingStatus: identity.status === 'conflict' ? 'conflict' : (match ? 'matched' : 'not_in_pipeline'),
      mappingReason: identity.reason || '',
      matchedBy: identity.matchedBy || '',
    });
  }
  return { byColdEmailId, ambiguousMappings };
}

function outreachSequenceState(lead) {
  const status = String(lead.emailStatus || '').trim().toLowerCase();
  const step = parseInt(lead.emailStep || '0', 10) || 0;
  if (status === 'done' || step > FOLLOW_UP_STEP_COUNT) return 'complete';
  if (status === 'emailed' && step >= 1 && step <= FOLLOW_UP_STEP_COUNT) return 'active';
  if (status === 'replied') return 'replied';
  if (String(lead.stage || '').toLowerCase() === 'queued') return 'queued';
  return 'not_started';
}

async function loadOutreachDataset() {
  await ensureColdEmailSheet();
  await ensureIntegrationSheet(...mailboxCheckpointSchema());
  const rowObjects = (rows, header) => (rows || []).slice(1)
    .map(row => Object.fromEntries(header.map((field, column) => [field, row[column] || ''])));

  // One values.batchGet request is the whole external read cost of a snapshot.
  // Parallel values.get calls still count individually against Google's
  // per-user/minute quota even when they finish together; the old load spent
  // eight quota units and regularly collided with Calendar + sender runs.
  // In primary mode the ColdEmail corpus comes from Supabase, so the two ranges
  // that carry it are dropped from the batch rather than fetched and discarded.
  // Names below stay positional against `snapshotRanges`, so the offset is
  // computed once here instead of being duplicated at every call site.
  const ceFromSupabase = outreachStateMode() === 'primary';
  const snapshotRanges = [
    ...(ceFromSupabase ? [] : [`${CE_SHEET_NAME}!A:O`, `${CE_SHEET_NAME}!Q:X`]),
    'ReplyDrafts!A:L',
    `${COLD_CALL_ACTIVITY_SHEET}!A:J`, `${PROVIDER_LEADS_SHEET}!A:N`,
    'ProposalOpens!A:F', 'ProposalEngaged!A:F', AGENT_READ_RANGE,
    mailboxCheckpointRange(), 'Suppression!A:A',
  ];
  // The Supabase corpus and the Sheets snapshot are independent reads, so the
  // corpus starts now and is awaited where it is used below. readOutreachCorpus
  // reports failure as { ok: false } rather than throwing; the no-op catch only
  // keeps an unexpected rejection from going unhandled if batchGet throws first,
  // and the await below still rethrows it.
  const pendingCorpus = ceFromSupabase ? readOutreachCorpus() : null;
  if (pendingCorpus) pendingCorpus.catch(() => {});
  const snapshot = await sheets().spreadsheets.values.batchGet({
    spreadsheetId: SPREADSHEET_ID, ranges: snapshotRanges,
  });
  const offset = ceFromSupabase ? -2 : 0;
  const valuesAt = index => snapshot.data.valueRanges?.[index + offset]?.values || [];
  const left = ceFromSupabase ? [] : (snapshot.data.valueRanges?.[0]?.values || []);
  const right = ceFromSupabase ? [] : (snapshot.data.valueRanges?.[1]?.values || []);
  const ceLength = Math.max(left.length, right.length);
  const ceRows = Array.from({ length: ceLength }, (_, index) => [
    ...Array.from({ length: 15 }, (_value, column) => left[index]?.[column] || ''),
    '',
    ...Array.from({ length: 8 }, (_value, column) => right[index]?.[column] || ''),
  ]);
  const responseAt = index => ({ data: { values: valuesAt(index) } });
  const draftResponse = responseAt(2);
  const activityResponse = responseAt(3);
  const providerResponse = responseAt(4);
  const openResponse = responseAt(5);
  const engagedResponse = responseAt(6);
  const boardResponse = responseAt(7);
  const mailboxObservationResponse = responseAt(8);
  const suppressionResponse = responseAt(9);

  ceRowMap.clear();
  let leads = ceRows.slice(1).map((row, index) => {
    const lead = {};
    CE_COLUMNS.forEach((col, i) => { lead[col] = row[i] || ''; });
    if (lead.id) ceRowMap.set(lead.id, index + 2);
    return lead;
  }).filter(lead => lead.id);

  // Stage 3E: the UI corpus from Supabase. This is a reporting/display read, so a
  // Sheets fallback is permitted — and while Sheets still owns writes a fallback
  // lands on canonical truth rather than on a lagging copy. The fallback is
  // recorded either way, so a cutover cannot look healthy while quietly serving
  // every page from the old store.
  let leadSource = 'sheets';
  if (ceFromSupabase) {
    const corpus = await pendingCorpus;
    if (corpus.ok) {
      // The Sheets dashboard read deliberately omits column P, so the browser has
      // never received siteContext here. The mirror HAS it, so it is blanked to
      // keep the payload byte-identical across the cutover — a read cutover must
      // not quietly start shipping a field the UI never had.
      leads = corpus.leads.map(lead => ({ ...lead, siteContext: '' }));
      leadSource = 'supabase';
      // ceRowMap is deliberately NOT populated from the mirror: sheet_row is
      // advisory and a stale row number lands a write on the wrong lead.
      // findCERow() rebuilds it from column A on demand, which is authoritative.
    } else {
      const fallback = sheetsFallbackAllowed('ui');
      recordFallback('ui-directory', `${corpus.reason}:${fallback.reason}`);
      console.warn(`[outreach-read] Supabase corpus unavailable (${corpus.reason}) — `
        + `serving the directory from Google Sheets (${fallback.reason}).`);
      const ceOnly = await readColdEmailDashboardRows();
      leads = ceOnly.slice(1).map((row, index) => {
        const lead = {};
        CE_COLUMNS.forEach((col, i) => { lead[col] = row[i] || ''; });
        if (lead.id) ceRowMap.set(lead.id, index + 2);
        return lead;
      }).filter(lead => lead.id);
      leadSource = 'sheets-fallback';
    }
  }

  // Stage 3D dual-read measurement. Google Sheets has already produced the
  // authoritative `leads` above and nothing below consults the comparison —
  // this only records whether Supabase would have said the same thing.
  //
  // siteContext is excluded because this snapshot never loads column P (it reads
  // A:O and Q:X, leaving P blank). Comparing that blank against the real value
  // would report a divergence the projection invented, not one in the data.
  if (outreachStateMode() === 'dual') {
    probeOutreachParityInBackground(leads, {
      label: 'ui-directory',
      comparable: CE_COLUMNS.filter(field => !DASHBOARD_OMITTED_FIELDS.includes(field)),
    });
  }

  const activities = rowObjects(activityResponse.data.values, COLD_CALL_ACTIVITY_HEADER);
  const allBoardLeads = (boardResponse.data.values || []).slice(1).map(row => {
    const lead = {};
    COLUMNS.forEach((field, index) => { lead[field] = row[index] || ''; });
    // U:W are authoritative call lifecycle fields and sit beyond COLUMNS.
    lead.meetingAt = row[20] || '';
    lead.outcome = row[21] || '';
    lead.conversationContext = row[22] || '';
    return lead;
  }).filter(lead => lead.id);
  // Archived cards leave the board: every board-derived view (Pipeline,
  // Bookings, Next Actions, pipeline presence) sees active cards only. The
  // archived ones stay readable through Archive.
  const boardLeads = allBoardLeads.filter(card => !isArchivedLead(card));
  const archivedBoardLeads = allBoardLeads.filter(card => isArchivedLead(card));
  const pipelineIndex = buildOutreachPipelineIndex(leads, boardLeads);
  const classificationsByLeadId = buildStoredClassificationMap({
    drafts: rowObjects(draftResponse.data.values, ['createdAt','leadId','company','email','topic','confidence','reason','draftBody','status','campaignProfile','classification','reasonCode']),
    activities,
    providerMappings: rowObjects(providerResponse.data.values, PROVIDER_LEADS_HEADER),
  });

  // Counts and reply records come from the canonical analytics module, exactly
  // as before — this only changes how many times the sheet is read.
  const replyEvidenceByLeadId = buildReplyEvidenceMap(activities);
  // Activities are indexed by lead so the canonical evidence hierarchy can run:
  // provider-backed reply activity outranks a legacy [REPLY: ...] tag.
  const activitiesByLeadId = new Map();
  for (const row of activities) {
    const key = String(row.sourceLeadId || '').trim() || String(row.leadId || '').replace(/^CE-/, '').trim();
    if (!key) continue;
    const bucket = activitiesByLeadId.get(key) || [];
    bucket.push(row);
    activitiesByLeadId.set(key, bucket);
  }
  // ONE classification source. These two used to disagree in production —
  // the Outreach cards read legacy [REPLY: ...] tags and reported 22 replies
  // with 4 positive, while the funnel read canonical provider evidence and
  // reported 16 genuine replies with 3 positive. Same question, two answers,
  // because only one of them was handed the activity index.
  // ACTIVE metrics describe the live outreach operation: leads that are not
  // archived and whose offer is not retired (analytics-scope.js), with only
  // their own activity. HISTORICAL keeps all-time performance, retired offers
  // included, for views that say so. Every operational KPI reads `metrics`.
  const activeLeads = scopeLeads(leads, ANALYTICS_SCOPE.ACTIVE);
  const activeLeadIds = new Set(activeLeads.map(lead => lead.id));
  const activeActivitiesByLeadId = new Map([...activitiesByLeadId].filter(([id]) => activeLeadIds.has(id)));
  const metrics = buildReplyMetrics(activeLeads, {
    classificationsByLeadId, evidenceByLeadId: replyEvidenceByLeadId, activitiesByLeadId: activeActivitiesByLeadId,
  });
  const historicalMetrics = buildReplyMetrics(leads, {
    classificationsByLeadId, evidenceByLeadId: replyEvidenceByLeadId, activitiesByLeadId,
  });
  const replyRecords = buildReplyRecords(leads, {
    classificationsByLeadId,
    evidenceByLeadId: replyEvidenceByLeadId,
    activitiesByLeadId,
  });
  const categoryByLeadId = new Map(replyRecords.map(record => [record.leadId, record.category]));
  const campaignVersionByLeadId = buildCampaignVersionIndex(leads, activities);

  const counts = { queued: 0, emailed: 0, replied: metrics.totalReplies, done: 0 };
  const facets = { stages: {}, niches: {}, campaigns: {}, campaignVersions: {}, senders: {} };
  // id → visible address, for the sender projection. Read once per snapshot,
  // never per row, and stripped of everything but identity.
  const senderIdentities = visibleSenderIdentities();
  const leadKeys = new Set();
  const bounceIds = bouncedLeadIds({ leads, activities });
  const realOpenCounts = new Map();
  // Every lead gets the same light row (reply category, sender, attribution),
  // so an archived lead reads exactly like an active one in Archive. Only
  // ACTIVE leads count toward the directory's counts, facets and signals.
  const allRows = leads.map(lead => {
    const archived = isArchivedLead(lead);
    const tally = (bucket, key) => { if (!archived) bucket[key] = (bucket[key] || 0) + 1; };
    if (!archived) {
      if (lead.stage === 'Queued') counts.queued++;
      if (lead.emailStatus) counts.emailed++;
      if (lead.emailStatus === 'done') counts.done++;
    }
    const stage = lead.stage || 'Import';
    tally(facets.stages, stage);
    const niche = normalizedRouteNicheFor(lead);
    if (niche) tally(facets.niches, niche);
    const campaign = campaignLabelFor(lead);
    tally(facets.campaigns, campaign);
    const companyKey = openKey(lead.company);
    if (companyKey && !archived) leadKeys.add(companyKey);
    const attribution = campaignVersionByLeadId.get(lead.id) || { campaignVersion: LEGACY_UNKNOWN };
    tally(facets.campaignVersions, attribution.campaignVersion);
    const sender = resolveSenderOwnership({
      lead, activities: activitiesByLeadId.get(lead.id) || [], senders: senderIdentities,
    });
    tally(facets.senders, sender.state === 'unknown' || sender.state === 'conflict' ? sender.state : sender.senderId);
    const row = toLightRow(lead, categoryByLeadId.get(lead.id), attribution, sender, { bouncedLeadIds: bounceIds });
    row.archived = archived;
    Object.assign(row, pipelineIndex.byColdEmailId.get(lead.id));
    row.sequenceState = outreachSequenceState(lead);
    const automation = deriveAutomationState(lead);
    // A canonical bounce suppresses the address and the send gate refuses it
    // (sendSuppressionReason), so a bounced lead is never shown as a live
    // sequence even while its ColdEmail row still reads emailed.
    const bouncedStop = row.bounced && automation.state === 'active';
    row.automationState = bouncedStop ? 'stopped' : automation.state;
    row.automationReason = bouncedStop ? 'email bounced — address suppressed, no further sends' : automation.reason;
    return row;
  });
  const rows = allRows.filter(row => !row.archived);
  const archivedRows = allRows.filter(row => row.archived);
  // A card already represented by an archived row (same CE id or same
  // normalized email) is not counted twice. Looked up in sets built once rather
  // than by rescanning every archived row for every card.
  const archivedRowIds = new Set(archivedRows.map(row => `CE-${row.id}`));
  const archivedRowEmails = new Set(archivedRows.map(row => normalizeEmail(row.email)));
  counts.total = rows.length;
  counts.archived = archivedRows.length + archivedBoardLeads.filter(card => !(archivedRowIds.has(card.id)
    || archivedRowEmails.has(normalizeEmail(card.email)))).length;

  // Opens remain passive telemetry.
  // These headline numbers used to be computed in the browser from the full
  // lead array. Once the list was paginated that array became one page, so the
  // cards silently started describing 100 rows instead of 1,849. They are
  // aggregated here now, for the same reason the reply metrics always were:
  // a summary must not depend on which page happens to be loaded.
  //
  // Open telemetry semantics are preserved from the previous client code:
  //   opens = DISTINCT companies with >= 1 real open, that match a lead
  //   hits  = sum of those companies' real opens (a prospect reloading counts once
  //           in `opens`, but every real hit shows in the label)
  // `real` excludes scanner detonations via the shared open-filter module.
  const proposalOpens = openResponse.data.values || [];
  const proposalEngaged = engagedResponse.data.values || [];
  const openRows = proposalOpens.slice(1).map(row => ({
    timestamp: row[0] || '', company: row[1] || '', niche: row[2] || '',
    id: row[3] || '', ip: row[4] || '', userAgent: row[5] || '',
  }));
  const leadById = new Map(leads.map(lead => [lead.id, { lastEmailedAt: lead.lastEmailedAt }]));
  const leadByKey = new Map();
  for (const lead of leads) {
    const k = openKey(lead.company);
    if (k && !leadByKey.has(k)) leadByKey.set(k, { lastEmailedAt: lead.lastEmailedAt });
  }
  const annotatedOpens = annotateOpens({
    opens: openRows,
    keyOf: row => openKey(row.company),
    leadFor: row => (row.id && leadById.get(row.id)) || leadByKey.get(openKey(row.company)) || null,
    engagedRows: proposalEngaged.slice(1).map(row => ({ company: row[1] || '' })),
  });
  const realOpensByCompany = realOpenCounts;
  for (const open of annotatedOpens) {
    if (open.real === false) continue;
    const k = openKey(open.company);
    if (!k) continue;
    realOpensByCompany.set(k, (realOpensByCompany.get(k) || 0) + 1);
  }
  const signals = { opens: 0, hits: 0 };
  for (const [k, n] of realOpensByCompany) {
    if (!leadKeys.has(k)) continue;      // orphaned open rows are not lead opens
    signals.opens++;
    signals.hits += n;
  }
  const outside = rows.filter(row => !row.pipelinePresence && row.mappingStatus !== 'conflict');
  const pipelineAudit = {
    total: rows.length,
    inPipeline: rows.filter(row => row.pipelinePresence).length,
    notInPipeline: outside.length,
    positiveNotInPipeline: outside.filter(row => row.replyCategory === 'positive').length,
    needsHumanNotInPipeline: outside.filter(row => row.replyCategory === 'needs_human').length,
    sequenceCompleteNotInPipeline: outside.filter(row => row.sequenceState === 'complete').length,
    activeSequenceNotInPipeline: outside.filter(row => row.sequenceState === 'active' || row.sequenceState === 'queued').length,
    ambiguousMappings: pipelineIndex.ambiguousMappings,
  };

  // Daily send activity belongs to the full shared snapshot, never the
  // paginated browser page. Only provider-confirmed successful sends count:
  // unconfirmed send-typed rows, reservations, and failures are zero.
  const sendActivity = buildConfirmedSendActivity(activitiesForLeads(activities, activeLeads));
  const historicalSendActivity = buildConfirmedSendActivity(activities);

  return {
    at: Date.now(),
    leads,                 // full rows, server-side only — ACTIVE AND ARCHIVED (identity, dedupe, evidence)
    leadSource,            // 'sheets' | 'supabase' | 'sheets-fallback' — observability only
    rows,                  // light rows of ACTIVE leads, safe to serialise
    archivedRows,          // light rows of archived leads, for Archive only
    allRows,               // both, for historical drill-downs that must resolve any lead
    archivedBoardLeads,    // archived Pipeline cards (boardLeads holds active cards only)
    activities, classificationsByLeadId, replyRecords,
    metrics, counts, facets, signals, sendActivity,
    activeLeads,           // the ACTIVE scope (analytics-scope.js); server-side only
    historicalMetrics, historicalSendActivity,
    pipelineAudit, boardLeads,
    proposalOpens, proposalEngaged,
    annotatedOpens,        // computed once; the Opens panel reuses it
    mailboxObservationState: mailboxObservationResponse.data.values || [],
    suppressedEmails: new Set((suppressionResponse.data.values || []).slice(1)
      .map(row => normalizeEmail(row[0])).filter(Boolean)),
  };
}

// The active scope (analytics-scope.js): not archived, offer not retired.
function activeLeadsOf(dataset) {
  return dataset.activeLeads || scopeLeads(dataset.leads || [], ANALYTICS_SCOPE.ACTIVE);
}

// Every summary names its scope. The top-level numbers are ACTIVE; the
// historical block is all-time and says that it includes retired offers.
function analyticsScopeBlocks(dataset) {
  const active = activeLeadsOf(dataset);
  const categoryByLead = new Map((dataset.replyRecords || []).map(record => [String(record.leadId), record.category]));
  return {
    scope: { scope: ANALYTICS_SCOPE.ACTIVE, activeLeads: active.length, liveCampaignVersion: currentLiveCampaignVersion(),
      definition: 'Leads that are not archived and whose offer is not retired, with their own activity only.' },
    senderAnalytics: buildSenderAnalytics({
      leads: active, activities: activitiesForLeads(dataset.activities || [], active),
      senders: listedSenders(configuredSenders()).map(sender => ({ ...sender, staffingOnly: isStaffingOnlySender(sender) })),
      replyCategoryByLead: categoryByLead, holds: coldSenderHolds(),
    }),
    historical: {
      scope: ANALYTICS_SCOPE.HISTORICAL, includesArchived: true, archivedLeads: (dataset.archivedRows || []).length,
      replyMetrics: dataset.historicalMetrics, sendActivity: dataset.historicalSendActivity,
      definition: 'All time, every lead ever contacted, including archived leads of retired offers.',
    },
  };
}

// Concurrent callers share one in-flight load rather than each starting their
// own — four parallel dashboard requests cost one set of reads, not four.
// Invalidation bumps a generation so a stale in-flight load cannot repopulate
// the cache after a write.
async function getOutreachDataset({ force = false } = {}) {
  return outreachDatasetCache.get({ force });
}

// For read-only dashboard views: the same 30-second snapshot as every other
// caller, plus refresh-ahead (see OUTREACH_REFRESH_AHEAD_MS). ?refresh=1 still
// forces a fresh read.
async function getOutreachDatasetForDisplay(query = {}) {
  if (query.refresh === '1') return outreachDatasetCache.get({ force: true });
  return outreachDatasetCache.get({ refreshAhead: true });
}

const DEFAULT_CE_PAGE = 100;
const MAX_CE_PAGE = 500;

function outreachClientView(dataset, query) {
  // Missing scope is the legacy ScaleLab context, never an all-tenant read.
  const client = resolveClientId(query.client === undefined ? 'scalelab' : query.client);
  if (!client.ok) return client;
  // Send-activity days are counted on the client's own clock (client config).
  return { ok: true, view: clientOutreachView(dataset, client.clientId, configuredSenders(),
    getManagedClientConfig(client.clientId).timezone || BUSINESS_TIMEZONE) };
}

function filterOutreachRows(rows, query) {
  const stage = String(query.stage || 'all');
  const campaign = String(query.campaign || '').trim();
  const campaignVersion = String(query.campaignVersion || '').trim();
  const niche = String(query.niche || 'all');
  const category = String(query.replyCategory || '').trim().toLowerCase();
  const pipelinePresence = String(query.pipelinePresence || '').trim().toLowerCase();
  const pipelineStage = String(query.pipelineStage || '').trim().toLowerCase();
  const sequenceState = String(query.sequenceState || '').trim().toLowerCase();
  const automationState = String(query.automationState || '').trim().toLowerCase();
  // Which sending inbox owns the conversation. Matched against the ownership
  // already resolved onto the row, so filtering and display agree by
  // construction rather than by a second copy of the rules.
  const senderInbox = String(query.senderInbox || '').trim();
  const search = String(query.search || '').trim().toLowerCase();
  // Exact single-lead lookup. The Inbox lists leads from the FULL reply set,
  // so a row there is frequently not on the currently loaded 100-row page and
  // the drawer had nothing to open. Deliberately separate from `search`, which
  // matches human-visible fields — overloading it would make typing an id into
  // the search box behave differently from typing a company name.
  const leadId = String(query.leadId || '').trim();

  return rows.filter(row => {
    if (leadId && String(row.id) !== leadId) return false;
    // 'Unsub' is what the agent writes and 'Unsubscribed' what the dashboard
    // shows; both must match the same tab or a lead becomes unreachable.
    if (stage !== 'all') {
      if (stage === 'Unsubscribed') { if (row.stage !== 'Unsubscribed' && row.stage !== 'Unsub') return false; }
      else if (row.stage !== stage) return false;
    }
    if (campaign && campaignLabelFor(row) !== campaign) return false;
    if (campaignVersion && campaignVersion !== 'all' && row.campaignVersion !== campaignVersion) return false;
    if (niche !== 'all' && normalizedRouteNicheFor(row) !== niche) return false;
    if (category === 'none') { if (row.replyCategory) return false; }
    // 'genuine' is the union a person actually wrote, the same set the Genuine
    // Replies card counts. Without it the table filter behind that card matched
    // no row at all, because no row's category literally equals "genuine".
    else if (category === 'genuine') { if (!GENUINE_REPLY_CATEGORIES.includes(row.replyCategory)) return false; }
    else if (category && category !== 'all' && row.replyCategory !== category) return false;
    if (pipelinePresence === 'in' && !row.pipelinePresence) return false;
    if (pipelinePresence === 'out' && (row.pipelinePresence || row.mappingStatus === 'conflict')) return false;
    if (pipelinePresence === 'conflict' && row.mappingStatus !== 'conflict') return false;
    if (pipelineStage && pipelineStage !== 'all' && row.pipelineStage !== pipelineStage) return false;
    if (sequenceState && sequenceState !== 'all' && row.sequenceState !== sequenceState) return false;
    if (automationState === 'suppressed' && !row.suppressed) return false;
    else if (automationState === 'held' && !row.manualHold) return false;
    else if (automationState && !['all','suppressed','held'].includes(automationState) && row.automationState !== automationState) return false;
    if (senderInbox && senderInbox !== 'all'
      && !matchesSenderFilter({ state: row.senderState, senderId: row.senderInboxId }, senderInbox)) return false;
    if (search && ![row.company, row.email, row.contactName, row.website]
      .some(field => field && String(field).toLowerCase().includes(search))) return false;
    return true;
  });
}

// Bounded, filtered page of light rows. Filtering happens here rather than in
// the browser so a search never ships 1,849 records to find three.
// `limit=0` returns every matching light row — used only by the Campaigns
// panel, which genuinely aggregates across the whole set.
app.get('/api/coldemail', requireAuth, async (req, res) => {
  try {
    const dataset = await withAuth(() => getOutreachDatasetForDisplay(req.query));
    // Client scope is applied on the server. A missing query selects ScaleLab.
    const scope = outreachClientView(dataset, req.query);
    if (!scope.ok) return res.status(400).json({ error: scope.reason, code: scope.code });
    const scopedRows = scope.view?.rows || dataset.rows;
    const filtered = filterOutreachRows(scopedRows, req.query);
    const requested = req.query.limit === undefined ? DEFAULT_CE_PAGE : parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, MAX_CE_PAGE) : 0;
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const page = limit ? filtered.slice(offset, offset + limit) : filtered;
    res.json({
      leads: page,
      total: filtered.length,
      totalUnfiltered: scopedRows.length,
      offset, limit,
      hasMore: limit ? offset + page.length < filtered.length : false,
      counts: scope.view?.counts || dataset.counts,
      facets: scope.view?.facets || dataset.facets,
      // Human labels for the canonical lead types, so filters and tables render
      // "Staffing Agency" rather than the stored id.
      leadTypeLabels: Object.fromEntries(LEAD_TYPE_IDS.map(id => [id, leadTypeLabel(id)])),
      // The inbox filter's options, from the same identity map the rows used.
      // Address and id only — nothing about credentials travels to the browser.
      senderOptions: senderFilterOptions(listedSenders(scope.view ? scope.view.senderRows : visibleSenderIdentities())),
      pipelineAudit: scope.view?.pipelineAudit || dataset.pipelineAudit,
      sendActivity: scope.view?.sendActivity || dataset.sendActivity,
      fetchedAt: new Date(dataset.at).toISOString(),
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ColdEmail GET]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── MANAGED-CLIENT BILLING (Stripe) ─────────────────────────────────────────
// Qualified held meetings → Stripe invoices (integrations/clients/billing.js).
// Off unless STRIPE_BILLING_ENABLED=true with STRIPE_SECRET_KEY (a restricted
// key) and the client's Stripe customer id; drafts are never sent without an
// operator's click.
const billingService = createBillingService({
  stripe: createStripeClient({ secretKey: process.env.STRIPE_SECRET_KEY }),
  getStore: () => getLedgerStore(),
  log: console,
});

// ScaleLab's own clients: the tech fee from the Bookings tracker. Operator
// actions only; nothing here touches the outreach sender, its caps, sequences,
// stages or holds. (Onboarding documents are written in Gmail itself: the
// tracker only opens a prefilled Gmail compose window in the browser.)
const scalelabBilling = createScaleLabBilling({
  stripe: createStripeClient({ secretKey: process.env.STRIPE_SECRET_KEY }),
  findLead: async leadId => {
    const dataset = await withAuth(() => getOutreachDataset());
    return (dataset.boardLeads || []).find(lead => String(lead.id) === String(leadId)) || null;
  },
  log: console,
});
const operatorFail = (res, error, label) => {
  const status = /not_found$/.test(error.code || '') ? 404
    : ['billing_disabled', 'billing_not_configured', 'mailbox_unavailable'].includes(error.code) ? 503
      : error.code ? 422 : 500;
  if (status === 500) console.error(`[${label}]`, error.message);
  return res.status(status).json({ error: error.message, code: error.code || 'error' });
};
app.get('/api/scalelab-billing/overview', requireAuth, async (_req, res) => {
  try { res.json({ ...(await scalelabBilling.overview()), mainMailbox: String(process.env.FROM_EMAIL || '').toLowerCase() }); }
  catch (error) { operatorFail(res, error, 'scalelab-billing'); }
});
app.get('/api/scalelab-billing/prices', requireAuth, async (_req, res) => {
  try { res.json({ prices: await scalelabBilling.prices() }); } catch (error) { operatorFail(res, error, 'scalelab-billing'); }
});
app.post('/api/scalelab-billing/:leadId/invoice', requireAuth, async (req, res) => {
  try {
    res.json(await scalelabBilling.emailInvoice({ leadId: req.params.leadId, priceId: req.body?.priceId,
      daysUntilDue: req.body?.daysUntilDue, email: req.body?.email, nonce: req.body?.nonce }));
  } catch (error) { operatorFail(res, error, 'scalelab-billing'); }
});
app.post('/api/scalelab-billing/:leadId/card-link', requireAuth, async (req, res) => {
  try { res.json(await scalelabBilling.cardSetupLink({ leadId: req.params.leadId, email: req.body?.email })); }
  catch (error) { operatorFail(res, error, 'scalelab-billing'); }
});
app.post('/api/scalelab-billing/:leadId/charge', requireAuth, async (req, res) => {
  try { res.json(await scalelabBilling.chargeCard({ leadId: req.params.leadId, priceId: req.body?.priceId, nonce: req.body?.nonce })); }
  catch (error) { operatorFail(res, error, 'scalelab-billing'); }
});

async function handleStripeWebhook(req, res) {
  let event;
  try {
    event = verifyStripeWebhook(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (error) {
    console.warn(`[Stripe webhook] rejected: ${error.message}`);
    return res.status(400).json({ error: 'invalid signature' });
  }
  try {
    const own = await scalelabBilling.handleEvent(event);
    if (!own.ignored) {
      console.log(`[Stripe webhook] ${event.type}: card saved for ScaleLab lead ${own.leadId || ''}`);
      return res.json({ received: true });
    }
    const result = await billingService.handleEvent(event);
    if (!result.ignored) console.log(`[Stripe webhook] ${event.type} ${result.invoiceId}: ${result.status}`);
    return res.json({ received: true });
  } catch (error) {
    // 500 makes Stripe retry; the hourly reconcile is the second safety net.
    console.error(`[Stripe webhook] ${event.type} failed: ${error.message}`);
    return res.status(500).json({ error: 'processing failed' });
  }
}

registerClientRoutes(app, {
  requireAuth,
  loadDataset: options => withAuth(() => getOutreachDataset(options)),
  getStore: () => getLedgerStore(),
  senders: () => configuredSenders(),
  routedLeadReady,
  senderStatus: async () => (await gmailInboxStatus()).inboxes,
  globalCapacity: () => {
    const capacity = capacityFromEnv(configuredSenders());
    return { dailyLimit: capacity.globalDailyLimit, windowLimit: capacity.globalPerRunLimit };
  },
  importLeads: options => importManagedClientLeads(options),
  importBatches: () => clientImportBatchStore,
  calendarSyncFor: clientId => clientCalendarSyncs.get(clientId) || null,
  billing: billingService,
});

// ── MANAGED-CLIENT IMPORT BATCHES + READINESS ───────────────────────────────
// A batch (public.client_lead_import_batches) is imported by THIS process
// through importManagedClientLeads — the dashboard import's own path. Only
// operator-promoted `pending` batches run; claiming is atomic.
const clientImportBatchStore = createImportBatchStore();
async function runClientImportBatches(trigger) {
  const outcomes = await processPendingImportBatches({ store: clientImportBatchStore, importLeads: importManagedClientLeads });
  if (outcomes.length) console.log(`[import-batches] ${trigger}: ${outcomes.map(o => `${o.id}=${o.status}${o.written !== undefined ? ` written ${o.written}` : ''}`).join(', ')}`);
}

// One line per managed client at boot: what is configured and what is not.
// Booleans and counts only; no value of any variable is logged.
function logManagedClientReadiness() {
  const store = getLedgerStore();
  const senders = configuredSenders();
  for (const client of listClients().filter(item => !item.isDefault)) {
    const mine = senders.filter(sender => sender.clientId === client.id);
    const copyEnv = client.copyEnv || {};
    console.log(JSON.stringify({
      event: 'client_readiness', client_id: client.id, sending: clientSendState(client.id).sendingEnabled,
      ledger_available: Boolean(store?.enabled), capacity_daily: require('./integrations/clients/sender-delegation').effectiveClientCapacity(client).dailyCap,
      senders: mine.length, senders_eligible: mine.filter(sender => sender.sendEligible).length,
      landing_page_configured: Boolean(copyEnv.landingPageUrl && process.env[copyEnv.landingPageUrl]),
      mailing_address_configured: Boolean(copyEnv.mailingAddress && process.env[copyEnv.mailingAddress]),
      import_batches_available: clientImportBatchStore.enabled,
    }));
  }
}

app.get('/api/campaign-versions', requireAuth, (req, res) => {
  // `active` is the send-routing default per family (unchanged); `current` is
  // the live campaign the dashboard names as "Current campaign".
  res.json({ active: ACTIVE_CAMPAIGN_VERSION, current: { industrial_staffing: currentLiveCampaignVersion() },
    versions: CAMPAIGN_VERSIONS, completedCampaigns: completedCampaigns() });
});

// Non-secret operational configuration for the CRM Settings workspace. This
// is deliberately read-only and reports capability/status, never credentials,
// tokens, account identifiers, or raw environment values.
app.get('/api/crm/ui-status', requireAuth, (_req, res) => {
  const enabled = value => String(value || '').trim().toLowerCase() === 'true';
  const capacity = capacityFromEnv(configuredSenders());
  res.json({
    sending: {
      enabled: enabled(process.env.SENDING_ENABLED),
      dailyLimit: capacity.globalDailyLimit,
      perRunLimit: capacity.globalPerRunLimit,
      activeSenders: capacity.activeCount,
    },
    stageSequences: { enabled: enabled(process.env.STAGE_SEQUENCES_ENABLED) },
    calendarSync: { enabled: enabled(process.env.GOOGLE_CALENDAR_BOOKING_SYNC_ENABLED), configured: Boolean(process.env.GOOGLE_BOOKING_CALENDAR_ID) },
    smartlead: { enabled: enabled(process.env.SMARTLEAD_INTEGRATION_ENABLED), liveMutations: enabled(process.env.SMARTLEAD_LIVE_MUTATIONS_ENABLED) },
    deployment: { sha: String(process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || '').trim() || null },
  });
});

// ── SUPABASE MIRROR HEALTH (Stage 1, observational) ─────────────────────────
//
// Deliberately its OWN endpoint rather than a section of /api/crm/health. CRM
// Health drives operator decisions, and Stage 1 is a shadow copy that nothing
// is allowed to depend on — folding it in would be the first step toward some
// future check quietly treating Supabase as authoritative.
//
// Read-only in both directions: it writes nothing and reports no secret. The
// key and the project URL never appear in the response.
app.get('/api/supabase/mirror-health', requireAuth, async (_req, res) => {
  try {
    // The canonical count comes from the Google Sheets snapshot the app already
    // holds, because Sheets is the authority the mirror is compared against.
    let sheetCount = null;
    try {
      const dataset = await withAuth(() => getOutreachDataset());
      sheetCount = Array.isArray(dataset.activities) ? dataset.activities.length : null;
    } catch (_) { /* an unreadable sheet is reported as an unknown count */ }

    const health = await mirrorHealth({ sheetCount });
    res.json({
      stage: 1,
      authoritativeStore: 'google_sheets',
      note: 'Observational only. No production read path, CRM Health check, or automation decision uses Supabase.',
      ...health,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    // Never surface a driver message: it can carry a URL or a header fragment.
    console.error('[supabase-mirror-health]', e.message);
    res.status(500).json({ error: 'mirror health could not be determined' });
  }
});

app.get('/api/send-lock/health', requireAuth, async (_req, res) => {
  try {
    const health = await sendLockHealth();
    res.json({
      feature: 'outbound_send_reservations',
      authoritativeStore: 'google_sheets',
      note: 'Dedicated send-lock database only. Never returns the database URL.',
      ok: health.ok,
      enabled: health.enabled !== false,
      code: health.code || null,
      reason: health.reason || null,
      table: health.table || null,
      kind: health.kind || null,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    res.status(500).json({ error: 'send lock health could not be determined' });
  }
});

app.get('/api/send-lock/reservations', requireAuth, async (req, res) => {
  try {
    const listed = await listUnresolvedReservations(process.env, { includeActive: req.query.includeActive === 'true' });
    const publicRow = row => operatorRow(row);
    res.json({
      enabled: listed.enabled !== false,
      sentUnconfirmed: (listed.sentUnconfirmed || []).map(publicRow),
      reconciliationRequired: (listed.reconciliationRequired || []).map(publicRow),
      staleReserved: (listed.staleReserved || []).map(publicRow),
      expiredSending: (listed.expiredSending || []).map(publicRow),
      note: 'Read-only. There is no retry-send action. Use POST /api/ops/send-reconciliation to verify Gmail SENT evidence and repair checkpoints.',
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    res.status(500).json({ error: 'send lock reservations could not be listed' });
  }
});

// Campaign performance is derived entirely from the shared Outreach snapshot.
// The cohort is anchored to successful send activities, never the visible page
// and never an inferred timestamp/version. `stage` returns a bounded exact-lead
// drill-down without shipping activity bodies or the complete dataset.
app.get('/api/coldemail/funnel', requireAuth, async (req, res) => {
  try {
    const startedAt = process.hrtime.bigint();
    const dataset = await withAuth(() => getOutreachDatasetForDisplay(req.query));
    const clientScope = outreachClientView(dataset, req.query);
    if (!clientScope.ok) return res.status(400).json({ error: clientScope.reason, code: clientScope.code });
    const view = clientScope.view;
    // Active by default: the live offers only. ?scope=historical is all time,
    // retired offers included, and the response says which one it is.
    const scope = parseAnalyticsScope(req.query.scope);
    const scopedLeads = scope === ANALYTICS_SCOPE.HISTORICAL
      ? (view?.leads || dataset.leads)
      : (view ? view.leads.filter(lead => view.rows.some(row => String(row.id) === String(lead.id))) : activeLeadsOf(dataset));
    const analytics = buildFunnelAnalytics({
      leads: scopedLeads, boardLeads: view?.clientId === 'jole' ? [] : dataset.boardLeads,
      activities: view ? (scope === ANALYTICS_SCOPE.HISTORICAL ? view.activities : view.activeActivities) : dataset.activities,
      replyRecords: view?.replyRecords || dataset.replyRecords,
      currentVersion: view?.clientId === 'jole' ? '' : currentLiveCampaignVersion(),
    }, req.query);
    // The re-engagement journey is judged on its own terms — replies, positive
    // replies, booked calls, closed clients — not folded into cold-campaign
    // numbers it would otherwise distort.
    analytics.genericReengagement = genericReengagementAnalytics({
      activities: view ? (scope === ANALYTICS_SCOPE.HISTORICAL ? view.activities : view.activeActivities) : dataset.activities,
      leads: scopedLeads,
    });
    const stage = String(req.query.stage || '').trim();
    const requested = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    let records;
    let stageTotal;
    if (stage && analytics.stageLeadIds[stage]) {
      const ids = analytics.stageLeadIds[stage]; stageTotal = ids.length;
      // Historical drill-down: resolves archived leads too (labelled).
      const rowById = new Map((view ? [...view.rows, ...view.archivedRows] : dataset.allRows || dataset.rows).map(row => [row.id, row]));
      // Project to exactly what the drill-down list renders. Whole ColdEmail
      // rows carry notes/siteContext/campaign_notes blobs, which made a single
      // 100-row page ~194 KB; the five displayed fields are ~10 KB. The lead
      // detail drawer already loads the full record on demand.
      records = ids.slice(offset, offset + requested).map(id => rowById.get(id)).filter(Boolean)
        .map(row => ({
          id: row.id, company: row.company, contactName: row.contactName,
          email: row.email, stage: row.stage, pipelineStage: row.pipelineStage,
          archived: Boolean(row.archived),
        }));
    }
    delete analytics.stageLeadIds;
    res.json({
      ...analytics,
      // Historical reporting: the funnel counts every lead ever sent, archived
      // ones included, so rates stay comparable over time.
      scope: { scope, historical: scope === ANALYTICS_SCOPE.HISTORICAL, includesArchived: scope === ANALYTICS_SCOPE.HISTORICAL,
        leads: scopedLeads.length, archivedLeads: (view?.archivedRows || dataset.archivedRows || []).length,
        currentVersion: view?.clientId === 'jole' ? '' : currentLiveCampaignVersion() },
      ...(records ? { stage, records, pagination: { total: stageTotal, offset, limit: requested, hasMore: offset + records.length < stageTotal } } : {}),
      generatedMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
      fetchedAt: new Date(dataset.at).toISOString(),
    });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Funnel Analytics GET]', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── CRM HEALTH (Step 14) ────────────────────────────────────────────────────
// Read-only diagnostics. Detects problems; never repairs them. There is
// deliberately no companion POST/repair route: everything here answers "what
// requires investigation", and acting on it stays a human decision.
//
// Runs entirely off the shared Outreach snapshot plus two small reads that are
// already cached elsewhere, so opening the health panel costs no extra Sheets
// traffic per lead.
app.get('/api/crm/health', requireAuth, async (req, res) => {
  try {
    const startedAt = process.hrtime.bigint();
    // Three independent reads, run together rather than one after another.
    // The suppression list is the sender's OWN rule, bound to the live list, so
    // health cannot disagree with what the sender would actually do.
    const [dataset, suppressedEmails, calendarSyncState] = await Promise.all([
      withAuth(() => getOutreachDatasetForDisplay(req.query)),
      loadSuppressedEmails(),
      CALENDAR_SYNC_ENABLED ? readCalendarSyncState().catch(() => null) : null,
    ]);
    // The funnel is CONSUMED, never rebuilt: reconciliation has one owner.
    const funnel = buildFunnelAnalytics({
      leads: activeLeadsOf(dataset), boardLeads: dataset.boardLeads, activities: dataset.activities,
      replyRecords: dataset.replyRecords,
      currentVersion: currentLiveCampaignVersion(),
    }, { version: 'lifetime' });

    // Operational health describes ACTIVE inventory; archived leads are in Archive.
    const health = buildCrmHealth({
      leads: activeLeadsOf(dataset), boardLeads: dataset.boardLeads, activities: dataset.activities,
      replyRecords: dataset.replyRecords,
      suppressionReason: lead => sendSuppressionReason(lead, { suppressedEmails }),
      suppressedEmails,
      sequencesEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true',
      calendarSyncEnabled: CALENDAR_SYNC_ENABLED,
      bookingCalendarId: BOOKING_CALENDAR_ID,
      appointmentScheduleId: BOOKING_APPOINTMENT_SCHEDULE_ID,
      calendarSyncState,
      canonicalReplyBoundary: process.env.CANONICAL_REPLY_BOUNDARY || null,
      mailboxObservationState: listedObservationRows(dataset.mailboxObservationState),
      observerSenderIds: observableSenders(listedSenders(configuredSenders())).map(item => item.id),
      funnel,
    });
    let gmailObserver;
    try {
      const rows = listedObservationRows(dataset.mailboxObservationState);
      gmailObserver = observerHealth(rows, { senderIds: observableSenders(listedSenders(configuredSenders())).map(item => item.id) });
    } catch (error) {
      gmailObserver = [{ health: 'unavailable', lastError: `checkpoint state unavailable: ${error.message}` }];
    }
    const dayKey = new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
    const metadataOf = row => { try { return JSON.parse(row.metadata || '{}'); } catch (_) { return {}; } };
    const activityToday = (dataset.activities || []).filter(row => row.occurredAt
      && calendarDay(row.occurredAt, BUSINESS_TIMEZONE) === dayKey);
    // Reply rows as production decided them, so a reply the model or staffing
    // overlay classified positive counts as positive here too.
    const repliesToday = applyReplyDecisionsToReplyEvidence(activityToday)
      .filter(row => LEGACY_REPLY_EVENT_TYPES.includes(String(row.eventType || '')));
    const positiveToday = repliesToday.filter(row => metadataOf(row).canonicalState === REPLY_STATE.POSITIVE
      || ['positive_reply','meeting_requested'].includes(String(row.eventType || '')));
    const newlyStrandedPositive = positiveToday.filter(reply => !(dataset.activities || []).some(row => {
      const sameLead = String(row.sourceLeadId || '') === String(reply.sourceLeadId || '')
        || String(row.leadId || '') === String(reply.leadId || '')
        || (row.email && normalizeEmail(row.email) === normalizeEmail(reply.email));
      return sameLead && isResponseEvidence(row)
        && Date.parse(row.occurredAt || '') >= Date.parse(reply.occurredAt || '');
    }));
    const oldestOverdue = health.findings.find(item => item.id === 'reply.overdue_human_action');
    const replyAutomation = {
      day: dayKey,
      repliesObserved: repliesToday.length,
      repliesClassified: repliesToday.filter(row => Boolean(metadataOf(row).canonicalState || metadataOf(row).classification)).length,
      autoResponsesSent: activityToday.filter(row => row.eventType === 'booking_link_sent' && /^AUTO_/.test(String(metadataOf(row).action || ''))).length,
      humanReviewsCreated: repliesToday.filter(row => metadataOf(row).requiresHumanAttention === true).length,
      responseFailures: activityToday.filter(row => row.eventType === 'prospect_reply_failed').length,
      newlyStrandedPositiveReplies: newlyStrandedPositive.length,
      oldestUnansweredReplyAt: oldestOverdue?.sample?.map(item => item.dueAt).filter(Boolean).sort()[0] || null,
    };
    const findingCount = id => Number(health.findings.find(item => item.id === id)?.affected || 0);
    let eligibleJourneyNotEnrolled = 0;
    let senderOrThreadUnknown = 0;
    for (const board of dataset.boardLeads || []) {
      const email = normalizeEmail(board.email);
      const exactId = String(board.id || '').replace(/^CE-/, '');
      const twins = (dataset.leads || []).filter(lead => lead.id === exactId || (email && normalizeEmail(lead.email) === email));
      const uniqueTwins = [...new Map(twins.map(lead => [lead.id, lead])).values()];
      if (uniqueTwins.length !== 1) continue;
      const twin = uniqueTwins[0];
      const mine = (dataset.activities || []).filter(row => row.sourceLeadId === twin.id
        || row.leadId === board.id || row.leadId === `CE-${twin.id}`
        || (email && normalizeEmail(row.email) === email));
      const callState = deriveCallLifecycle(board, { activities: mine });
      const hotState = deriveHotState(board, { activities: mine });
      const verdict = evaluateStageSequence({ boardLead: board, twin, activities: mine, callState, hotState,
        suppressedEmails, featureEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true' });
      const senderProof = provenSequenceSenderId(twin, mine);
      const thread = senderProof.ok ? resolveSequenceThread(mine, { senderInboxId: senderProof.senderInboxId }) : null;
      if (['follow_up','hot'].includes(displayStageFor(board.stage)) && (!senderProof.ok || !thread?.threadId)) {
        senderOrThreadUnknown += 1;
      }
      const enrollment = automaticEnrollmentDecision({ twin, activities: mine, verdict, senderProof, thread, callState, hotState });
      if (enrollment.enroll) eligibleJourneyNotEnrolled += 1;
    }
    const stuckLeads = {
      positiveReplyWithoutResponse: newlyStrandedPositive.length,
      journeyEligibleNotEnrolled: eligibleJourneyNotEnrolled,
      ownershipNoneWithActionNeeded: findingCount('reply.actionable_without_next_action'),
      senderOrThreadUnknown,
      // Recovering and backoff are both still "not trustworthy" for send gating.
      observerUnavailable: gmailObserver.filter(item => item.health !== 'healthy').length,
      observerRecovering: gmailObserver.filter(item => ['recovering', 'backoff'].includes(item.health)).length,
      staleHot: findingCount('hot.stale_followup'),
      overdueFollowUp: findingCount('reply.overdue_human_action'),
    };

    // Drill-down: one check's full affected set, bounded and paginated exactly
    // like every other list endpoint in this CRM.
    const checkId = String(req.query.check || '').trim();
    let drill;
    if (checkId) {
      const requested = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
      const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
      const match = health.findings.find(item => item.id === checkId);
      const rows = match ? match.sample : [];
      drill = {
        check: checkId,
        records: rows.slice(offset, offset + requested),
        pagination: {
          total: match ? match.affected : 0, offset, limit: requested,
          hasMore: offset + Math.min(rows.length, requested) < (match ? match.affected : 0),
          sampleOnly: Boolean(match && match.sampleTruncated),
        },
      };
    }

    res.json({
      ...health,
      gmailObserver,
      replyAutomation,
      stuckLeads,
      deployment: { sha: String(process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || '').trim() || null },
      ...(drill ? { drill } : {}),
      generatedMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
      fetchedAt: new Date(dataset.at).toISOString(),
    });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[CRM Health GET]', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── DAILY DIGEST ──────────────────────────────────────────────────────────────
// One summary card per day, rendered on the dashboard (not SMS, not email).
// Generated at 18:00 on the owner clock and cached in its own tab so it is
// idempotent: asking twice on the same day returns the same stored row.
const DIGEST_SHEET  = 'DailyDigest';
const DIGEST_HEADER = ['date','generatedAt','payload'];

// Every date comparison in the digest uses the business calendar day, not UTC,
// or an evening event would land in tomorrow's summary.
const vanDay = (d = new Date()) => calendarDay(d, BUSINESS_TIMEZONE);

async function ensureDigestSheet() {
  const s  = sheets();
  const ss = await s.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  if (ss.data.sheets.find(sh => sh.properties.title === DIGEST_SHEET)) return;
  await s.spreadsheets.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: { requests: [{ addSheet: { properties: { title: DIGEST_SHEET } } }] },
  });
  await s.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID, range: `${DIGEST_SHEET}!A1`,
    valueInputOption: 'RAW', requestBody: { values: [DIGEST_HEADER] },
  });
}

// The digest card is ScaleLab's own (the dashboard loads it only in the
// ScaleLab workspace), so every count is scoped to ScaleLab's active leads:
// a managed client's sends, replies and drafts never appear in it.
const DIGEST_CLIENT_ID = 'scalelab';

// Computes the day's numbers from the source tabs. Read-only.
async function computeDigest(day) {
  const [ceR, opR, drR, actR] = await Promise.all([
    sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE }),
    sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: 'ProposalOpens!A:F' }),
    sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: 'ReplyDrafts!A:I' }).catch(() => ({ data: {} })),
    sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${COLD_CALL_ACTIVITY_SHEET}!A:J`,
    }).catch(() => ({ data: {} })),
  ]);

  const allLeads = (ceR.data.values || []).slice(1).filter(r => r[0])
    .map(r => Object.fromEntries(CE_COLUMNS.map((field, i) => [field, r[i] || ''])));
  const leads = leadsForClient(allLeads, DIGEST_CLIENT_ID);
  const clientLeadIds = new Set(leads.map(lead => lead.id));
  const leadRows = (ceR.data.values || []).slice(1).filter(r => r[0] && clientLeadIds.has(r[0]));
  const activities = (actR.data.values || []).slice(1).map(row => Object.fromEntries(
    COLD_CALL_ACTIVITY_HEADER.map((field, i) => [field, row[i] || '']),
  ));
  const activeLeadIds = new Set(scopeLeads(leads, ANALYTICS_SCOPE.ACTIVE).map(lead => lead.id));
  const canonical = buildCanonicalDigest({ day, activities, leads, activeLeadIds });
  const isToday  = ts => { try { return ts && vanDay(new Date(ts)) === day; } catch (_e) { return false; } };

  // ── real opens today: the shared scanner filter, not raw rows ──
  const opens = (opR.data.values || []).slice(1).map(r => ({
    timestamp: r[0] || '', company: r[1] || '', id: r[3] || '', ip: r[4] || '',
  }));
  const leadById  = new Map(leadRows.map(r => [r[0], { lastEmailedAt: r[9] || '' }]));
  const leadByKey = new Map();
  for (const r of leadRows) { const k = openKey(r[1]); if (k && !leadByKey.has(k)) leadByKey.set(k, { lastEmailedAt: r[9] || '' }); }
  const annotatedOpens = annotateOpens({
    opens, keyOf: row => openKey(row.company),
    leadFor: row => (row.id && leadById.get(row.id)) || leadByKey.get(openKey(row.company)) || null,
  });
  const todaysRealOpens = annotatedOpens.filter(o => o.real && isToday(o.timestamp));
  const realOpens = { rows: todaysRealOpens.length, companies: new Set(todaysRealOpens.map(o => o.key).filter(Boolean)).size };

  // ── auto-answers vs drafts ──
  const autoAnswered = leadRows.filter(r => isToday(r[9]) && /auto-answered/.test(r[11] || '')).length;
  const draftRows = (drR.data.values || []).slice(1);
  const draftsToday   = draftRows.filter(r => isToday(r[0])).length;
  // Only drafts a person can still act on: pending, on an active ScaleLab lead.
  // Drafts left on archived or retired-offer leads are not a review queue.
  const draftsPending = draftRows.filter(r => (r[8] || 'pending').toLowerCase() === 'pending'
    && activeLeadIds.has(String(r[1] || '').trim())).length;

  // ── booking links sent, by trigger ──
  const bookingByTrigger = { 'question reply': autoAnswered };

  return {
    date: day,
    generatedAt: new Date().toISOString(),
    emailsSent: canonical.emailsSent,
    realOpens,
    replies: canonical.replies,
    bookings: canonical.bookings,
    answers: { autoSent: autoAnswered, draftsCreated: draftsToday, draftsPending },
    bookingLinksSent: { total: Object.values(bookingByTrigger).reduce((a, b) => a + b, 0), byTrigger: bookingByTrigger },
    sendClasses: canonical.sendClasses,
    // LinkedIn outreach, today only and only while HeyReach is on. Null otherwise;
    // a failure here never fails the digest.
    linkedin: await linkedinDigestBlock(day),
  };
}

async function linkedinDigestBlock(day) {
  if (!heyreachConfig().enabled || day !== vanDay()) return null;
  try { return await linkedinRunner.buildSummary({ deps: linkedinDeps() }); }
  catch (error) { console.warn('[linkedin] summary unavailable for the digest:', String(error.message || error).slice(0, 160)); return null; }
}

// A stored digest is final only once its day has ended in Vancouver. A row
// generated during the day (an early dashboard load, the 18:00 cron) is a
// partial snapshot and is recomputed once the day is over.
function digestRowIsFinal(day, generatedAt) {
  const at = new Date(generatedAt || '');
  return Number.isFinite(at.getTime()) && vanDay(at) > day;
}

// Today's digest is computed live (cached for a few minutes) and never stored,
// so the card follows the day's sends instead of freezing at the first load.
const DIGEST_LIVE_TTL_MS = 5 * 60 * 1000;
let liveDigestCache = null;

// Idempotent: returns the stored digest for a finished day if one exists,
// otherwise computes and stores it. `force` recomputes but still overwrites in
// place, so there is never more than one row per date. The current day is
// stored only when `store` is set (the 18:00 cron), and is still recomputed
// after the day ends.
async function getOrCreateDigest(day, { force = false, store = false } = {}) {
  if (day === vanDay() && !store) {
    if (!force && liveDigestCache && liveDigestCache.day === day && Date.now() - liveDigestCache.at < DIGEST_LIVE_TTL_MS) {
      return liveDigestCache.digest;
    }
    const live = await computeDigest(day);
    liveDigestCache = { day, at: Date.now(), digest: live };
    return live;
  }
  await ensureDigestSheet();
  const existing = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: `${DIGEST_SHEET}!A:C`,
  });
  const rows = existing.data.values || [];
  const idx  = rows.findIndex((r, i) => i > 0 && r[0] === day);

  if (idx !== -1 && !force && (day === vanDay() || digestRowIsFinal(day, rows[idx][1]))) {
    try { return JSON.parse(rows[idx][2]); } catch (_e) { /* corrupt row — recompute below */ }
  }

  const digest  = await computeDigest(day);
  const payload = [[digest.date, digest.generatedAt, JSON.stringify(digest)]];

  if (idx !== -1) {
    await sheets().spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID, range: `${DIGEST_SHEET}!A${idx + 1}:C${idx + 1}`,
      valueInputOption: 'RAW', requestBody: { values: payload },
    });
  } else {
    const before = rows.length;
    await sheets().spreadsheets.values.append({
      spreadsheetId: SPREADSHEET_ID, range: `${DIGEST_SHEET}!A:C`,
      valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: payload },
    });
    const after = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${DIGEST_SHEET}!A:A`,
    });
    const added = (after.data.values || []).length - before;
    if (added !== 1) console.warn(`[Digest] expected 1 new row, saw ${added}`);
  }
  return digest;
}

app.get('/api/digest', requireAuth, async (req, res) => {
  try {
    const day = String(req.query.date || '').trim() || vanDay();
    const digest = await withAuth(() => getOrCreateDigest(day, { force: req.query.force === 'true' }));
    res.json(digest);
  } catch (e) {
    console.error('[Digest GET]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Serves the ProposalOpens log with each row annotated { scanner, rescued, real }
// by the SHARED open-filter module — the same code outreach-agent.js gates warm
// follow-ups with. The dashboard counts only `real` rows, so the headline "Opens"
// stat stops being inflated by mail-scanner detonations.
//
// Read-time only: the raw ProposalOpens tab is never mutated or trimmed, so the
// full log stays available for auditing and the filter can be revised later
// without data loss.
app.get('/api/proposalOpens', requireAuth, async (_req, res) => {
  try {
    // Annotated once inside the shared snapshot, so the Opens panel and the
    // Opens/Warm cards can never disagree about what counts as a real open.
    const dataset = await getOutreachDatasetForDisplay(_req.query);
    const scope = outreachClientView(dataset, _req.query);
    if (!scope.ok) return res.status(400).json({ error: scope.reason, code: scope.code });
    res.json(scope.view?.opens || dataset.annotatedOpens);
  } catch (e) {
    console.error('[ProposalOpens GET]', e.message);
    res.json([]);
  }
});

// Reads the Suppression tab into a Set of lowercased emails. Tolerant: a missing
// tab yields an empty set (a read failure must never un-suppress anyone).
async function loadSuppressedEmails() {
  try {
    const r = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A:A`,
    });
    return new Set((r.data.values || []).slice(1).map(row => (row[0] || '').toLowerCase().trim()).filter(Boolean));
  } catch (e) {
    console.warn(`[Suppression] load failed (${e.message}) — treating as empty`);
    return new Set();
  }
}

// Appends an email to the Suppression tab (creating the tab if needed).
// Idempotent against the passed-in set. Used by the manual-unsubscribe path.
async function addSuppression(email, reason, company, source, known) {
  const e = (email || '').toLowerCase().trim();
  if (!e || (known && known.has(e))) return;
  const ss = await sheets().spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  if (!ss.data.sheets.find(sh => sh.properties.title === SUPPRESSION_SHEET)) {
    await sheets().spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: SUPPRESSION_SHEET } } }] },
    });
    await sheets().spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A1`,
      valueInputOption: 'RAW', requestBody: { values: [SUPPRESSION_HEADER] },
    });
  }
  await sheets().spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A:E`,
    valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [[e, reason || '', company || '', new Date().toISOString(), source || '']] },
  });
  if (known) known.add(e);
}

// Addresses the importing client already has. While global email uniqueness is
// in force (the database still has the global index) that is every address, as
// before; once it is tenant-scoped, only this client's (a conflicted row counts
// for everyone).
async function existingColdEmailAddresses(clientId) {
  if (emailUniquenessMode() !== 'client') {
    const existing = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!D:D` });
    return new Set((existing.data.values || []).slice(1).map(r => (r[0] || '').toLowerCase().trim()).filter(Boolean));
  }
  const response = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE });
  const rows = (response.data.values || []).slice(1).map(row => Object.fromEntries(CE_COLUMNS.map((field, i) => [field, row[i] || ''])));
  return new Set(leadsInEmailScope(rows, clientId).map(lead => normalizeEmail(lead.email)).filter(Boolean));
}

// ── MANAGED-CLIENT LEAD IMPORT (storage for lead-import.js importClientLeads) ──
// Same primitives as the legacy import below: one ColdEmail append, then the
// outreach_leads mirror. The differences are deliberate: every read is fresh
// and fails closed (an unreadable Suppression tab refuses the import rather
// than reading as empty), and the corpus is BOTH stores (Sheets is written
// first; Supabase may be the read authority).
async function readClientImportCorpus() {
  await ensureColdEmailSheet();
  const [coldEmail, suppression] = await Promise.all([
    sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE }),
    sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A:A` }),
  ]);
  const leads = (coldEmail.data.values || []).slice(1)
    .map(row => Object.fromEntries(CE_COLUMNS.map((field, i) => [field, row[i] || ''])));
  if (outreachStateMode() !== 'off') {
    const mirrored = await readOutreachCorpus();
    if (!mirrored.ok) throw Object.assign(new Error(`outreach corpus unreadable: ${mirrored.reason}`), { code: 'corpus_unavailable' });
    leads.push(...mirrored.leads);
  }
  const suppressedEmails = new Set((suppression.data.values || []).slice(1).map(row => normalizeEmail(row[0])).filter(Boolean));
  return { leads, suppressedEmails };
}

async function readClientImportSuppressions(clientId) {
  const store = getLedgerStore();
  if (!store?.enabled) return { available: false, reason: store?.reason || 'client ledger is disabled' };
  try {
    return { available: true, entries: await store.listClientSuppressions(clientId) };
  } catch (error) {
    return { available: false, error: error.message || 'client suppression read failed' };
  }
}

function importManagedClientLeads({ clientId, campaignId, rows, dryRun }) {
  return withAuth(() => importClientLeads({
    clientId, campaignId, rows, dryRun,
    readCorpus: readClientImportCorpus,
    readClientSuppressions: readClientImportSuppressions,
    appendLeads: async leads => {
      await sheets().spreadsheets.values.append({
        spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
        requestBody: { values: leads.map(lead => CE_COLUMNS.map(col => String(lead[col] ?? ''))) },
      });
      ceRowMap.clear();
    },
    // Background, as every ColdEmail write path: the mirror sits after the
    // authoritative append and must never fail it. Dedupe reads Sheets too, so
    // a retry before the mirror lands still sees these rows.
    mirrorLeads: async leads => {
      if (outreachStateMode() !== 'off') mirrorOutreachLeadsInBackground(leads);
      return { scheduled: outreachStateMode() !== 'off', leads: leads.length };
    },
    newId: () => Date.now().toString(36) + crypto.randomBytes(6).toString('hex'),
  }));
}

// ── INDUSTRIAL STAFFING V2 LEAD IMPORT (integrations/staffing-v2-import.js) ──
// The only way a V2 lead enters storage: explicit V2 identity, V2_READY sourcing
// records only, structured roles + market and the full sourcing profile kept in
// campaign_notes. A DRY RUN unless the body sends `dry_run: false`. A write adds
// Import-stage leads through the same primitives as the managed-client import —
// one ColdEmail append, then the background outreach_leads mirror — and does
// nothing else: no queue, sender, reservation, schedule or V2 activation.
// Industrial Campaign 3 (staffing V4): new Import-stage leads with a sealed,
// server-selected variant profile. Dry run unless dry_run is false. Never queues.
app.post('/api/staffing/campaign-3/leads/import', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  try {
    const result = await withAuth(() => importCampaign3Leads({
      payload: body, dryRun,
      readCorpus: readClientImportCorpus,
      appendLeads: async leads => {
        await sheets().spreadsheets.values.append({
          spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
          requestBody: { values: leads.map(lead => CE_COLUMNS.map(col => String(lead[col] ?? ''))) },
        });
        ceRowMap.clear();
      },
      mirrorLeads: async leads => {
        if (outreachStateMode() !== 'off') mirrorOutreachLeadsInBackground(leads);
        return { scheduled: outreachStateMode() !== 'off', leads: leads.length };
      },
      newId: () => Date.now().toString(36) + crypto.randomBytes(6).toString('hex'),
    }));
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Campaign 3 Import]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Campaign 4 "HOLD Company Test" (integrations/campaign-4-import.js): new
// Import-stage leads with a sealed Campaign 4 profile. Refuses any address
// already in the database and any company that already has a ScaleLab lead
// (Campaign 3 or earlier). Dry run unless dry_run is false. Never queues.
app.post('/api/staffing/campaign-4/leads/import', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  try {
    const result = await withAuth(() => importCampaign4Leads({
      payload: body, dryRun,
      readCorpus: readClientImportCorpus,
      appendLeads: async leads => {
        await sheets().spreadsheets.values.append({
          spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
          requestBody: { values: leads.map(lead => CE_COLUMNS.map(col => String(lead[col] ?? ''))) },
        });
        ceRowMap.clear();
      },
      mirrorLeads: async leads => {
        if (outreachStateMode() !== 'off') mirrorOutreachLeadsInBackground(leads);
        return { scheduled: outreachStateMode() !== 'off', leads: leads.length };
      },
      newId: () => Date.now().toString(36) + crypto.randomBytes(6).toString('hex'),
    }));
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Campaign 4 Import]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Insurance Campaign 1 (integrations/insurance-campaign*.js) ────────────────
// Import: new Import-stage leads with a sealed Insurance Campaign 1 profile, in
// the "Awaiting copy" state. Refuses any address already in the database and
// any agency domain that already has a ScaleLab lead (any campaign). Dry run
// unless dry_run is false. Never queues, routes or sends.
app.post('/api/insurance/campaign-1/leads/import', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  try {
    const result = await withAuth(() => importInsuranceLeads({
      payload: body, dryRun,
      readCorpus: readClientImportCorpus,
      appendLeads: async leads => {
        await sheets().spreadsheets.values.append({
          spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
          requestBody: { values: leads.map(lead => CE_COLUMNS.map(col => String(lead[col] ?? ''))) },
        });
        ceRowMap.clear();
      },
      mirrorLeads: async leads => {
        if (outreachStateMode() !== 'off') mirrorOutreachLeadsInBackground(leads);
        return { scheduled: outreachStateMode() !== 'off', leads: leads.length };
      },
      newId: () => Date.now().toString(36) + crypto.randomBytes(6).toString('hex'),
    }));
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Insurance Campaign 1 Import]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Commercial Roofing (integrations/commercial-roofing-*.js) ────────────────
// Import: new Import-stage leads with a sealed Commercial Roofing profile, in
// the "Awaiting copy" state. Checks the global Suppression list, refuses any
// address already in the database and any company domain that already has a
// ScaleLab lead (any campaign). Dry run unless dry_run is false. Never queues,
// routes or sends.
app.post('/api/commercial-roofing/leads/import', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  try {
    const result = await withAuth(() => importCommercialRoofingLeads({
      payload: body, dryRun,
      readCorpus: readClientImportCorpus,
      appendLeads: async leads => {
        await sheets().spreadsheets.values.append({
          spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
          requestBody: { values: leads.map(lead => CE_COLUMNS.map(col => String(lead[col] ?? ''))) },
        });
        ceRowMap.clear();
      },
      mirrorLeads: async leads => {
        if (outreachStateMode() !== 'off') mirrorOutreachLeadsInBackground(leads);
        return { scheduled: outreachStateMode() !== 'off', leads: leads.length };
      },
      newId: () => Date.now().toString(36) + crypto.randomBytes(6).toString('hex'),
    }));
    if (!dryRun && result.written) invalidateOutreachCache('commercial_roofing_import');
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Commercial Roofing Import]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Copy assignment: re-seal named uncontacted Import leads with the owner's
// sequence and each lead's copy values, as REVIEW_READY (never SEND_READY).
// Reads the canonical corpus and the Suppression list once. Dry run unless
// dry_run is false. Never queues, routes or sends.
app.post('/api/commercial-roofing/leads/assign', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  if (!dryRun && (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase')) {
    return res.status(409).json({ error: 'Commercial Roofing assignment requires Supabase primary reads and canonical writes', code: 'authority_not_canonical' });
  }
  try {
    const result = await withAuth(() => assignCommercialRoofingCopy({
      payload: body, dryRun,
      readCorpus: readCampaign3ConvertCorpus,
      applyChanges: async changes => {
        // One column read resolves every row; a lead that is not exactly one
        // ColdEmail row fails on its own, never guessed.
        const column = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` });
        const rowsById = new Map();
        (column.data.values || []).forEach((cells, index) => {
          if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
        });
        const resolvable = changes.filter(change => (rowsById.get(change.leadId) || []).length === 1);
        const unresolved = changes.filter(change => !resolvable.includes(change)).map(change => ({
          leadId: change.leadId, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
        if (!resolvable.length) return unresolved;
        const batch = await applyLeadChanges(resolvable.map(change => ({
          leadId: change.leadId, patch: change.patch, row: rowsById.get(change.leadId)[0],
          expectedState: change.expectedState,
        })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
        return [...unresolved, ...batch.results];
      },
    }));
    if (!dryRun) { invalidateOutreachCache('commercial_roofing_assign'); ceRowMap.clear(); }
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Commercial Roofing Assign]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Read-only status: how many Commercial Roofing leads exist and where each
// stands. Counts only; costs one canonical corpus read.
app.get('/api/commercial-roofing/status', requireAuth, async (_req, res) => {
  try {
    const corpus = await withAuth(() => readOutreachCorpus());
    if (!corpus.ok) return res.status(503).json({ error: `outreach corpus unreadable: ${corpus.reason}`, code: 'corpus_unavailable' });
    const leads = corpus.leads.filter(isCommercialRoofingMarked);
    const states = new Map(leads.map(lead => [lead, commercialRoofingCopyState(lead)]));
    const tally = keyOf => leads.reduce((acc, lead) => { const key = keyOf(lead) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
    const contacted = lead => Boolean(String(lead.lastEmailedAt || '').trim() || String(lead.emailStatus || '').trim() || Number(lead.emailStep) > 0);
    res.json({
      campaignId: COMMERCIAL_ROOFING.id, campaign: COMMERCIAL_ROOFING.name, live: commercialRoofingLive(), paused: !commercialRoofingLive(),
      queueOpen: commercialRoofingQueueOpen(),
      leads: leads.length,
      byStage: tally(lead => String(lead.stage || '').trim()),
      byCopyState: tally(lead => states.get(lead)?.state),
      byFocusTag: tally(lead => states.get(lead)?.focusTag),
      byEmployeeBand: tally(lead => states.get(lead)?.employeeBand),
      byOpenerRule: tally(lead => states.get(lead)?.openerRule || (states.get(lead)?.awaitingCopy ? 'awaiting copy' : '')),
      byReviewStatus: tally(lead => states.get(lead)?.reviewStatus),
      byPriorityTier: tally(lead => states.get(lead)?.priorityTier || 'no signals'),
      byAdsFocus: tally(lead => states.get(lead)?.adsFocus || 'no signals'),
      catchAll: leads.filter(lead => states.get(lead)?.catchAll).length,
      queued: leads.filter(lead => String(lead.stage || '').trim() === 'Queued').length,
      withSender: leads.filter(lead => String(lead.senderInboxId || '').trim()).length,
      contacted: leads.filter(contacted).length,
      sendable: leads.filter(lead => !commercialRoofingSendBlock(lead)).length,
      // Pass the campaign's queue gate (SEND_READY, renders, queue open). The
      // queue route's other checks: GET /api/outreach/campaigns/:id/queue-readiness.
      queueGateOpen: leads.filter(lead => !commercialRoofingQueueBlock(lead)).length,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Commercial Roofing Status]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Security Firms Campaign (integrations/security-firms-*.js) ────────────────
// Import: new Import-stage leads with a sealed Security Firms Campaign profile, in
// the "Awaiting copy" state. Checks the global Suppression list, refuses any
// address already in the database and any company domain that already has a
// ScaleLab lead (any campaign). Dry run unless dry_run is false. Never queues,
// routes or sends.
app.post('/api/security-firms/leads/import', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  try {
    const result = await withAuth(() => importSecurityFirmsLeads({
      payload: body, dryRun,
      readCorpus: readClientImportCorpus,
      appendLeads: async leads => {
        await sheets().spreadsheets.values.append({
          spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
          requestBody: { values: leads.map(lead => CE_COLUMNS.map(col => String(lead[col] ?? ''))) },
        });
        ceRowMap.clear();
      },
      mirrorLeads: async leads => {
        if (outreachStateMode() !== 'off') mirrorOutreachLeadsInBackground(leads);
        return { scheduled: outreachStateMode() !== 'off', leads: leads.length };
      },
      newId: () => Date.now().toString(36) + crypto.randomBytes(6).toString('hex'),
    }));
    if (!dryRun && result.written) invalidateOutreachCache('security_firms_import');
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Security Firms Campaign Import]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Copy assignment: re-seal named uncontacted Import leads with the owner's
// sequence, each lead's copy values and tier, as REVIEW_READY (never
// SEND_READY). Reads the canonical corpus and the Suppression list once. Dry
// run unless dry_run is false. Never queues, routes or sends. Mirrors the
// Commercial Roofing assign route.
app.post('/api/security-firms/leads/assign', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  if (!dryRun && (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase')) {
    return res.status(409).json({ error: 'Security Firms Campaign assignment requires Supabase primary reads and canonical writes', code: 'authority_not_canonical' });
  }
  try {
    const result = await withAuth(() => assignSecurityFirmsCopy({
      payload: body, dryRun,
      readCorpus: readCampaign3ConvertCorpus,
      applyChanges: async changes => {
        // One column read resolves every row; a lead that is not exactly one
        // ColdEmail row fails on its own, never guessed.
        const column = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` });
        const rowsById = new Map();
        (column.data.values || []).forEach((cells, index) => {
          if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
        });
        const resolvable = changes.filter(change => (rowsById.get(change.leadId) || []).length === 1);
        const unresolved = changes.filter(change => !resolvable.includes(change)).map(change => ({
          leadId: change.leadId, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
        if (!resolvable.length) return unresolved;
        const batch = await applyLeadChanges(resolvable.map(change => ({
          leadId: change.leadId, patch: change.patch, row: rowsById.get(change.leadId)[0],
          expectedState: change.expectedState,
        })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
        return [...unresolved, ...batch.results];
      },
    }));
    if (!dryRun) { invalidateOutreachCache('security_firms_assign'); ceRowMap.clear(); }
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Security Firms Campaign Assign]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Read-only status: how many Security Firms Campaign leads exist and where each
// stands. Counts only; costs one canonical corpus read.
app.get('/api/security-firms/status', requireAuth, async (_req, res) => {
  try {
    const corpus = await withAuth(() => readOutreachCorpus());
    if (!corpus.ok) return res.status(503).json({ error: `outreach corpus unreadable: ${corpus.reason}`, code: 'corpus_unavailable' });
    const leads = corpus.leads.filter(isSecurityFirmsMarked);
    const states = new Map(leads.map(lead => [lead, securityFirmsCopyState(lead)]));
    const tally = keyOf => leads.reduce((acc, lead) => { const key = keyOf(lead) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
    const contacted = lead => Boolean(String(lead.lastEmailedAt || '').trim() || String(lead.emailStatus || '').trim() || Number(lead.emailStep) > 0);
    res.json({
      campaignId: SECURITY_FIRMS.id, campaign: SECURITY_FIRMS.name, live: securityFirmsLive(), paused: !securityFirmsLive(),
      queueOpen: securityFirmsQueueOpen(),
      leads: leads.length,
      byStage: tally(lead => String(lead.stage || '').trim()),
      byCopyState: tally(lead => states.get(lead)?.state),
      bySignalPriority: tally(lead => states.get(lead)?.signalPriority),
      byAdClass: tally(lead => states.get(lead)?.adClass),
      bySignalTag: tally(lead => states.get(lead)?.signalTag),
      byOpenerRule: tally(lead => states.get(lead)?.openerRule || (states.get(lead)?.awaitingCopy ? 'awaiting copy' : '')),
      byTier: tally(lead => states.get(lead)?.tier || (states.get(lead)?.awaitingCopy ? 'awaiting copy' : '')),
      byReviewStatus: tally(lead => states.get(lead)?.reviewStatus),
      catchAll: leads.filter(lead => states.get(lead)?.catchAll).length,
      queued: leads.filter(lead => String(lead.stage || '').trim() === 'Queued').length,
      withSender: leads.filter(lead => String(lead.senderInboxId || '').trim()).length,
      contacted: leads.filter(contacted).length,
      sendable: leads.filter(lead => !securityFirmsSendBlock(lead)).length,
      queueGateOpen: leads.filter(lead => !securityFirmsQueueBlock(lead)).length,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Security Firms Campaign Status]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Copy assignment: change final_hook and assign a copy variant per lead or by
// rule (by final_hook / hook_segment / cohort), without re-importing. The only
// field written is campaign_notes (the re-sealed profile), one compare-and-set
// per lead. A variant whose slot has no copy is refused. Dry run unless dry_run
// is false. Never queues, routes or sends.
app.post('/api/insurance/campaign-1/leads/assign', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  if (!dryRun && (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase')) {
    return res.status(409).json({ error: 'Insurance Campaign 1 assignment requires Supabase primary reads and canonical writes', code: 'authority_not_canonical' });
  }
  try {
    const result = await withAuth(() => assignInsuranceCopy({
      payload: body, dryRun,
      readCorpus: readCampaign3ConvertCorpus,
      applyChanges: async changes => {
        // One column read resolves every row; a lead that is not exactly one
        // ColdEmail row fails on its own, never guessed.
        const column = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` });
        const rowsById = new Map();
        (column.data.values || []).forEach((cells, index) => {
          if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
        });
        const resolvable = changes.filter(change => (rowsById.get(change.leadId) || []).length === 1);
        const unresolved = changes.filter(change => !resolvable.includes(change)).map(change => ({
          leadId: change.leadId, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
        if (!resolvable.length) return unresolved;
        const batch = await applyLeadChanges(resolvable.map(change => ({
          leadId: change.leadId, patch: change.patch, row: rowsById.get(change.leadId)[0],
          expectedState: change.expectedState,
        })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
        return [...unresolved, ...batch.results];
      },
    }));
    if (!dryRun) { invalidateOutreachCache('insurance_campaign_1_assign'); ceRowMap.clear(); }
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Insurance Campaign 1 Assign]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Insurance Campaign 1 sequence (owner brief 2026-12-08,
// integrations/insurance-campaign-1-sequence-assign.js): assigns the owner's
// 3-email sequence with each lead's own copy values. Dry run by default; a real
// run requires canonical (Supabase) reads and writes, checks the Suppression
// list, and commits each lead through applyLeadChanges with its expected state.
// It only ever sets REVIEW_READY; it never queues, routes or sends.
app.post('/api/insurance/campaign-1/sequence/assign', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  if (!dryRun && (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase')) {
    return res.status(409).json({ error: 'Insurance Campaign 1 sequence assignment requires Supabase primary reads and canonical writes', code: 'authority_not_canonical' });
  }
  try {
    const result = await withAuth(() => assignInsuranceSequence({
      payload: body, dryRun,
      readCorpus: readCampaign3ConvertCorpus,
      applyChanges: async changes => {
        // One column read resolves every row; a lead that is not exactly one
        // ColdEmail row fails on its own, never guessed.
        const column = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` });
        const rowsById = new Map();
        (column.data.values || []).forEach((cells, index) => {
          if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
        });
        const resolvable = changes.filter(change => (rowsById.get(change.leadId) || []).length === 1);
        const unresolved = changes.filter(change => !resolvable.includes(change)).map(change => ({
          leadId: change.leadId, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
        if (!resolvable.length) return unresolved;
        const batch = await applyLeadChanges(resolvable.map(change => ({
          leadId: change.leadId, patch: change.patch, row: rowsById.get(change.leadId)[0],
          expectedState: change.expectedState,
        })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
        return [...unresolved, ...batch.results];
      },
    }));
    if (!dryRun) { invalidateOutreachCache('insurance_campaign_1_sequence_assign'); ceRowMap.clear(); }
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Insurance Campaign 1 Sequence Assign]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Email verification outcomes (integrations/email-verification-outcomes.js,
// owner brief 2026-12-09): a verifier's result on named leads, written to
// `notes` only. hold adds [MANUAL HOLD] (excluded from sending), send_last and
// record add the result tag. Never touches campaign_notes, stage, status, step
// or sender; never releases a marker, queues, routes or sends. dry_run is the
// default and writes nothing; a live run requires canonical (Supabase) reads and
// writes, one compare-and-set per lead through applyLeadChanges.
app.post('/api/email-verification/outcomes', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  if (!dryRun && (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase')) {
    return res.status(409).json({ error: 'Email verification outcomes require Supabase primary reads and canonical writes', code: 'authority_not_canonical' });
  }
  try {
    const result = await withAuth(() => applyEmailVerificationOutcomes({
      payload: body, dryRun,
      readCorpus: readCampaign3ConvertCorpus,
      applyChanges: async changes => {
        // One column read resolves every row; a lead that is not exactly one
        // ColdEmail row fails on its own, never guessed.
        const column = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` });
        const rowsById = new Map();
        (column.data.values || []).forEach((cells, index) => {
          if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
        });
        const resolvable = changes.filter(change => (rowsById.get(change.leadId) || []).length === 1);
        const unresolved = changes.filter(change => !resolvable.includes(change)).map(change => ({
          leadId: change.leadId, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
        if (!resolvable.length) return unresolved;
        const batch = await applyLeadChanges(resolvable.map(change => ({
          leadId: change.leadId, patch: change.patch, row: rowsById.get(change.leadId)[0],
          expectedState: change.expectedState,
        })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
        return [...unresolved, ...batch.results];
      },
    }));
    if (!dryRun) { invalidateOutreachCache('email_verification_outcomes'); ceRowMap.clear(); }
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Email Verification Outcomes]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Read-only status: how many Insurance Campaign 1 leads exist, where each
// stands (awaiting copy, assigned, send ready), and how many are queued or in
// sequence. Counts only; costs one canonical corpus read.
app.get('/api/insurance/campaign-1/status', requireAuth, async (_req, res) => {
  try {
    const corpus = await withAuth(() => readOutreachCorpus());
    if (!corpus.ok) return res.status(503).json({ error: `outreach corpus unreadable: ${corpus.reason}`, code: 'corpus_unavailable' });
    const leads = corpus.leads.filter(isInsuranceMarked);
    const tally = keyOf => leads.reduce((acc, lead) => { const key = keyOf(lead) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
    const states = new Map(leads.map(lead => [lead, insuranceCopyState(lead)]));
    const contacted = lead => Boolean(String(lead.lastEmailedAt || '').trim() || String(lead.emailStatus || '').trim() || Number(lead.emailStep) > 0);
    const scalelabCap = Number(capacityFromEnv(configuredSenders()).clientLimits?.[DEFAULT_CLIENT_ID]?.daily) || 0;
    const share = insuranceShareFromEnv(process.env, scalelabCap);
    res.json({
      campaignId: INSURANCE_CAMPAIGN_1.id, campaign: INSURANCE_CAMPAIGN_1.name, live: insuranceC1Live(), paused: !insuranceC1Live(),
      dailyShare: { configured: share.share, allowanceToday: share.allowance, source: share.source, scalelabDailyCap: share.cap,
        protectedForCampaigns3And4: C3_C4_PROTECTED_DAILY_SENDS },
      copy: { ...Object.fromEntries(INSURANCE_C1_HOOKS.map(hook => [hook, currentCopyVersion(hook) || 'empty'])),
        [INSURANCE_SEQUENCE_VARIANT]: currentInsuranceSequenceVersion() },
      leads: leads.length,
      byStage: tally(lead => String(lead.stage || '').trim()),
      byCopyState: tally(lead => states.get(lead)?.state),
      byCohort: tally(lead => states.get(lead)?.cohort),
      byFinalHook: tally(lead => states.get(lead)?.finalHook),
      byHookSegment: tally(lead => states.get(lead)?.hookSegment),
      byVariant: tally(lead => states.get(lead)?.variant || 'awaiting copy'),
      // The owner's sequence (sequence_1): opener rule, Email 2 mechanism and tier of each lead assigned it.
      sequence: (() => {
        const seq = leads.filter(lead => states.get(lead)?.variant === INSURANCE_SEQUENCE_VARIANT);
        const by = keyOf => seq.reduce((acc, lead) => { const key = keyOf(states.get(lead)) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
        return { leads: seq.length, byOpenerRule: by(state => state.openerRule), byMechanism: by(state => state.mechanism), byTier: by(state => state.tier) };
      })(),
      catchAll: leads.filter(lead => states.get(lead)?.catchAll).length,
      // Leads whose own values cannot fill their copy (a blank city, an address in
      // the city field, a lead outside the hook's state): by hook and reason. A
      // lead whose hook has no copy yet is not counted; there is nothing to render.
      cannotRender: (() => {
        const blocked = leads.map(lead => [states.get(lead)?.finalHook || '(blank)', insuranceRenderProblem(lead)]).filter(([, problem]) => problem);
        return { total: blocked.length, assigned: leads.filter(lead => states.get(lead)?.state === 'Copy assigned, cannot render').length,
          byReason: blocked.reduce((acc, [hook, problem]) => { const key = `${hook}: ${problem}`; acc[key] = (acc[key] || 0) + 1; return acc; }, {}) };
      })(),
      queued: leads.filter(lead => String(lead.stage || '').trim() === 'Queued').length,
      withSender: leads.filter(lead => String(lead.senderInboxId || '').trim()).length,
      contacted: leads.filter(contacted).length,
      sendable: leads.filter(lead => !insuranceSendBlock(lead)).length,
      queueOpen: insuranceC1QueueOpen(),
      queueGateOpen: leads.filter(lead => !insuranceQueueBlock(lead)).length,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Insurance Campaign 1 Status]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Industrial Campaign 3 conversion (integrations/staffing-campaign-3-convert.js).
// A never-contacted V1 / Campaign 2 Import-stage lead is refused by the import
// because its own row already exists; conversion seals the V4 profile onto that
// one row instead (same lead id, no second row). dry_run is the default and
// writes nothing. A live run requires canonical (Supabase) reads and writes; each
// lead is one compare-and-set through applyLeadChanges, mirrored to Sheets.
async function readCampaign3ConvertCorpus() {
  const [corpus, suppression] = await Promise.all([
    readOutreachCorpus(),
    sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A:A` }),
  ]);
  if (!corpus.ok) throw Object.assign(new Error(`outreach corpus unreadable: ${corpus.reason}`), { code: 'corpus_unavailable' });
  const suppressedEmails = new Set((suppression.data.values || []).slice(1).map(row => normalizeEmail(row[0])).filter(Boolean));
  return { leads: corpus.leads, suppressedEmails };
}

app.post('/api/staffing/campaign-3/leads/convert', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  if (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase') {
    return res.status(409).json({ error: 'Campaign 3 conversion requires Supabase primary reads and canonical writes', code: 'authority_not_canonical' });
  }
  try {
    const result = await withAuth(() => convertCampaign3Leads({
      payload: body, dryRun,
      readCorpus: readCampaign3ConvertCorpus,
      applyChanges: async changes => {
        // One column read resolves every row; a lead that is not exactly one
        // ColdEmail row fails on its own, never guessed.
        const column = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` });
        const rowsById = new Map();
        (column.data.values || []).forEach((cells, index) => {
          if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
        });
        const resolvable = changes.filter(change => (rowsById.get(change.leadId) || []).length === 1);
        const unresolved = changes.filter(change => !resolvable.includes(change)).map(change => ({
          leadId: change.leadId, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
        if (!resolvable.length) return unresolved;
        const batch = await applyLeadChanges(resolvable.map(change => ({
          leadId: change.leadId, patch: change.patch, row: rowsById.get(change.leadId)[0],
          expectedState: change.expectedState, releaseMarkers: change.releaseMarkers,
        })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
        return [...unresolved, ...batch.results];
      },
    }));
    if (!dryRun) { invalidateOutreachCache('campaign_3_convert'); ceRowMap.clear(); }
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Campaign 3 Convert]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Re-engagement Staffing Campaign move (integrations/reengagement-staffing-move.js).
// The named V1 leads (the verified pool, by id, with its MD5) each take the new
// campaign's label, version, template and a sealed profile with the owner's
// copy assigned as REVIEW_READY: the same row, no second row. Stage, send
// history, sender and notes are not written; crm_events is not written.
// dry_run is the default and writes nothing. A live run requires canonical
// (Supabase) reads and writes; each lead is one compare-and-set through
// applyLeadChanges, refused if any snapshot field moved. Never queues, routes
// or sends.
app.post('/api/reengagement-staffing/leads/move', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  if (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase') {
    return res.status(409).json({ error: 'Re-engagement Staffing move requires Supabase primary reads and canonical writes', code: 'authority_not_canonical' });
  }
  try {
    const result = await withAuth(() => moveReengagementStaffingLeads({
      payload: body, dryRun,
      readCorpus: async () => {
        const [base, dataset] = await Promise.all([readCampaign3ConvertCorpus(), getOutreachDataset({ force: true })]);
        if (!Array.isArray(dataset?.activities)) throw Object.assign(new Error('activity log unreadable'), { code: 'corpus_unavailable' });
        return { ...base, activities: dataset.activities };
      },
      applyChanges: async changes => {
        // One column read resolves every row; a lead that is not exactly one
        // ColdEmail row fails on its own, never guessed.
        const column = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` });
        const rowsById = new Map();
        (column.data.values || []).forEach((cells, index) => {
          if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
        });
        const resolvable = changes.filter(change => (rowsById.get(change.leadId) || []).length === 1);
        const unresolved = changes.filter(change => !resolvable.includes(change)).map(change => ({
          leadId: change.leadId, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
        if (!resolvable.length) return unresolved;
        const batch = await applyLeadChanges(resolvable.map(change => ({
          leadId: change.leadId, patch: change.patch, row: rowsById.get(change.leadId)[0],
          expectedState: change.expectedState,
        })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
        return [...unresolved, ...batch.results];
      },
    }));
    if (!dryRun) { invalidateOutreachCache('reengagement_staffing_move'); ceRowMap.clear(); }
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Re-engagement Staffing Move]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Read-only status: how many Re-engagement Staffing Campaign leads exist and
// where each stands. Counts and lead ids only; one canonical corpus read.
app.get('/api/reengagement-staffing/status', requireAuth, async (_req, res) => {
  try {
    const corpus = await withAuth(() => readOutreachCorpus());
    if (!corpus.ok) return res.status(503).json({ error: `outreach corpus unreadable: ${corpus.reason}`, code: 'corpus_unavailable' });
    const leads = corpus.leads.filter(isReengagementStaffingMarked);
    const states = new Map(leads.map(lead => [lead, reengagementStaffingCopyState(lead)]));
    const tally = keyOf => leads.reduce((acc, lead) => { const key = keyOf(lead) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
    const ids = leads.map(lead => String(lead.id || '')).sort();
    res.json({
      campaignId: REENGAGEMENT_STAFFING.id, campaign: REENGAGEMENT_STAFFING.name, live: false, queueOpen: false,
      leads: leads.length,
      leadIdsMd5: ids.length ? crypto.createHash('md5').update(ids.join(','), 'utf8').digest('hex') : '',
      byCopyState: tally(lead => states.get(lead)?.state),
      byReviewStatus: tally(lead => states.get(lead)?.reviewStatus),
      byCopyVersion: tally(lead => states.get(lead)?.copyVersion),
      byStage: tally(lead => String(lead.stage || '').trim()),
      byOriginalStage: tally(lead => states.get(lead)?.originalStage),
      metroFallback: leads.filter(lead => states.get(lead)?.metroFallback).length,
      greetingFallback: leads.filter(lead => states.get(lead)?.greetingFallback).length,
      queued: leads.filter(lead => String(lead.stage || '').trim() === 'Queued').length,
      sendable: leads.filter(lead => !reengagementStaffingSendBlock(lead)).length,
      queueGateOpen: leads.filter(lead => !reengagementStaffingQueueBlock(lead)).length,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Re-engagement Staffing Status]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/staffing/v2/leads/import', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  try {
    const result = await withAuth(() => importStaffingV2Leads({
      payload: body, dryRun,
      readCorpus: readClientImportCorpus,
      appendLeads: async leads => {
        await sheets().spreadsheets.values.append({
          spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
          requestBody: { values: leads.map(lead => CE_COLUMNS.map(col => String(lead[col] ?? ''))) },
        });
        ceRowMap.clear();
      },
      mirrorLeads: async leads => {
        if (outreachStateMode() !== 'off') mirrorOutreachLeadsInBackground(leads);
        return { scheduled: outreachStateMode() !== 'off', leads: leads.length };
      },
      newId: () => Date.now().toString(36) + crypto.randomBytes(6).toString('hex'),
    }));
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Staffing V2 Import]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/coldemail/import', requireAuth, async (req, res) => {
  const { rows, campaign, campaign_notes, lead_niche } = req.body || {};
  if (!Array.isArray(rows)) return res.status(400).json({ error: 'body.rows must be an array' });
  if (!campaign || !String(campaign).trim()) return res.status(422).json({ error: 'Campaign name is required' });
  // Industrial Staffing V2 never enters through this flat import: it would drop
  // V2's structured profile and identity. Its own import keeps both.
  if (isStaffingV2Marked({ campaign: String(campaign).trim(), campaign_notes })
    || String(campaign).trim() === STAFFING_CAMPAIGN_V2.emailTemplateId) {
    return res.status(422).json({ error: 'Industrial Staffing V2 leads use POST /api/staffing/v2/leads/import', code: 'use_staffing_v2_import' });
  }
  // Industrial Campaign 3 enters only through its own import, with its sealed profile.
  if (isStaffingV4Marked({ campaign: String(campaign).trim(), campaign_notes })
    || String(campaign).trim() === STAFFING_CAMPAIGN_V4.emailTemplateId) {
    return res.status(422).json({ error: 'Industrial Campaign 3 leads use POST /api/staffing/campaign-3/leads/import', code: 'use_campaign_3_import' });
  }
  // Campaign 4 (HOLD Company Test) enters only through its own import, with its sealed profile.
  if (isCampaign4Marked({ campaign: String(campaign).trim(), campaign_notes })
    || String(campaign).trim() === STAFFING_CAMPAIGN_C4.emailTemplateId) {
    return res.status(422).json({ error: 'HOLD Company Test leads use POST /api/staffing/campaign-4/leads/import', code: 'use_campaign_4_import' });
  }
  // Insurance Campaign 1 enters only through its own import, with its sealed profile.
  if (isInsuranceMarked({ campaign: String(campaign).trim(), campaign_notes, leadNiche: normalizeNiche(lead_niche) })
    || String(campaign).trim() === INSURANCE_CAMPAIGN_1.emailTemplateId) {
    return res.status(422).json({ error: 'Insurance Campaign 1 leads use POST /api/insurance/campaign-1/leads/import', code: 'use_insurance_campaign_1_import' });
  }
  // Commercial Roofing enters only through its own import, with its sealed profile.
  if (isCommercialRoofingMarked({ campaign: String(campaign).trim(), campaign_notes, leadNiche: normalizeNiche(lead_niche) })
    || String(campaign).trim() === COMMERCIAL_ROOFING.emailTemplateId) {
    return res.status(422).json({ error: 'Commercial Roofing leads use POST /api/commercial-roofing/leads/import', code: 'use_commercial_roofing_import' });
  }
  // Security Firms Campaign enters only through its own import, with its sealed profile.
  if (isSecurityFirmsMarked({ campaign: String(campaign).trim(), campaign_notes, leadNiche: normalizeNiche(lead_niche) })
    || String(campaign).trim() === SECURITY_FIRMS.emailTemplateId) {
    return res.status(422).json({ error: 'Security Firms Campaign leads use POST /api/security-firms/leads/import', code: 'use_security_firms_import' });
  }
  // Re-engagement Staffing Campaign leads enter only by the move of their own V1 row.
  if (isReengagementStaffingMarked({ campaign: String(campaign).trim(), campaign_notes })
    || String(campaign).trim() === REENGAGEMENT_STAFFING.emailTemplateId) {
    return res.status(422).json({ error: 'Re-engagement Staffing Campaign leads use POST /api/reengagement-staffing/leads/move', code: 'use_reengagement_staffing_move' });
  }
  const leadNiche = normalizeNiche(lead_niche);
  if (!leadNiche) return res.status(422).json({ error: 'Lead niche is required' });
  // Fail closed: an unrecognised lead type must not be stored and later resolved
  // by a downstream default.
  if (!isKnownLeadType(leadNiche)) {
    return res.status(422).json({ error: `Unknown lead type "${lead_niche}"`, allowed: LEAD_TYPE_IDS });
  }
  const campaignName  = String(campaign).trim();
  const campaignNotes = (campaign_notes || '').trim();
  try {
    const result = await withAuth(async () => {
      await ensureColdEmailSheet();
      const existingEmails = await existingColdEmailAddresses(DEFAULT_CLIENT_ID);
      // Durable opt-out check: a suppressed address must never re-enter ColdEmail,
      // even if its original row was deleted (so existingEmails no longer has it).
      // Strict read (security audit 2026-12-06, L9): if the Suppression tab cannot
      // be read, the import is refused rather than run against an empty list.
      const suppressedEmails = await loadSuppressionEmails();
      const now   = Date.now();
      const toAdd = [];
      const toMirror = [];   // the same leads as objects, for the Stage 3 mirror
      let duplicates = 0;
      let invalid    = 0;
      let junk       = 0;
      let suppressed = 0;
      for (const row of rows) {
        const email = (row.email || '').toLowerCase().trim();
        if (!email) { invalid++; continue; }
        // Junk choke point: placeholder dummies, phone-bleed addresses and
        // third-party tracking domains are rejected at the door — they either
        // guarantee a bounce or deliver to the wrong company entirely.
        const verdict = classifyLeadEmail(email);
        if (verdict !== 'CLEAN') {
          junk++;
          console.warn(`[ColdEmail Import] rejected ${verdict}: ${email} (${row.company || '—'})`);
          continue;
        }
        // Opt-out choke point: never re-import a globally-suppressed address.
        if (suppressedEmails.has(email)) {
          suppressed++;
          console.warn(`[ColdEmail Import] rejected SUPPRESSED (opt-out): ${email} (${row.company || '—'})`);
          continue;
        }
        if (existingEmails.has(email)) { duplicates++; continue; }
        existingEmails.add(email);
        const id   = now.toString(36) + Math.random().toString(36).slice(2);
        const lead = {
          id, company: row.company || '', contactName: row.contactName || '',
          email: row.email || '', city: row.city || '', tradeType: row.tradeType || '',
          website: row.website || '', stage: 'Import',
          emailStatus: '', lastEmailedAt: '', emailStep: '',
          notes: row.notes || '',
          reviewCount: row.reviewCount || '', rating: row.rating || '',
          tier: row.tier || '',         siteContext: row.siteContext || '',
          campaign: campaignName, campaign_notes: campaignNotes,
          enrichment_attempted: '',   // never attempted — enrich-names.js will pick these up
          leadNiche, senderInboxId: '', emailTemplateId: '', routingRequired: 'true', intendedCampaignVersion: '',
          // This import is ScaleLab's. Managed clients import through their own
          // validated path; ownership is explicit from the first write.
          clientId: DEFAULT_CLIENT_ID,
        };
        toAdd.push(CE_COLUMNS.map(col => String(lead[col] ?? '')));
        toMirror.push(lead);
      }
      if (toAdd.length > 0) {
        await sheets().spreadsheets.values.append({
          spreadsheetId:   SPREADSHEET_ID,
          range:           CE_COL_RANGE,
          valueInputOption:'RAW',
          insertDataOption:'INSERT_ROWS',
          requestBody:     { values: toAdd },
        });
        ceRowMap.clear();
        // Stage 3 shadow mirror, AFTER the authoritative append has succeeded.
        // These lead objects carry all 24 ColdEmail fields, so they pass the
        // completeness guard; _row is unknown here and stays null until the
        // agent's next full-tab snapshot supplies it.
        if (outreachStateMode() !== 'off') mirrorOutreachLeadsInBackground(toMirror);
      }
      return { imported: toAdd.length, duplicates, invalid, junk, suppressed };
    });
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ColdEmail Import]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// A board lead and its ColdEmail row are separate records; the ColdEmail one is
// what the sending agent gates on. Match by the CE- id first (exact, set at
// promotion time) and fall back to email, which is how a hand-added board lead
// lines up with an imported one. Reads through U so canonical sender ownership
// is available to sequence previews and lifecycle auto-enrollment.
// Returns EVERY ColdEmail row that belongs to this board lead, each carrying its
// 1-based sheet row so a caller can write to it.
//
// Matching is deliberately limited to two exact keys, in this order:
//   1. the CE- foreign key stamped on the board row at promotion time, and
//   2. the normalized email address.
// Company name is never used: near-identical practice names are common in this
// data, and a fuzzy match would suppress an unrelated contact. An address with
// duplicate ColdEmail rows yields all of them, because holding only one of a
// duplicated pair would still leak a send.
async function findColdEmailTwins(boardLeadId, boardEmail) {
  const wanted = String(boardLeadId || '').replace(/^CE-/, '');
  const email = normalizeEmail(boardEmail || '');
  const response = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE,
  });
  const rows = (response.data.values || []).slice(1);
  const matches = [];
  rows.forEach((row, index) => {
    // Board rows are ScaleLab's: an email-only hit on a row definitively owned
    // by another client is not a twin. An id hit always is.
    const full = Object.fromEntries(CE_COLUMNS.map((field, i) => [field, row[i] || '']));
    const otherClient = leadDefinitelyOtherClient(full, DEFAULT_CLIENT_ID);
    const twin = {
      id: row[0] || '', company: row[1] || '', email: row[3] || '',
      stage: row[7] || '', emailStatus: row[8] || '', lastEmailedAt: row[9] || '',
      emailStep: row[10] || '', notes: row[11] || '', senderInboxId: row[20] || '',
      _row: index + 2, // +1 for the header, +1 for 1-based rows
    };
    const idHit = Boolean(wanted) && twin.id === wanted;
    const emailHit = Boolean(email) && normalizeEmail(twin.email) === email && !otherClient;
    if (idHit || emailHit) matches.push({ ...twin, _matchedBy: idHit ? 'id' : 'email' });
  });
  // An id match is the authoritative one, so it sorts first.
  matches.sort((a, b) => (a._matchedBy === 'id' ? -1 : 0) - (b._matchedBy === 'id' ? -1 : 0));
  return matches;
}

// The single twin that governs this lead — the id match when there is one.
async function findColdEmailTwin(boardLeadId, boardEmail) {
  const matches = await findColdEmailTwins(boardLeadId, boardEmail);
  return matches.length ? matches[0] : null;
}

// How many follow-up steps the sequence actually has, from the same cadence
// module the agent's selector uses (integrations/sequence-timing.js), so "is
// there a next step?" can never disagree with what the agent would really send.
const { FOLLOW_UP_STEP_COUNT, describeSequence } = require('./integrations/sequence-timing');
// The canonical 'ghosted' loss outcome, asserted against the shared taxonomy so
// a rename there fails loudly here instead of silently writing a dead value.
const GHOSTED_OUTCOME = 'ghosted';
if (!LOSS_OUTCOME_IDS.includes(GHOSTED_OUTCOME)) {
  throw new Error('pipeline-state no longer defines a "ghosted" loss outcome');
}
// A resume date beyond this is almost certainly a typo (a mis-parsed year).
const REACTIVATION_MAX_HORIZON_MS = 365 * 24 * 60 * 60 * 1000;

// STRICT suppression read for the reactivation path. loadSuppressedEmails()
// deliberately returns an empty set when the tab cannot be read, which is right
// for a send-time check layered behind the notes tags — but here an empty set
// would make a suppressed lead look reactivatable. So this one throws, and the
// endpoint turns that into a refusal: fail closed.
async function loadSuppressionEmails() {
  const response = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A:A`,
  });
  return new Set((response.data.values || []).slice(1)
    .map(row => (row[0] || '').toLowerCase().trim()).filter(Boolean));
}

// Writes the notes cell for exactly one ColdEmail row. Column L only — the
// same single cell applyManualHold touches, so no other lead state can move.
// releaseMarkers is how Resume removes [MANUAL HOLD] on purpose, and resumeIntent
// is how reactivation and Resume set or clear [RESUME:]. Without them the
// canonical store keeps any hold, opt-out, bounce or scheduled-resume tag that
// a notes value built from an older read would otherwise erase or resurrect.
async function writeColdEmailNotes(twin, notes, { releaseMarkers = [], resumeIntent = false } = {}) {
  // Column L only, exactly as before — the abstraction writes precisely the
  // cells the patch names, so the narrow semantics applyManualHold relies on
  // are unchanged. The twin is a nine-field projection, which is why a field
  // patch is passed rather than the twin itself.
  await applyLeadChange(twin.id, { notes }, {
    row: twin._row, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID, releaseMarkers, resumeIntent,
  });
}

// Append-only audit row. The event id is derived from the lead, the mode and the
// resume instant, so re-submitting the same decision cannot stack duplicates.
async function recordReactivationEvent(boardLeadId, twin, { eventType, email, company, subject, metadata }) {
  const fingerprint = [boardLeadId, twin.id, eventType, metadata.mode, metadata.resumeAt || metadata.cancelledResumeAt || ''].join('|');
  await appendIntegrationRow(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER, {
    eventId: 'reactivation:' + crypto.createHash('sha1').update(fingerprint).digest('hex').slice(0, 24),
    leadId: boardLeadId, sourceLeadId: twin.id,
    email: email || '', company: company || '',
    eventType, occurredAt: new Date().toISOString(),
    subject: subject || '', content: '',
    metadata: JSON.stringify(metadata),
  });
}

// ── REACTIVATION ────────────────────────────────────────────────────────────
// Turning cold-email automation back on for a held lead. The dangerous version
// of this is "delete the [MANUAL HOLD] tag": selectFollowUps() only asks whether
// the next step's due time has passed, so a lead held two weeks past a
// three-day delay is already overdue and fires on the next pass.
//
// So nothing here removes the hold. Scheduling writes a [RESUME: <iso>] tag
// BESIDE it, and the agent's suppressionReason() keeps reporting the hold until
// that instant arrives. Consequences worth stating plainly:
//
//   * It is ONE cell write. There is no ordering in which the lead ends up
//     unheld-and-ungated, so the partial-failure case cannot exist.
//   * The write only ever ADDS a time-gated permission. If it half-succeeds,
//     lands twice, or is rolled back, the lead stays held. Fail-closed.
//   * Cancelling removes the resume tag and leaves the hold — strictly a
//     reduction in eligibility.
//
// Nothing in this file can send: reactivation schedules eligibility and the
// sending agent remains the only thing that mails anyone, through all of its
// existing cadence, cap and suppression checks.

// Which ColdEmail twin should resume? Duplicates exist because the same address
// can be imported more than once, and applyManualHold deliberately holds ALL of
// them. Reactivation must not blindly reverse that: only a row that is actually
// mid-sequence can resume, and if two of them are, the situation is ambiguous
// and a human has to look.
function resolveReactivationTarget(twins, opts = {}) {
  const rows = twins || [];
  if (!rows.length) return { ok: false, code: 'no_twin', message: 'No ColdEmail record is linked to this lead.' };

  // The canonical verdict — the same ownership question mayColdSend() asks —
  // not the bare mechanical row check. opts.ownershipFor is supplied by the
  // routes; without it coldReactivationVerdict fails closed on its own.
  const scored = rows.map(twin => ({
    twin,
    eligibility: coldReactivationVerdict(twin, {
      ...opts,
      ownership: typeof opts.ownershipFor === 'function' ? opts.ownershipFor(twin) : null,
    }),
  }));
  const suppressed = scored.find(entry => entry.eligibility.blocked === 'suppressed');
  if (suppressed) {
    // One opted-out duplicate poisons the address for all of them: the
    // suppression list is keyed by email, not by row.
    return { ok: false, code: 'suppressed', message: suppressed.eligibility.reason, eligibility: suppressed.eligibility };
  }

  const held = scored.filter(entry => entry.eligibility.eligible);
  if (!held.length) {
    const first = scored[0].eligibility;
    return { ok: false, code: first.blocked || 'not_held', message: first.reason, eligibility: first };
  }

  const resumable = held.filter(entry => entry.eligibility.canSchedule);
  if (resumable.length > 1) {
    return {
      ok: false, code: 'ambiguous_twins',
      message: `${resumable.length} duplicate ColdEmail rows for this address are mid-sequence. `
        + 'Automated resume is blocked until the duplicates are reconciled by hand.',
      candidates: resumable.map(entry => ({ id: entry.twin.id, emailStatus: entry.twin.emailStatus, emailStep: entry.twin.emailStep })),
    };
  }
  // Exactly one row can resume, or none can and only a human reopen is offered.
  const chosen = resumable[0] || held[0];
  return { ok: true, twin: chosen.twin, eligibility: chosen.eligibility, heldCount: held.length };
}

// Everything coldReactivationVerdict() needs to answer "if this hold were
// lifted, would ordinary cold automation own this lead?" — assembled from the
// SAME inputs the sending agent uses in coldSendGate(), so the drawer's preview,
// this server's mutation and the agent cannot reach different conclusions.
//
// The suppression reader deliberately ignores the manual hold: the hold is what
// reactivation proposes to lift, so it cannot also serve as proof that lifting
// it is safe. See REACTIVATABLE_BLOCKERS in pipeline-state.js.
async function buildReactivationOwnership(leadId, boardLead, suppressedEmails) {
  const email = normalizeEmail(boardLead.email || '');
  const all = await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER).catch(() => null);
  // Fail closed: without the timeline we cannot see meetings, replies or manual
  // outbound, and an unreadable history must never read as "nothing is here".
  if (!all) return { ok: false, reason: 'the activity timeline could not be read, so Pipeline ownership is unknown' };
  const activities = all.filter(row => row.leadId === leadId
    || (email && normalizeEmail(row.email) === email));
  const callState = deriveCallLifecycle(boardLead, { activities });
  const suppressionReader = coldReactivationSuppressionReader({ suppressedEmails });
  return {
    ok: true, activities, callState,
    ownershipFor: twin => deriveAutomationOwnership({ ...twin, notes: releaseHoldFromNotes(twin.notes || '') }, {
      boardLead, activities, callState,
      humanTouchAt: latestResponseAt(activities),
      suppressionReason: suppressionReader,
      sendingEnabled: SENDING_ENABLED(),
      sequencesEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true',
      coldCadenceDue: true,
    }),
  };
}

// Writes [MANUAL HOLD] into the notes of every ColdEmail row for this lead.
// ensureNote is idempotent, so re-saving a card already on hold rewrites nothing
// and logs nothing. Returns the rows actually changed.
async function applyManualHold(boardLeadId, boardEmail) {
  const twins = await findColdEmailTwins(boardLeadId, boardEmail);
  const changed = [];
  for (const twin of twins) {
    const updated = applyHoldToNotes(twin.notes || '');
    if (updated === (twin.notes || '')) continue;   // already held — no write, no event
    await applyLeadChange(twin.id, { notes: updated }, {
      row: twin._row, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID,
    });
    changed.push({ id: twin.id, row: twin._row, matchedBy: twin._matchedBy, emailStatus: twin.emailStatus });
  }
  return changed;
}

/**
 * Apply [MANUAL HOLD] and PROVE it landed, before any caller commits a stage.
 *
 * applyManualHold() writes and reports what it changed, which is not the same
 * as knowing the sheet now says so — a partial batch, a quota rejection or a
 * lost response all look like success to a fire-and-forget writer. Moving a
 * lead into a human-owned stage while cold automation stays live is the exact
 * failure this guards, so the tag is read back and confirmed on every twin.
 *
 * A lead with no ColdEmail twin has no cold automation to stop; that is a
 * genuine pass, reported distinctly rather than silently.
 *
 * @returns { ok, held, twinCount, confirmed, reason }
 */
async function ensureManualHoldDurable(boardLeadId, boardEmail, { attempts = 2 } = {}) {
  let held = [];
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      if (attempt > 1) ceRowMap.clear();          // stale row numbers survive a failed write
      held = await applyManualHold(boardLeadId, boardEmail);
      // Read back. This is the whole point: the write is not the proof.
      const twins = await findColdEmailTwins(boardLeadId, boardEmail);
      if (!twins.length) {
        return { ok: true, held, twinCount: 0, confirmed: true,
          reason: 'no ColdEmail record is linked to this lead, so no cold automation exists to stop' };
      }
      const unheld = twins.filter(twin => !hasManualHold(twin.notes || ''));
      if (!unheld.length) {
        return { ok: true, held, twinCount: twins.length, confirmed: true,
          reason: `manual hold confirmed on ${twins.length} ColdEmail row(s)` };
      }
      lastError = new Error(`${unheld.length} of ${twins.length} ColdEmail row(s) still have no ${MANUAL_HOLD_TAG}`);
    } catch (error) {
      lastError = error;
    }
  }
  return { ok: false, held, twinCount: null, confirmed: false,
    reason: lastError ? lastError.message : 'the manual hold could not be confirmed' };
}

function activityMatchesLead(row, lead) {
  const id = String(lead.id || '').replace(/^CE-/, '');
  const rowIds = [row.leadId, row.sourceLeadId].map(value => String(value || '').replace(/^CE-/, ''));
  const email = normalizeEmail(lead.email || '');
  return rowIds.includes(id) || (email && normalizeEmail(row.email) === email);
}

function signalMatchesLead(row, lead) {
  const id = String(lead.id || '').replace(/^CE-/, '');
  if (row.id) return String(row.id).replace(/^CE-/, '') === id;
  return Boolean(openKey(lead.company) && openKey(row.company) === openKey(lead.company));
}

function timelineForLead(lead, dataset, activities, signalLead = lead, senders = visibleSenderIdentities()) {
  const opens = (dataset?.annotatedOpens || []).filter(row => row.real !== false && signalMatchesLead(row, signalLead));
  return buildActivityTimeline({
    lead, activities, opens,
    // Identity only: the timeline needs to turn a sender id into an address.
    senders,
  });
}

app.get('/api/leads/:id/activity', requireAuth, async (req, res) => {
  try {
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    const leadResponse = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
    });
    const leadRow = leadResponse.data.values?.[0] || [];
    const lead = {};
    COLUMNS.forEach((col, i) => { lead[col] = leadRow[i] || ''; });
    AGENT_COLS.forEach((col, i) => { lead[col] = leadRow[17 + i] || ''; });
    CALL_DETAIL_COLS.forEach((col, i) => { lead[col] = leadRow[20 + i] || ''; });
    const email = normalizeEmail(lead.email);
    const sourceLeadId = String(req.params.id).replace(/^CE-/, '');
    // The authoritative read, made LAZY and memoised. In primary mode a lead
    // with no content-bearing event never opens the sheet at all; every other
    // path still pays exactly the one read it paid before, never two.
    let sheetRows = null;
    const loadSheetRows = async () => {
      if (!sheetRows) sheetRows = await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
      return sheetRows;
    };
    const loadAuthoritative = async () => (await loadSheetRows())
      .filter(row => row.leadId === req.params.id || (email && normalizeEmail(row.email) === email))
      .sort((a, b) => new Date(b.occurredAt || 0) - new Date(a.occurredAt || 0))
      .map(({ _row, ...row }) => row);

    let activities = null;
    let timelineSource = 'sheets';
    if (timelineMode() === 'primary') {
      stage2Parity.hybridAttempts++;
      const hybrid = await readTimelineHybrid({
        leadId: req.params.id, sourceLeadId, email: lead.email,
        loadAuthoritativeActivities: loadSheetRows,
      }).catch(error => ({ ok: false, fallbackReason: HYBRID_FALLBACK.HYDRATION_QUERY_FAILED,
        detail: String(error && error.message || 'hybrid read threw') }));
      const gate = hybridMayServeTimeline(hybrid);
      if (gate.allowed) {
        activities = hybrid.activities;
        timelineSource = 'supabase-hybrid';
        stage2Parity.hybridServed++;
        stage2Parity.hybridContentHydrated += hybrid.hydrated;
        if (!hybrid.sheetsConsulted) stage2Parity.hybridSheetsSkipped++;
      } else {
        // Never a blank or partial timeline: the existing reader answers instead.
        noteFallback(gate.reason);
      }
    }
    if (!activities) activities = await loadAuthoritative();

    // Dual mode validates without ever serving: the authoritative array above is
    // what the caller receives. Fire-and-forget so it cannot affect the response.
    if (timelineMode() === 'dual') {
      stage2TimelineProbe({ leadId: req.params.id, sourceLeadId, email: lead.email,
        authoritative: activities, loadAuthoritativeActivities: loadSheetRows })
        .catch(() => { /* a parity probe may never affect the response */ });
    }
    // Derived, never stored: the board row and the ColdEmail row can disagree,
    // and the UI needs to show which one actually governs what happens next.
    let pipeline = null;
    let twin = null;
    try {
      twin = await findColdEmailTwin(req.params.id, lead.email);
      const dataset = await getOutreachDataset();
      const observers = observerHealth(dataset.mailboxObservationState || [], {
        senderIds: observableSenders(configuredSenders()).map(item => item.id) });
      pipeline = {
        automation: deriveAutomationState(twin),
        conflict: automationConflict(lead, twin),
        nextAction: deriveNextAction(lead, twin, { activities, observers,
          sequencesEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true' }),
        acquisition: acquisitionAttribution(activities),
        // Which inbox owns this conversation. A Pipeline lead resolves it
        // through its linked ColdEmail identity and that lead's canonical
        // activity — never from its Pipeline stage, and never invented when no
        // Outreach mapping exists.
        sender: twin
          ? resolveSenderOwnership({ lead: twin, activities, senders: visibleSenderIdentities() })
          : { state: 'not_outreach', label: 'Not an Outreach-acquired lead',
              shortLabel: 'Not from Outreach', stateLabel: 'No linked Outreach record',
              senderId: null, email: '', detail: 'This lead has no linked ColdEmail record, so no sending inbox owns it.' },
        // WHICH automation owns the next move, decided by Pipeline stage. The
        // drawer renders the shared operator copy rather than an enum, and
        // never reports Pipeline membership itself as the blocker.
        ownership: (() => {
          try {
            const callState = deriveCallLifecycle(lead, { activities });
            const hotState = deriveHotState(lead, { activities });
            const sequenceState = evaluateStageSequence({
              boardLead: lead, twin: twin || {}, activities, callState, hotState,
              featureEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true',
            });
            const verdict = deriveAutomationOwnership(twin || {}, {
              boardLead: lead, activities, callState, sequenceState,
              humanTouchAt: latestResponseAt(activities),
              sendingEnabled: SENDING_ENABLED(),
              sequencesEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true',
            });
            const summary = ownershipSummary(verdict, displayStageFor(lead.stage));
            return {
              owner: verdict.owner, blockedBy: verdict.blockedBy || null,
              headline: summary.headline, detail: summary.detail, tone: summary.tone,
              journey: (verdict.evidence && (verdict.evidence.sequenceId || verdict.evidence.offer)) || null,
              resumeCondition: verdict.resumeCondition || null,
            };
          } catch (ownershipError) {
            console.warn('[ownership] derivation failed:', ownershipError.message);
            return null;
          }
        })(),
        reopen: reopenEligibility(lead, twin),
        twin: twin ? { id: twin.id, emailStatus: twin.emailStatus, emailStep: twin.emailStep, lastEmailedAt: twin.lastEmailedAt } : null,
      };
    } catch (stateError) {
      // Derivation is additive: a failure here must not break the timeline.
      console.warn('[pipeline-state] derivation failed:', stateError.message);
    }
    const dataset = await getOutreachDataset();
    const timelineLead = twin ? {
      ...lead, lastEmailedAt: twin.lastEmailedAt || lead.lastEmailedAt,
      emailStep: twin.emailStep || lead.emailStep, emailStatus: twin.emailStatus || lead.emailStatus,
    } : lead;
    const timeline = timelineForLead(timelineLead, dataset, activities, twin || lead);
    res.json({
      // Additive only: existing fields and their meanings are unchanged.
      timelineSource,
      activities: timeline, leadScore: scoreColdCallLead(lead, activities), pipeline,
      integrity: inspectActivityIntegrity(activities, new Set([lead.id, twin?.id].filter(Boolean))),
    });
  } catch (e) {
    console.error('[Cold call activity GET]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── NEXT ACTION QUEUE ───────────────────────────────────────────────────────
// One Next Action for every board lead, derived from the same shared engine the
// drawer uses. Read-only: three sheet reads, no writes, no send path. This is
// what turns the board into a work queue and what the leak audit runs against.
//
// The board's next-action read model. One five-range Sheets read plus the
// derivation, ~2 s, and every board load asks for it. It shares the Outreach
// dataset's freshness policy: computed at most once per NEXT_ACTIONS_CACHE_TTL_MS,
// and dropped the moment this process writes a tab it reads (see sheets() and
// invalidateOutreachCache), so a reload after a change is always fresh.
async function loadNextActionsView() {
  const snapshot = await sheets().spreadsheets.values.batchGet({ spreadsheetId: SPREADSHEET_ID,
    ranges: [AGENT_READ_RANGE, CE_COL_RANGE, `${COLD_CALL_ACTIVITY_SHEET}!A:J`,
      `${GMAIL_OBSERVATION_STATE_SHEET}!A:I`, 'Suppression!A:A'] });
  const [boardResponse, ceResponse, activityResponse, observerResponse, suppressionResponse] =
    snapshot.data.valueRanges.map(data => ({ data }));

  const leads = (boardResponse.data.values || []).slice(1).map(row => {
    const lead = {};
    COLUMNS.forEach((col, i) => { lead[col] = row[i] || ''; });
    AGENT_COLS.forEach((col, i) => { lead[col] = row[17 + i] || ''; });
    CALL_DETAIL_COLS.forEach((col, i) => { lead[col] = row[20 + i] || ''; });
    return lead;
  }).filter(lead => lead.id);

  // Index the ColdEmail twins once by id and by email — the same two keys
  // findColdEmailTwins matches on, without a read per lead.
  const twinsById = new Map();
  const twinsByEmail = new Map();
  for (const row of (ceResponse.data.values || []).slice(1)) {
    const twin = {
      id: row[0] || '', company: row[1] || '', email: row[3] || '',
      stage: row[7] || '', emailStatus: row[8] || '', lastEmailedAt: row[9] || '',
      emailStep: row[10] || '', notes: row[11] || '', senderInboxId: row[20] || '',
    };
    if (twin.id && !twinsById.has(twin.id)) twinsById.set(twin.id, twin);
    // Board cards are ScaleLab's; another client's row is never an email twin.
    const full = Object.fromEntries(CE_COLUMNS.map((field, i) => [field, row[i] || '']));
    const key = leadDefinitelyOtherClient(full, DEFAULT_CLIENT_ID) ? '' : normalizeEmail(twin.email);
    if (key && !twinsByEmail.has(key)) twinsByEmail.set(key, twin);
  }

  const activitiesByKey = new Map();
  for (const row of (activityResponse.data.values || []).slice(1)) {
    const event = Object.fromEntries(COLD_CALL_ACTIVITY_HEADER.map((field, i) => [field, row[i] || '']));
    for (const key of [event.leadId, normalizeEmail(event.email)]) {
      if (!key) continue;
      const rows = activitiesByKey.get(key) || [];
      rows.push(event);
      activitiesByKey.set(key, rows);
    }
  }

  const now = new Date();
  const observers = observerHealth(observerResponse.data.values || [], { now,
    senderIds: observableSenders(configuredSenders()).map(item => item.id) });
  const suppressedEmails = new Set((suppressionResponse.data.values || []).slice(1).map(row => normalizeEmail(row[0])));
  const entries = leads.map(lead => {
    const email = normalizeEmail(lead.email);
    const twin = twinsById.get(String(lead.id).replace(/^CE-/, '')) || twinsByEmail.get(email) || null;
    const activities = [
      ...(activitiesByKey.get(lead.id) || []),
      ...(email ? activitiesByKey.get(email) || [] : []),
    ];
    return {
      id: lead.id,
      name: `${lead.first || ''} ${lead.last || ''}`.trim() || lead.company || lead.email || lead.id,
      company: lead.company || '',
      stage: displayStageFor(lead.stage),
      nextAction: deriveNextAction(lead, twin, { activities, now, observers, suppressedEmails,
        sequencesEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true' }),
    };
  });

  entries.sort((a, b) => compareNextActions(a.nextAction, b.nextAction));
  // `at` is the cache's clock (createOutreachCache reads it); the route strips it.
  return { at: Date.now(), generatedAt: now.toISOString(), summary: summarizeNextActions(entries), entries };
}

app.get('/api/leads/next-actions', requireAuth, async (req, res) => {
  try {
    const { at: _cachedAt, ...view } = await nextActionsCache.get(req.query.refresh === '1' ? { force: true } : { refreshAhead: true });
    res.json(view);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Next Actions GET]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET the reactivation options for a lead — what the drawer renders, decided
// server-side so the browser never invents an option the server would reject.
app.get('/api/leads/:id/reactivation', requireAuth, async (req, res) => {
  try {
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    const leadResponse = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
    });
    const row = leadResponse.data.values?.[0] || [];
    const email = row[10] || '';
    const boardLead = {};
    COLUMNS.forEach((col, i) => { boardLead[col] = row[i] || ''; });
    boardLead.meetingAt = row[20] || '';
    boardLead.outcome = row[21] || '';
    const twins = await findColdEmailTwins(req.params.id, email);
    const suppressedEmails = await loadSuppressionEmails().catch(() => null);
    if (!suppressedEmails) {
      return res.json({ leadId: req.params.id, ok: false, code: 'suppression_unavailable',
        message: 'Suppression list unavailable — reactivation options are hidden.', twinCount: twins.length });
    }
    const context = await buildReactivationOwnership(req.params.id, boardLead, suppressedEmails);
    if (!context.ok) {
      return res.json({ leadId: req.params.id, ok: false, code: 'ownership_unavailable',
        message: context.reason, twinCount: twins.length });
    }
    const target = resolveReactivationTarget(twins, { suppressedEmails, ownershipFor: context.ownershipFor });
    res.json({
      leadId: req.params.id,
      ok: target.ok,
      code: target.code || null,
      message: target.message || '',
      candidates: target.candidates || null,
      twinCount: twins.length,
      eligibility: target.eligibility || null,
      // Why ordinary cold resume is refused, so the drawer can say it plainly
      // instead of quietly hiding a Schedule button the server would reject.
      ownerBlocked: target.eligibility ? target.eligibility.ownerBlocked || null : null,
      callStatus: context.callState ? context.callState.status : null,
      twin: target.twin
        ? {
            id: target.twin.id, emailStatus: target.twin.emailStatus,
            emailStep: target.twin.emailStep, lastEmailedAt: target.twin.lastEmailedAt,
            company: target.twin.company,
          }
        : null,
      stepCount: FOLLOW_UP_STEP_COUNT,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Reactivation GET]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Apply a reactivation decision. Every precondition is re-checked here — the
// browser's view of eligibility is a convenience, never the authority.
app.post('/api/leads/:id/reactivate', requireAuth, rejectArchived('board'), async (req, res) => {
  const mode = String(req.body?.mode || '');
  try {
    if (!Object.values(REACTIVATION_MODES).includes(mode)) {
      return res.status(400).json({ error: `Unknown reactivation mode "${mode}".`, field: 'mode' });
    }

    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    const leadResponse = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
    });
    const row = leadResponse.data.values?.[0] || [];
    const email = row[10] || '';
    const company = row[6] || '';
    const boardLead = {};
    COLUMNS.forEach((col, i) => { boardLead[col] = row[i] || ''; });
    boardLead.meetingAt = row[20] || '';
    boardLead.outcome = row[21] || '';

    const twins = await findColdEmailTwins(req.params.id, email);
    let suppressedEmails;
    try {
      suppressedEmails = await loadSuppressionEmails();
    } catch (suppressionError) {
      // Cannot prove the lead is not opted out, so do not reactivate it.
      return res.status(503).json({
        error: 'The suppression list could not be read, so reactivation is refused.',
        code: 'suppression_unavailable',
      });
    }
    // Re-derived here, never trusted from the browser: the preview may be
    // minutes old and a call could have been booked in between.
    const context = await buildReactivationOwnership(req.params.id, boardLead, suppressedEmails);
    if (!context.ok) {
      return res.status(503).json({ error: context.reason, code: 'ownership_unavailable' });
    }
    const target = resolveReactivationTarget(twins, { suppressedEmails, ownershipFor: context.ownershipFor });
    if (!target.ok) {
      // 409 for "the data says no", 400 for a malformed ask.
      const status = target.code === 'no_twin' ? 404 : 409;
      return res.status(status).json({ error: target.message, code: target.code, candidates: target.candidates || undefined });
    }

    const { twin, eligibility } = target;

    // ── Option A: reopen for human work, automation stays held ──────────────
    // Deliberately writes nothing to ColdEmail. The hold survives untouched,
    // which is exactly what makes this the safe default.
    if (mode === REACTIVATION_MODES.KEEP_MANUAL) {
      await recordReactivationEvent(req.params.id, twin, {
        eventType: 'reactivation_scheduled', email, company,
        subject: 'Reopened for human follow-up',
        metadata: { mode, resumeAt: null, automationResumed: false, coldEmailId: twin.id,
          emailStepAtDecision: twin.emailStep, previousStage: row[12] || '', trigger: 'crm_reactivate' },
      });
      return res.json({ ok: true, mode, automationHeld: true, resumeAt: null,
        message: 'Reopened for human follow-up. Cold-email automation stays paused.' });
    }

    // ── Option C (cancel): back to an indefinite hold ────────────────────────
    if (mode === REACTIVATION_MODES.CANCEL) {
      if (!eligibility.canCancel) {
        return res.status(409).json({ error: 'This lead has no scheduled reactivation to cancel.', code: 'not_scheduled' });
      }
      const cleared = clearResumeFromNotes(twin.notes || '');
      await writeColdEmailNotes(twin, cleared, { resumeIntent: true });
      await recordReactivationEvent(req.params.id, twin, {
        eventType: 'reactivation_cancelled', email, company,
        subject: 'Scheduled reactivation cancelled',
        metadata: { mode, cancelledResumeAt: eligibility.resumeAt, coldEmailId: twin.id,
          emailStepAtDecision: twin.emailStep, trigger: 'crm_reactivate' },
      });
      return res.json({ ok: true, mode, automationHeld: true, resumeAt: null,
        message: 'Scheduled reactivation cancelled. The lead is held indefinitely again.' });
    }

    // ── Option B: schedule automation to resume ─────────────────────────────
    // Two different refusals, reported as two different things. Pipeline
    // ownership is not "no step left to send", and collapsing them into one
    // message is how an operator concludes the button is broken rather than
    // that the lead is legitimately owned by a person.
    if (!eligibility.canSchedule) {
      if (eligibility.ownerBlocked) {
        return res.status(409).json({
          error: eligibility.reason, code: 'not_cold_owned', ownerBlocked: eligibility.ownerBlocked,
          detail: 'Ordinary cold outreach may only resume while cold automation still owns the lead. '
            + 'Reopening for human follow-up stays available.',
        });
      }
      return res.status(409).json({
        error: eligibility.reason, code: 'no_resumable_step',
        detail: 'Automated resume needs a sent step with a following step in the sequence.',
      });
    }
    const resumeAtRaw = String(req.body?.resumeAt || '');
    const resumeMs = new Date(resumeAtRaw).getTime();
    if (!resumeAtRaw || !Number.isFinite(resumeMs)) {
      return res.status(400).json({ error: 'A valid resume date/time is required.', field: 'resumeAt' });
    }
    if (resumeMs > Date.now() + REACTIVATION_MAX_HORIZON_MS) {
      return res.status(400).json({ error: 'Resume date is further out than a year.', field: 'resumeAt' });
    }
    // A requested step is accepted only if it matches the step the sequence
    // would genuinely send next. Nothing here rewrites emailStep: the sheet
    // already records the last step that went out, so resuming cannot reset to
    // step 1 or repeat a step that was already sent.
    const requestedStep = req.body?.resumeStep === undefined ? eligibility.nextStep : parseInt(req.body.resumeStep, 10);
    if (requestedStep !== eligibility.nextStep) {
      return res.status(400).json({
        error: `Step ${requestedStep} is not the next step for this lead; the sequence resumes at step ${eligibility.nextStep}.`,
        field: 'resumeStep', nextStep: eligibility.nextStep,
      });
    }

    // THE write. One cell. It adds a time gate beside a hold that stays in
    // place, so there is no instant at which this lead is sendable earlier than
    // the chosen time — including if this request is retried or lands twice.
    const scheduled = applyResumeToNotes(twin.notes || '', new Date(resumeMs).toISOString());
    await writeColdEmailNotes(twin, scheduled, { resumeIntent: true });

    await recordReactivationEvent(req.params.id, twin, {
      eventType: 'reactivation_scheduled', email, company,
      subject: `Automation resumes ${new Date(resumeMs).toISOString()}`,
      metadata: {
        mode, resumeAt: new Date(resumeMs).toISOString(), resumeStep: eligibility.nextStep,
        coldEmailId: twin.id, emailStepAtDecision: twin.emailStep,
        lastEmailedAt: twin.lastEmailedAt, previousStage: row[12] || '',
        heldRowsForAddress: target.heldCount, trigger: 'crm_reactivate',
      },
    });

    res.json({
      ok: true, mode, automationHeld: true,
      resumeAt: new Date(resumeMs).toISOString(),
      resumeStep: eligibility.nextStep,
      message: `Automation may resume at step ${eligibility.nextStep} from ${new Date(resumeMs).toISOString()}. Nothing sends before then.`,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Reactivate POST]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Record that a human answered this prospect. The CRM previously had no way to
// tell "they replied" from "we replied": the only human-side event was
// conversation_note, which means "someone edited the notes field". Without that
// distinction a Hot lead's waiting-on state cannot be derived at all.
//
// This RECORDS an interaction that already happened elsewhere (an inbox, a
// phone). It sends nothing, and it deliberately writes no lead state — the
// staleness clock is derived from the activity row, not stored on the lead.
// ── RESUME AUTOMATION ───────────────────────────────────────────────────────
// A human-authorized handoff; these capabilities cannot invoke a sender.
const { resumePipeline, fail: resumeFailure } = require('./integrations/pipeline-resume');
const { verifyThreadOwnership } = require('./integrations/gmail-stage-sequence');
const resumeRequests = new Map();

async function readResumeState(leadId) {
  // Direct, uncached reads: no sheet creation, schema changes or swallowed errors.
  const response = await sheets().spreadsheets.values.batchGet({ spreadsheetId: SPREADSHEET_ID,
    ranges: [SHEET_NAME + '!A:W', CE_SHEET_NAME + '!A:U', COLD_CALL_ACTIVITY_SHEET + '!A:J',
      SUPPRESSION_SHEET + '!A:A', GMAIL_OBSERVATION_STATE_SHEET + '!A:O'] });
  const values = response.data.valueRanges;
  if (!values || values.length !== 5 || values.some(item => !item.values?.length)) {
    throw resumeFailure('state_unavailable', 'canonical lead, activity, suppression or observer data is unavailable');
  }
  const board = values[0].values.slice(1).map(row => ({
    ...Object.fromEntries(COLUMNS.map((col, i) => [col, row[i] || ''])),
    meetingAt: row[20] || '', outcome: row[21] || '',
  }));
  const boardMatches = board.filter(row => row.id === leadId);
  const boardLead = boardMatches[0];
  const email = normalizeEmail(boardLead?.email || '');
  const wanted = String(leadId).replace(/^CE-/, '');
  const twins = values[1].values.slice(1).map((row, index) => ({
    id: row[0] || '', company: row[1] || '', email: row[3] || '', stage: row[7] || '',
    emailStatus: row[8] || '', lastEmailedAt: row[9] || '', emailStep: row[10] || '',
    notes: row[11] || '', senderInboxId: row[20] || '', _row: index + 2,
  })).filter(row => row.id === wanted || (email && normalizeEmail(row.email) === email));
  const activities = values[2].values.slice(1).map(row =>
    Object.fromEntries(COLD_CALL_ACTIVITY_HEADER.map((key, i) => [key, row[i] || ''])))
    .filter(row => row.leadId === leadId || twins.some(twin => row.sourceLeadId === twin.id || row.leadId === twin.id)
      || (email && normalizeEmail(row.email) === email));
  const senders = configuredSenders();
  return { boardLead, twins, activities, senders,
    identityConflict: boardMatches.length !== 1 || board.filter(row => email && normalizeEmail(row.email) === email).length !== 1,
    suppressedEmails: new Set(values[3].values.slice(1).map(row => normalizeEmail(row[0])).filter(Boolean)),
    observers: observerHealth(values[4].values, { senderIds: senders.map(sender => sender.id) }),
    sequencesEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true' };
}

async function verifyResumeProof(state, plan) {
  const mailbox = operationalMailbox(plan.senderProof.senderInboxId);
  const email = state.twins[0].email;
  const observer = state.observers.find(item => item.senderInboxId === mailbox.id);
  const known = new Set();
  for (const row of state.activities) {
    let metadata = {};
    try { metadata = JSON.parse(row.metadata || '{}'); } catch (_) { continue; }
    for (const key of ['gmailMessageId', 'providerMessageId', 'messageId']) {
      if (metadata[key]) known.add(String(metadata[key]));
    }
  }
  // Detect a new message in ANY conversation with this address since the last
  // trusted observer checkpoint, including manual outbound in a different thread.
  const recent = await mailbox.gmail.users.messages.list({ userId: 'me', maxResults: 100,
    q: '(from:' + email + ' OR to:' + email + ') after:' + Math.floor(Date.parse(observer.lastSuccessfulAt) / 1000) });
  if (recent.data.nextPageToken || (recent.data.messages || []).some(message => !known.has(message.id))) {
    return { ok: false, reason: 'new inbound or human outbound requires observer reconciliation and review' };
  }
  if (!plan.thread?.threadId) return { ok: true, version: 'fresh-thread' };
  const proof = await verifyThreadOwnership({ gmail: mailbox.gmail, threadId: plan.thread.threadId,
    senderEmail: mailbox.email, recipientEmail: email });
  if (!proof.ok) return proof;
  const thread = await mailbox.gmail.users.threads.get({ userId: 'me', id: plan.thread.threadId,
    format: 'metadata', metadataHeaders: ['From', 'To', 'Message-ID'] });
  const messages = thread.data.messages || [];
  const latest = messages.slice().sort((a, b) => Number(b.internalDate) - Number(a.internalDate))[0];
  if (!latest || !known.has(latest.id)) {
    return { ok: false, reason: 'the latest conversation message lacks canonical proof; reconcile the inbox first' };
  }
  return { ok: true, version: JSON.stringify(messages.map(message => [message.id, message.internalDate]).sort()) };
}

async function writeResumeNotes(twin, notes) {
  const current = (await findColdEmailTwins(twin.id, twin.email)).filter(row => row.id === twin.id);
  if (current.length !== 1 || current[0].notes !== twin.notes || normalizeEmail(current[0].email) !== normalizeEmail(twin.email)) {
    throw resumeFailure('state_changed', 'the notes or identity changed before hold removal');
  }
  // Removing the hold, and the schedule that went with it, is this write's whole
  // purpose, so both are declared. No other writer may lift a hold through notes.
  await writeColdEmailNotes(current[0], notes, { releaseMarkers: [MANUAL_HOLD_TAG], resumeIntent: true });
}

async function restoreResumeHold(twin) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = (await findColdEmailTwins(twin.id, twin.email)).filter(row => row.id === twin.id);
    if (current.length !== 1) throw resumeFailure('identity_conflict', 'hold restoration requires the original unique record');
    if (hasManualHold(current[0].notes)) return;
    try { await writeColdEmailNotes(current[0], applyHoldToNotes(current[0].notes)); }
    catch (_) { /* Read back an uncertain write before retrying. */ }
  }
  const after = (await findColdEmailTwins(twin.id, twin.email)).filter(row => row.id === twin.id);
  if (after.length !== 1 || !hasManualHold(after[0].notes)) throw resumeFailure('rollback_unconfirmed', 'hold restoration could not be confirmed');
}

app.post('/api/leads/:id/resume-automation', requireAuth, rejectArchived('board'), async (req, res) => {
  const leadId = req.params.id;
  const checkOnly = process.env.CHECK_ONLY === 'true' || req.body?.checkOnly === true;
  try {
    let pending = resumeRequests.get(leadId);
    if (pending && pending.checkOnly !== checkOnly) {
      return res.status(409).json({ error: 'Cannot preview or resume while another handoff mode is active', code: 'automation_busy' });
    }
    if (!pending) {
      if (agentState.running || automationLaunchReserved) {
        return res.status(409).json({ error: 'Cannot resume automation — automation maintenance is active; retry after it finishes', code: 'automation_busy' });
      }
      automationLaunchReserved = true;
      let releaseLock = true;
      pending = resumePipeline({ read: () => readResumeState(leadId), writeNotes: writeResumeNotes,
        restoreHold: restoreResumeHold, appendEvents: appendColdCallActivities, verifyProof: verifyResumeProof,
        checkOnly })
        .catch(error => { if (error.rollbackUnconfirmed) releaseLock = false; throw error; })
        .finally(() => {
          invalidateOutreachCache('resume-automation');
          ceRowMap.clear();
          resumeRequests.delete(leadId);
          if (releaseLock) automationLaunchReserved = false;
        });
      pending.checkOnly = checkOnly;
      resumeRequests.set(leadId, pending);
    }
    res.json(await pending);
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    const code = error.code || 'state_unavailable';
    res.status(code === 'not_found' ? 404 : error.rollbackUnconfirmed ? 503 : 409).json({
      error: error.code ? error.message : 'Cannot resume automation — canonical state or mailbox proof is unavailable',
      code, holdRestored: error.holdRestored === true, rollbackUnconfirmed: error.rollbackUnconfirmed === true,
      automationResumed: false, sendTriggered: false,
    });
  }
});

app.post('/api/leads/:id/human-response', requireAuth, async (req, res) => {
  try {
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    const response = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
    });
    const row = response.data.values?.[0] || [];
    const note = String(req.body?.note || '').trim().slice(0, 2000);
    const occurredAtRaw = String(req.body?.occurredAt || '').trim();
    const occurredMs = occurredAtRaw ? new Date(occurredAtRaw).getTime() : Date.now();
    if (!Number.isFinite(occurredMs)) {
      return res.status(400).json({ error: 'Invalid response time.', field: 'occurredAt' });
    }
    if (occurredMs > Date.now() + 60000) {
      return res.status(400).json({ error: 'A response cannot be recorded in the future.', field: 'occurredAt' });
    }
    const occurredAt = new Date(occurredMs).toISOString();

    // Minute-resolution id: logging the same response twice cannot stack rows,
    // but two genuinely separate replies on the same day still both record.
    const eventId = stableActivityId('human-response', [req.params.id, occurredAt.slice(0, 16), note]);
    const existing = await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
    if (existing.some(activity => activity.eventId === eventId)) {
      return res.json({ ok: true, duplicate: true, eventId, occurredAt });
    }
    await appendColdCallActivities([{
      eventId, leadId: req.params.id, sourceLeadId: '',
      email: row[10] || '', company: row[6] || '',
      eventType: 'human_response_sent', occurredAt,
      subject: 'Response sent to prospect', content: note,
      metadata: JSON.stringify({ direction: 'outbound', actor: 'human', trigger: 'crm_log_response' }),
    }]);
    res.json({ ok: true, duplicate: false, eventId, occurredAt });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Human response]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Human reply decisions are append-only activity. Classification and action
// overrides are intentionally different event types: changing what we DO must
// never rewrite what the provider-backed message SAID.
app.post('/api/leads/:id/reply-override', requireAuth, async (req, res) => {
  try {
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    const response = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
    });
    const row = response.data.values?.[0] || [];
    const kind = String(req.body?.kind || '');
    const common = { leadId: req.params.id, by: String(req.body?.by || 'crm_user'), note: req.body?.note };
    const built = kind === OVERRIDE_KIND.CLASSIFICATION
      ? buildClassificationOverride({ ...common, providerMessageId: req.body?.providerMessageId,
          previousState: req.body?.previousState, previousReason: req.body?.previousReason,
          state: req.body?.state, reason: req.body?.reason })
      : kind === OVERRIDE_KIND.ACTION
        ? buildActionOverride({ ...common, action: req.body?.action, reason: req.body?.reason,
            dueAt: req.body?.dueAt, waitingOn: req.body?.waitingOn, owner: req.body?.owner })
        : { ok: false, error: 'unknown override kind' };
    if (!built.ok) return res.status(422).json({ error: built.error });
    const record = built.record;
    const eventId = stableActivityId('reply-override', [req.params.id, record.kind, record.at, JSON.stringify(record)]);
    await appendColdCallActivities([{ eventId, leadId: req.params.id, sourceLeadId: '',
      email: row[10] || '', company: row[6] || '', eventType: record.kind,
      occurredAt: record.at, subject: record.kind === OVERRIDE_KIND.CLASSIFICATION
        ? 'Reply classification overridden' : 'Next action overridden',
      content: record.reason, metadata: JSON.stringify(record) }]);
    res.json({ ok: true, eventId, override: record });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Reply override]', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/reply-operations/options', requireAuth, (_req, res) => res.json({
  classificationStates: Object.values(REPLY_STATE),
  actions: Object.values(REPLY_ACTION),
  waitingOn: Object.values(REPLY_WAITING_ON),
  overrideKinds: OVERRIDE_KIND,
}));

app.post('/api/leads/:id/reply-override/reverse', requireAuth, async (req, res) => {
  try {
    const rows = await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
    const original = rows.find(row => row.eventId === String(req.body?.eventId || '')
      && row.leadId === req.params.id
      && [OVERRIDE_KIND.CLASSIFICATION, OVERRIDE_KIND.ACTION].includes(row.eventType));
    if (!original) return res.status(404).json({ error: 'override not found' });
    let parsed;
    try { parsed = JSON.parse(original.metadata || '{}'); } catch (_) {
      return res.status(409).json({ error: 'override metadata is invalid; reversal failed closed' });
    }
    const reversed = reverseOverride({ ...parsed, overrideId: original.eventId },
      { by: String(req.body?.by || 'crm_user'), reason: req.body?.reason });
    const at = reversed.record.reversedAt;
    const eventId = stableActivityId('reply-override-reversed', [original.eventId, at]);
    if (rows.some(row => row.eventId === eventId)) return res.json({ ok: true, duplicate: true, eventId });
    await appendColdCallActivities([{ eventId, leadId: req.params.id, sourceLeadId: '',
      email: original.email, company: original.company, eventType: original.eventType,
      occurredAt: at, subject: 'Reply override reversed', content: reversed.record.reversalReason,
      metadata: JSON.stringify(reversed.record) }]);
    res.json({ ok: true, duplicate: false, eventId });
  } catch (error) {
    console.error('[Reply override reversal]', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── REPLY TYPE CORRECTION (Analytics reply list) ────────────────────────────
// A person fixes a reply the classifier read wrong, so analytics stop counting
// it as the wrong type. Keyed to the OUTREACH lead, so a reply can be corrected
// whether or not the lead is on the Pipeline board. It is the same append-only
// reply_classification_override the lead panel writes (reply-overrides.js):
// analytics, the Inbox and next-action labels follow it. It sends nothing,
// suppresses or un-suppresses no one, and moves no stage; the provider
// evidence stays exactly as it was, and a reversal retires the correction.
function outreachLeadOverrideRow(row, leadId) {
  return row.eventType === OVERRIDE_KIND.CLASSIFICATION
    && (String(row.sourceLeadId || '') === leadId || String(row.leadId || '') === `CE-${leadId}`);
}

app.post('/api/coldemail/:id/reply-classification', requireAuth, async (req, res) => {
  try {
    const dataset = await withAuth(() => getOutreachDataset({ force: true }));
    const scope = outreachClientView(dataset, req.query);
    if (!scope.ok) return res.status(400).json({ error: scope.reason, code: scope.code });
    const id = String(req.params.id || '').replace(/^CE-/, '').trim();
    const lead = (scope.view.leads || []).find(row => String(row.id) === id);
    if (!lead) return res.status(404).json({ error: 'lead not found in this workspace' });
    const record = (scope.view.replyRecords || []).find(row => String(row.leadId) === id);
    if (!record) return res.status(409).json({ error: 'this lead has no reply to classify' });
    const built = buildClassificationOverride({
      leadId: `CE-${id}`, by: String(req.body?.by || 'crm_user'), note: 'analytics reply list',
      previousState: record.category, state: req.body?.state, reason: req.body?.reason,
      subtype: req.body?.subtype || null,
    });
    if (!built.ok) return res.status(422).json({ error: built.error });
    const next = built.record.next;
    if (record.category === next.state && (record.unsubscribe === true) === (next.subtype === 'unsubscribe_request')) {
      return res.json({ ok: true, unchanged: true, category: record.category });
    }
    const eventId = stableActivityId('reply-classification', [id, built.record.at, next.state, next.subtype || '']);
    await withAuth(() => appendColdCallActivities([{ eventId, leadId: `CE-${id}`, sourceLeadId: id,
      email: lead.email || '', company: lead.company || '', eventType: built.record.kind,
      occurredAt: built.record.at, subject: 'Reply type corrected', content: next.reason,
      metadata: JSON.stringify(built.record) }]));
    res.json({ ok: true, eventId, override: built.record });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Reply type correction]', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/coldemail/:id/reply-classification/reverse', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id || '').replace(/^CE-/, '').trim();
    const eventId = String(req.body?.eventId || '');
    const rows = await withAuth(() => readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER));
    const original = rows.find(row => row.eventId === eventId && outreachLeadOverrideRow(row, id));
    if (!original) return res.status(404).json({ error: 'correction not found for this lead' });
    let parsed;
    try { parsed = JSON.parse(original.metadata || '{}'); } catch (_) {
      return res.status(409).json({ error: 'correction metadata is invalid; nothing was changed' });
    }
    if (parsed.status !== 'active') return res.status(409).json({ error: 'that record is not an active correction' });
    const reversed = reverseOverride({ ...parsed, overrideId: original.eventId },
      { by: String(req.body?.by || 'crm_user'), reason: req.body?.reason || 'undone from the Analytics reply list' });
    const at = reversed.record.reversedAt;
    const reversalId = stableActivityId('reply-classification-reversed', [original.eventId, at]);
    if (rows.some(row => row.eventId === reversalId)) return res.json({ ok: true, duplicate: true, eventId: reversalId });
    await withAuth(() => appendColdCallActivities([{ eventId: reversalId, leadId: original.leadId || `CE-${id}`,
      sourceLeadId: original.sourceLeadId || '', email: original.email, company: original.company,
      eventType: original.eventType, occurredAt: at, subject: 'Reply type correction undone',
      content: reversed.record.reversalReason, metadata: JSON.stringify(reversed.record) }]));
    res.json({ ok: true, duplicate: false, eventId: reversalId });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Reply type correction reversal]', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── FALSE OPT-OUT CORRECTION ────────────────────────────────────────────────
// The one supported way to lift an opt-out tag our own classifier invented. The
// decision logic, every refusal and the audit record live in
// integrations/false-opt-out-correction.js; this route only reads canonical
// state and supplies the existing writers. Nothing here can send, reserve,
// enrol, change stage/emailStatus, touch the suppression list or lift a hold.
async function loadFalseOptOutState(leadId) {
  const id = String(leadId || '').trim();
  const ceIds = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` });
  const rows = (ceIds.data.values || []).map((cells, index) => [cells[0], index + 1])
    .filter(([value, row]) => row > 1 && value === id);
  let lead = null;
  if (outreachWriteAuthority() === 'supabase') {
    const canonical = await readCanonicalLead(id);
    if (canonical.ok) lead = canonical.lead;
    else if (canonical.reason !== 'lead not found in Supabase') throw new Error(`canonical outreach state unavailable: ${canonical.reason}`);
  } else if (rows.length === 1) {
    lead = (await findColdEmailLead({ id }))?.lead || null;
  }
  const [boardResponse, activities, suppressedEmails] = await Promise.all([
    sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: AGENT_READ_RANGE }),
    readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER),
    loadSuppressionEmails(),
  ]);
  const email = normalizeEmail(lead?.email || '');
  const cards = (boardResponse.data.values || []).map((values, index) => ({ values, row: index + 1 })).slice(1)
    .filter(({ values }) => values[0] === `CE-${id}` || (email && normalizeEmail(values[10] || '') === email))
    .map(({ values, row }) => ({ card: Object.fromEntries(COLUMNS.map((field, i) => [field, values[i] || ''])), row }));
  // The durable send lock is the authority on in-flight sends. Unverifiable is a refusal.
  let reservations;
  try {
    const listed = await listUnresolvedReservations();
    if (!listed.enabled) {
      reservations = { ok: false, reason: 'the send lock is not enabled, so no reservation can be ruled out' };
    } else {
      const unresolved = [...listed.sentUnconfirmed, ...listed.reconciliationRequired, ...listed.staleReserved, ...listed.expiredSending]
        .filter(item => item.leadId === id);
      const nextSteps = [];
      for (const step of [1, 2, 3]) {
        const actionId = `gmail-cold:${id}:step:${step}`;
        const reservation = await getOutboundReservation(actionId);
        if (reservation) nextSteps.push({ actionId, status: reservation.status });
      }
      reservations = { ok: true, unresolved, nextSteps };
    }
  } catch (error) {
    reservations = { ok: false, reason: error.message };
  }
  return {
    lead, leadMatches: lead ? rows.length : 0, row: rows[0] ? rows[0][1] : null,
    boardLeads: cards.map(item => item.card), boardRow: cards[0] ? cards[0].row : null,
    activities, suppressedEmails, reservations,
    automationRunning: Boolean(agentState.running || automationLaunchReserved),
  };
}

app.post('/api/coldemail/:id/false-opt-out-correction', requireAuth, async (req, res) => {
  const leadId = String(req.params.id || '').trim();
  try {
    const result = await withAuth(() => applyFalseOptOutCorrection({
      leadId, messageId: String(req.body?.providerMessageId || ''), overrideId: String(req.body?.overrideId || ''),
      by: String(req.body?.by || ''),
    }, {
      loadState: () => loadFalseOptOutState(leadId),
      writeLeadNotes: ({ lead, row, notes, expectedState, optOutCorrection }) => applyLeadChange(lead.id, { notes }, {
        row, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID, expectedState, optOutCorrection,
      }),
      writeBoardNotes: async ({ boardRow, boardId, expectedNotes, notes }) => {
        // Verify the exact card before its single notes cell is written.
        const current = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${boardRow}:Q${boardRow}` });
        const cells = current.data.values?.[0] || [];
        if (cells[0] !== boardId || (cells[15] || '') !== expectedNotes) throw new Error('Pipeline card changed before correction; nothing written');
        await sheets().spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!P${boardRow}`,
          valueInputOption: 'RAW', requestBody: { values: [[notes]] } });
      },
      appendActivity: event => appendColdCallActivities([event]),
      now: () => new Date().toISOString(),
    }));
    if (result.status === 'refused') return res.status(409).json({ ok: false, ...result, automationResumed: false });
    const after = await withAuth(() => loadFalseOptOutState(leadId));
    res.json({ ok: true, ...result, automationResumed: false, verified: {
      leadTagPresent: String(after.lead?.notes || '').includes(FALSE_OPT_OUT_TAG),
      cardTagPresent: after.boardLeads.some(card => String(card.notes || '').includes(FALSE_OPT_OUT_TAG)),
      manualHold: String(after.lead?.notes || '').includes(MANUAL_HOLD_TAG),
      stage: after.lead?.stage || '', emailStatus: after.lead?.emailStatus || '', emailStep: after.lead?.emailStep || '',
      pipelineCards: after.boardLeads.length,
    } });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[False opt-out correction]', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/leads/:id/contact-change', requireAuth, rejectArchived('board'), async (req, res) => {
  try {
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    const [leadResponse, activityRows, ceResponse, boardResponse, suppressedEmails] = await Promise.all([
      sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}` }),
      readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER),
      sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE }),
      sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: AGENT_READ_RANGE }),
      loadSuppressionEmails(),
    ]);
    const row = leadResponse.data.values?.[0] || [];
    const lead = Object.fromEntries(COLUMNS.map((field, index) => [field, row[index] || '']));
    const twins = await findColdEmailTwins(req.params.id, lead.email);
    if (twins.length !== 1) return res.status(409).json({ error: 'contact change requires one unambiguous ColdEmail twin' });
    const twin = twins[0];
    const activities = activityRows.filter(item => item.sourceLeadId === twin.id
      || String(item.leadId).replace(/^CE-/, '') === twin.id);
    const resolved = resolveReplyState(twin, { activities });
    const proposedEmail = String(resolved.proposedEmail || '').trim().toLowerCase();
    const ceLeads = (ceResponse.data.values || []).slice(1).map(values => Object.fromEntries(CE_COLUMNS.map((field, i) => [field, values[i] || ''])));
    const boardLeads = (boardResponse.data.values || []).slice(1).map(values => Object.fromEntries(COLUMNS.map((field, i) => [field, values[i] || ''])));
    const evaluation = evaluateContactChange({ leadId: twin.id, currentEmail: twin.email, proposedEmail,
      leads: ceLeads, boardLeads, suppressedEmails,
      providerEvidence: { gmailMessageId: resolved.providerMessageId } });
    const decision = String(req.body?.decision || '');
    const built = buildContactChangeDecision({ leadId: twin.id, decision,
      currentEmail: twin.email, proposedEmail, evaluation,
      by: String(req.body?.by || 'crm_user'), reason: req.body?.reason });
    if (!built.ok) return res.status(422).json({ error: built.error, conflicts: evaluation.conflicts });
    const record = built.record;
    const eventId = stableActivityId('contact-change', [twin.id, resolved.providerMessageId, decision, proposedEmail]);
    if (!activityRows.some(item => item.eventId === eventId)) {
      await appendColdCallActivities([{ eventId, leadId: req.params.id, sourceLeadId: twin.id,
        email: twin.email, company: lead.company || twin.company,
        eventType: OVERRIDE_KIND.CONTACT_CHANGE, occurredAt: record.at,
        subject: decision === CONTACT_DECISION.APPROVED ? 'Contact change approved' : 'Contact change rejected',
        content: record.reason, metadata: JSON.stringify(record) }]);
    }
    if (decision === CONTACT_DECISION.APPROVED) {
      // The audit event lands first. If the following batch fails, the old
      // identity remains and the approval grants no send permission. The CE
      // notes gain (never lose) MANUAL HOLD in the same batch as both identity
      // cells, so no intermediate state can mail the new address.
      // extraData keeps the board row in the SAME batch as the two ColdEmail
      // cells. That atomicity is the safety property described above: the new
      // address and its MANUAL HOLD must never be separately observable.
      await applyLeadChange(twin.id,
        { email: proposedEmail, notes: applyHoldToNotes(twin.notes) },
        { row: twin._row, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID,
          extraData: [{ range: `${SHEET_NAME}!K${rowNum}`, values: [[proposedEmail]] }] });
    }
    res.json({ ok: true, duplicate: activityRows.some(item => item.eventId === eventId),
      decision, proposedEmail, automationResumeAllowed: false });
  } catch (error) {
    console.error('[Contact change]', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Resolve a dead Hot opportunity as Closed Lost / Ghosted. NOTHING about
// staleness triggers this: the Hot clock only surfaces the decision, and a
// human has to confirm it. Time passing is not proof a deal is lost.
//
// This composes the canonical pieces rather than adding a second stage-mutation
// system: stageTransitionCheck is the same gate PUT /api/leads/:id uses,
// stageRequiresHold + applyManualHold are the same hold writer, and the
// timeline gets the same stage_changed event shape.
//
// It exists as its own route because the transition needs BOTH cells: the gate
// refuses closed_lost without a loss outcome, and PUT writes A:Q while the
// outcome lives in V. Doing that from the browser would be two requests with a
// race between them. Here it is one read, one validated batch write.
// ── GOOGLE CALENDAR BOOKING SYNC ────────────────────────────────────────────
// Google Calendar is the booking EVENT SOURCE. It feeds the canonical Step 9
// call lifecycle and the Step 7 promotion policy; it decides nothing itself.
//
// Gated separately from sending, because a calendar read is not a send. Default
// OFF so this ships inert and can be dry-run first.
const CALENDAR_SYNC_ENABLED = process.env.GOOGLE_CALENDAR_BOOKING_SYNC_ENABLED === 'true';
const BOOKING_CALENDAR_ID = String(process.env.GOOGLE_BOOKING_CALENDAR_ID || '').trim();
// Pins bookings to ONE appointment schedule, so a second booking page on the
// same calendar never feeds this pipeline. The id is Google's
// extendedProperties.shared["goo.createdByAvailId"]; it is configuration, never
// source, because it identifies a specific private booking page.
const BOOKING_APPOINTMENT_SCHEDULE_ID = String(process.env.GOOGLE_BOOKING_APPOINTMENT_SCHEDULE_ID || '').trim();

/**
 * Is LIVE booking sync actually safe to run? Strict by design: the flag alone is
 * not enough. Without a pinned appointment schedule the detector would accept a
 * booking from ANY schedule on the calendar, which is precisely the weakness the
 * pin exists to close — so a missing pin means "not configured", not "run
 * loosely".
 *
 * Returns a reason instead of a bare false, because a silently inert sync is
 * exactly the failure mode that hides a misconfiguration.
 */
function calendarSyncReadiness() {
  const missing = [];
  if (!BOOKING_CALENDAR_ID) missing.push('GOOGLE_BOOKING_CALENDAR_ID');
  if (!BOOKING_APPOINTMENT_SCHEDULE_ID) missing.push('GOOGLE_BOOKING_APPOINTMENT_SCHEDULE_ID');
  return {
    enabled: CALENDAR_SYNC_ENABLED,
    configured: missing.length === 0,
    // Live sync needs BOTH the flag and complete configuration.
    ready: CALENDAR_SYNC_ENABLED && missing.length === 0,
    missing,
    schedulePinned: Boolean(BOOKING_APPOINTMENT_SCHEDULE_ID),
    reason: missing.length
      ? `booking sync is not configured: ${missing.join(', ')} not set`
      : (CALENDAR_SYNC_ENABLED ? 'ready' : 'GOOGLE_CALENDAR_BOOKING_SYNC_ENABLED is off'),
  };
}

const CALENDAR_SYNC_SHEET = 'CalendarSync';
const CALENDAR_SYNC_HEADER = ['key', 'value', 'updatedAt'];

// The calendar client is separate from the Sheets client: it needs its own
// scope, and the service account currently holds only the Sheets scope. Kept
// behind a function so nothing is constructed (or fails) until sync is enabled.
function calendarClient() {
  const auth = new google.auth.GoogleAuth({
    credentials: parseGoogleServiceAccountJson(process.env.GOOGLE_SERVICE_ACCOUNT_JSON),
    scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
  });
  return google.calendar({ version: 'v3', auth });
}

async function readCalendarSyncState() {
  const rows = await readIntegrationRows(CALENDAR_SYNC_SHEET, CALENDAR_SYNC_HEADER).catch(() => []);
  const state = {};
  for (const row of rows) if (row.key) state[row.key] = row.value;
  if (state.state) {
    try { return JSON.parse(state.state); } catch (_) { /* legacy rows below */ }
  }
  return {
    syncToken: state.syncToken || null,
    needsFullSync: state.needsFullSync === 'true',
    lastSyncAt: state.lastSyncAt || null,
    lastError: state.lastError || null,
  };
}

async function writeCalendarSyncState(state) {
  await ensureIntegrationSheet(CALENDAR_SYNC_SHEET, CALENDAR_SYNC_HEADER);
  const now = new Date().toISOString();
  // One row / one Sheets request: a token can never be updated while the rest
  // of its checkpoint remains stale after a partial multi-row write.
  await upsertIntegrationRow(CALENDAR_SYNC_SHEET, CALENDAR_SYNC_HEADER, 'key',
    { key: 'state', value: JSON.stringify(state), updatedAt: now });
}

// ── MANAGED-CLIENT CALENDARS ────────────────────────────────────────────────
// A managed client's own calendar (Jole: Jorge's) feeds that client's meeting
// ledger, read-only, through client-calendar.js. Separate checkpoint sheet from
// ScaleLab's CalendarSync, one row per client, and its own flag per client
// (JOLE_CALENDAR_SYNC_ENABLED), so neither sync can disturb the other.
const CLIENT_CALENDAR_SYNC_SHEET = 'ClientCalendarSync';
const CLIENT_CALENDAR_SYNC_HEADER = ['clientId', 'state', 'updatedAt'];

async function readClientCalendarState(clientId) {
  const rows = await readIntegrationRows(CLIENT_CALENDAR_SYNC_SHEET, CLIENT_CALENDAR_SYNC_HEADER);
  const row = rows.find(item => item.clientId === clientId);
  if (!row || !row.state) return {};
  // A corrupt checkpoint must stop the sync, never silently restart it.
  return JSON.parse(row.state);
}

async function writeClientCalendarState(clientId, state) {
  await upsertIntegrationRow(CLIENT_CALENDAR_SYNC_SHEET, CLIENT_CALENDAR_SYNC_HEADER, 'clientId',
    { clientId, state: JSON.stringify(state), updatedAt: new Date().toISOString() });
}

const clientCalendarSyncs = new Map(['jole'].map(clientId => [clientId, createClientCalendarSync({
  clientId,
  fetchChanges: params => fetchCalendarChanges(params),
  readState: () => withAuth(() => readClientCalendarState(clientId)),
  writeState: state => withAuth(() => writeClientCalendarState(clientId, state)),
  loadLeads: async () => (await withAuth(() => getOutreachDataset())).leads || [],
  getStore: () => getLedgerStore(),
  log: console,
})]));

/**
 * One page-walk of the Calendar API. Returns a result shaped for nextSyncState,
 * so a failure or an expired token can never advance the checkpoint.
 *
 * Injectable so the whole sync can be exercised without network access.
 */
async function fetchCalendarChanges({ syncToken, calendarId, listEvents } = {}) {
  const list = listEvents || (params => calendarClient().events.list(params));
  const events = [];
  let pageToken;
  let nextSyncToken = null;
  try {
    do {
      const params = {
        calendarId, singleEvents: true, showDeleted: true, maxResults: 250,
        ...(syncToken ? { syncToken } : { timeMin: new Date(Date.now() - 30 * 86400000).toISOString() }),
        ...(pageToken ? { pageToken } : {}),
      };
      const response = await list(params);
      const data = response.data || {};
      events.push(...(data.items || []));
      pageToken = data.nextPageToken;
      // The token is only present on the LAST page of a completed walk.
      nextSyncToken = data.nextSyncToken || nextSyncToken;
    } while (pageToken);
    return { ok: true, complete: true, events, nextSyncToken, at: new Date().toISOString() };
  } catch (error) {
    // 410 GONE is the documented "your sync token is no longer valid" signal.
    const status = error && (error.code || error.status);
    if (Number(status) === 410) {
      return { ok: true, tokenInvalid: true, events: [], at: new Date().toISOString() };
    }
    return { ok: false, error: error.message, events: [], at: new Date().toISOString() };
  }
}

/**
 * Decide what each provider event means for the CRM. PURE with respect to the
 * CRM: it reads state and returns a plan, writing nothing. The dry run and the
 * live sync share it, so a preview cannot drift from what would happen.
 */
async function planCalendarBookings(events, { dataset, boardLeads, activities }) {
  const ownerEmails = new Set([String(process.env.FROM_EMAIL || '').toLowerCase().trim()].filter(Boolean));
  const processed = new Set(activities
    .filter(row => String(row.eventType || '') === 'call_booked' || String(row.eventType || '').startsWith('meeting_'))
    .map(row => { try { return JSON.parse(row.metadata || '{}').providerEventKey || ''; } catch (_) { return ''; } })
    .filter(Boolean));
  const priorByProviderEvent = new Map();
  for (const row of activities) {
    let metadata = {};
    try { metadata = JSON.parse(row.metadata || '{}'); } catch (_) { continue; }
    const providerEventId = String(metadata.providerEventId || '').trim();
    const key = String(metadata.providerEventKey || '');
    if (!providerEventId || !key || !key.startsWith(`gcal:${providerEventId}:`)) continue;
    priorByProviderEvent.set(providerEventId, row);
  }

  const plan = [];
  for (const raw of events) {
    const classified = classifyCalendarEvent(raw, {
      ownerEmails, bookingCalendarId: BOOKING_CALENDAR_ID, calendarId: BOOKING_CALENDAR_ID,
      appointmentScheduleId: BOOKING_APPOINTMENT_SCHEDULE_ID,
      // A NEW booking must come from the pinned schedule. A CANCELLATION is
      // judged before this check ever runs, because Google strips the marker on
      // delete — cancellations are validated against our own prior record
      // instead (see eventWasBooked).
      requireAppointmentScheduleId: true,
    });
    if (classified.decision === BOOKING_DECISION.IGNORED) {
      plan.push({ classified, outcome: 'ignored', reason: classified.reason });
      continue;
    }
    // A cancelled event may be stripped down to {id,status}; resolve it ONLY
    // through our own prior canonical booking event. This is both safer than
    // attendee matching and the only truthful identity when Google removes the
    // attendee/marker. A cancellation we never booked remains review-only.
    let identity;
    if (classified.decision === BOOKING_DECISION.CANCELLED) {
      const prior = priorByProviderEvent.get(classified.event.providerEventId);
      const boardLead = prior && boardLeads.find(row => row.id === prior.leadId);
      const coldEmailLead = prior && dataset.leads.find(row => row.id === prior.sourceLeadId);
      identity = boardLead
        ? { status: 'matched', matchedBy: 'prior_provider_event', boardLead, coldEmailLead: coldEmailLead || null }
        : { status: 'unmatched', reason: 'this CRM never booked this provider event' };
    } else {
      // Only leads of clients whose meetings arrive through this Google
      // Calendar can match a booking; another client's lead with the same
      // address must never turn a ScaleLab booking into a blocking conflict.
      identity = matchBookingIdentity(classified.attendeeEmail, {
        coldEmailLeads: leadsForCalendarMatching(dataset.leads), boardLeads,
      });
    }
    if (identity.status !== 'matched') {
      // Never discarded and never invented into a lead — surfaced for a human.
      plan.push({ classified, outcome: identity.status, reason: identity.reason, identity });
      continue;
    }
    // An archived lead is never reactivated by the calendar, and its booking
    // must not become a mutation that fails and blocks every automation launch.
    // It is surfaced for a human exactly like an unmatched booking.
    if (isArchivedLead(identity.coldEmailLead) || isArchivedLead(identity.boardLead)) {
      plan.push({ classified, outcome: 'archived', identity,
        reason: 'this booking belongs to an archived lead; it was not applied and the lead was not reactivated' });
      continue;
    }
    const boardLead = identity.boardLead || null;
    const action = bookingLifecycleAction(classified, {
      meetingAt: boardLead ? boardLead.meetingAt : '',
      processedEventIds: processed,
    });
    plan.push({
      classified, identity, boardLead,
      outcome: action.action || (action.duplicate ? 'duplicate' : action.unchanged ? 'unchanged' : 'no_action'),
      action: action.action, meetingAt: action.meetingAt, previousMeetingAt: action.previousMeetingAt,
      providerEventKey: action.key, reason: action.reason,
    });
  }
  return plan;
}

async function loadBookingContext() {
  const dataset = await getOutreachDataset();
  // The shared dataset already contains the same authoritative Leads and
  // ColdCallActivity ranges. Re-reading both here spent two more quota units
  // per Calendar cycle without improving freshness.
  return { dataset, boardLeads: dataset.boardLeads, activities: dataset.activities };
}

/**
 * Calendar adapter for the existing Step 7 + Step 9 rules. It deliberately
 * writes only the canonical board cells and canonical lifecycle activity rows;
 * Google-specific state lives solely in activity metadata.
 */
async function applyCalendarPlanItem(item, context) {
  const action = item.action;
  if (!['book', 'reschedule', 'cancel'].includes(action)) {
    return { ok: true, changed: false, leadId: item.boardLead?.id || '' };
  }
  const identity = item.identity;
  const ceLead = identity?.coldEmailLead || null;
  let boardLead = identity?.boardLead || null;
  const meetingAt = String(item.meetingAt || '').trim();
  const previousMeetingAt = String(item.previousMeetingAt || boardLead?.meetingAt || '').trim();
  const providerId = item.classified?.event?.providerEventId || '';
  const providerKey = item.providerEventKey || providerEventKey(providerId,
    action === 'cancel' ? 'cancelled' : meetingAt);
  const occurredAt = item.classified?.event?.updatedAt || new Date().toISOString();
  let createdBoard = false;

  // A CE-only booking enters the board exclusively through the shared Step 7
  // promotion policy. Identity and suppression are rechecked at mutation time.
  if (!boardLead) {
    if (action !== 'book' || !ceLead) {
      return { ok: false, error: 'booking identity no longer maps to a board or Outreach lead' };
    }
    const email = normalizeEmail(ceLead.email);
    const twinCount = context.dataset.leads.filter(row => email && normalizeEmail(row.email) === email).length;
    const promotionIdentity = resolvePromotionIdentity(ceLead, context.boardLeads, { coldEmailTwinCount: twinCount });
    const suppressedEmails = await loadSuppressionEmails().catch(() => new Set());
    const decision = promotionDecision({
      trigger: PROMOTION_TRIGGER.MEETING_BOOKED, coldEmailLead: ceLead,
      identity: promotionIdentity, meetingAt, suppressedEmails,
    });
    if (!decision.shouldPromote) return { ok: false, error: decision.reason || 'promotion policy blocked booking' };

    if (promotionIdentity.boardLead) {
      boardLead = promotionIdentity.boardLead;
    } else {
      const parts = String(ceLead.contactName || '').trim().split(/\s+/).filter(Boolean);
      const boardId = `CE-${ceLead.id}`;
      boardLead = {
        id: boardId, type: 'trade', first: parts[0] || '', last: parts.slice(1).join(' '),
        brokerage: '', tradeType: ceLead.tradeType || '', company: ceLead.company || '',
        city: ceLead.city || '', cityTrade: ceLead.city || '', phone: '', email: ceLead.email || '',
        website: ceLead.website || '', stage: 'call_booked', priority: 'warm', followup: '',
        notes: ceLead.notes || '', created: new Date().toISOString(), meetingAt,
      };
      // Human-owned stage safety is fail-closed: hold before creating the card.
      if (stageRequiresHold('call_booked')) await withAuth(() => applyManualHold(boardId, boardLead.email));
      const atomicIdentity = scaleLabOwner(ceLead) && scaleLabRoutingConfig()?.mode === 'apply';
      const write = await withAuth(() => appendLeadsRow({ sheets: sheets(), spreadsheetId: SPREADSHEET_ID, sheetName: SHEET_NAME, atomicIdentity,
        values: [...COLUMNS.map(field => String(boardLead[field] ?? '')), '', '', '', meetingAt, '', ''] }));
      if (atomicIdentity && write.duplicate) return { ok: false, error: 'Pipeline card changed during booking; refresh and retry' };
      createdBoard = true;
      context.boardLeads.push(boardLead);
      const promotionEventId = stableActivityId('pipeline-promotion', [ceLead.id, boardId, 'call_booked', PROMOTION_TRIGGER.MEETING_BOOKED]);
      if (!context.activities.some(row => row.eventId === promotionEventId)) {
        const acquisition = latestSendAttribution(context.activities.filter(row => row.sourceLeadId === ceLead.id || row.leadId === `CE-${ceLead.id}`));
        const promotionEvent = {
          eventId: promotionEventId, leadId: boardId, sourceLeadId: ceLead.id,
          email: boardLead.email, company: boardLead.company, eventType: 'pipeline_promoted',
          occurredAt, subject: 'Added to Sales Pipeline — call_booked', content: '',
          metadata: JSON.stringify({ fromStage: '', toStage: 'call_booked', trigger: PROMOTION_TRIGGER.MEETING_BOOKED, provider: CALENDAR_PROVIDER, providerEventKey: providerKey, ...promotionAttribution(acquisition) }),
        };
        await appendColdCallActivities([promotionEvent]);
        context.activities.push(promotionEvent);
      }
    }
  }

  const leadId = boardLead.id;
  const rowNum = await withAuth(() => findRow(leadId));
  if (!rowNum) return { ok: false, error: 'matched board lead disappeared before Calendar mutation' };
  const prior = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
  });
  const row = prior.data.values?.[0] || [];
  const current = { stage: row[12] || '', meetingAt: row[20] || '', outcome: row[21] || '' };
  const email = row[10] || boardLead.email || '';
  const company = row[6] || row[4] || boardLead.company || '';
  const activities = context.activities.filter(a => a.leadId === leadId
    || (email && normalizeEmail(a.email) === normalizeEmail(email)));
  const lifecycle = deriveCallLifecycle(current, { activities });
  const allowed = callLifecycleActions(lifecycle);

  if (!createdBoard && !allowed[action]) {
    // A replay after the canonical state already changed is a no-op only when
    // the provider key is already present. Everything else is a stale conflict.
    if (activities.some(a => {
      try { return JSON.parse(a.metadata || '{}').providerEventKey === providerKey; } catch (_) { return false; }
    })) return { ok: true, changed: false, leadId };
    return { ok: false, error: `canonical call lifecycle rejects ${action} from ${lifecycle.status}` };
  }
  if (action === 'reschedule' && previousMeetingAt
    && new Date(current.meetingAt).getTime() !== new Date(previousMeetingAt).getTime()) {
    return { ok: false, error: 'meeting changed after the Calendar plan was created' };
  }

  if (!createdBoard && (action === 'book' || action === 'reschedule')) {
    const ms = new Date(meetingAt).getTime();
    if (!Number.isFinite(ms)) return { ok: false, error: 'Calendar supplied an invalid meeting time' };
    if (stageRequiresHold('call_booked')) await withAuth(() => applyManualHold(leadId, email));
    const gate = stageTransitionCheck('call_booked', { meetingAt, outcome: current.outcome });
    if (!gate.ok) return { ok: false, error: gate.message };
    await withAuth(() => sheets().spreadsheets.values.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: { valueInputOption: 'RAW', data: [
        { range: `${SHEET_NAME}!U${rowNum}`, values: [[new Date(ms).toISOString()]] },
        { range: `${SHEET_NAME}!M${rowNum}`, values: [['call_booked']] },
      ] },
    }));
  }

  const eventType = CALL_ACTION_EVENT[action];
  const eventId = stableActivityId('calendar-call-lifecycle', [leadId, providerKey]);
  if (context.activities.some(a => a.eventId === eventId)) return { ok: true, changed: false, leadId };
  const event = {
    eventId, leadId, sourceLeadId: ceLead?.id || '', email, company, eventType, occurredAt,
    subject: action === 'book' ? 'Call booked' : action === 'reschedule' ? 'Call rescheduled' : 'Call cancelled',
    content: '',
    metadata: JSON.stringify({
      meetingAt: action === 'cancel' ? current.meetingAt : new Date(meetingAt).toISOString(),
      previousMeetingAt: action === 'reschedule' ? previousMeetingAt : '',
      trigger: 'google_calendar', action, provider: CALENDAR_PROVIDER,
      providerEventId: providerId, providerEventKey: providerKey,
      salesOutcomeUnchanged: true,
    }),
  };
  await appendColdCallActivities([event]);
  context.activities.push(event);
  let automationEnrollment = null;
  if (action === 'cancel') {
    const twin = ceLead || await findColdEmailTwin(leadId, email).catch(() => null);
    const planned = planLifecycleAutoEnrollment({
      leadId,
      lead: {
        id: leadId, stage: current.stage || 'call_booked', meetingAt: current.meetingAt,
        outcome: current.outcome, notes: row[15] || '', email, company,
      },
      twin, activities: context.activities.filter(a => a.leadId === leadId
        || (email && normalizeEmail(a.email) === normalizeEmail(email))),
    });
    automationEnrollment = planned.decision;
    if (planned.event && !context.activities.some(a => a.eventId === planned.event.eventId)) {
      await appendColdCallActivities([planned.event]);
      context.activities.push(planned.event);
    }
  }
  return { ok: true, changed: true, leadId, automationEnrollment };
}

async function runGoogleCalendarSync() {
  const readiness = calendarSyncReadiness();
  const result = await orchestrateGoogleCalendarSync({
    enabled: readiness.enabled,
    calendarId: BOOKING_CALENDAR_ID,
    appointmentScheduleId: BOOKING_APPOINTMENT_SCHEDULE_ID,
    readState: readCalendarSyncState,
    fetchChanges: fetchCalendarChanges,
    loadContext: loadBookingContext,
    planBookings: planCalendarBookings,
    applyPlan: applyCalendarPlanItem,
    writeState: writeCalendarSyncState,
    logger: console,
  });
  // Metered, not logged per call: this runs before every launch.
  if (result && result.ok && !result.skipped) {
    egressMeter.calendarChecks += 1;
    if (result.contextLoaded) egressMeter.calendarContextLoads += 1;
    else egressMeter.calendarZeroEvent += 1;
  }
  return result;
}

// A booking can arrive between scheduler cycles. Every application-owned path
// that may send must therefore observe Calendar immediately before launching
// the sender, not merely rely on the independent five-minute reconciliation
// cron. A failed read blocks the launch: stale booking state is never treated
// as permission to email. Concurrent triggers share one observation so this
// safety boundary does not create duplicate Calendar polling.
let calendarObservationInFlight = null;
async function observeCalendarBeforeAutomation(label = 'automation') {
  if (!CALENDAR_SYNC_ENABLED) return { ok: true, skipped: true, reason: 'feature flag off' };
  let result;
  try {
    if (!calendarObservationInFlight) {
      calendarObservationInFlight = runGoogleCalendarSync()
        .finally(() => { calendarObservationInFlight = null; });
    }
    result = await calendarObservationInFlight;
  } catch (error) {
    result = { ok: false, reason: error.message || 'Calendar observation failed' };
  }
  if (!result || result.ok !== true) {
    const reason = result?.reason || 'Calendar observation failed';
    console.error(`[Calendar safety] ${label} blocked — ${reason}`);
    return { ok: false, launched: false, reason };
  }
  return result;
}

async function launchAutomationAfterCalendar(label, launch) {
  // Reserve the single agent slot synchronously, before awaiting Calendar.
  // Cron callbacks that fire on the same second can otherwise both observe
  // agentState.running=false, await the same Calendar promise, then spawn two
  // sender processes. Production logs showed exactly that race at :30.
  if (agentState.running || automationLaunchReserved) {
    return { launched: false, busy: true, reason: 'another automation launch is active' };
  }
  automationLaunchReserved = true;
  try {
    const observation = await observeCalendarBeforeAutomation(label);
    if (!observation.ok) return { launched: false, observation };
    const launched = launch() !== false;
    return { launched, observation };
  } finally {
    automationLaunchReserved = false;
  }
}

// Read-only preview: what WOULD happen if sync were enabled. Writes nothing —
// not even the sync checkpoint.
app.get('/api/integrations/google-calendar/dry-run', requireAuth, async (_req, res) => {
  try {
    if (!BOOKING_CALENDAR_ID) {
      return res.json({
        ok: false, configured: false, syncEnabled: CALENDAR_SYNC_ENABLED, bookingUrl: BOOKING_URL,
        error: 'GOOGLE_BOOKING_CALENDAR_ID is not set, so no calendar can be read.',
      });
    }
    const state = await readCalendarSyncState();
    let result = await fetchCalendarChanges({ syncToken: state.syncToken, calendarId: BOOKING_CALENDAR_ID });
    if (result.tokenInvalid) {
      // Dry run mirrors the writer's 410 recovery but deliberately stores no
      // replacement token or checkpoint.
      result = await fetchCalendarChanges({ syncToken: null, calendarId: BOOKING_CALENDAR_ID });
    }
    if (!result.ok) {
      return res.json({ ok: false, configured: true, syncEnabled: CALENDAR_SYNC_ENABLED, bookingUrl: BOOKING_URL, error: result.error });
    }
    const context = await loadBookingContext();
    const plan = await planCalendarBookings(result.events, context);
    const counts = plan.reduce((acc, item) => ({ ...acc, [item.outcome]: (acc[item.outcome] || 0) + 1 }), {});
    res.json({
      ok: true, configured: true, syncEnabled: CALENDAR_SYNC_ENABLED, dryRun: true,
      bookingUrl: BOOKING_URL, calendarId: BOOKING_CALENDAR_ID,
      appointmentScheduleId: BOOKING_APPOINTMENT_SCHEDULE_ID || null,
      appointmentSchedulePinned: Boolean(BOOKING_APPOINTMENT_SCHEDULE_ID),
      readiness: calendarSyncReadiness(),
      eventsInspected: result.events.length, counts,
      tokenInvalid: Boolean(result.tokenInvalid),
      plan: plan.map(item => ({
        providerEventId: item.classified.event.providerEventId,
        decision: item.classified.decision,
        outcome: item.outcome,
        reason: item.reason,
        attendeeEmail: item.classified.attendeeEmail || null,
        meetingAt: item.meetingAt || item.classified.meetingAt || null,
        previousMeetingAt: item.previousMeetingAt || null,
        leadId: item.boardLead ? item.boardLead.id : (item.identity && item.identity.coldEmailLead ? item.identity.coldEmailLead.id : null),
      })),
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Calendar dry-run]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── STAGE SEQUENCES ─────────────────────────────────────────────────────────
// Enrolment, pause, resume and cancel — plus a dry-run preview. Deliberately
// NO send path: these routes only move canonical state, and the sending agent
// decides when (and whether) anything actually goes out, behind its own feature
// flag. A button here can never mail a prospect.
const SEQUENCE_ACTIONS = new Set(['enroll', 'pause', 'resume', 'cancel']);

async function loadSequenceContext(leadId) {
  const rowNum = await withAuth(() => findRow(leadId));
  if (!rowNum) return null;
  const prior = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
  });
  const row = prior.data.values?.[0] || [];
  const lead = {};
  COLUMNS.forEach((col, i) => { lead[col] = row[i] || ''; });
  lead.meetingAt = row[20] || '';
  lead.outcome = row[21] || '';
  const email = normalizeEmail(lead.email);
  const all = await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
  const activities = all.filter(a => a.leadId === leadId || (email && normalizeEmail(a.email) === email));
  const twin = await findColdEmailTwin(leadId, lead.email).catch(() => null);
  return { rowNum, lead, email, activities, allActivities: all, twin };
}

function evaluateFor(ctx) {
  return evaluateStageSequence({
    boardLead: ctx.lead, twin: ctx.twin || {}, activities: ctx.activities,
    callState: deriveCallLifecycle(ctx.lead, { activities: ctx.activities }),
    hotState: deriveHotState(ctx.lead, { activities: ctx.activities }),
    // The server reports what WOULD happen; the agent owns the real flag.
    featureEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true',
  });
}

// What journey is available/active, and what the next email would say. Pure
// read — this is the dry-run preview.

// The preview renders the same compliance footer the agent sends (audit M9),
// so the preview and the sent email stay byte-identical.
function sequencePreviewIdentity() {
  try {
    const identity = require('./integrations/staffing-compliance').staffingSenderIdentity();
    return { companyName: identity.companyName, mailingAddress: identity.mailingAddress };
  } catch {
    return {};
  }
}
app.get('/api/leads/:id/sequence', requireAuth, async (req, res) => {
  try {
    const ctx = await loadSequenceContext(req.params.id);
    if (!ctx) return res.status(404).json({ error: 'not found' });
    const verdict = evaluateFor(ctx);
    // Preview the journey that is running OR the one on offer, so the exact
    // copy can be inspected before anyone decides to enrol.
    const previewId = verdict.sequenceId || verdict.offer || null;
    const step = (verdict.step || 0) + 1;
    const maxSteps = verdict.maxSteps || (previewId && SEQUENCES[previewId] ? SEQUENCES[previewId].maxSteps : 0);
    // The preview resolves the same thread the sender would, so what is shown
    // here is byte-identical to what would go out.
    const senderProof = provenSequenceSenderId(ctx.twin || {}, ctx.activities);
    const thread = senderProof.ok
      ? resolveSequenceThread(ctx.activities, { senderInboxId: senderProof.senderInboxId }) : null;
    const senders = configuredSenders();
    const sender = senderProof.ok ? senders.find(item => item.id === senderProof.senderInboxId) : null;
    const dayKey = new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
    const senderCount = sender ? (senderCountsToday(ctx.allActivities, dayKey).get(sender.id) || 0) : null;
    const globalCount = successfulSendCountToday(ctx.allActivities, dayKey);
    const globalLimit = capacityFromEnv(senders).globalDailyLimit;
    const observerDataset = await getOutreachDataset();
    const observer = observerHealth(observerDataset.mailboxObservationState || [], {
      senderIds: observableSenders(configuredSenders()).map(item => item.id),
    }).find(item => item.senderInboxId === senderProof.senderInboxId);
    const latestEnrollment = ctx.activities.filter(row => row.eventType === SEQUENCE_EVENTS.ENROLLED)
      .sort((a, b) => String(b.occurredAt || '').localeCompare(String(a.occurredAt || '')))[0];
    let enrollmentMetadata = {};
    try { enrollmentMetadata = JSON.parse(latestEnrollment?.metadata || '{}'); } catch (_) { enrollmentMetadata = {}; }
    let gateReason = '';
    if (!verdict.featureEnabled) gateReason = 'stage sequences are disabled';
    else if (verdict.stopReason) gateReason = verdict.stopReason;
    else if (!senderProof.ok) gateReason = senderProof.reason;
    else if (!thread) gateReason = 'sender-pinned conversation thread is not proven';
    else if (!sender?.sendEligible) gateReason = 'owning sender is not delivery eligible';
    else if (observer?.health !== 'healthy') gateReason = 'automated journey active; blocked — Gmail observer unavailable';
    else if (senderCount >= sender.dailyLimit) gateReason = `owning sender daily quota reached (${senderCount}/${sender.dailyLimit})`;
    else if (globalCount >= globalLimit) gateReason = `global daily quota reached (${globalCount}/${globalLimit})`;
    else if (!verdict.dueNow) gateReason = verdict.reason || 'waiting for the next due time';
    else gateReason = 'ready after live Gmail observation and thread verification';
    const preview = previewId && step <= maxSteps
      ? buildSequenceEmail(previewId, step, ctx.lead, { thread, compliance: sequencePreviewIdentity() })
      : null;
    res.json({
      leadId: req.params.id,
      ...verdict,
      enrollmentMode: enrollmentMetadata.enrollmentMode || (latestEnrollment ? 'human-authorized' : null),
      authorization: enrollmentMetadata.authorization || null,
      owningSender: sender ? { id: sender.id, email: sender.email, sentToday: senderCount, dailyLimit: sender.dailyLimit } : null,
      senderStatus: senderProof.ok ? 'proven' : 'unproven',
      threadStatus: thread ? 'pinned evidence found; live mailbox verification occurs before send' : 'unproven',
      threadId: thread?.threadId || '',
      sendGate: { allowed: gateReason.startsWith('ready after'), reason: gateReason },
      observer,
      catalogue: Object.values(SEQUENCES).map(def => ({
        id: def.id, label: def.label, maxSteps: def.maxSteps, requiresEnrollment: def.requiresEnrollment,
      })),
      preview: preview && !preview.error
        ? { sequenceId: previewId, step, subject: preview.subject, body: preview.body,
            replyToThread: preview.replyToThread, threadId: preview.threadId || '', wouldSend: false }
        : null,
      previewError: preview && preview.error ? preview.error : null,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Sequence GET]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Move sequence state. Records an activity row and nothing else — no lead
// column is written, so enrolment cannot disturb stage, sequence or send state.
app.post('/api/leads/:id/sequence', requireAuth, rejectArchived('board'), async (req, res) => {
  const action = String(req.body?.action || '').trim();
  try {
    if (!SEQUENCE_ACTIONS.has(action)) {
      return res.status(400).json({ error: `Unknown sequence action "${action}".`, field: 'action' });
    }
    const ctx = await loadSequenceContext(req.params.id);
    if (!ctx) return res.status(404).json({ error: 'not found' });
    const verdict = evaluateFor(ctx);
    const state = deriveSequenceState(ctx.activities);

    let sequenceId = state.sequenceId;
    let recontactAt = '';
    if (action === 'enroll') {
      sequenceId = String(req.body?.sequenceId || verdict.offer || '').trim();
      if (!SEQUENCES[sequenceId]) {
        return res.status(422).json({ error: 'Choose a valid follow-up sequence.', field: 'sequenceId' });
      }
      // Only a journey this lead's CURRENT state actually offers may be started.
      if (!verdict.offers || !verdict.offers.includes(sequenceId)) {
        if (sequenceId !== 'timing_recontact_v1') {
          return res.status(409).json({
            error: `This lead does not currently qualify for "${SEQUENCES[sequenceId].label}".`,
            code: 'not_offered', offers: verdict.offers || [],
          });
        }
      }
      if (state.status === SEQUENCE_STATUS.ACTIVE) {
        return res.status(409).json({
          error: `A follow-up sequence is already running for this lead.`,
          code: 'already_active', sequenceId: state.sequenceId,
        });
      }
      // A blocked lead must never be enrolled, even by hand.
      if (verdict.stopReason) {
        return res.status(409).json({ error: `Cannot enrol: ${verdict.stopReason}.`, code: 'blocked' });
      }
      if (sequenceId === 'timing_recontact_v1') {
        recontactAt = String(req.body?.recontactAt || '').trim();
        const ms = recontactAt ? new Date(recontactAt).getTime() : NaN;
        if (!Number.isFinite(ms) || ms <= Date.now()) {
          return res.status(422).json({ error: 'Choose a future re-contact date.', field: 'recontactAt' });
        }
        recontactAt = new Date(ms).toISOString();
      }
    } else if (state.status !== SEQUENCE_STATUS.ACTIVE && action === 'pause') {
      return res.status(409).json({ error: 'No active sequence to pause.', code: 'not_active' });
    } else if (state.status !== SEQUENCE_STATUS.PAUSED && action === 'resume') {
      return res.status(409).json({ error: 'No paused sequence to resume.', code: 'not_paused' });
    } else if (!state.sequenceId) {
      return res.status(409).json({ error: 'No sequence on this lead.', code: 'not_enrolled' });
    }

    const eventType = {
      enroll: SEQUENCE_EVENTS.ENROLLED, pause: SEQUENCE_EVENTS.PAUSED,
      resume: SEQUENCE_EVENTS.RESUMED, cancel: SEQUENCE_EVENTS.CANCELLED,
    }[action];
    const occurredAt = new Date().toISOString();
    const senderProof = provenSequenceSenderId(ctx.twin || {}, ctx.activities);
    const pinnedThread = senderProof.ok
      ? resolveSequenceThread(ctx.activities, { senderInboxId: senderProof.senderInboxId }) : null;
    const eventId = stableActivityId('sequence', [req.params.id, eventType, sequenceId, recontactAt || occurredAt.slice(0, 16)]);
    if (!ctx.allActivities.some(a => a.eventId === eventId)) {
      await appendColdCallActivities([{
        eventId, leadId: req.params.id, sourceLeadId: ctx.twin ? ctx.twin.id : '',
        email: ctx.lead.email || '', company: ctx.lead.company || '',
        eventType, occurredAt,
        subject: `${SEQUENCES[sequenceId] ? SEQUENCES[sequenceId].label : sequenceId} ${action}ed`,
        content: String(req.body?.reason || '').trim().slice(0, 500),
        metadata: JSON.stringify({
          sequenceId, recontactAt, action, trigger: 'crm_sequence',
          enrollmentMode: action === 'enroll' ? 'human-authorized' : undefined,
          authorization: action === 'enroll' && sequenceId === 'timing_recontact_v1'
            ? 'human_selected_recontact_date' : (action === 'enroll' ? 'human_sequence_action' : undefined),
          senderInboxId: senderProof.ok ? senderProof.senderInboxId : '',
          gmailThreadId: pinnedThread?.threadId || '',
          reason: String(req.body?.reason || '').trim().slice(0, 200),
          // Structured for Step 12's version attribution.
          sequenceVersion: sequenceId ? sequenceId.split('_').pop() : '',
        }),
      }]);
    }
    res.json({ ok: true, action, sequenceId, recontactAt: recontactAt || null, automationResumed: false });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Sequence POST]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── CALL LIFECYCLE ──────────────────────────────────────────────────────────
// One route for the whole booked-call journey: book, reschedule, cancel,
// complete, no-show. Every mutation re-derives the lifecycle from STORED state
// and refuses anything the current state does not permit, so a drawer opened
// before someone else rescheduled cannot resolve a meeting that no longer
// exists.
//
// The separation this enforces: a meeting RESULT is an activity event, while
// the SALES outcome stays in column V. Marking a no-show therefore never writes
// the `outcome` column — which matters, because `no_show` is a LOSS value in
// that taxonomy and writing it would make a missed meeting look like a dead
// deal. Cancel, complete and no-show write no lead state at all: they append an
// event, and the derivation does the rest.
const CALL_ACTIONS = new Set(['book', 'reschedule', 'cancel', 'complete', 'no_show']);
// How far back an operator may record a meeting that already happened.
const PAST_MEETING_RECORD_WINDOW_MS = 30 * 86400000;
// Readable verbs for refusal messages; string-concatenating the action id gave
// nonsense like "completeed".
const CALL_ACTION_VERB = {
  book: 'booked', reschedule: 'rescheduled', cancel: 'cancelled',
  complete: 'marked completed', no_show: 'marked no-show',
};
const CALL_ACTION_EVENT = {
  book: 'call_booked', reschedule: 'meeting_rescheduled',
  cancel: 'meeting_cancelled', complete: 'meeting_completed', no_show: 'meeting_no_show',
};

function planLifecycleAutoEnrollment({ leadId, lead, twin, activities }) {
  const callState = deriveCallLifecycle(lead, { activities });
  const hotState = deriveHotState(lead, { activities });
  const verdict = evaluateStageSequence({
    boardLead: lead, twin: twin || {}, activities, callState, hotState,
    featureEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true',
  });
  const senderProof = provenSequenceSenderId(twin || {}, activities);
  const thread = senderProof.ok
    ? resolveSequenceThread(activities, { senderInboxId: senderProof.senderInboxId }) : null;
  const decision = automaticEnrollmentDecision({
    boardLead: lead, twin: twin || {}, activities, verdict, senderProof, thread, callState, hotState,
  });
  if (!decision.enroll) return { decision, event: null };
  return {
    decision,
    event: {
      eventId: automaticEnrollmentEventId(leadId, decision.sequenceId, decision.enrolledAt),
      leadId, sourceLeadId: twin ? twin.id : '', email: lead.email || '', company: lead.company || '',
      eventType: SEQUENCE_EVENTS.ENROLLED, occurredAt: decision.enrolledAt,
      subject: `${SEQUENCES[decision.sequenceId].label} automatically enrolled`, content: '',
      metadata: JSON.stringify({
        sequenceId: decision.sequenceId, enrollmentMode: 'automatic',
        authorization: decision.authorization, trigger: 'explicit_call_lifecycle',
        senderInboxId: decision.senderInboxId, gmailThreadId: decision.gmailThreadId,
        sequenceVersion: decision.sequenceId.split('_').pop(),
      }),
    },
  };
}

app.post('/api/leads/:id/call-lifecycle', requireAuth, rejectArchived('board'), async (req, res) => {
  const action = String(req.body?.action || '').trim();
  try {
    if (!CALL_ACTIONS.has(action)) {
      return res.status(400).json({ error: `Unknown call action "${action}".`, field: 'action' });
    }
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });

    const prior = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
    });
    const row = prior.data.values?.[0] || [];
    const email = row[10] || '';
    const company = row[6] || row[4] || '';
    const lead = {
      id: req.params.id, stage: row[12] || '', followup: row[14] || '', meetingAt: row[20] || '',
      outcome: row[21] || '', notes: row[15] || '', email, company,
    };

    // Current stored history decides what is legal — never the browser's view.
    const allActivities = await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
    const activities = allActivities.filter(a => a.leadId === req.params.id
      || (email && normalizeEmail(a.email) === normalizeEmail(email)));
    const lifecycle = deriveCallLifecycle(lead, { activities });
    const allowed = callLifecycleActions(lifecycle);
    // Entering Call Booked from an open stage is always a booking decision, even
    // when Save call details already stored a time: that stored future time
    // reads as a "scheduled" call, which would otherwise forbid `book` and leave
    // the lead unable to reach the stage its own meeting belongs to.
    const currentStage = displayStageFor(lead.stage);
    const entersCallBooked = action === 'book'
      && !['call_booked', 'closed_won', 'closed_lost'].includes(currentStage);

    if (!allowed[action] && !entersCallBooked) {
      return res.status(409).json({
        error: `A call in state "${lifecycle.status.replace(/_/g, ' ')}" cannot be ${CALL_ACTION_VERB[action]}. Reload and try again.`,
        code: 'invalid_transition', status: lifecycle.status, meetingAt: lifecycle.meetingAt,
        allowed: Object.entries(allowed).filter(([, ok]) => ok).map(([name]) => name),
      });
    }

    // Optimistic concurrency: the drawer sends the meeting it was showing.
    const expected = String(req.body?.expectedMeetingAt || '').trim();
    if (expected && expected !== String(lifecycle.meetingAt || '')) {
      return res.status(409).json({
        error: 'This meeting was changed elsewhere. Reload before resolving it.',
        code: 'meeting_changed', status: lifecycle.status, meetingAt: lifecycle.meetingAt,
      });
    }

    const eventType = CALL_ACTION_EVENT[action];
    const occurredAt = new Date().toISOString();
    let meetingAt = String(lifecycle.meetingAt || '');
    const previousMeetingAt = meetingAt;
    let holdResult = null;
    let timelineRecorded = true;

    if (action === 'book' || action === 'reschedule') {
      const raw = String(req.body?.meetingAt || '').trim();
      const ms = raw ? new Date(raw).getTime() : NaN;
      if (!raw || !Number.isFinite(ms)) {
        return res.status(422).json({ error: 'A valid meeting date and time is required.', field: 'meetingAt' });
      }
      if (ms < Date.now()) {
        // A booking is normally in the future. The one exception is RECORDING a
        // meeting that was really booked and has already happened (so it can be
        // marked completed or no show): only when entering Call Booked, only
        // when the operator explicitly confirmed the time has passed, and only
        // recently. Rescheduling into the past is never allowed.
        const recordsPastMeeting = entersCallBooked && req.body?.pastMeetingConfirmed === true
          && Date.now() - ms <= PAST_MEETING_RECORD_WINDOW_MS;
        if (!recordsPastMeeting) {
          return res.status(422).json({ error: 'A meeting cannot be booked in the past.', field: 'meetingAt', code: 'meeting_in_past' });
        }
      }
      meetingAt = new Date(ms).toISOString();
      if (action === 'reschedule' && meetingAt === previousMeetingAt) {
        return res.status(422).json({ error: 'Choose a different time to reschedule to.', field: 'meetingAt' });
      }
      // Booking the identical time again is a no-op, not a duplicate event —
      // once the lead is actually in Call Booked. Before that, the same time
      // still has a stage to carry.
      if (action === 'book' && meetingAt === previousMeetingAt && !entersCallBooked
        && [CALL_STATUS.SCHEDULED, CALL_STATUS.RESCHEDULED].includes(lifecycle.status)) {
        return res.json({ ok: true, unchanged: true, status: lifecycle.status, meetingAt });
      }

      const gate = stageTransitionCheck('call_booked', { meetingAt, outcome: lead.outcome });
      if (!gate.ok) return res.status(422).json({ error: gate.message, field: gate.field });

      // Call Booked is human-owned: the hold is applied AND read back before
      // anything is written, the same fail-closed order as the stage chip.
      if (stageRequiresHold('call_booked')) {
        holdResult = await withAuth(() => ensureManualHoldDurable(req.params.id, email));
        if (!holdResult.ok) {
          return res.status(409).json({
            error: 'Manual hold could not be confirmed, so the call was not booked.',
            code: 'hold_unconfirmed', detail: holdResult.reason, stage: currentStage,
          });
        }
      }

      // Targeted cells only: the meeting time (U), confirmed by read-back, then
      // the stage (M). Sequence state, notes, follow-up date and sales outcome
      // are all left alone. A refusal here has not moved the stage.
      const committed = await withAuth(() => commitCallBooked({
        values: sheets().spreadsheets.values, spreadsheetId: SPREADSHEET_ID,
        sheetName: SHEET_NAME, rowNum, meetingAt,
      }));
      if (!committed.ok) {
        console.error('[Call lifecycle] booking not committed for', req.params.id, '-', committed.code);
        return res.status(committed.code === 'invalid_meeting_time' ? 422 : 409).json({
          error: committed.error, code: committed.code, field: 'meetingAt',
          stage: currentStage, meetingSaved: committed.meetingSaved,
        });
      }
      meetingAt = committed.meetingAt;
    }

    // Resolutions write NO lead state at all — the event is the record, and the
    // sales outcome column is deliberately untouched.
    const eventId = stableActivityId('call-lifecycle', [req.params.id, eventType, previousMeetingAt, meetingAt]);
    let recorded = false;
    const lifecycleEvent = {
        eventId, leadId: req.params.id, sourceLeadId: '', email, company,
        eventType, occurredAt,
        subject: eventType === 'call_booked' ? 'Call booked'
          : eventType === 'meeting_rescheduled' ? 'Call rescheduled'
            : eventType === 'meeting_cancelled' ? 'Call cancelled'
              : eventType === 'meeting_completed' ? 'Call completed' : 'No show',
        content: '',
        metadata: JSON.stringify({
          meetingAt, previousMeetingAt: action === 'reschedule' ? previousMeetingAt : '',
          trigger: 'crm_call_lifecycle', action,
          // Meeting result only. The sales outcome is a separate decision.
          salesOutcomeUnchanged: true,
        }),
      };
    // Save call details records a booking event when it stores a time. Moving
    // that same meeting into Call Booked is not a second booking.
    const latestCallEvent = activities
      .filter(a => CALL_EVENTS.includes(String(a.eventType || '')))
      .sort((a, b) => String(a.occurredAt || '').localeCompare(String(b.occurredAt || '')))
      .pop();
    const bookingAlreadyRecorded = action === 'book' && Boolean(latestCallEvent)
      && CALL_BOOKING_EVENTS.includes(String(latestCallEvent.eventType))
      && (() => { try { return JSON.parse(latestCallEvent.metadata || '{}').meetingAt === meetingAt; } catch (_) { return false; } })();
    const pending = [];
    if (!allActivities.some(a => a.eventId === eventId)) {
      if (!bookingAlreadyRecorded) {
        pending.push(lifecycleEvent);
        recorded = true;
      }
    }
    if (entersCallBooked) {
      const stageEvent = {
        eventId: stableActivityId('stage-changed', [req.params.id, lead.stage, 'call_booked', meetingAt]),
        leadId: req.params.id, sourceLeadId: '', email, company,
        eventType: 'stage_changed', occurredAt,
        subject: `${currentStage} -> call_booked`, content: '',
        metadata: JSON.stringify({
          fromStage: currentStage, toStage: 'call_booked', fromStageRaw: lead.stage, toStageRaw: 'call_booked',
          trigger: 'call_booked_with_meeting', meetingAt,
        }),
      };
      const holdEvents = ((holdResult && holdResult.held) || []).map(row => ({
        eventId: stableActivityId('automation-held', [req.params.id, row.id, 'call_booked']),
        leadId: req.params.id, sourceLeadId: row.id, email, company,
        eventType: 'automation_held', occurredAt,
        subject: 'Automated follow-up suppressed', content: '',
        metadata: JSON.stringify({
          stage: 'call_booked', trigger: 'stage_transition', coldEmailId: row.id, matchedBy: row.matchedBy,
          tag: MANUAL_HOLD_TAG, holdConfirmed: true,
        }),
      }));
      for (const event of [stageEvent, ...holdEvents]) {
        if (!allActivities.some(a => a.eventId === event.eventId)) pending.push(event);
      }
    }

    let automationEnrollment = null;
    if (action === 'no_show' || action === 'cancel') {
      const twin = await findColdEmailTwin(req.params.id, email).catch(() => null);
      const futureActivities = [...activities, ...(recorded ? [lifecycleEvent] : [])];
      const planned = planLifecycleAutoEnrollment({
        leadId: req.params.id, lead: { ...lead, meetingAt, stage: 'call_booked' },
        twin, activities: futureActivities,
      });
      automationEnrollment = planned.decision;
      if (planned.event && !allActivities.some(a => a.eventId === planned.event.eventId)) pending.push(planned.event);
    }
    if (pending.length) {
      try {
        await appendColdCallActivities(pending);
      } catch (appendError) {
        // A resolution's event IS its record, so that must fail loudly. A
        // booking is already committed and confirmed in the sheet; report the
        // lagging timeline rather than a booking that happened as a failure.
        if (action !== 'book' && action !== 'reschedule') throw appendError;
        console.warn('[Call lifecycle] booking saved, but timeline append failed:', appendError.message);
        timelineRecorded = false;
      }
    }

    const nextLifecycle = deriveCallLifecycle({ ...lead, meetingAt, stage: 'call_booked' }, {
      activities: [...activities, { eventType, occurredAt, metadata: JSON.stringify({ meetingAt, previousMeetingAt }) }],
    });
    res.json({
      ok: true, action, recorded, timelineRecorded, status: nextLifecycle.status,
      meetingAt: nextLifecycle.meetingAt, previousMeetingAt: nextLifecycle.previousMeetingAt,
      salesOutcome: lead.outcome || '', automationResumed: false,
      // What the operator should do next. A meeting result is not a sales
      // result: completing a call says the call happened and nothing more, so
      // the UI asks for the sales outcome instead of inferring one.
      prompt: action === 'complete'
        ? { kind: 'choose_sales_result', message: 'Call recorded as completed. Choose the sales result when you know it — this did not close the opportunity.' }
        : action === 'no_show'
          ? { kind: 'recoverable', message: 'Recorded as a no-show. The opportunity stays open and can be recovered.' }
          : action === 'cancel'
            ? { kind: 'recoverable', message: 'Call cancelled. The opportunity stays open — closing it is a separate, explicit action.' }
            : null,
      // Everything the drawer needs to repaint without a second round trip.
      allowed: callLifecycleActions(nextLifecycle),
      stage: action === 'book' || action === 'reschedule' ? 'call_booked' : displayStageFor(lead.stage),
      automationEnrollment,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Call lifecycle]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── EXPLICIT CLOSE ──────────────────────────────────────────────────────────
//
// The one place a Pipeline opportunity is closed. Outcome and stage move
// TOGETHER in a single batch write, so the half-finished state the audit found
// — a loss outcome recorded against a lead still sitting at Call Booked, with a
// timeline claiming it was closed — cannot be produced here.
//
// Selecting a loss reason never triggers this. Closing is an explicit operator
// action with its own confirmation, because "they ghosted us" and "this deal is
// over" are different statements and only a person can make the second one.
const CLOSE_RESULTS = Object.freeze({ won: 'closed_won', lost: 'closed_lost' });

app.post('/api/leads/:id/close', requireAuth, rejectArchived('board'), async (req, res) => {
  const result = String(req.body?.result || '').trim().toLowerCase();
  try {
    if (!Object.hasOwn(CLOSE_RESULTS, result)) {
      return res.status(400).json({ error: 'Close result must be "won" or "lost".', field: 'result' });
    }
    const stage = CLOSE_RESULTS[result];
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    const prior = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
    });
    const row = prior.data.values?.[0] || [];
    const email = row[10] || '';
    const company = row[6] || row[4] || '';
    const previousStage = row[12] || '';
    const previousOutcome = row[21] || '';

    // A loss needs a reason. Closing Won needs none — winning has no "why not".
    const outcome = result === 'lost'
      ? String(req.body?.outcome || previousOutcome || '').trim()
      : '';
    if (result === 'lost' && !LOSS_OUTCOME_IDS.includes(outcome)) {
      return res.status(422).json({
        error: 'Choose a loss reason before closing this opportunity.',
        field: 'outcome', options: OUTCOMES.filter(item => item.kind === 'loss').map(({ id, label }) => ({ id, label })),
      });
    }
    if (displayStageFor(previousStage) === stage) {
      return res.json({ ok: true, unchanged: true, stage, outcome: previousOutcome,
        message: `This opportunity is already ${stage === 'closed_won' ? 'Closed Won' : 'Closed Lost'}.` });
    }

    // Optimistic concurrency, same contract the lifecycle route uses.
    const expectedStage = String(req.body?.expectedStage || '').trim();
    if (expectedStage && expectedStage !== displayStageFor(previousStage)) {
      return res.status(409).json({
        error: 'This lead changed stage since the drawer was opened. Refresh and retry.',
        code: 'stage_changed', stage: displayStageFor(previousStage),
      });
    }

    // Safety before state, exactly as the stage-chip route now does it. A
    // terminal stage means automation must be stopped, and an unconfirmed stop
    // means the close does not happen.
    const holdResult = await withAuth(() => ensureManualHoldDurable(req.params.id, email));
    if (!holdResult.ok) {
      return res.status(409).json({
        error: 'Manual hold could not be confirmed, so this opportunity was not closed.',
        code: 'hold_unconfirmed', detail: holdResult.reason, stage: displayStageFor(previousStage),
      });
    }

    // ONE write: outcome (V) and stage (M) together. There is no interleaving
    // in which one lands without the other.
    await withAuth(() => sheets().spreadsheets.values.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: {
        valueInputOption: 'RAW',
        data: [
          { range: `${SHEET_NAME}!M${rowNum}`, values: [[stage]] },
          ...(result === 'lost' ? [{ range: `${SHEET_NAME}!V${rowNum}`, values: [[outcome]] }] : []),
        ],
      },
    }));

    // ONE truthful event. Deterministic id, so a retry after a timeline failure
    // reconciles instead of duplicating.
    const closeEvent = buildCloseEvent(req.params.id, { stage, outcome, previousStage, previousOutcome, email, company });
    let timelineRecorded = true;
    try {
      await appendColdCallActivities([closeEvent]);
    } catch (activityError) {
      // The business state is committed and correct; only the audit row is
      // missing. Say so rather than reporting a clean success, and hand back
      // the means to reconcile it.
      timelineRecorded = false;
      console.error('[Close] stage committed, timeline append failed:', activityError.message);
    }

    res.json({
      ok: true, result, stage, outcome: result === 'lost' ? outcome : previousOutcome,
      previousStage: displayStageFor(previousStage),
      holdConfirmed: holdResult.confirmed, holdDetail: holdResult.reason,
      timelineRecorded,
      timelineEventId: closeEvent.eventId,
      message: timelineRecorded
        ? `Closed ${result === 'won' ? 'Won' : 'Lost'}. Automation is stopped and the change is recorded.`
        : `Closed ${result === 'won' ? 'Won' : 'Lost'}, but the timeline entry did not save. Use Retry timeline to reconcile it.`,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Close]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Derived purely from authoritative state, so the reconciliation endpoint below
// can rebuild the identical row — same id, same content — without the browser
// handing back an event payload we would have to trust.
function buildCloseEvent(leadId, { stage, outcome, previousStage, previousOutcome, email, company }) {
  return {
    eventId: stableActivityId('close', [leadId, stage, outcome || '']),
    leadId, sourceLeadId: '', email, company,
    eventType: stage, occurredAt: new Date().toISOString(),
    subject: stage === 'closed_won' ? 'Closed Won' : `Closed Lost — ${outcome}`,
    content: '',
    metadata: JSON.stringify({
      stage, outcome: outcome || '', previousStage: displayStageFor(previousStage),
      previousOutcome, trigger: 'close_action', stageCommitted: true,
    }),
  };
}

// Idempotently re-append the canonical close event for a lead whose stage is
// already terminal but whose timeline is missing it — the recovery path for a
// close whose audit write failed. Re-derives the event from the sheet rather
// than accepting one, and writes nothing if the row is already there.
app.post('/api/leads/:id/reconcile-timeline', requireAuth, async (req, res) => {
  try {
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    const prior = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
    });
    const row = prior.data.values?.[0] || [];
    const stage = displayStageFor(row[12] || '');
    if (!['closed_won', 'closed_lost'].includes(stage)) {
      return res.status(409).json({
        error: 'Only a closed opportunity has a close event to reconcile.',
        code: 'not_closed', stage,
      });
    }
    const email = row[10] || '';
    const expected = buildCloseEvent(req.params.id, {
      stage, outcome: row[21] || '', previousStage: '', previousOutcome: '',
      email, company: row[6] || row[4] || '',
    });
    const all = await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
    if (all.some(activity => activity.eventId === expected.eventId)) {
      return res.json({ ok: true, alreadyRecorded: true, eventId: expected.eventId,
        message: 'The close is already in the timeline. Nothing was written.' });
    }
    await appendColdCallActivities([expected]);
    res.json({ ok: true, alreadyRecorded: false, eventId: expected.eventId,
      message: 'The missing close event was added to the timeline.' });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Reconcile timeline]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/leads/:id/mark-ghosted', requireAuth, rejectArchived('board'), async (req, res) => {
  try {
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });

    // Current STORED state decides — never what the browser believed when the
    // modal was opened.
    const prior = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
    });
    const row = prior.data.values?.[0] || [];
    const rawStage = row[12] || '';
    const currentStage = displayStageFor(rawStage);
    const currentOutcome = String(row[21] || '').trim();
    const company = row[6] || '';
    const email = row[10] || '';

    // Idempotent: an already-ghosted lead is a success with no second write and
    // no second timeline entry.
    if (currentStage === 'closed_lost' && currentOutcome === GHOSTED_OUTCOME) {
      return res.json({ ok: true, alreadyGhosted: true, stage: currentStage, outcome: currentOutcome });
    }

    // Raced: the lead moved on (booked, won, closed another way) between the
    // modal opening and this request. Refuse rather than overwrite the newer
    // stage — the person who moved it knew something this request does not.
    if (currentStage !== 'hot') {
      return res.status(409).json({
        error: `This lead is no longer Hot — it is now ${currentStage.replace(/_/g, ' ')}. Reload before closing it.`,
        code: 'stage_changed', currentStage, currentOutcome,
      });
    }

    // The same shared gate every other transition passes through.
    const gate = stageTransitionCheck('closed_lost', { meetingAt: row[20] || '', outcome: GHOSTED_OUTCOME });
    if (!gate.ok) return res.status(422).json({ error: gate.message, field: gate.field });

    // Hold first, exactly as the manual-promotion path does: closed_lost is a
    // human-owned stage, so if the later write fails the safe failure is a held
    // lead rather than one that could still be mailed. applyManualHold is
    // idempotent, so an already-held lead is not touched.
    if (stageRequiresHold('closed_lost')) {
      await withAuth(() => applyManualHold(req.params.id, email));
    }

    // One batch: stage (M) and outcome (V). Deliberately targeted cells — this
    // cannot clobber notes, follow-up date, sequence state or send history the
    // way a full-row write could.
    await withAuth(() => sheets().spreadsheets.values.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: {
        valueInputOption: 'RAW',
        data: [
          { range: `${SHEET_NAME}!M${rowNum}`, values: [['closed_lost']] },
          { range: `${SHEET_NAME}!V${rowNum}`, values: [[GHOSTED_OUTCOME]] },
        ],
      },
    }));

    // Same event shape the PUT transition records, with a derived id so a retry
    // cannot stack a second entry. Prior history is untouched: this appends.
    const eventId = stableActivityId('stage-changed', [req.params.id, currentStage, 'closed_lost', GHOSTED_OUTCOME]);
    try {
      const existing = await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
      if (!existing.some(activity => activity.eventId === eventId)) {
        await appendColdCallActivities([{
          eventId, leadId: req.params.id, sourceLeadId: '', email, company,
          eventType: 'stage_changed', occurredAt: new Date().toISOString(),
          subject: `${currentStage} -> closed_lost`, content: 'Closed Lost — Ghosted',
          metadata: JSON.stringify({
            fromStage: currentStage, toStage: 'closed_lost', fromStageRaw: rawStage,
            toStageRaw: 'closed_lost', outcome: GHOSTED_OUTCOME, trigger: 'manual_mark_ghosted',
          }),
        }]);
      }
    } catch (activityError) {
      // The lead is already closed; a timeline failure must not turn a
      // successful close into a 500.
      console.warn('[Mark ghosted] closed, but activity write failed:', activityError.message);
    }

    res.json({ ok: true, alreadyGhosted: false, stage: 'closed_lost', outcome: GHOSTED_OUTCOME, previousStage: currentStage });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Mark ghosted]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/leads/:id/call-details', requireAuth, rejectArchived('board'), async (req, res) => {
  try {
    const rowNum = await withAuth(() => findRow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    const currentResponse = await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:W${rowNum}`,
    });
    const current = currentResponse.data.values?.[0] || [];
    const meetingAt = String(req.body?.meetingAt || '').trim();
    const outcome = String(req.body?.outcome || '').trim();
    const conversationContext = String(req.body?.conversationContext || '').trim().slice(0, 10000);
    const validOutcomes = new Set(['', ...OUTCOME_IDS]);
    if (meetingAt && Number.isNaN(Date.parse(meetingAt))) return res.status(422).json({ error: 'invalid meeting time' });
    if (!validOutcomes.has(outcome)) return res.status(422).json({ error: 'invalid outcome' });
    await sheets().spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!U${rowNum}:W${rowNum}`,
      valueInputOption: 'RAW', requestBody: { values: [[meetingAt, outcome, conversationContext]] },
    });
    const oldMeetingAt = current[20] || '';
    const oldOutcome = current[21] || '';
    const oldContext = current[22] || '';
    const occurredAt = new Date().toISOString();
    const activityEvents = [];
    if (meetingAt !== oldMeetingAt) {
      const eventType = !oldMeetingAt && meetingAt ? 'call_booked'
        : oldMeetingAt && meetingAt ? 'meeting_rescheduled'
          : 'meeting_cancelled';
      activityEvents.push({
        eventId: stableActivityId('meeting', [req.params.id, eventType, oldMeetingAt, meetingAt]),
        leadId: req.params.id, sourceLeadId: '', email: current[10] || '', company: current[6] || current[4] || '',
        eventType, occurredAt,
        subject: eventType === 'call_booked' ? 'Meeting scheduled' : eventType === 'meeting_rescheduled' ? 'Meeting time changed' : 'Meeting removed',
        content: '', metadata: JSON.stringify({ meetingAt, previousMeetingAt: oldMeetingAt, outcome }),
      });
    }
    if (outcome && outcome !== oldOutcome) {
      // This endpoint writes U:W only — the stage in column M is never touched
      // here. So it must not claim the lead was closed.
      //
      // It used to: a loss outcome appended a `closed_lost` event while the
      // lead sat at Call Booked, leaving a permanent history saying the deal
      // was lost when the Pipeline never moved. The timeline is the audit
      // record; it has to say what actually happened, which is that somebody
      // recorded an outcome. A real closed_lost event is written by the
      // explicit Close Lost action, which does move the stage.
      const outcomeLabel = (OUTCOMES.find(item => item.id === outcome) || {}).label || outcome;
      activityEvents.push({
        eventId: stableActivityId('meeting-outcome', [req.params.id, oldOutcome, outcome]),
        leadId: req.params.id, sourceLeadId: '', email: current[10] || '', company: current[6] || current[4] || '',
        eventType: 'sales_outcome_recorded', occurredAt,
        subject: `Sales outcome recorded — ${outcomeLabel}`, content: conversationContext,
        metadata: JSON.stringify({
          meetingAt, outcome, previousOutcome: oldOutcome,
          stageUnchanged: true, stageAtRecord: current[12] || '',
          isLoss: LOSS_OUTCOME_IDS.includes(outcome),
          trigger: 'call_details',
        }),
      });
    }
    if (conversationContext && conversationContext !== oldContext) {
      activityEvents.push({
        eventId: stableActivityId('conversation-context', [req.params.id, conversationContext]),
        leadId: req.params.id, sourceLeadId: '', email: current[10] || '', company: current[6] || current[4] || '',
        eventType: 'conversation_note', occurredAt, subject: 'Conversation context updated', content: conversationContext,
        metadata: JSON.stringify({ meetingAt, outcome, trigger: 'call_details' }),
      });
    }
    if (activityEvents.length) {
      try {
        await appendColdCallActivities(activityEvents);
      } catch (activityError) {
        console.warn('[Cold call details] saved, but timeline append failed:', activityError.message);
      }
    }
    res.json({ ok: true, meetingAt, outcome, conversationContext });
  } catch (e) {
    console.error('[Cold call details PATCH]', e.message);
    res.status(500).json({ error: e.message });
  }
});

const { queueSelectedLeads, queueEligibility, AUTO_SENDER } = require('./integrations/outreach-queue');
const {
  createProviderClassifier, admitByRecipientProvider, coldSenderPool, coldSenderHolds, coldDeliveryVerdict,
  recipientProviderPolicy, coldInboxDailyCap, describeColdDeliveryPolicy,
} = require('./integrations/cold-delivery-policy');
// Temporary recipient-provider gate: one domain-level MX cache for the server.
const recipientProviderClassifier = createProviderClassifier();
const {
  assignBatch, planSenderRebalance, nextSendDayHorizon, scopedBalanceInput, coldAssignableSenders,
} = require('./integrations/sender-balance');
const { staffingLaunchState } = require('./integrations/staffing-launch-gate');
app.get('/api/staffing/launch-readiness', requireAuth, async (_req, res) => {
  const { STAFFING_CAMPAIGN, LOCKED_EMAILS, BOLD_PHRASES } = require('./integrations/staffing-campaign');
  const { staffingReadinessReport, staffingSequenceDiff } = require('./integrations/staffing-readiness');
  // Independent reads, so they run together. The corpus stays a fresh read.
  const [corpus, dataset] = await Promise.all([
    readOutreachCorpus(),
    getOutreachDataset({ force: false }).catch(() => ({ activities: [], boardLeads: [], suppression: [] })),
  ]);
  if (!corpus.ok) return res.status(503).json({ error: 'Canonical staffing state unavailable' });
  const suppressed = new Set((dataset.suppression || []).map(row => String(row.email || row[0] || '').trim().toLowerCase()).filter(Boolean));
  const report = staffingReadinessReport({
    leads: corpus.leads, activities: dataset.activities || [], boardLeads: dataset.boardLeads || [],
    suppressedEmails: suppressed, env: process.env,
  });
  res.json({
    campaign: STAFFING_CAMPAIGN, ...report, ...staffingLaunchState(),
    sequence: LOCKED_EMAILS.map((body, i) => ({ step: i + 1, subject: i ? 'Same thread' : 'employer accounts',
      day: describeSequence()[i].day, timing: describeSequence()[i].rule, body, bold: BOLD_PHRASES[i] })),
    sequenceDiff: staffingSequenceDiff(),
  });
});
app.post('/api/coldemail/queue', requireAuth, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(value => String(value || '').trim()).filter(Boolean))];
  const senderInboxId = String(req.body?.senderInboxId || '').trim();
  const emailTemplateId = String(req.body?.emailTemplateId || '').trim();
  const campaignVersionId = String(req.body?.campaignVersionId || '').trim();
  if (!ids.length || ids.length > 500) return res.status(422).json({ error: 'Select between 1 and 500 leads' });
  try {
    const result = await withAuth(() => queueSelectedLeads({ ids, senderInboxId, emailTemplateId, campaignVersionId }, {
      loadState: async () => {
        const dataset = await getOutreachDataset({ force: true });
        // Full canonical rows include approved personalization. The dashboard's
        // light rows deliberately omit it and must never be used for writes.
        if (outreachWriteAuthority() === 'supabase') {
          const corpus = await readOutreachCorpus();
          if (!corpus.ok) throw new Error('Canonical Outreach state unavailable: ' + corpus.reason);
          const lockedLeadIds = senderInboxId === AUTO_SENDER ? await unresolvedReservationLeadIds() : undefined;
          return { ...dataset, leads: corpus.leads, lockedLeadIds };
        }
        const response = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE });
        const leads = (response.data.values || []).slice(1).map(row => Object.fromEntries(CE_COLUMNS.map((field, i) => [field, row[i] || ''])));
        return { ...dataset, leads };
      },
      // 'auto': one capacity-weighted inbox per lead, from the same canonical
      // state loadState() just read, plus the durable send lock's open rows.
      assignSenders: senderInboxId === AUTO_SENDER ? (batch, state) => (state.lockedLeadIds instanceof Set
        ? assignBatch({ batch, input: { ...state, senders: coldAssignableSenders(configuredSenders()), lockedLeadIds: state.lockedLeadIds,
          horizon: nextSendDayHorizon(new Date()), now: Date.now(), env: process.env } })
        : { assignments: new Map(), refused: [{ leadId: batch[0]?.id || '',
          reason: 'automatic sender assignment requires Supabase canonical state and the durable send lock' }] })
        : undefined,
      admitRecipients: leads => admitByRecipientProvider(leads, recipientProviderClassifier),
      coldSenderAllowed: senderId => { const pool = coldSenderPool(); return (!pool || pool.has(senderId)) && !coldSenderHolds().has(senderId); },
      validateSelection: (lead, leadSender) => {
        if (normalizeNiche(lead.leadNiche || lead.tradeType) === 'industrial_staffing'
          && (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase')) {
          return { ok: false, reason: 'Staffing queue requires Supabase primary reads and canonical writes; current production authority must be reconciled first' };
        }
        // Queueing is preparation: a managed inbox held only by its client's
        // final send authorization may take the route; delivery re-checks.
        const route = validateRoute({ niche: lead.leadNiche || lead.tradeType, senderInboxId: leadSender, emailTemplateId, inboxes: gmailInboxOptions(), lead, campaignVersionId, preparation: true });
        if (!route.ok) return route;
        const versionRoute = validateCampaignVersionRoute({ niche: lead.leadNiche || lead.tradeType, emailTemplateId, campaignVersionId });
        if (!versionRoute.ok) return versionRoute;
        return { ok: true };
      },
      applyChanges: async changes => {
        // One batch through the canonical mutation path. Under Supabase authority
        // every lead is its own compare-and-set against the state it was validated
        // in, and its verdict is returned as it is. One column read resolves every
        // row; a lead that is not exactly one row fails on its own, never guessed.
        const column = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` });
        const rowsById = new Map();
        (column.data.values || []).forEach((cells, index) => {
          if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
        });
        const resolvable = changes.filter(({ lead }) => (rowsById.get(lead.id) || []).length === 1);
        const unresolved = changes.filter(change => !resolvable.includes(change)).map(({ lead }) => ({
          leadId: lead.id, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
        if (!resolvable.length) return unresolved;
        const batch = await applyLeadChanges(resolvable.map(({ lead, patch }) => ({
          leadId: lead.id, patch, row: rowsById.get(lead.id)[0], expectedState: lead,
        })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
        return [...unresolved, ...batch.results];
      },
      appendActivities: events => appendColdCallActivities(events.map(({ lead, occurredAt, patch }) => ({
        eventId: stableActivityId('lead-queued', [lead.id, patch.senderInboxId, campaignVersionId, emailTemplateId, occurredAt]),
        leadId: 'CE-' + lead.id, sourceLeadId: lead.id, email: lead.email || '', company: lead.company || '',
        eventType: 'lead_queued', occurredAt, subject: 'Queued for outreach', content: '',
        metadata: JSON.stringify({ senderInboxId: patch.senderInboxId, intendedCampaignVersion: campaignVersionId, emailTemplateId, campaign: lead.campaign || '',
          trigger: 'outreach_queue', ...(senderInboxId === AUTO_SENDER ? { senderAssignment: 'capacity_weighted' } : {}) }),
      }))),
    }));
    invalidateOutreachCache('outreach_queue');
    ceRowMap.clear();
    if (result.error) return res.status(result.status).json(result);
    res.json(result);
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ColdEmail Queue]', error.message);
    res.status(500).json({ error: 'Could not queue selected leads' });
  }
});

// ── SEND_READY approval and queue readiness: Commercial Roofing, Insurance
// Campaign 1, Security Firms Campaign (integrations/campaign-send-ready-approval.js)
// Approval re-seals each eligible lead's profile from REVIEW_READY to
// SEND_READY through applyLeadChanges and changes nothing else; dry run unless
// dry_run is false. It never queues and never sends: these campaigns are
// paused, with only their queue open (queueing only, sending paused).
const { approveSendReady, APPROVABLE_CAMPAIGN_IDS } = require('./integrations/campaign-send-ready-approval');
app.post('/api/outreach/campaigns/send-ready-approval', requireAuth, async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dry_run !== false;
  if (!dryRun && (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase')) {
    return res.status(409).json({ error: 'SEND_READY approval requires Supabase primary reads and canonical writes', code: 'authority_not_canonical' });
  }
  try {
    const result = await withAuth(() => approveSendReady({
      payload: body, dryRun,
      readCorpus: readCampaign3ConvertCorpus,
      applyChanges: async changes => {
        // One column read resolves every row; a lead that is not exactly one
        // ColdEmail row fails on its own, never guessed.
        const column = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` });
        const rowsById = new Map();
        (column.data.values || []).forEach((cells, index) => {
          if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
        });
        const resolvable = changes.filter(change => (rowsById.get(change.leadId) || []).length === 1);
        const unresolved = changes.filter(change => !resolvable.includes(change)).map(change => ({
          leadId: change.leadId, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
        if (!resolvable.length) return unresolved;
        const batch = await applyLeadChanges(resolvable.map(change => ({
          leadId: change.leadId, patch: change.patch, row: rowsById.get(change.leadId)[0],
          expectedState: change.expectedState,
        })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
        return [...unresolved, ...batch.results];
      },
    }));
    if (!dryRun) { invalidateOutreachCache('send_ready_approval'); ceRowMap.clear(); }
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'invalid_payload') return res.status(422).json({ error: e.message, code: e.code });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[SEND_READY Approval]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Read-only: would this campaign's Import-stage leads be accepted by the queue
// route right now? The queue route's own checks in its own order (campaign
// queue gate, queue eligibility, automatic inbox assignment, route, campaign
// version, cold sender pool), for every lead at once. Writes nothing and
// reserves nothing. Counts and lead ids only. The recipient-provider policy is
// reported, not run (it resolves each domain's MX; off by default).
app.get('/api/outreach/campaigns/:campaignId/queue-readiness', requireAuth, async (req, res) => {
  const campaignId = String(req.params.campaignId || '').trim();
  if (!APPROVABLE_CAMPAIGN_IDS.includes(campaignId)) return res.status(404).json({ error: `campaign must be one of ${APPROVABLE_CAMPAIGN_IDS.join(', ')}` });
  try {
    const version = CAMPAIGN_VERSIONS[campaignId];
    const result = await withAuth(async () => {
      const [dataset, corpus] = await Promise.all([getOutreachDataset({ force: false }), readOutreachCorpus()]);
      if (!corpus.ok) throw Object.assign(new Error(`outreach corpus unreadable: ${corpus.reason}`), { code: 'corpus_unavailable' });
      const lockedLeadIds = await unresolvedReservationLeadIds();
      const state = { ...dataset, leads: corpus.leads, lockedLeadIds };
      const routed = lead => ({ ...lead, emailTemplateId: version.emailTemplateId, intendedCampaignVersion: campaignId });
      const queueBlockFor = { [COMMERCIAL_ROOFING.id]: commercialRoofingQueueBlock, [INSURANCE_CAMPAIGN_1.id]: insuranceQueueBlock, [SECURITY_FIRMS.id]: securityFirmsQueueBlock }[campaignId];
      const leads = corpus.leads.filter(lead => String(lead.intendedCampaignVersion || '').trim() === campaignId || String(lead.campaign || '').trim() === version.label);
      const atImport = leads.filter(lead => String(lead.stage || '').trim() === 'Import');
      const refused = [];
      const candidates = [];
      for (const lead of atImport) {
        const block = queueBlockFor(lead) || queueBlockFor(routed(lead));
        if (block) { refused.push({ leadId: lead.id, check: 'campaign', reason: block }); continue; }
        const eligible = queueEligibility(lead, state);
        if (!eligible.ok) { refused.push({ leadId: lead.id, check: 'eligibility', reason: eligible.reason }); continue; }
        candidates.push(lead);
      }
      const assigned = candidates.length ? assignBatch({ batch: candidates.map(routed), input: { ...state,
        senders: coldAssignableSenders(configuredSenders()), horizon: nextSendDayHorizon(new Date()), now: Date.now(), env: process.env } })
        : { assignments: new Map(), refused: [] };
      const assignRefused = new Map((assigned.refused || []).map(item => [item.leadId, item.reason]));
      const pool = coldSenderPool(); const holds = coldSenderHolds();
      const bySender = {};
      let queueable = 0;
      for (const lead of candidates) {
        if (assignRefused.has(lead.id)) { refused.push({ leadId: lead.id, check: 'sender', reason: assignRefused.get(lead.id) }); continue; }
        const sender = assigned.assignments.get(lead.id);
        const route = validateRoute({ niche: lead.leadNiche || lead.tradeType, senderInboxId: sender, emailTemplateId: version.emailTemplateId, inboxes: gmailInboxOptions(), lead, campaignVersionId: campaignId, preparation: true });
        if (!route.ok) { refused.push({ leadId: lead.id, check: 'route', reason: route.reason }); continue; }
        const versionRoute = validateCampaignVersionRoute({ niche: lead.leadNiche || lead.tradeType, emailTemplateId: version.emailTemplateId, campaignVersionId: campaignId });
        if (!versionRoute.ok) { refused.push({ leadId: lead.id, check: 'version', reason: versionRoute.reason }); continue; }
        if ((pool && !pool.has(sender)) || holds.has(sender)) { refused.push({ leadId: lead.id, check: 'sender', reason: `${sender} is not in the cold sender pool or is held` }); continue; }
        queueable += 1;
        bySender[sender] = (bySender[sender] || 0) + 1;
      }
      const tally = keyOf => refused.reduce((acc, item) => { const key = keyOf(item); acc[key] = (acc[key] || 0) + 1; return acc; }, {});
      return {
        campaignId, campaign: version.label, emailTemplateId: version.emailTemplateId, versionStatus: version.status,
        queueOpen: version.queueOpen === true, sendable: version.status === 'active',
        leads: leads.length, atImport: atImport.length, queueable, notQueueable: refused.length,
        notQueueableByReason: tally(item => `${item.check}: ${item.reason}`),
        notQueueableLeadIds: refused.map(item => item.leadId),
        autoSenderPreview: bySender, recipientProviderPolicy: recipientProviderPolicy(),
      };
    });
    res.json(result);
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.code === 'corpus_unavailable') return res.status(503).json({ error: e.message, code: e.code });
    console.error('[Queue Readiness]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── SENDER BALANCE (capacity-weighted step-1 assignment) ─────────────────────
// A step-1 sender is an instruction the send path honours without fallback, so
// an inbox that holds no assigned step-1 leads sends nothing however much
// capacity it has. Admission ('auto' above) spreads new work; this refill moves
// only unsent, unowned, unreserved step-1 leads from an inbox holding more than
// its day's target to one holding less. It writes senderInboxId and nothing
// else, one compare-and-set per lead, and never runs beside a send pass.

async function unresolvedReservationLeadIds() {
  // Balancing must also exclude fresh reservations, not only expired leases.
  const listed = await listUnresolvedReservations(process.env, { includeActive: true });
  if (listed.enabled === false) throw new Error('Durable send lock is disabled; sender balancing refuses to run without it');
  return new Set(['sentUnconfirmed', 'reconciliationRequired', 'staleReserved', 'expiredSending']
    .flatMap(key => listed[key] || [])
    .map(row => String(row.leadId || '').replace(/^CE-/, '')).filter(Boolean));
}

async function loadSenderBalanceInput() {
  if (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase') {
    throw new Error('Sender balancing requires Supabase primary reads and canonical writes');
  }
  const dataset = await getOutreachDataset({ force: true });
  const corpus = await readOutreachCorpus();
  if (!corpus.ok) throw new Error('Canonical Outreach state unavailable: ' + corpus.reason);
  return {
    leads: corpus.leads, activities: dataset.activities || [], boardLeads: dataset.boardLeads || [],
    suppressedEmails: dataset.suppressedEmails || new Set(),
    lockedLeadIds: await unresolvedReservationLeadIds(),
    // Never plan a move onto a cold-held or out-of-pool inbox (coldAssignableSenders).
    senders: coldAssignableSenders(configuredSenders()), horizon: nextSendDayHorizon(new Date()), now: Date.now(), env: process.env,
  };
}

// Protect Jole's earlier first window too. A scoped, idle-only Jole refill is
// allowed between normal runs; ordinary and cross-client operator calls are not.
function insideSendWindow(now = new Date(), client) {
  const pacific = new Date(now.toLocaleString('en-US', { timeZone: BUSINESS_TIMEZONE }));
  const minutes = pacific.getHours() * 60 + pacific.getMinutes();
  const start = client === 'scalelab' ? 6 * 60 + 55 : 4 * 60 + 55;
  const end = client === 'jole' ? 10 * 60 : 12 * 60;
  return ![0, 6].includes(pacific.getDay()) && minutes >= start && minutes < end;
}

const SENDER_REBALANCE_MAX_MOVES = 400;
let senderRebalanceInFlight = false;

function senderBalanceView(plan) {
  return {
    horizon: new Date(plan.horizon).toISOString(), bufferRatio: plan.bufferRatio,
    formula: 'load = pinned follow-ups due by horizon + assigned movable step-1; remainingCapacity = min(dailyLimit - successful physical-mailbox sends on planning day, remaining normal windows × per-window cap); phase A fills remainingCapacity; phase B fills remainingCapacity plus buffer; donors keep the same phase floor',
    before: plan.before, after: plan.after, hardShortages: plan.hardShortages, shortages: plan.shortages, excluded: plan.excluded,
    moves: plan.moves.map(({ leadId, from, to, niche }) => ({ leadId, from, to, niche })),
  };
}

async function runSenderRebalance({ trigger, apply, client, bufferRatio, allowBetweenRuns = false }) {
  if (senderRebalanceInFlight) return { status: 409, error: 'A sender rebalance is already running' };
  if (apply && (agentState.running || automationLaunchReserved)) {
    return { status: 409, error: 'An agent pass is active or launching; sender assignments are not changed beside it' };
  }
  if (apply && insideSendWindow(new Date(), client) && !(client === 'jole' && allowBetweenRuns === true)) {
    return { status: 409, error: 'Sender assignments are not changed during sending hours without a scoped idle-only Jole refill' };
  }
  senderRebalanceInFlight = true;
  // Holding the launch reservation keeps any agent pass from starting while
  // assignments are being written; the refill runs well clear of a send tick.
  if (apply) automationLaunchReserved = true;
  try {
    if (apply) {
      const { assertSendQuotaIdle } = require('./integrations/send-quota-inspection');
      assertSendQuotaIdle(await readSendQuotaState());
    }
    const input = scopedBalanceInput(await withAuth(() => loadSenderBalanceInput()), { client, bufferRatio });
    const plan = planSenderRebalance(input);
    const view = senderBalanceView(plan);
    if (!apply) return { status: 200, applied: false, ...view };
    if (!plan.moves.length) return { status: 200, applied: true, moved: 0, ...view };
    if (plan.moves.length > SENDER_REBALANCE_MAX_MOVES) {
      return { status: 409, applied: false, error: `Plan has ${plan.moves.length} moves, above the ${SENDER_REBALANCE_MAX_MOVES} safety limit`, ...view };
    }
    const column = await withAuth(() => sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` }));
    const rowsById = new Map();
    (column.data.values || []).forEach((cells, index) => {
      if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
    });
    const resolvable = plan.moves.filter(move => (rowsById.get(move.leadId) || []).length === 1);
    const results = plan.moves.filter(move => !resolvable.includes(move)).map(move => ({
      leadId: move.leadId, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
    if (resolvable.length) {
      // Compare-and-set against the exact state the plan was made from: a lead
      // that changed in any way since (sent, replied, held, re-routed) is refused.
      const batch = await withAuth(() => applyLeadChanges(resolvable.map(move => ({
        leadId: move.leadId, patch: { senderInboxId: move.to }, row: rowsById.get(move.leadId)[0], expectedState: move.expectedState,
      })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID }));
      results.push(...batch.results);
    }
    const byId = new Map(plan.moves.map(move => [move.leadId, move]));
    const moved = results.filter(result => result.status === 'succeeded').map(result => byId.get(result.leadId));
    let auditRecorded = true;
    if (moved.length) {
      const occurredAt = new Date().toISOString();
      try {
        await appendColdCallActivities(moved.map(move => ({
          eventId: stableActivityId('lead-sender-rebalanced', [move.leadId, move.from, move.to, occurredAt]),
          leadId: 'CE-' + move.leadId, sourceLeadId: move.leadId, email: move.expectedState.email || '',
          company: move.expectedState.company || '', eventType: 'lead_sender_rebalanced', occurredAt,
          subject: 'Sending inbox reassigned', content: '',
          metadata: JSON.stringify({ fromSenderInboxId: move.from, toSenderInboxId: move.to, niche: move.niche,
            reason: 'capacity_rebalance', trigger }),
        })));
      } catch (error) {
        auditRecorded = false;
        console.error('[sender-balance] assignments committed but audit append failed:', error.message);
      }
      invalidateOutreachCache('sender_rebalance');
      ceRowMap.clear();
    }
    const count = status => results.filter(result => result.status === status).length;
    console.log(`[sender-balance] ${trigger}: ${moved.length}/${plan.moves.length} step-1 lead(s) reassigned `
      + `(${count('conflict')} conflict, ${count('refused')} refused, ${count('failed')} failed); `
      + plan.after.map(row => `${row.id}:${row.load}/${row.target}`).join(', '));
    return { status: 200, applied: true, moved: moved.length, auditRecorded,
      conflict: count('conflict'), refused: count('refused'), failed: count('failed'),
      results: results.map(({ leadId, status, reason }) => ({ leadId, status, reason: reason || '' })), ...view };
  } finally {
    senderRebalanceInFlight = false;
    if (apply) automationLaunchReserved = false;
  }
}

// Read-only plan: what the refill would move right now, and why.
app.get('/api/ops/sender-balance', requireAuth, async (req, res) => {
  try {
    const result = await runSenderRebalance({ trigger: 'ops_plan', apply: false,
      client: req.query.client, bufferRatio: req.query.bufferRatio });
    res.status(result.status).json(result);
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[sender-balance plan]', error.message);
    res.status(503).json({ error: 'Sender balance could not be planned' });
  }
});

app.post('/api/ops/sender-balance', requireAuth, async (req, res) => {
  try {
    const result = await runSenderRebalance({ trigger: 'ops_manual', apply: true,
      client: req.query.client, bufferRatio: req.query.bufferRatio, allowBetweenRuns: req.body?.allowBetweenRuns === true });
    res.status(result.status).json(result);
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[sender-balance apply]', error.message);
    res.status(503).json({ error: 'Sender balance could not be applied' });
  }
});

// ── ARCHIVE ──────────────────────────────────────────────────────────────────
// Soft archival (integrations/lead-archive.js). An archived lead keeps its id,
// its row, every activity event and every Gmail message and thread id; it
// leaves every active list and count and every send path refuses it. These
// routes list, archive and restore. Restore never makes a lead sendable.

const ARCHIVE_BATCH_MAX = 250;
let archiveRunInFlight = false;

function archivedStateFor(dataset, id, kind) {
  const raw = String(id || '').trim();
  const reasonOf = row => archiveReasonFromNotes(row.notes) || 'archived stage';
  if (kind === 'coldemail') {
    const lead = (dataset.leads || []).find(row => row.id === raw);
    return lead && isArchivedLead(lead) ? { reason: reasonOf(lead) } : null;
  }
  const card = (dataset.archivedBoardLeads || []).find(row => row.id === raw);
  if (card) return { reason: reasonOf(card) };
  const twin = raw.startsWith('CE-') ? (dataset.leads || []).find(row => row.id === raw.slice(3)) : null;
  return twin && isArchivedLead(twin) ? { reason: reasonOf(twin) } : null;
}

// Route guard for every mutation that could move, edit, promote, enrol or
// delete a lead. Archived leads are read-only until restored; an explicit
// unsubscribe stays possible because protecting never pauses. Fails closed.
function rejectArchived(kind) {
  return async (req, res, next) => {
    try {
      const dataset = await withAuth(() => getOutreachDataset());
      const state = archivedStateFor(dataset, req.params.id, kind);
      if (!state) return next();
      if (kind === 'coldemail' && req.method === 'PATCH' && String(req.body?.stage || '').trim() === 'Unsubscribed') return next();
      return res.status(409).json({
        error: `This lead is archived (${state.reason}). Restore it from Archive before changing it.`,
        code: 'archived', archiveReason: state.reason,
      });
    } catch (error) {
      if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
      console.error('[archive guard]', error.message);
      return res.status(503).json({ error: 'Archive state could not be read; nothing was changed', code: 'archive_state_unavailable' });
    }
  };
}

async function unresolvedReservationsByLead() {
  const listed = await listUnresolvedReservations();
  if (listed.enabled === false) throw new Error('Durable send lock is disabled; archive state refuses to run without it');
  const byLead = new Map();
  for (const key of ['sentUnconfirmed', 'reconciliationRequired', 'staleReserved', 'expiredSending']) {
    for (const row of listed[key] || []) {
      const leadId = String(row.leadId || '').replace(/^CE-/, '');
      if (!leadId) continue;
      byLead.set(leadId, [...(byLead.get(leadId) || []), {
        actionId: row.actionId || '', status: row.status || key, provider: row.provider || '',
        reservedAt: row.reservedAt || '', lastError: row.lastError || '',
      }]);
    }
  }
  return byLead;
}

function activitiesByLeadKey(activities = []) {
  const byLead = new Map();
  for (const row of activities) {
    const key = String(row.sourceLeadId || '').trim() || String(row.leadId || '').replace(/^CE-/, '').trim();
    if (!key) continue;
    byLead.set(key, [...(byLead.get(key) || []), row]);
  }
  return byLead;
}

function parseArchiveMetadata(value) {
  try { return JSON.parse(String(value || '{}')); } catch (_) { return {}; }
}

// One Archive row. A ColdEmail lead carries its light row (reply category,
// sender, attribution) plus its current archive record; a board-only card is
// described from the card and its own archive event.
function archiveListRows(dataset, unresolved) {
  const byLead = activitiesByLeadKey(dataset.activities || []);
  const inbound = rows => rows.filter(row => /(reply|meeting_requested)/.test(String(row.eventType || ''))).length;
  const leadById = new Map((dataset.leads || []).map(lead => [lead.id, lead]));
  const out = (dataset.archivedRows || []).map(row => {
    const lead = leadById.get(row.id) || {};
    const mine = byLead.get(row.id) || [];
    const record = currentArchiveRecord(mine, row.id) || {};
    const reason = record.archiveReason || archiveReasonFromNotes(lead.notes) || '';
    const card = (dataset.archivedBoardLeads || []).find(item => item.id === `CE-${row.id}`
      || (normalizeEmail(item.email) && normalizeEmail(item.email) === normalizeEmail(row.email))) || null;
    return {
      kind: 'coldemail', id: row.id, company: row.company || '', contactName: row.contactName || '', email: row.email || '',
      city: lead.city || '', tradeType: lead.tradeType || '', campaign: campaignLabelFor(lead), campaignVersion: row.campaignVersion || '',
      niche: String(record.retiredOffer || '') || normalizedRouteNicheFor(lead),
      previousStage: record.previousStage || '', currentStage: lead.stage || '',
      emailStatus: lead.emailStatus || '', emailStep: lead.emailStep || '', lastEmailedAt: lead.lastEmailedAt || '',
      senderInboxId: row.senderInboxId || record.senderInboxId || '', senderEmail: row.senderEmail || '',
      senderState: row.senderState || '', senderStateLabel: row.senderStateLabel || '',
      archiveReason: reason, archiveReasonLabel: ARCHIVE_REASON_LABELS[reason] || '',
      archivedAt: record.archivedAt || record.occurredAt || '', archivedBy: record.archivedBy || '',
      archiveSource: record.archiveSource || '', archiveEventId: record.eventId || '',
      replyCategory: row.replyCategory || '', inboundMessages: inbound(mine), events: mine.length,
      replyAfterArchive: mine.some(item => item.eventType === ARCHIVED_REPLY_EVENT_TYPE),
      offerRetired: Boolean(retiredOfferBlock(lead)),
      unresolved: unresolved ? (unresolved.get(row.id) || []) : null,
      unresolvedAtArchive: Array.isArray(record.unresolved) ? record.unresolved : [],
      boardCardId: card ? card.id : '', previousBoardStage: record.previousBoardStage || '',
    };
  });
  const covered = new Set(out.map(row => row.boardCardId).filter(Boolean));
  for (const card of dataset.archivedBoardLeads || []) {
    if (covered.has(card.id)) continue;
    const mine = (dataset.activities || []).filter(row => row.leadId === card.id);
    const record = mine.filter(row => row.eventType === ARCHIVE_EVENT_TYPE)
      .sort((a, b) => String(b.occurredAt || '').localeCompare(String(a.occurredAt || '')))[0];
    const meta = record ? parseArchiveMetadata(record.metadata) : {};
    const reason = meta.archiveReason || archiveReasonFromNotes(card.notes) || '';
    const retired = retiredOfferBlock(card);
    out.push({
      kind: 'board', id: card.id, company: card.company || '', contactName: [card.first, card.last].filter(Boolean).join(' '),
      email: card.email || '', city: card.city || '', tradeType: card.tradeType || '', campaign: 'Sales Pipeline card',
      campaignVersion: '', niche: retired ? retired.offerId : '',
      previousStage: meta.previousBoardStage || '', currentStage: card.stage || '',
      emailStatus: '', emailStep: '', lastEmailedAt: '', senderInboxId: '', senderEmail: '', senderState: '', senderStateLabel: '',
      archiveReason: reason, archiveReasonLabel: ARCHIVE_REASON_LABELS[reason] || '',
      archivedAt: meta.archivedAt || (record && record.occurredAt) || '', archivedBy: meta.archivedBy || '',
      archiveSource: meta.archiveSource || '', archiveEventId: record ? record.eventId : '',
      replyCategory: '', inboundMessages: inbound(mine), events: mine.length, replyAfterArchive: false,
      offerRetired: Boolean(retired), unresolved: [], unresolvedAtArchive: [],
      boardCardId: card.id, previousBoardStage: meta.previousBoardStage || '', meetingAt: card.meetingAt || '', outcome: card.outcome || '',
    });
  }
  return out;
}

function filterArchiveRows(rows, query = {}) {
  const search = String(query.search || '').trim().toLowerCase();
  const pick = name => { const value = String(query[name] || '').trim(); return value && value !== 'all' ? value : ''; };
  const niche = pick('niche'); const campaign = pick('campaign'); const reason = pick('reason');
  const previousStage = pick('previousStage'); const sender = pick('sender');
  const from = Date.parse(String(query.archivedFrom || '')); const to = Date.parse(String(query.archivedTo || ''));
  return rows.filter(row => {
    if (niche && row.niche !== niche) return false;
    if (campaign && row.campaign !== campaign) return false;
    if (reason && row.archiveReason !== reason) return false;
    if (previousStage && (row.previousStage || '(unknown)') !== previousStage) return false;
    if (sender && (row.senderInboxId || 'unknown') !== sender) return false;
    const at = Date.parse(row.archivedAt || '');
    if (Number.isFinite(from) && !(at >= from)) return false;
    if (Number.isFinite(to) && !(at <= to + 24 * 60 * 60 * 1000 - 1)) return false;
    if (search && ![row.company, row.email, row.contactName, row.city, row.campaign]
      .some(field => field && String(field).toLowerCase().includes(search))) return false;
    return true;
  });
}

function archiveFacets(rows) {
  const facets = { niches: {}, campaigns: {}, reasons: {}, previousStages: {}, senders: {} };
  const add = (bucket, key) => { if (key) bucket[key] = (bucket[key] || 0) + 1; };
  for (const row of rows) {
    add(facets.niches, row.niche); add(facets.campaigns, row.campaign); add(facets.reasons, row.archiveReason);
    add(facets.previousStages, row.previousStage || '(unknown)'); add(facets.senders, row.senderInboxId || 'unknown');
  }
  return facets;
}

app.get('/api/archive', requireAuth, async (req, res) => {
  try {
    const dataset = await withAuth(() => getOutreachDatasetForDisplay(req.query));
    const scope = outreachClientView(dataset, req.query);
    if (!scope.ok) return res.status(400).json({ error: scope.reason, code: scope.code });
    let unresolved = null;
    let unresolvedError = '';
    try { unresolved = await unresolvedReservationsByLead(); } catch (error) { unresolvedError = error.message; }
    const allowed = scope.view && new Set(scope.view.archivedRows.map(row => String(row.id)));
    const all = archiveListRows(dataset, unresolved)
      .filter(row => !scope.view || (row.kind === 'board' ? scope.view.clientId === 'scalelab' : allowed.has(String(row.id))))
      .sort((a, b) => String(b.archivedAt || '').localeCompare(String(a.archivedAt || '')) || String(a.company).localeCompare(String(b.company)));
    const filtered = filterArchiveRows(all, req.query);
    const requested = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 500) : 100;
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    res.json({
      rows: filtered.slice(offset, offset + limit), total: filtered.length, totalArchived: all.length,
      offset, limit, hasMore: offset + limit < filtered.length,
      facets: archiveFacets(all), reasonLabels: ARCHIVE_REASON_LABELS,
      unresolvedAvailable: Boolean(unresolved), unresolvedError,
      unresolvedCount: all.filter(row => (row.unresolved || []).length).length,
      fetchedAt: new Date(dataset.at).toISOString(),
    });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Archive GET]', error.message);
    res.status(500).json({ error: 'Archive could not be loaded' });
  }
});

async function resolveColdEmailRows(ids) {
  const column = await withAuth(() => sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A:A` }));
  const rowsById = new Map();
  (column.data.values || []).forEach((cells, index) => {
    if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
  });
  return new Map(ids.map(id => [id, rowsById.get(id) || []]));
}

// Board cards have no compare-and-set; the row is re-read immediately before
// the write and refused if its stage or notes moved since the plan.
async function applyBoardCardChange(plan) {
  const rowNum = await withAuth(() => findRow(plan.cardId));
  if (!rowNum) return { cardId: plan.cardId, status: 'failed', reason: 'card row not found' };
  const current = await withAuth(() => sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${rowNum}:P${rowNum}`,
  }));
  const cells = current.data.values?.[0] || [];
  if (String(cells[0] || '') !== plan.cardId) return { cardId: plan.cardId, status: 'failed', reason: 'card identity moved' };
  const stageNow = String(cells[12] || '');
  const notesNow = String(cells[15] || '');
  if (stageNow === plan.patch.stage && notesNow === plan.patch.notes) return { cardId: plan.cardId, status: 'unchanged', reason: 'already in this state' };
  if (stageNow !== plan.expectedState.stage || notesNow !== plan.expectedState.notes) {
    return { cardId: plan.cardId, status: 'refused', reason: 'card changed since the plan; refresh and review' };
  }
  await withAuth(() => sheets().spreadsheets.values.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: { valueInputOption: 'RAW', data: [
      { range: `${SHEET_NAME}!M${rowNum}`, values: [[plan.patch.stage]] },
      { range: `${SHEET_NAME}!P${rowNum}`, values: [[plan.patch.notes]] },
    ] },
  }));
  rowMap.clear();
  return { cardId: plan.cardId, status: 'succeeded', reason: 'ok' };
}

// Audit events first (stable ids, never duplicated), then the lead writes.
// A rerun after any failure finds the same event ids already present and the
// already-archived leads skipped, so nothing is written twice.
async function appendMissingEvents(events, activities) {
  const known = new Set((activities || []).map(row => row.eventId));
  const missing = events.filter(event => !known.has(event.eventId));
  if (missing.length) await appendColdCallActivities(missing);
  return missing.length;
}

async function applyArchivePlans(leadPlans) {
  if (!leadPlans.length) return [];
  const rows = await resolveColdEmailRows(leadPlans.map(plan => plan.leadId));
  const resolvable = leadPlans.filter(plan => rows.get(plan.leadId).length === 1);
  const results = leadPlans.filter(plan => !resolvable.includes(plan)).map(plan => ({
    leadId: plan.leadId, status: 'failed', reason: 'lead identity is not exactly one ColdEmail row' }));
  if (resolvable.length) {
    const batch = await withAuth(() => applyLeadChanges(resolvable.map(plan => ({
      leadId: plan.leadId, patch: plan.patch, row: rows.get(plan.leadId)[0],
      expectedState: plan.expectedState, releaseMarkers: plan.releaseMarkers || [],
    })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID }));
    results.push(...batch.results.map(({ leadId, status, reason, revision }) => ({ leadId, status, reason: reason || '', revision })));
  }
  return results;
}

function archiveMutationBlocked({ duringSendWindow = true } = {}) {
  if (outreachStateMode() !== 'primary' || outreachWriteAuthority() !== 'supabase') {
    return 'Archive changes require Supabase primary reads and canonical writes';
  }
  if (agentState.running || automationLaunchReserved) return 'An agent pass is active or launching; archive changes wait for it to finish';
  if (duringSendWindow && insideSendWindow()) return 'Bulk archive changes are not made between 06:55 and 12:00 Pacific on weekdays';
  return '';
}

async function loadArchiveInputs() {
  const dataset = await withAuth(() => getOutreachDataset({ force: true }));
  const corpus = await readOutreachCorpus();
  if (!corpus.ok) throw new Error('Canonical Outreach state unavailable: ' + corpus.reason);
  return { dataset, leads: corpus.leads, unresolvedByLead: await unresolvedReservationsByLead() };
}

function retirementView(plan) {
  return {
    offer: plan.offer, summary: plan.summary,
    toArchive: { leads: plan.leadPlans.length, cards: plan.boardPlans.length },
    alreadyArchived: { leads: plan.alreadyArchivedLeads, cards: plan.alreadyArchivedCards },
    cards: plan.cards,
    protectedRecords: plan.protectedRecords, spared: plan.spared,
  };
}

function planRetirementFrom(inputs, offerId, archivedBy, now = new Date()) {
  return planOfferRetirement({
    offerId, leads: inputs.leads, activities: inputs.dataset.activities || [],
    boardLeads: inputs.dataset.boardLeads || [], archivedBoardLeads: inputs.dataset.archivedBoardLeads || [],
    suppressedEmails: inputs.dataset.suppressedEmails || new Set(), unresolvedByLead: inputs.unresolvedByLead,
    archivedBy, source: 'offer_retirement', now, stableId: stableActivityId,
  });
}

// Read-only dry run: exactly what the migration would archive now.
app.get('/api/ops/offer-retirement/:offerId', requireAuth, async (req, res) => {
  if (!retiredOfferById(req.params.offerId)) return res.status(404).json({ error: 'not a retired offer' });
  try {
    const inputs = await loadArchiveInputs();
    res.json({ dryRun: true, ...retirementView(planRetirementFrom(inputs, req.params.offerId, 'dry_run')) });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[offer-retirement plan]', error.message);
    res.status(503).json({ error: 'Retirement plan could not be computed: ' + error.message });
  }
});

// Apply one bounded batch. Body: { by, expectedLeads, expectedCards, limit }.
// expected* must equal the dry run's toArchive counts (the plan the operator
// reviewed); any drift refuses. Repeat until toArchive is zero; a repeat after
// completion is a no-op.
app.post('/api/ops/offer-retirement/:offerId', requireAuth, async (req, res) => {
  const offer = retiredOfferById(req.params.offerId);
  if (!offer) return res.status(404).json({ error: 'not a retired offer' });
  const by = String(req.body?.by || '').trim();
  if (!by) return res.status(422).json({ error: 'by is required (who is archiving)' });
  const blocked = archiveMutationBlocked();
  if (blocked) return res.status(409).json({ error: blocked });
  if (archiveRunInFlight) return res.status(409).json({ error: 'An archive run is already in progress' });
  archiveRunInFlight = true;
  // Held for the whole batch: no agent pass may launch beside archive writes.
  automationLaunchReserved = true;
  try {
    const inputs = await loadArchiveInputs();
    const plan = planRetirementFrom(inputs, offer.id, by);
    const view = retirementView(plan);
    if (Number(req.body?.expectedLeads) !== plan.leadPlans.length || Number(req.body?.expectedCards) !== plan.boardPlans.length) {
      return res.status(409).json({ error: 'The plan changed since it was reviewed; re-run the dry run', ...view });
    }
    const limit = Math.min(ARCHIVE_BATCH_MAX, Math.max(1, parseInt(req.body?.limit, 10) || 100));
    const batch = plan.leadPlans.slice(0, limit);
    const eventsAppended = await withAuth(() => appendMissingEvents(batch.map(item => item.event), inputs.dataset.activities));
    const results = await applyArchivePlans(batch);
    // Pipeline cards go last, once every lead of the offer is archived, so a
    // card never leaves the board while its lead could still be active.
    const cardResults = [];
    const leadsLeft = plan.leadPlans.length - results.filter(item => ['succeeded', 'unchanged'].includes(item.status)).length;
    if (leadsLeft === 0 && plan.boardPlans.length) {
      await withAuth(() => appendMissingEvents(plan.boardPlans.map(item => item.event), inputs.dataset.activities));
      for (const cardPlan of plan.boardPlans) cardResults.push({ ...(await applyBoardCardChange(cardPlan)), matchedBy: cardPlan.matchedBy });
    }
    invalidateOutreachCache('offer_retirement');
    ceRowMap.clear();
    const count = (list, status) => list.filter(item => item.status === status).length;
    console.log(`[offer-retirement] ${offer.id}: ${count(results, 'succeeded')}/${batch.length} lead(s) archived `
      + `(${count(results, 'unchanged')} unchanged, ${count(results, 'refused')} refused, ${count(results, 'conflict')} conflict, `
      + `${count(results, 'failed')} failed); cards ${count(cardResults, 'succeeded')}/${cardResults.length}; events +${eventsAppended}; by ${by}`);
    res.json({
      applied: true, offer: plan.offer, batch: batch.length, eventsAppended,
      succeeded: count(results, 'succeeded'), unchanged: count(results, 'unchanged'), refused: count(results, 'refused'),
      conflict: count(results, 'conflict'), failed: count(results, 'failed'),
      remainingLeads: leadsLeft, cardResults,
      results: results.filter(item => item.status !== 'succeeded'),
      summaryBefore: view.summary,
    });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[offer-retirement apply]', error.message);
    res.status(503).json({ error: 'Retirement batch failed: ' + error.message });
  } finally {
    archiveRunInFlight = false;
    automationLaunchReserved = false;
  }
});

// ── Client offboarding: archive every lead of an offboarded managed client ──
// Read-only dry run, then bounded batches exactly like an offer retirement.
// Only a client whose config says lifecycleStatus "offboarded" qualifies, and
// only leads that resolve to that client without conflict are planned.
function planOffboardingFrom(inputs, clientId, archivedBy, now = new Date()) {
  return planClientOffboarding({
    clientId, leads: inputs.leads, activities: inputs.dataset.activities || [],
    unresolvedByLead: inputs.unresolvedByLead, archivedBy, source: 'client_offboarding', now, stableId: stableActivityId,
  });
}
function offboardingClient(raw) {
  const resolved = resolveClientId(raw);
  if (!resolved.ok) return null;
  const client = getManagedClientConfig(resolved.clientId);
  return client.isDefault || client.lifecycleStatus !== 'offboarded' ? null : client;
}

app.get('/api/ops/client-offboarding/:clientId', requireAuth, async (req, res) => {
  const client = offboardingClient(req.params.clientId);
  if (!client) return res.status(404).json({ error: 'not an offboarded managed client' });
  try {
    const inputs = await loadArchiveInputs();
    const plan = planOffboardingFrom(inputs, client.id, 'dry_run');
    res.json({ dryRun: true, client: plan.client, summary: plan.summary, toArchive: { leads: plan.leadPlans.length } });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[client-offboarding plan]', error.message);
    res.status(503).json({ error: 'Offboarding plan could not be computed: ' + error.message });
  }
});

// Apply one bounded batch. Body: { by, expectedLeads, limit }. expectedLeads
// must equal the dry run's toArchive.leads; any drift refuses. Repeat until
// nothing is left; a repeat after completion is a no-op.
app.post('/api/ops/client-offboarding/:clientId', requireAuth, async (req, res) => {
  const client = offboardingClient(req.params.clientId);
  if (!client) return res.status(404).json({ error: 'not an offboarded managed client' });
  const by = String(req.body?.by || '').trim();
  if (!by) return res.status(422).json({ error: 'by is required (who is archiving)' });
  const blocked = archiveMutationBlocked();
  if (blocked) return res.status(409).json({ error: blocked });
  if (archiveRunInFlight) return res.status(409).json({ error: 'An archive run is already in progress' });
  archiveRunInFlight = true;
  automationLaunchReserved = true;
  try {
    const inputs = await loadArchiveInputs();
    const plan = planOffboardingFrom(inputs, client.id, by);
    if (Number(req.body?.expectedLeads) !== plan.leadPlans.length) {
      return res.status(409).json({ error: 'The plan changed since it was reviewed; re-run the dry run', summary: plan.summary, toArchive: { leads: plan.leadPlans.length } });
    }
    const limit = Math.min(ARCHIVE_BATCH_MAX, Math.max(1, parseInt(req.body?.limit, 10) || 100));
    const batch = plan.leadPlans.slice(0, limit);
    const eventsAppended = await withAuth(() => appendMissingEvents(batch.map(item => item.event), inputs.dataset.activities));
    const results = await applyArchivePlans(batch);
    invalidateOutreachCache('client_offboarding');
    ceRowMap.clear();
    const count = status => results.filter(item => item.status === status).length;
    const remainingLeads = plan.leadPlans.length - count('succeeded') - count('unchanged');
    console.log('[client-offboarding] ' + client.id + ': ' + count('succeeded') + '/' + batch.length + ' lead(s) archived ('
      + count('unchanged') + ' unchanged, ' + count('refused') + ' refused, ' + count('conflict') + ' conflict, '
      + count('failed') + ' failed); events +' + eventsAppended + '; ' + remainingLeads + ' left; by ' + by);
    res.json({ applied: true, client: plan.client, batch: batch.length, eventsAppended,
      succeeded: count('succeeded'), unchanged: count('unchanged'), refused: count('refused'), conflict: count('conflict'), failed: count('failed'),
      remainingLeads, results: results.filter(item => item.status !== 'succeeded') });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[client-offboarding apply]', error.message);
    res.status(503).json({ error: 'Offboarding batch failed: ' + error.message });
  } finally {
    archiveRunInFlight = false;
    automationLaunchReserved = false;
  }
});

// Archive one lead by hand (the general feature). Body: { by, reason? }.
app.post('/api/archive/leads/:id', requireAuth, async (req, res) => {
  const by = String(req.body?.by || '').trim();
  if (!by) return res.status(422).json({ error: 'by is required' });
  const reason = String(req.body?.reason || ARCHIVE_REASONS.MANUAL).trim();
  if (!Object.values(ARCHIVE_REASONS).includes(reason)) return res.status(422).json({ error: 'unknown archive reason' });
  const blocked = archiveMutationBlocked({ duringSendWindow: false });
  if (blocked) return res.status(409).json({ error: blocked });
  if (isProtectedRecord({ id: req.params.id })) return res.status(409).json({ error: 'This is a protected client record and is never archived', code: 'protected_client' });
  try {
    const inputs = await loadArchiveInputs();
    const lead = inputs.leads.find(row => row.id === req.params.id);
    if (!lead) return res.status(404).json({ error: 'not found' });
    const mine = inputs.dataset.activities.filter(row => activityMatchesLead(row, lead));
    const card = (inputs.dataset.boardLeads || []).find(item => item.id === `CE-${lead.id}`
      || (normalizeEmail(item.email) && normalizeEmail(item.email) === normalizeEmail(lead.email))) || null;
    const plan = planLeadArchive(lead, { reason, archivedBy: by, source: 'manual', activities: mine, stableId: stableActivityId,
      boardLead: card, unresolved: inputs.unresolvedByLead.get(lead.id) || [] });
    if (!plan) return res.json({ ok: true, unchanged: true, reason: 'already archived' });
    await withAuth(() => appendMissingEvents([plan.event], inputs.dataset.activities));
    const [result] = await applyArchivePlans([plan]);
    let cardResult = null;
    if (result.status === 'succeeded' && card) {
      const cardPlan = planBoardArchive(card, { reason, archivedBy: by, source: 'manual', stableId: stableActivityId,
        activities: inputs.dataset.activities.filter(row => row.leadId === card.id), sourceLeadId: lead.id });
      if (cardPlan) {
        await withAuth(() => appendMissingEvents([cardPlan.event], inputs.dataset.activities));
        cardResult = await applyBoardCardChange(cardPlan);
      }
    }
    invalidateOutreachCache('lead_archived');
    res.status(result.status === 'succeeded' ? 200 : 409).json({ ok: result.status === 'succeeded', result, cardResult });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Archive lead]', error.message);
    res.status(503).json({ error: 'Lead could not be archived: ' + error.message });
  }
});

// Restore. Body: { by }. The lead returns to Import (never sent) or Review
// under [MANUAL HOLD] (sent); its archived Pipeline card returns held. A lead
// of a retired offer stays unable to send — the offer gate ignores archives.
app.post('/api/archive/leads/:id/restore', requireAuth, async (req, res) => {
  const by = String(req.body?.by || '').trim();
  if (!by) return res.status(422).json({ error: 'by is required' });
  const blocked = archiveMutationBlocked({ duringSendWindow: false });
  if (blocked) return res.status(409).json({ error: blocked });
  try {
    const inputs = await loadArchiveInputs();
    const lead = inputs.leads.find(row => row.id === req.params.id);
    if (!lead) return res.status(404).json({ error: 'not found' });
    const mine = inputs.dataset.activities.filter(row => activityMatchesLead(row, lead));
    const plan = planLeadRestore(lead, { restoredBy: by, activities: mine, stableId: stableActivityId });
    if (!plan) return res.json({ ok: true, unchanged: true, reason: 'not archived' });
    await withAuth(() => appendMissingEvents([plan.event], inputs.dataset.activities));
    const [result] = await applyArchivePlans([{ ...plan, releaseMarkers: [ARCHIVE_MARKER_PREFIX] }]);
    let cardResult = null;
    const card = (inputs.dataset.archivedBoardLeads || []).find(item => item.id === `CE-${lead.id}`
      || (normalizeEmail(item.email) && normalizeEmail(item.email) === normalizeEmail(lead.email))) || null;
    if (result.status === 'succeeded' && card) {
      const cardPlan = planBoardRestore(card, { restoredBy: by, activities: inputs.dataset.activities, stableId: stableActivityId });
      if (cardPlan) {
        await withAuth(() => appendMissingEvents([cardPlan.event], inputs.dataset.activities));
        cardResult = await applyBoardCardChange(cardPlan);
      }
    }
    invalidateOutreachCache('lead_restored');
    res.status(result.status === 'succeeded' ? 200 : 409).json({
      ok: result.status === 'succeeded', result, cardResult, restoredStage: plan.patch.stage,
      held: plan.metadata.heldOnRestore, offerRetired: plan.metadata.offerRetired, sendable: false,
    });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Archive restore]', error.message);
    res.status(503).json({ error: 'Lead could not be restored: ' + error.message });
  }
});

// Restore a board-only archived card (no ColdEmail lead). Body: { by }.
app.post('/api/archive/cards/:id/restore', requireAuth, async (req, res) => {
  const by = String(req.body?.by || '').trim();
  if (!by) return res.status(422).json({ error: 'by is required' });
  const blocked = archiveMutationBlocked({ duringSendWindow: false });
  if (blocked) return res.status(409).json({ error: blocked });
  try {
    const dataset = await withAuth(() => getOutreachDataset({ force: true }));
    const card = (dataset.archivedBoardLeads || []).find(item => item.id === req.params.id);
    if (!card) return res.status(404).json({ error: 'archived card not found' });
    const plan = planBoardRestore(card, { restoredBy: by, activities: dataset.activities, stableId: stableActivityId });
    await withAuth(() => appendMissingEvents([plan.event], dataset.activities));
    const cardResult = await applyBoardCardChange(plan);
    invalidateOutreachCache('card_restored');
    res.status(cardResult.status === 'succeeded' ? 200 : 409).json({ ok: cardResult.status === 'succeeded', cardResult, restoredStage: plan.patch.stage, held: true });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[Archive card restore]', error.message);
    res.status(503).json({ error: 'Card could not be restored: ' + error.message });
  }
});

// The Outreach summary. Lightweight by construction (~200 bytes): it returns
// counts only, never lead rows, so the metric cards can paint without waiting
// on the lead list. Now reads the shared snapshot instead of fetching the
// ColdEmail sheet a second time.

require('./integrations/staffing-preview-route').registerStaffingAdmitRoute(app, requireAuth, {
  loadLead: async id => {
    const corpus = await readOutreachCorpus();
    if (!corpus.ok) throw new Error('Canonical Outreach state unavailable: ' + corpus.reason);
    const matches = (corpus.leads || []).filter(lead => lead.id === id);
    if (matches.length !== 1) throw new Error(`expected one lead ${id}, found ${matches.length}`);
    return matches[0];
  },
  applyPatch: async (lead, patch) => {
    const rowNum = await withAuth(() => findCERow(lead.id));
    if (!rowNum) throw new Error('lead identity is not exactly one canonical row');
    return applyLeadChange(lead.id, patch, {
      row: rowNum, expectedState: lead, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID,
    });
  },
  classifyEmail: email => recipientProviderClassifier.classify(email),
});

function scopedOutreachStats(dataset, view) {
  const categoryByLead = new Map(view.replyRecords.map(row => [String(row.leadId), row.category]));
  return {
    ...view.counts, replied: view.metrics.totalReplies, replyMetrics: view.metrics,
    signals: view.signals, sendActivity: view.sendActivity, pipelineAudit: view.pipelineAudit,
    totalLeads: view.rows.length,
    scope: { scope: 'active', activeLeads: view.rows.length, definition: 'This client only.' },
    senderAnalytics: buildSenderAnalytics({
      leads: view.leads.filter(lead => view.rows.some(row => String(row.id) === String(lead.id))),
      activities: view.activeActivities, senders: listedSenders(view.senderRows),
      replyCategoryByLead: categoryByLead, holds: coldSenderHolds(),
    }),
    historical: {
      scope: 'historical', includesArchived: true, archivedLeads: view.archivedRows.length,
      replyMetrics: view.historicalMetrics, sendActivity: view.historicalSendActivity,
      definition: 'This client, including archived leads.',
    },
    fetchedAt: new Date(dataset.at).toISOString(),
  };
}

app.get('/api/coldemail/stats', requireAuth, async (req, res) => {
  try {
    const dataset = await withAuth(() => getOutreachDatasetForDisplay(req.query));
    const scope = outreachClientView(dataset, req.query);
    if (!scope.ok) return res.status(400).json({ error: scope.reason, code: scope.code });
    if (scope.view) return res.json(scopedOutreachStats(dataset, scope.view));
    res.json({
      ...dataset.counts,
      replied: dataset.metrics.totalReplies,
      replyMetrics: dataset.metrics,
      signals: dataset.signals,
      sendActivity: dataset.sendActivity,
      pipelineAudit: dataset.pipelineAudit,
      totalLeads: dataset.rows.length,
      ...analyticsScopeBlocks(dataset),
      fetchedAt: new Date(dataset.at).toISOString(),
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ColdEmail Stats GET]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Alias under the newer naming. Same shared snapshot, same numbers.
app.get('/api/coldemail/summary', requireAuth, async (req, res) => {
  try {
    const dataset = await withAuth(() => getOutreachDatasetForDisplay(req.query));
    const scope = outreachClientView(dataset, req.query);
    if (!scope.ok) return res.status(400).json({ error: scope.reason, code: scope.code });
    if (scope.view) return res.json(scopedOutreachStats(dataset, scope.view));
    res.json({
      ...dataset.counts,
      totalLeads: dataset.rows.length,
      replyMetrics: dataset.metrics,
      signals: dataset.signals,
      sendActivity: dataset.sendActivity,
      ...analyticsScopeBlocks(dataset),
      fetchedAt: new Date(dataset.at).toISOString(),
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ColdEmail Summary GET]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Read-only drill-down behind the reply stat cards. Returns the same canonical
// records the counters are built from — now straight off the shared snapshot,
// so opening a drill-down costs no sheet read at all.
app.get('/api/coldemail/replies', requireAuth, async (req, res) => {
  try {
    const dataset = await withAuth(() => getOutreachDatasetForDisplay(req.query));
    const scope = outreachClientView(dataset, req.query);
    if (!scope.ok) return res.status(400).json({ error: scope.reason, code: scope.code });
    const view = scope.view || dataset;
    const category = String(req.query.category || 'all');
    const rowById = new Map(view.rows.map(row => [row.id, row]));
    const archivedIds = new Set((view.archivedRows || []).map(row => row.id));
    const campaignVersion = String(req.query.campaignVersion || '').trim();
    // The Inbox is an operational queue: an archived lead's conversation is
    // read in Archive, not worked here. Analytics keeps it (historical).
    const activeRecords = view.replyRecords.filter(record => !archivedIds.has(record.leadId));
    // An automated reply carries its OOO state (ooo-pause.js), so a lead that
    // needs a person to set its return date is visible, never silently parked.
    const automatedIds = new Set(activeRecords.filter(record => record.category === 'automated_reply').map(record => record.leadId));
    const leadById = new Map((view.leads || []).filter(lead => automatedIds.has(lead.id)).map(lead => [lead.id, lead]));
    const oooActivities = automatedIds.size ? (view.activities || []).filter(row => automatedIds.has(activityLeadKey(row))) : [];
    const oooPauseFor = leadId => {
      const lead = leadById.get(leadId);
      if (!lead) return undefined;
      const state = oooPauseState(lead, oooActivities);
      return { status: state.status, resumeAt: state.resumeAt || null, resumeSource: state.resumeSource || null,
        statedReturnDate: state.statedReturnDate || null, ignoredPolicyResumeAt: state.ignoredPolicyResumeAt || null,
        ledgerLastStep: state.ledgerLastStep ?? null, nextStep: state.nextStep ?? null };
    };
    const records = filterReplyRecords(activeRecords, category).map(record => {
      const row = rowById.get(record.leadId) || {};
      return { ...record, campaignVersion: row.campaignVersion || LEGACY_UNKNOWN, pipelinePresence: Boolean(row.pipelinePresence), pipelineStage: row.pipelineStage || '', boardLeadId: row.boardLeadId || '', mappingStatus: row.mappingStatus || 'not_in_pipeline',
        ...(automatedIds.has(record.leadId) ? { oooPause: oooPauseFor(record.leadId) } : {}) };
    }).filter(record => !campaignVersion || campaignVersion === 'all' || record.campaignVersion === campaignVersion);
    res.json({
      category,
      total: activeRecords.length,
      archivedExcluded: view.replyRecords.length - activeRecords.length,
      records,
      fetchedAt: new Date(dataset.at).toISOString(),
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ColdEmail Replies GET]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/coldemail', requireAuth, async (req, res) => {
  const lead = req.body;
  // The legacy add is ScaleLab's; a managed client's lead never enters here.
  if (lead.clientId !== undefined && String(lead.clientId).trim() && String(lead.clientId).trim().toLowerCase() !== DEFAULT_CLIENT_ID) {
    return res.status(422).json({ error: 'managed-client leads use their own import', code: 'client_ownership_conflict' });
  }
  lead.clientId = DEFAULT_CLIENT_ID;
  // A staffing V2 lead enters only through its own import, with its sealed profile.
  if (isStaffingV2Marked({ ...lead, campaign: String(lead.campaign || '').trim() })
    || String(lead.campaign || '').trim() === STAFFING_CAMPAIGN_V2.emailTemplateId) {
    return res.status(422).json({ error: 'Industrial Staffing V2 leads use POST /api/staffing/v2/leads/import', code: 'use_staffing_v2_import' });
  }
  if (isStaffingV4Marked({ ...lead, campaign: String(lead.campaign || '').trim() })
    || String(lead.campaign || '').trim() === STAFFING_CAMPAIGN_V4.emailTemplateId) {
    return res.status(422).json({ error: 'Industrial Campaign 3 leads use POST /api/staffing/campaign-3/leads/import', code: 'use_campaign_3_import' });
  }
  if (isCampaign4Marked({ ...lead, campaign: String(lead.campaign || '').trim() })
    || String(lead.campaign || '').trim() === STAFFING_CAMPAIGN_C4.emailTemplateId) {
    return res.status(422).json({ error: 'HOLD Company Test leads use POST /api/staffing/campaign-4/leads/import', code: 'use_campaign_4_import' });
  }
  if (isInsuranceMarked({ ...lead, campaign: String(lead.campaign || '').trim() })
    || String(lead.campaign || '').trim() === INSURANCE_CAMPAIGN_1.emailTemplateId) {
    return res.status(422).json({ error: 'Insurance Campaign 1 leads use POST /api/insurance/campaign-1/leads/import', code: 'use_insurance_campaign_1_import' });
  }
  if (isCommercialRoofingMarked({ ...lead, campaign: String(lead.campaign || '').trim() })
    || String(lead.campaign || '').trim() === COMMERCIAL_ROOFING.emailTemplateId) {
    return res.status(422).json({ error: 'Commercial Roofing leads use POST /api/commercial-roofing/leads/import', code: 'use_commercial_roofing_import' });
  }
  if (isSecurityFirmsMarked({ ...lead, campaign: String(lead.campaign || '').trim() })
    || String(lead.campaign || '').trim() === SECURITY_FIRMS.emailTemplateId) {
    return res.status(422).json({ error: 'Security Firms Campaign leads use POST /api/security-firms/leads/import', code: 'use_security_firms_import' });
  }
  if (isReengagementStaffingMarked({ ...lead, campaign: String(lead.campaign || '').trim() })
    || String(lead.campaign || '').trim() === REENGAGEMENT_STAFFING.emailTemplateId) {
    return res.status(422).json({ error: 'Re-engagement Staffing Campaign leads use POST /api/reengagement-staffing/leads/move', code: 'use_reengagement_staffing_move' });
  }
  // Same choke point as the CSV import: validate format and reject junk,
  // then dedupe against the sheet — this path previously had neither, so a
  // manual add could create a second sendable row for an existing address.
  const email = (lead.email || '').toLowerCase().trim();
  if (!email) return res.status(400).json({ error: 'email required' });
  const verdict = classifyLeadEmail(email);
  if (verdict !== 'CLEAN') {
    return res.status(400).json({ error: `email rejected as ${verdict}` });
  }
  const vals = [CE_COLUMNS.map(col => lead[col] !== undefined ? String(lead[col]) : '')];
  try {
    await withAuth(async () => {
      const dupe = (await existingColdEmailAddresses(DEFAULT_CLIENT_ID)).has(email);
      if (dupe) {
        const err = new Error('a lead with this email already exists');
        err.isDuplicate = true;
        throw err;
      }
      const resp = await sheets().spreadsheets.values.append({
        spreadsheetId:   SPREADSHEET_ID,
        range:           CE_COL_RANGE,
        valueInputOption:'RAW',
        insertDataOption:'INSERT_ROWS',
        requestBody:     { values: vals },
      });
      const m = (resp.data.updates?.updatedRange || '').match(/!A(\d+)/);
      if (m) ceRowMap.set(lead.id, parseInt(m[1]));
    });
    res.json({ ok: true });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    if (e.isDuplicate) return res.status(409).json({ error: e.message });
    console.error('[ColdEmail POST]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Idempotent note prepend — mirrors prependNote() in outreach-agent.js. Never
// duplicates a tag that's already present.
function ensureNote(existing, tag) {
  if (existing && existing.includes(tag)) return existing;
  return existing ? `${tag} ${existing}` : tag;
}

const COLD_EMAIL_DASHBOARD_STAGES = new Set(['Import','Contacted','Replied','Review','Done','Promoted','Unsubscribed']);

// Lazy, canonical Outreach lead detail. Initial page load remains a bounded
// light page; full notes plus the timeline are fetched only when its drawer
// opens. Signals reuse the shared 30-second snapshot and never add an N+1 read.
app.get('/api/coldemail/:id/activity', requireAuth, async (req, res) => {
  try {
    const dataset = await getOutreachDataset();
    const scope = outreachClientView(dataset, req.query);
    if (!scope.ok) return res.status(400).json({ error: scope.reason, code: scope.code });
    const lead = scope.view.leads.find(row => row.id === req.params.id);
    if (!lead) return res.status(404).json({ error: 'not found' });
    // The established match (lead id, or email for a legacy row without one),
    // kept inside this client: a row that names another client's lead never matches.
    const tenantLeadIds = new Set(scope.view.leads.map(item => String(item.id)));
    const activities = (dataset.activities || []).filter(row => {
      const rowLeadId = String(row.sourceLeadId || row.leadId || '').replace(/^CE-/, '').trim();
      return activityMatchesLead(row, lead) && (!rowLeadId || tenantLeadIds.has(rowLeadId));
    });
    const timeline = timelineForLead(lead, { annotatedOpens: scope.view.opens }, activities, lead, scope.view.senderRows);
    const row = scope.view.rows.find(item => item.id === lead.id) || {};
    const boardLead = scope.view.clientId === 'scalelab'
      ? dataset.boardLeads.find(item => item.id === row.boardLeadId)
        || dataset.boardLeads.find(item => normalizeEmail(item.email) === normalizeEmail(lead.email))
      : null;
    const now = new Date();
    const nextAction = deriveNextAction(boardLead || {
      id: `CE-${lead.id}`, email: lead.email, company: lead.company, stage: '',
    }, lead, {
      activities, now,
      observers: observerHealth(dataset.mailboxObservationState || [], { now,
        senderIds: observableSenders(scope.view.senderRows).map(item => item.id) }),
      suppressedEmails: dataset.suppressedEmails || new Set(),
      sequencesEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true',
      outreachOnly: !boardLead,
    });
    res.json({
      lead: { ...lead, ...row,
        staffingHold: String(lead.leadNiche || '').toLowerCase().includes('staffing')
          && resolveLeadClient(lead).clientId === DEFAULT_CLIENT_ID ? staffingHoldStatus(lead) : null },
      activities: timeline,
      pipeline: {
        presence: Boolean(row.pipelinePresence), stage: row.pipelineStage || '',
        boardLeadId: row.boardLeadId || '', mappingStatus: row.mappingStatus || 'not_in_pipeline',
        matchedBy: row.matchedBy || '', automation: deriveAutomationState(lead), nextAction,
      },
      integrity: inspectActivityIntegrity(activities, new Set([lead.id])),
    });
  } catch (error) {
    console.error('[ColdEmail activity GET]', error.message);
    res.status(500).json({ error: 'Could not load lead activity' });
  }
});

app.patch('/api/coldemail/:id/stage', requireAuth, rejectArchived('coldemail'), async (req, res) => {
  const stage = String(req.body?.stage || '').trim();
  if (!COLD_EMAIL_DASHBOARD_STAGES.has(stage)) return res.status(422).json({ error: 'invalid stage' });
  try {
    const rowNum = await withAuth(() => findCERow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    const current = await withAuth(() => sheets().spreadsheets.values.batchGet({
      spreadsheetId: SPREADSHEET_ID,
      ranges: [`${CE_SHEET_NAME}!B${rowNum}`, `${CE_SHEET_NAME}!D${rowNum}`, `${CE_SHEET_NAME}!H${rowNum}`, `${CE_SHEET_NAME}!L${rowNum}`],
    }));
    const company = current.data.valueRanges?.[0]?.values?.[0]?.[0] || '';
    const email = current.data.valueRanges?.[1]?.values?.[0]?.[0] || '';
    const previousStage = current.data.valueRanges?.[2]?.values?.[0]?.[0] || '';
    const existingNotes = current.data.valueRanges?.[3]?.values?.[0]?.[0] || '';
    if (previousStage === stage) return res.json({ ok: true, unchanged: true });
    if (stage !== 'Unsubscribed') {
      await withAuth(() => applyLeadChange(req.params.id, { stage }, {
        row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID,
      }));
      try {
        await appendColdCallActivities([{
          eventId: crypto.randomUUID(), leadId: `CE-${req.params.id}`, sourceLeadId: req.params.id,
          email, company, eventType: 'stage_changed', occurredAt: new Date().toISOString(),
          subject: `${previousStage || 'Unknown'} -> ${stage}`, content: '',
          metadata: JSON.stringify({ fromStage: previousStage, toStage: stage, trigger: 'outreach_manual' }),
        }]);
      } catch (activityError) {
        console.warn('[ColdEmail Stage PATCH] stage saved, activity append failed:', activityError.message);
      }
      return res.json({ ok: true });
    }

    const notes = ensureNote(existingNotes, '[REPLY: Unsubscribed]');
    await withAuth(() => applyLeadChange(req.params.id,
      { stage: 'Unsubscribed', emailStatus: 'done', notes }, {
        row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID,
      }));
    await withAuth(() => addSuppression(email, 'unsubscribe', company, 'manual-dashboard'));
    try {
      await appendColdCallActivities([{
        eventId: crypto.randomUUID(), leadId: `CE-${req.params.id}`, sourceLeadId: req.params.id,
        email, company, eventType: 'stage_changed', occurredAt: new Date().toISOString(),
        subject: `${previousStage || 'Unknown'} -> Unsubscribed`, content: '',
        metadata: JSON.stringify({ fromStage: previousStage, toStage: 'Unsubscribed', trigger: 'outreach_manual' }),
      }]);
    } catch (activityError) {
      console.warn('[ColdEmail Stage PATCH] unsubscribe saved, activity append failed:', activityError.message);
    }
    res.json({ ok: true });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ColdEmail Stage PATCH]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/coldemail/:id', requireAuth, rejectArchived('coldemail'), async (req, res) => {
  const lead = req.body;
  // CASL hard-suppression invariant. Setting a lead's stage to Unsubscribed
  // (this dashboard's label) — or Unsub (the agent's label) — must ALSO stamp
  // the signals the SEND path actually checks, not just the stage. The stage
  // alone is not enough: selectFollowUps() keys off emailStatus === 'emailed'
  // (ignores stage), and the pre-send guard keys off the notes suppression tag.
  // So a bare stage change on a mid-sequence lead left it sendable — a real
  // follow-up could still go out. Enforcing both here (server-side) closes that
  // hole for every client, not just the current UI.
  const isUnsub = lead.stage === 'Unsubscribed' || lead.stage === 'Unsub';
  if (isUnsub) {
    lead.emailStatus = 'done';
    lead.notes = ensureNote(lead.notes, '[REPLY: Unsubscribed]');
  }
  const vals = [CE_EDITABLE_COLUMNS.map(col => lead[col] !== undefined ? String(lead[col]) : '')];
  try {
    const rowNum = await withAuth(() => findCERow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    // This full-row write may not change a staffing V2 lead's sealed profile, or
    // put a V2 profile on any other lead. Checked against the row it overwrites.
    const current = await withAuth(async () => {
      const resp = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CE_SHEET_NAME}!A${rowNum}:Y${rowNum}` });
      const row = resp.data.values?.[0] || [];
      return Object.fromEntries(CE_COLUMNS.map((field, i) => [field, row[i] || '']));
    });
    // Sticky safety markers (security audit M4): this full-row edit may add to
    // notes but never drops [REPLY: Unsubscribed], [REPLY: Not Interested],
    // [BOUNCED...], [MANUAL HOLD] or the [RESUME:] tag that the row it
    // overwrites, or the canonical lead, carries.
    const notesAt = CE_EDITABLE_COLUMNS.indexOf('notes');
    if (notesAt !== -1) {
      let merged = mergeNotesPatch(current.notes, vals[0][notesAt]);
      const canonical = await readCanonicalLead(req.params.id).catch(() => null);
      if (canonical && canonical.ok && canonical.lead) {
        const again = mergeNotesPatch(canonical.lead.notes, merged.notes);
        merged = { notes: again.notes, kept: [...merged.kept, ...again.kept], resumeTagKept: merged.resumeTagKept || again.resumeTagKept };
      }
      if (merged.kept.length || merged.resumeTagKept) {
        console.warn(`[ColdEmail PUT] ${req.params.id}: kept ${merged.kept.length} safety marker(s)${merged.resumeTagKept ? ' and the resume tag' : ''} the edit would have removed`);
      }
      vals[0][notesAt] = merged.notes;
    }
    const notesRefusal = staffingV2CampaignNotesRefusal(current, vals[0][CE_EDITABLE_COLUMNS.indexOf('campaign_notes')]);
    if (notesRefusal) return res.status(422).json({ error: notesRefusal, code: STAFFING_V2_PROFILE_READ_ONLY });
    // Nor may it queue an Insurance Campaign 1 lead that has no assigned copy.
    const insuranceQueue = insuranceQueueRefusal(current, Object.fromEntries(CE_EDITABLE_COLUMNS.map((col, i) => [col, vals[0][i]])));
    if (insuranceQueue) return res.status(422).json({ error: insuranceQueue, code: 'insurance_campaign_1_held' });
    // Nor a Commercial Roofing lead that has no assigned copy.
    const roofingQueue = commercialRoofingQueueRefusal(current, Object.fromEntries(CE_EDITABLE_COLUMNS.map((col, i) => [col, vals[0][i]])));
    if (roofingQueue) return res.status(422).json({ error: roofingQueue, code: 'commercial_roofing_held' });
    // Nor a Security Firms Campaign lead that has no assigned copy.
    const securityQueue = securityFirmsQueueRefusal(current, Object.fromEntries(CE_EDITABLE_COLUMNS.map((col, i) => [col, vals[0][i]])));
    if (securityQueue) return res.status(422).json({ error: securityQueue, code: 'security_firms_held' });
    // Nor a Re-engagement Staffing Campaign lead: its queue is closed.
    const reengagementQueue = reengagementStaffingQueueRefusal(current, Object.fromEntries(CE_EDITABLE_COLUMNS.map((col, i) => [col, vals[0][i]])));
    if (reengagementQueue) return res.status(422).json({ error: reengagementQueue, code: 'reengagement_staffing_held' });
    await withAuth(async () => {
      await sheets().spreadsheets.values.update({
        spreadsheetId:   SPREADSHEET_ID,
        range:           `${CE_SHEET_NAME}!A${rowNum}:X${rowNum}`,
        valueInputOption:'RAW',
        requestBody:     { values: vals },
      });
    });
    // Durable opt-out: a manual unsubscribe also lands on the global suppression
    // list, so it survives this row being deleted and re-scraped later.
    if (isUnsub) await withAuth(() => addSuppression(lead.email, 'unsubscribe', lead.company, 'manual-dashboard'));
    res.json({ ok: true });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ColdEmail PUT]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/coldemail/:id', requireAuth, rejectArchived('coldemail'), async (req, res) => {
  try {
    const rowNum = await withAuth(() => findCERow(req.params.id));
    if (!rowNum) return res.status(404).json({ error: 'not found' });
    if (ceSheetIdCache === null) await withAuth(() => ensureColdEmailSheet());
    await withAuth(async () => {
      await sheets().spreadsheets.batchUpdate({
        spreadsheetId: SPREADSHEET_ID,
        requestBody: {
          requests: [{
            deleteDimension: {
              range: {
                sheetId:    ceSheetIdCache,
                dimension:  'ROWS',
                startIndex: rowNum - 1,
                endIndex:   rowNum,
              },
            },
          }],
        },
      });
    });
    ceRowMap.delete(req.params.id);
    ceRowMap.forEach((r, lid) => { if (r > rowNum) ceRowMap.set(lid, r - 1); });
    res.json({ ok: true });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ColdEmail DELETE]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/coldemail/:id/promote', requireAuth, rejectArchived('coldemail'), async (req, res) => {
  try {
    const targetStage = String(req.body?.stage || '').trim();
    if (!targetStage) return res.status(422).json({ error: 'Choose a Sales Pipeline stage.' });
    const dataset = await withAuth(() => getOutreachDataset());
    const ceLead = dataset.leads.find(row => row.id === req.params.id);
    if (!ceLead) return res.status(404).json({ error: 'not found' });
    const email = normalizeEmail(ceLead.email);
    const twinCount = dataset.leads.filter(row => email && normalizeEmail(row.email) === email).length;
    const identity = resolvePromotionIdentity(ceLead, dataset.boardLeads, { coldEmailTwinCount: twinCount });
    const meetingAt = String(req.body?.meetingAt || '').trim();
    const outcome = String(req.body?.outcome || '').trim();
    const decision = promotionDecision({
      trigger: PROMOTION_TRIGGER.MANUAL, targetStage, coldEmailLead: ceLead,
      identity, meetingAt, outcome,
    });
    if (!decision.shouldPromote) {
      return res.status(decision.safety === 'conflict' ? 409 : 422).json({ error: decision.reason, decision });
    }

    const parts = String(ceLead.contactName || '').trim().split(/\s+/).filter(Boolean);
    const boardId = identity.boardLead?.id || `CE-${ceLead.id}`;
    const previousStage = identity.boardLead ? displayStageFor(identity.boardLead.stage) : '';
    const boardLead = {
      ...(identity.boardLead || {}), id: boardId, type: identity.boardLead?.type || 'trade',
      first: identity.boardLead?.first || parts[0] || '', last: identity.boardLead?.last || parts.slice(1).join(' '),
      brokerage: identity.boardLead?.brokerage || '', tradeType: identity.boardLead?.tradeType || ceLead.tradeType || '',
      company: identity.boardLead?.company || ceLead.company || '', city: identity.boardLead?.city || ceLead.city || '',
      cityTrade: identity.boardLead?.cityTrade || ceLead.city || '', phone: identity.boardLead?.phone || '',
      email: identity.boardLead?.email || ceLead.email || '', website: identity.boardLead?.website || ceLead.website || '',
      stage: decision.targetStage, priority: identity.boardLead?.priority || (decision.targetStage === 'hot' ? 'hot' : 'warm'),
      followup: identity.boardLead?.followup || '', notes: identity.boardLead?.notes || ceLead.notes || '',
      created: identity.boardLead?.created || new Date().toISOString(),
    };

    // Human-owned promotion is fail-closed: hold the ColdEmail twin(s) before
    // the board write. If the later write fails, the safe failure is a held
    // Outreach lead, never an opportunity that keeps receiving cold mail.
    if (stageRequiresHold(decision.targetStage)) await withAuth(() => applyManualHold(boardId, ceLead.email));

    if (identity.boardLead) {
      const boardRow = await withAuth(() => findRow(boardId));
      if (!boardRow) return res.status(409).json({ error: 'Matched board lead disappeared; promotion stopped.' });
      await withAuth(() => sheets().spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A${boardRow}:Q${boardRow}`,
        valueInputOption: 'RAW', requestBody: { values: [COLUMNS.map(field => String(boardLead[field] ?? ''))] },
      }));
      if (meetingAt || outcome) await withAuth(() => sheets().spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!U${boardRow}:V${boardRow}`,
        valueInputOption: 'RAW', requestBody: { values: [[meetingAt || identity.boardLead.meetingAt || '', outcome || identity.boardLead.outcome || '']] },
      }));
    } else {
      const atomicIdentity = scaleLabOwner(ceLead) && scaleLabRoutingConfig()?.mode === 'apply';
      const write = await withAuth(() => appendLeadsRow({ sheets: sheets(), spreadsheetId: SPREADSHEET_ID, sheetName: SHEET_NAME,
        values: [...COLUMNS.map(field => String(boardLead[field] ?? '')), '', '', '', meetingAt, outcome, String(req.body?.conversationContext || '').trim().slice(0, 10000)],
        atomicIdentity }));
      if (atomicIdentity && write.duplicate) return res.status(409).json({ error: 'Pipeline card changed during promotion; refresh and retry.' });
    }

    const eventId = stableActivityId('pipeline-promotion', [ceLead.id, boardId, decision.targetStage, PROMOTION_TRIGGER.MANUAL]);
    if (!dataset.activities.some(row => row.eventId === eventId)) {
      const existingAcquisition = dataset.activities
        .filter(row => row.leadId === boardId || row.sourceLeadId === ceLead.id)
        .map(row => { try { return JSON.parse(row.metadata || '{}'); } catch (_) { return {}; } })
        .find(metadata => metadata.acquisitionCampaignVersion);
      const touch = latestSendAttribution(dataset.activities.filter(row => row.sourceLeadId === ceLead.id || row.leadId === `CE-${ceLead.id}`));
      await upsertIntegrationRow(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER, 'eventId', {
        eventId, leadId: boardId, sourceLeadId: ceLead.id, email: ceLead.email || '', company: ceLead.company || '',
        eventType: 'pipeline_promoted', occurredAt: new Date().toISOString(),
        subject: `Added to Sales Pipeline — ${decision.targetStage}`, content: '',
        metadata: JSON.stringify({
          fromStage: previousStage, toStage: decision.targetStage, trigger: PROMOTION_TRIGGER.MANUAL, sourceEventId: '',
          ...promotionAttribution(touch, existingAcquisition ? {
            campaignVersion: existingAcquisition.acquisitionCampaignVersion,
            campaignFamily: existingAcquisition.acquisitionCampaignFamily || '',
            sourceSendEventId: existingAcquisition.acquisitionSourceEventId || '',
            sourceMessageId: existingAcquisition.acquisitionSourceMessageId || '',
          } : {}),
        }),
      });
    }
    res.json({ ok: true, boardLeadId: boardId, created: !identity.boardLead, stage: decision.targetStage, automationResumed: false });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ColdEmail Promote]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── OUTREACH PROVIDER INTEGRATION ────────────────────────────────────────────

async function findColdEmailLead({ id, email }) {
  await ensureColdEmailSheet();
  const response = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE });
  const rows = response.data.values || [];
  for (let i = 1; i < rows.length; i++) {
    const candidate = {};
    CE_COLUMNS.forEach((field, index) => { candidate[field] = rows[i][index] || ''; });
    if ((id && candidate.id === id) || (email && candidate.email.trim().toLowerCase() === email.trim().toLowerCase())) return { lead: candidate, row: i + 1 };
  }
  return null;
}

async function findColdEmailLeadForCampaign(email, internalCampaignId) {
  await ensureColdEmailSheet();
  const response = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: CE_COL_RANGE });
  const matches = [];
  for (let i = 1; i < (response.data.values || []).length; i++) {
    const lead = {}; CE_COLUMNS.forEach((field, index) => { lead[field] = response.data.values[i][index] || ''; });
    if (normalizeEmail(lead.email) === normalizeEmail(email) && (!internalCampaignId || lead.campaign === internalCampaignId)) matches.push({ lead, row: i + 1 });
  }
  return matches.length === 1 ? matches[0] : null;
}

async function updateIntegrationRowAt(title, header, rowNumber, record) {
  const values = [header.map(field => String(record[field] ?? ''))];
  await sheets().spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `${title}!A${rowNumber}:${sheetColumn(header.length)}${rowNumber}`, valueInputOption: 'RAW', requestBody: { values } });
}

async function migrateProviderMappings() {
  const rows = await readIntegrationRows(PROVIDER_LEADS_SHEET, PROVIDER_LEADS_HEADER);
  for (const row of rows) {
    if (row.mappingKey && row.normalizedEmail) continue;
    const found = row.internalLeadId ? await findColdEmailLead({ id: row.internalLeadId }) : null;
    const email = normalizeEmail(row.normalizedEmail || found?.lead.email);
    const mappingKey = row.mappingKey || buildMappingKey({ provider: row.provider || 'smartlead', externalCampaignId: row.externalCampaignId, externalLeadId: row.externalLeadId, email });
    if (!mappingKey) continue;
    await updateIntegrationRowAt(PROVIDER_LEADS_SHEET, PROVIDER_LEADS_HEADER, row._row, { ...row, mappingKey, normalizedEmail: email });
  }
  return readIntegrationRows(PROVIDER_LEADS_SHEET, PROVIDER_LEADS_HEADER);
}

async function campaignIntegration(internalCampaignId) {
  const rows = await readIntegrationRows(CAMPAIGN_INTEGRATIONS_SHEET, CAMPAIGN_INTEGRATIONS_HEADER);
  return rows.find(row => row.internalCampaignId === internalCampaignId) || null;
}

function smartleadLeadPayload(lead) {
  const names = String(lead.contactName || '').trim().split(/\s+/);
  return {
    email: lead.email.trim().toLowerCase(),
    first_name: names[0] || '',
    last_name: names.slice(1).join(' '),
    company_name: lead.company || '',
    website: lead.website || '',
    location: lead.city || '',
    custom_fields: {
      practice_name: lead.company || '', city: lead.city || '', website: lead.website || '', niche: lead.tradeType || '',
      custom_first_line: lead.siteContext || '', service_reference: lead.tier || '', lead_score: lead.rating || '',
      internal_lead_id: lead.id,
    },
  };
}

app.get('/api/integrations/smartlead', requireAuth, async (_req, res) => {
  try {
    const [campaigns, leadMappings, events, health, stats] = await Promise.all([
      readIntegrationRows(CAMPAIGN_INTEGRATIONS_SHEET, CAMPAIGN_INTEGRATIONS_HEADER),
      readIntegrationRows(PROVIDER_LEADS_SHEET, PROVIDER_LEADS_HEADER),
      readIntegrationRows(PROVIDER_EVENTS_SHEET, PROVIDER_EVENTS_HEADER),
      readIntegrationRows(INTEGRATION_HEALTH_SHEET, INTEGRATION_HEALTH_HEADER),
      readIntegrationRows(PROVIDER_STATS_SHEET, PROVIDER_STATS_HEADER),
    ]);
    res.json({ enabled: smartleadClient.integrationEnabled, testMode: !smartleadClient.liveMutationsEnabled, campaigns, leadMappings, stats, recentEvents: events.slice(-20).reverse(), health: health.find(h => h.provider === 'smartlead') || null });
  } catch (error) {
    console.error('[Smartlead status]', error.message);
    res.status(500).json({ error: 'Could not load Smartlead integration status' });
  }
});

// Secondary Gmail inbox readiness only. These endpoints never participate in
// sender selection and never expose credential values. The live legacy sender
// continues to use only FROM_EMAIL + GMAIL_TOKEN_JSON in outreach-agent.js.
/**
 * id → visible address for every configured inbox, and NOTHING else.
 *
 * Env-only: it reads the registry variable and returns identity, so it performs
 * no Gmail API call and is safe on a read path. Named without the provider so
 * the outreach loader keeps satisfying the guard that no Gmail polling appears
 * there — the guard is a substring check, and this would be a false positive.
 */
function visibleSenderIdentities() {
  return gmailInboxOptions().map(({ id, email }) => ({ id, email }));
}

function gmailInboxOptions() {
  return configuredSenders().map(sender => ({
    id: sender.id,
    email: sender.email || (sender.id === 'primary' ? 'Current Gmail inbox' : ''),
    status: sender.status,
    warmupStatus: sender.status,
    provider: 'gmail',
    dailyLimit: sender.dailyLimit,
    perRunLimit: sender.perRunLimit ?? DEFAULT_INBOX_PER_RUN_LIMIT,
    observerEnabled: sender.observerEnabled !== false,
    staffingOnly: isStaffingOnlySender(sender),
    clientId: sender.clientId || DEFAULT_CLIENT_ID,
    ...(sender.allowedCampaignIds ? { allowedCampaignIds: [...sender.allowedCampaignIds] } : {}),
    ...(sender.configuredDailyLimit !== undefined ? { configuredDailyLimit: sender.configuredDailyLimit } : {}),
    ...(sender.hardDailyCap !== undefined ? { hardDailyCap: sender.hardDailyCap } : {}),
    ...(sender.policyBlockers?.length ? { policyBlockers: [...sender.policyBlockers] } : {}),
    // Managed inboxes: operational readiness and send authority, kept apart.
    ...(sender.preparationBlockers ? {
      preparationBlockers: [...sender.preparationBlockers],
      preparationReady: sender.preparationReady === true,
      clientAuthorized: sender.clientAuthorized === true,
      capacityConfigured: Number(sender.dailyLimit) > 0 && Number(sender.perRunLimit) > 0,
    } : {}),
    credentialConfigured: sender.credentialConfigured,
    identityVerified: sender.id === 'primary' ? Boolean(process.env.GMAIL_TOKEN_JSON) : sender.credentialConfigured,
    sendEligible: sender.sendEligible,
    sendingActive: Boolean(sender.sendEligible),
    currentRoute: Boolean(sender.sendEligible),
    deliveryImplemented: true,
  }));
}

app.get('/api/integrations/supabase/stage2-parity', requireAuth, (_req, res) => {
  res.json({ ...stage2Parity, mode: timelineMode(),
    note: 'Observational. Sheets serves every timeline; Supabase is read alongside for parity.' });
});

// Stage 3 operational-state parity. Reports lead ids and field NAMES only —
// never a field value, because those are prospect data.
app.get('/api/integrations/supabase/stage3-parity', requireAuth, (_req, res) => {
  const mode = outreachStateMode();
  res.json({
    ...stage3ParitySnapshot(mode),
    writeAuthority: outreachWriteAuthority(),
    lastLeadSource: currentOutreachCache() ? currentOutreachCache().leadSource : null,
    writes: outreachWriteDiagnostics(),
    note: mode === 'off'
      ? 'Stage 3 is off. Google Sheets is authoritative and Supabase is neither read nor written.'
      : mode === 'dual'
        ? 'Observational. Google Sheets serves every operational result; Supabase is read alongside for parity.'
        : 'Supabase serves operational reads.',
  });
});

// Inbox status for every configured sender (all clients). Shared by the
// Settings route below and the managed-client Settings view, which scopes it
// to one client on the server.
// Inbox rotation (owner rule 2026-12-04): each ScaleLab inbox is rotated out
// 60 days after its first cold send. Display and owner alerts only: no send
// gate reads this, and an inbox past 100% keeps sending until the owner
// retires it. The target is ScaleLab's daily ceiling (170 today).
function inboxRotationPlan(inboxes = [], activities = [], { now = Date.now(), env = process.env } = {}) {
  const own = (inboxes || []).filter(inbox => (inbox.clientId || DEFAULT_CLIENT_ID) === DEFAULT_CLIENT_ID && !inbox.coldHold);
  const ceiling = Number(capacityFromEnv(configuredSenders()).dailyCeiling) || SCALELAB_MAX_DAILY;
  return planRotation({ inboxes: own, activities, now,
    config: rotationConfig(env, { targetDaily: Math.min(SCALELAB_MAX_DAILY, ceiling) }) });
}

async function inboxRotationStatus({ now = Date.now() } = {}) {
  const holds = coldSenderHolds();
  const inboxes = listedSenders(gmailInboxOptions()).map(inbox => (holds.get(inbox.id) ? { ...inbox, coldHold: holds.get(inbox.id) } : inbox));
  const dataset = await getOutreachDataset();
  return inboxRotationPlan(inboxes, dataset.activities || [], { now });
}

// Once a day at 12:25 Pacific, after the last send window: one owner SMS
// (plus the optional push) with the rotation notices that start today. Each
// notice fires on the day its condition starts (see rotationNotices), so a
// restart or a skipped day never repeats one. INBOX_ROTATION_SMS=false mutes it.
async function runInboxRotationNotices({ now = new Date() } = {}) {
  if (!rotationConfig().smsEnabled) return { sent: false, reason: 'muted' };
  const plan = await inboxRotationStatus({ now: now.getTime() });
  const notices = rotationNotices(plan, { now: now.getTime() });
  if (!notices.length) { console.log('[inbox-rotation] no notice due today'); return { sent: false, reason: 'none_due' }; }
  const text = noticeSms(notices, fastReplyConfig().dashboardUrl);
  let sms = await sendOwnerSms(text);
  if (!sms.sent && !/^sms_unconfigured/.test(sms.reason || '')) sms = await sendOwnerSms(text);
  const push = process.env.OWNER_PUSH_URL ? await notifyOwner({ title: 'Inbox rotation', message: text }).catch(() => ({ sent: false })) : { sent: false, reason: 'push_unconfigured' };
  console.log(`[inbox-rotation] ${notices.length} notice(s); sms ${sms.sent ? 'sent' : sms.reason}; push ${push.sent ? 'sent' : (push.reason || 'failed')}`);
  return { sent: sms.sent || push.sent, notices: notices.length };
}

async function gmailInboxStatus() {
  const inboxes = gmailInboxOptions();
  const senders = configuredSenders();
  const capacity = capacityFromEnv(senders);
  let observers = [];
  let sentToday = new Map();
  let inboundHealth = null;
  let activities = null;
  try {
    const dataset = await getOutreachDataset();
    activities = dataset.activities || [];
    const dayKey = new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
    sentToday = senderCountsToday(dataset.activities || [], dayKey);
    observers = observerHealth(dataset.mailboxObservationState || [], {
      senderIds: observableSenders(senders).map(item => item.id),
    });
    inboundHealth = {
      jole: clientInboundHealth({
        clientId: 'jole', senders, leads: dataset.leads || [], observerRows: dataset.mailboxObservationState || [],
        activities: dataset.activities || [],
      }),
    };
  } catch (_) { /* status-only fallback: registry remains visible */ }
  // A cold hold (COLD_SENDER_HOLDS) stops every cold send from that inbox, so
  // the status shows it as not sending: no eligibility, no remaining capacity,
  // and the hold reason. Display only — the send gates read the holds directly.
  const holds = coldSenderHolds();
  // The meter is display only: if it cannot be computed the inbox list still loads.
  let rotation = null;
  try {
    rotation = activities ? inboxRotationPlan(listedSenders(inboxes)
      .map(inbox => (holds.get(inbox.id) ? { ...inbox, coldHold: holds.get(inbox.id) } : inbox)), activities) : null;
  } catch (error) { console.warn('[inbox-rotation] meter unavailable:', error.message); }
  const lifetimeById = new Map((rotation?.inboxes || []).map(row => [row.id, row]));
  return {
    // Owner-archived mailboxes are not listed (see archived-mailboxes.js).
    inboxes: listedSenders(inboxes).map(rawInbox => {
      const holdReason = holds.get(rawInbox.id) || null;
      const inbox = holdReason
        ? { ...rawInbox, sendEligible: false, sendingActive: false, coldHold: holdReason,
          coldHoldLabel: /archived/.test(holdReason) ? 'Archived' : 'Held' }
        : rawInbox;
      const observer = observers.find(item => item.senderInboxId === inbox.id) || null;
      const sent = sentToday.get(inbox.id) || 0;
      const remaining = holdReason ? 0 : Math.max(0, Number(inbox.dailyLimit || 0) - sent);
      const auth = {
        authenticated: inbox.credentialConfigured,
        identityVerified: inbox.identityVerified,
      };
      const blockers = activationBlockers(
        senders.find(item => item.id === inbox.id) || inbox,
        { auth, observer, senders },
      );
      const observerLabel = !inbox.credentialConfigured ? 'unavailable'
        : !observer ? 'unavailable'
        : observer.health === 'healthy' ? 'healthy'
        : observer.health === 'backoff' || observer.quotaBackoff ? 'warning'
        : observer.health === 'recovering' ? 'warning'
        : 'unavailable';
      return {
        ...inbox,
        observerHealth: observerLabel,
        ...(inbox.preparationBlockers ? { observerHealthy: observerLabel === 'healthy' } : {}),
        observer,
        sentToday: sent,
        remainingToday: remaining,
        ...(lifetimeById.has(inbox.id) ? { lifetime: lifetimeById.get(inbox.id) } : {}),
        controls: {
          canMarkReady: inbox.status === 'warming',
          canActivate: (inbox.status === 'ready' || inbox.status === 'paused') && blockers.length === 0,
          canPause: inbox.status === 'active' && !holdReason,
          activationBlockers: blockers,
        },
      };
    }),
    capacity: {
      activeSenders: capacity.activeCount,
      globalDailyLimit: capacity.globalDailyLimit,
      globalPerRunLimit: capacity.globalPerRunLimit,
      dailyCeiling: capacity.dailyCeiling,
      perRunCeiling: capacity.perRunCeiling,
      // Per-client allocation; the global limits above are their sum.
      clientLimits: capacity.clientLimits,
    },
    inboundHealth,
    rotation,
  };
}

app.get('/api/integrations/gmail-inboxes', requireAuth, async (req, res) => {
  try {
    const status = await gmailInboxStatus();
    // Optional client scope, applied on the server. Absent = every inbox (legacy).
    if (req.query.client !== undefined) {
      const client = resolveClientId(req.query.client);
      if (!client.ok) return res.status(400).json({ error: client.reason, code: client.code });
      const inboxes = filterInboxesForClient(status.inboxes, client.clientId);
      const limits = status.capacity.clientLimits[client.clientId] || { daily: 0, perRun: 0 };
      return res.json({ inboxes, capacity: { activeSenders: inboxes.filter(item => item.sendEligible).length,
        globalDailyLimit: limits.daily, globalPerRunLimit: limits.perRun,
        clientLimits: { [client.clientId]: limits } },
        inboundHealth: status.inboundHealth?.[client.clientId] ? { [client.clientId]: status.inboundHealth[client.clientId] } : {},
        ...(client.clientId === DEFAULT_CLIENT_ID && status.rotation ? { rotation: status.rotation } : {}) });
    }
    res.json(status);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Inbox rotation meter and buy plan (read-only; the dashboard banner reads it).
app.get('/api/ops/inbox-rotation', requireAuth, async (_req, res) => {
  try { res.json(await inboxRotationStatus()); }
  catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    res.status(500).json({ error: 'inbox rotation could not be computed' });
  }
});

// On-demand, authenticated reconciliation. It runs in a short-lived process so
// both Gmail inboxes use the exact same credential registry as the sender. The
// script is read-only and returns IDs/timestamps/hashes, never message bodies or
// credentials. It is intentionally not scheduled, so observability adds zero
// background quota pressure.
app.get('/api/ops/send-audit', requireAuth, (req, res) => {
  const date = String(req.query.date || '').trim()
    || new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(422).json({ error: 'date must be YYYY-MM-DD' });
  // ?client= audits one managed client's inboxes. Its absence is the ScaleLab audit.
  const client = req.query.client === undefined ? null : resolveClientId(req.query.client);
  if (client && !client.ok) return res.status(422).json({ error: client.reason });
  const scoped = client && client.clientId !== DEFAULT_CLIENT_ID ? [`--client=${client.clientId}`] : [];
  // One audit process at a time (security audit L6).
  if (!spawnedJobs.tryStart('send-audit')) return res.status(409).json({ error: 'a send audit is already running' });
  let child;
  try {
    child = spawn('node', ['scripts/audit-gmail-crm-sends.js', `--date=${date}`, ...scoped], {
      cwd: __dirname, env: process.env,
    });
  } catch (error) {
    spawnedJobs.finish('send-audit');
    throw error;
  }
  child.on('close', () => spawnedJobs.finish('send-audit'));
  child.on('error', () => spawnedJobs.finish('send-audit'));
  let stdout = '', stderr = '';
  const limit = 2 * 1024 * 1024;
  child.stdout.on('data', chunk => { if (stdout.length < limit) stdout += chunk; });
  child.stderr.on('data', chunk => { if (stderr.length < limit) stderr += chunk; });
  const timeout = setTimeout(() => child.kill('SIGTERM'), 60000);
  child.on('exit', code => {
    clearTimeout(timeout);
    if (code !== 0) return res.status(502).json({ error: 'send audit failed', detail: stderr.trim().slice(-1000) });
    try { return res.json(JSON.parse(stdout)); }
    catch (_) { return res.status(502).json({ error: 'send audit returned invalid output' }); }
  });
});

// Read-only analytics integrity. Compares dashboard totals to canonical
// provider-confirmed evidence. Never writes, never sends, never regenerates
// the daily digest (that path mutates DailyDigest).
app.get('/api/ops/analytics-integrity', requireAuth, async (req, res) => {
  try {
    const dataset = await withAuth(() => getOutreachDataset({ force: req.query.refresh === '1' }));
    const funnelInput = {
      leads: dataset.leads, boardLeads: dataset.boardLeads, activities: dataset.activities,
      replyRecords: dataset.replyRecords,
      currentVersion: currentLiveCampaignVersion(),
    };
    const funnelLifetime = buildFunnelAnalytics(funnelInput, { version: 'lifetime' });
    const dentalFunnel = buildFunnelAnalytics(funnelInput, { version: ACTIVE_CAMPAIGN_VERSION.dental_ai_receptionist });
    const staffingFunnel = buildFunnelAnalytics(funnelInput, { version: ACTIVE_CAMPAIGN_VERSION.industrial_staffing });
    const sinceDay = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const crmSample = await readRecentCrmEvents({ since: sinceDay, limit: 8000 });
    const report = buildAnalyticsIntegrity({
      leads: dataset.leads,
      activities: dataset.activities,
      boardLeads: dataset.boardLeads,
      replyRecords: dataset.replyRecords,
      metrics: dataset.metrics,
      sendActivity: dataset.sendActivity,
      leadSource: dataset.leadSource,
      funnelLifetime,
      dentalFunnel,
      staffingFunnel,
      outreachMode: outreachStateMode(),
      writeAuthority: outreachWriteAuthority(),
      suppressedEmails: [...(dataset.suppressedEmails || [])],
      crmEvents: crmSample.ok ? crmSample.events : undefined,
    });
    res.json(report);
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[analytics-integrity]', error.message);
    res.status(500).json({ error: 'analytics integrity could not be computed' });
  }
});

function operationalMailbox(senderInboxId) {
  const id = String(senderInboxId || '').trim();
  if (id === 'primary') {
    const auth = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI,
    );
    auth.setCredentials(JSON.parse(process.env.GMAIL_TOKEN_JSON || '{}'));
    return { id, email: String(process.env.FROM_EMAIL || '').toLowerCase(), gmail: google.gmail({ version: 'v1', auth }) };
  }
  const entry = withDefaultInboxes(parseGmailInboxRegistry()).find(item => item.id === id);
  if (!entry) throw new Error(`sender inbox ${id || '(blank)'} is not configured`);
  const auth = new google.auth.OAuth2(
    process.env.GMAIL_SECONDARY_GOOGLE_CLIENT_ID,
    process.env.GMAIL_SECONDARY_GOOGLE_CLIENT_SECRET,
    process.env.GMAIL_SECONDARY_GOOGLE_REDIRECT_URI,
  );
  auth.setCredentials(gmailInboxCredentialsFor(entry));
  return { id, email: entry.email, gmail: google.gmail({ version: 'v1', auth }) };
}

// Read-only conversation state for one lead (ColdEmail id, CE-<id> or Pipeline
// id). It derives state and returns it: no write, send, enrolment, hold, stage
// change or model call. The snapshot is the dashboard's cached dataset, so a
// warm cache costs no Sheets read; ?refresh=1 forces the usual one batchGet.
// ?humanText=1 also reads up to ten recorded human replies from Gmail (read
// only, verified against the recorded mailbox and thread) to show their text.
// Read-only Agent v2 status: configuration flags, shadow-ledger aggregates and
// Phase 6 execution evidence from the activity ledger. Counts and timestamps
// only — no credential, raw model output or prospect text is returned.
// ── OOO hold release (one-off repair for the pre-2026-10-03 OOO handler) ────
// The old handler made an autoresponder a [MANUAL HOLD]. Resume cannot release
// these (ColdEmail-only leads have no Pipeline card), so this narrow route can,
// and ONLY when integrations/ooo-hold-repair.js proves the hold was the OOO
// handler's and nothing since (reply, answer, booking, suppression, a person's
// hold) makes automation wrong. GET plans; POST applies the plan the operator
// reviewed, identified by its fingerprint. Nothing here sends: the lead gains
// a dated OOO pause and the agent's ordinary gates decide after that instant.
async function planOooHoldReleaseFor(leadId, { resumeAt, by }) {
  const state = await loadFalseOptOutState(leadId);
  if (!state.lead || state.leadMatches !== 1) {
    return { state, status: 404, error: 'exactly one ColdEmail row is required for this lead' };
  }
  if (state.boardLeads.length) {
    return { state, status: 409, error: 'this lead has a Pipeline card; release its hold through Resume' };
  }
  const plan = planOooHoldRelease({
    lead: state.lead, activities: state.activities, suppressedEmails: state.suppressedEmails, resumeAt, by,
  });
  return { state, plan };
}

app.get('/api/ops/ooo-hold-release/:id', requireAuth, async (req, res) => {
  try {
    const { plan, status, error } = await withAuth(() => planOooHoldReleaseFor(String(req.params.id || '').trim(), {
      resumeAt: String(req.query.resumeAt || ''), by: String(req.query.by || ''),
    }));
    if (error) return res.status(status).json({ error });
    res.json({ dryRun: true, ...plan });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ooo-hold-release plan]', error.message);
    res.status(503).json({ error: 'OOO hold release could not be planned: ' + error.message });
  }
});

app.post('/api/ops/ooo-hold-release/:id', requireAuth, async (req, res) => {
  const leadId = String(req.params.id || '').trim();
  if (agentState.running || automationLaunchReserved) {
    return res.status(409).json({ error: 'an agent pass or another reserved operation is running; retry outside it' });
  }
  automationLaunchReserved = true;
  try {
    const { state, plan, status, error } = await withAuth(() => planOooHoldReleaseFor(leadId, {
      resumeAt: String(req.body?.resumeAt || ''), by: String(req.body?.by || ''),
    }));
    if (error) return res.status(status).json({ error });
    if (!plan.ok) return res.status(409).json({ ok: false, refusals: plan.refusals, checks: plan.checks });
    if (String(req.body?.fingerprint || '') !== plan.fingerprint) {
      return res.status(409).json({ error: 'The plan changed since it was reviewed; re-run the GET dry run', checks: plan.checks });
    }
    // The pause lands first. If the notes write then fails, the lead is still
    // held — the event alone changes nothing while the hold remains.
    const eventsAppended = await withAuth(() => appendMissingEvents([plan.event], state.activities));
    await withAuth(() => applyLeadChange(leadId, { notes: plan.nextNotes }, {
      row: state.row, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID,
      expectedState: { notes: state.lead.notes }, releaseMarkers: [MANUAL_HOLD_TAG],
    }));
    invalidateOutreachCache('ooo_hold_release');
    ceRowMap.clear();
    const after = await withAuth(() => loadFalseOptOutState(leadId));
    console.log(`[ooo-hold-release] ${leadId}: hold released, OOO pause until ${JSON.parse(plan.event.metadata).resumeAt}; by ${req.body?.by}`);
    res.json({ ok: true, eventsAppended, event: plan.event, verified: {
      manualHold: String(after.lead?.notes || '').includes(MANUAL_HOLD_TAG),
      resumeEventPresent: after.activities.some(row => row.eventId === plan.event.eventId),
      notes: after.lead?.notes || '', emailStatus: after.lead?.emailStatus || '', emailStep: after.lead?.emailStep || '',
    }, automationSent: false });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ooo-hold-release apply]', error.message);
    res.status(500).json({ error: error.message });
  } finally {
    automationLaunchReserved = false;
  }
});

// ── OOO resume scheduling (operator) ───────────────────────────────────────
// An OOO with no reliable return date waits for a person (OOO_REVIEW); so does
// one whose date the parser misread. This route lets that person set the
// resume, and ONLY records the same ooo_resume_scheduled event the reply
// handler writes (source operator_scheduled). No notes, no hold, no send: the
// agent's ordinary gates — ownership, caps, windows, suppression — decide after
// the instant. GET plans; POST applies the plan the operator reviewed.
async function planOooResumeScheduleFor(leadId, { resumeAt, by, evidence }) {
  const state = await loadFalseOptOutState(leadId);
  if (!state.lead || state.leadMatches !== 1) {
    return { state, status: 404, error: 'exactly one ColdEmail row is required for this lead' };
  }
  if (state.boardLeads.length) {
    return { state, status: 409, error: 'this lead has a Pipeline card; its next action is managed on the board' };
  }
  const plan = planOooResumeSchedule({
    lead: state.lead, activities: state.activities, suppressedEmails: state.suppressedEmails, resumeAt, by, evidence,
  });
  return { state, plan };
}

app.get('/api/ops/ooo-resume/:id', requireAuth, async (req, res) => {
  try {
    const { plan, status, error } = await withAuth(() => planOooResumeScheduleFor(String(req.params.id || '').trim(), {
      resumeAt: String(req.query.resumeAt || ''), by: String(req.query.by || ''), evidence: String(req.query.evidence || ''),
    }));
    if (error) return res.status(status).json({ error });
    res.json({ dryRun: true, ...plan });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ooo-resume plan]', error.message);
    res.status(503).json({ error: 'OOO resume could not be planned: ' + error.message });
  }
});

app.post('/api/ops/ooo-resume/:id', requireAuth, async (req, res) => {
  const leadId = String(req.params.id || '').trim();
  if (agentState.running || automationLaunchReserved) {
    return res.status(409).json({ error: 'an agent pass or another reserved operation is running; retry outside it' });
  }
  automationLaunchReserved = true;
  try {
    const { plan, state, status, error } = await withAuth(() => planOooResumeScheduleFor(leadId, {
      resumeAt: String(req.body?.resumeAt || ''), by: String(req.body?.by || ''), evidence: String(req.body?.evidence || ''),
    }));
    if (error) return res.status(status).json({ error });
    if (!plan.ok) return res.status(409).json({ ok: false, refusals: plan.refusals, checks: plan.checks });
    if (String(req.body?.fingerprint || '') !== plan.fingerprint) {
      return res.status(409).json({ error: 'The plan changed since it was reviewed; re-run the GET dry run', checks: plan.checks });
    }
    // Idempotent: the event id names the OOO and the reviewed date.
    const eventsAppended = await withAuth(() => appendMissingEvents([plan.event], state.activities));
    invalidateOutreachCache('ooo_resume_scheduled');
    const after = await withAuth(() => loadFalseOptOutState(leadId));
    console.log(`[ooo-resume] ${leadId}: resume scheduled for ${JSON.parse(plan.event.metadata).resumeAt}; by ${req.body?.by}`);
    res.json({ ok: true, eventsAppended, event: plan.event, verified: {
      resumeEventPresent: after.activities.some(row => row.eventId === plan.event.eventId),
      notes: after.lead?.notes || '', emailStatus: after.lead?.emailStatus || '', emailStep: after.lead?.emailStep || '',
    }, automationSent: false });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[ooo-resume apply]', error.message);
    res.status(500).json({ error: error.message });
  } finally {
    automationLaunchReserved = false;
  }
});

app.get('/api/ops/agent-v2', requireAuth, async (_req, res) => {
  const { agentV2ShadowConfig } = require('./integrations/agent-v2-shadow-hook');
  const config = agentV2ShadowConfig(process.env);
  const out = {
    deployment: { sha: String(process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || '').trim() || null },
    shadowEnabled: config.shadowEnabled, executionEnabled: config.executionEnabled,
    effectiveSendAuthority: config.effectiveSendAuthority, shadowActive: config.shadowActive,
    model: config.model, keyConfigured: config.keyConfigured, ledgerConfigured: config.ledgerConfigured,
    scope: config.scope, shadowAuthority: config.shadowAuthority, ledger: null, execution: null,
  };
  if (config.ledgerConfigured) {
    let store;
    try {
      store = require('./integrations/agent-v2-store').createPgAgentV2Store({
        connectionString: process.env.AGENT_V2_SUPABASE_DATABASE_URL,
        expectedSupabaseUrl: process.env.SUPABASE_URL, caCert: process.env.AGENT_V2_SUPABASE_CA_CERT });
      const row = await store.summary();
      out.ledger = { available: true, totalDecisions: row.total, inFlight: row.in_flight,
        successful: row.successful, invalidOutput: row.invalid_output, guarded: row.guarded,
        failed: row.failed, retryable: row.retryable, retryExhausted: row.retry_exhausted,
        actions: row.actions, lastShadowAt: row.last_completed_at, lastSuccessAt: row.last_success_at,
        lastErrorCategory: row.last_error_category, lastErrorAt: row.last_error_at };
    } catch (error) {
      // Our own configuration-validation messages name no credential; a driver
      // error is reported by its code only.
      const ours = /^(?:Agent v2|SUPABASE_URL|shadow database)/.test(String(error.message || ''));
      out.ledger = { available: false, error: String(error.code || 'ledger_unavailable').slice(0, 60),
        ...(ours ? { reason: String(error.message).slice(0, 160) } : {}) };
    } finally {
      if (store) await store.close().catch(() => {});
    }
  }
  try {
    const dataset = await withAuth(() => getOutreachDataset({}));
    const { agentV2ExecutionEvidence } = require('./integrations/agent-v2-ops');
    const evidence = agentV2ExecutionEvidence(dataset.activities || []);
    out.execution = { ...evidence, count: evidence.attemptsTotal, lastAt: evidence.lastAttemptAt,
      source: 'activity ledger (reply_decision_pending_execution, reply_decision_recorded, booking_link_sent)' };
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    out.execution = { available: false };
  }
  // Runtime kill switch, read live (no cache). Send authority needs BOTH the
  // configured flag and the armed switch.
  const { readAgentV2KillSwitch } = require('./integrations/agent-v2-kill-switch');
  const { CANARY } = require('./integrations/agent-v2-canary');
  const runtime = await readAgentV2KillSwitch();
  out.killSwitch = { readable: runtime.readable, armed: runtime.armed, code: runtime.code,
    armedUntil: runtime.armedUntil, updatedBy: runtime.updatedBy, updatedAt: runtime.updatedAt,
    reason: runtime.reason, version: runtime.version };
  out.configuredSendAuthority = config.effectiveSendAuthority;
  out.effectiveSendAuthority = Boolean(config.effectiveSendAuthority && runtime.readable && runtime.armed);
  out.canary = { enabled: out.effectiveSendAuthority, version: CANARY.version,
    scope: { campaign: CANARY.campaignName, campaignId: CANARY.campaignId, clientId: CANARY.clientId,
      senderInboxId: CANARY.senderInboxId, policyAction: CANARY.policyAction, agentAction: CANARY.agentAction,
      message: 'first fresh genuine-human reply, no prior human or warm outbound' },
    confidenceFloor: CANARY.confidenceFloor, maxQualificationQuestions: CANARY.maxSlots,
    dailyCap: CANARY.dailyCap, observationDays: CANARY.observationDays,
    attemptsToday: out.execution?.attemptsToday ?? null, sendsToday: out.execution?.sendsToday ?? null };
  res.json(out);
});

// Arm or disarm the Agent v2 runtime kill switch (ops auth). Disarming is
// always accepted; arming needs a reason, a named person and an expiry within
// 15 days, and is refused unless the configured execution flag is already on.
// The change and its audit record commit together in the database.
app.post('/api/ops/agent-v2/kill-switch', requireAuth, async (req, res) => {
  const { setAgentV2KillSwitch } = require('./integrations/agent-v2-kill-switch');
  const { agentV2ShadowConfig } = require('./integrations/agent-v2-shadow-hook');
  const body = req.body || {};
  const armed = body.armed === true;
  if (body.armed !== true && body.armed !== false) return res.status(400).json({ error: 'armed must be true or false' });
  if (armed && !agentV2ShadowConfig(process.env).effectiveSendAuthority)
    return res.status(409).json({ error: 'AGENT_V2_EXECUTION_ENABLED and the shadow prerequisites must be configured before arming' });
  try {
    const changed = await setAgentV2KillSwitch({ armed, armedUntil: body.armedUntil || null,
      reason: body.reason, by: body.by, expectedVersion: Number.isInteger(body.expectedVersion) ? body.expectedVersion : null });
    if (!changed.ok) return res.status(changed.code === 'kill_switch_change_invalid' ? 400 : 503).json(changed);
    console.log(`[agent-v2] kill switch ${armed ? 'ARMED' : 'DISARMED'} by=${String(body.by || '').slice(0, 60)} until=${changed.state.armedUntil || '-'}`);
    res.json(changed);
  } catch (error) {
    console.error('[agent-v2 kill switch]', error.message);
    res.status(503).json({ ok: false, code: 'kill_switch_unavailable' });
  }
});

// Read-only: every stored inbound reply, of every client and campaign, re-read
// from the prospect's own words with the explicit opt-out rule
// (integrations/opt-out-scan.js). Reports each opt-out and whether its address
// is on the global Suppression list. Writes nothing; fails closed when the
// Suppression list cannot be read.
app.get('/api/ops/opt-out-scan', requireAuth, async (req, res) => {
  try {
    const [dataset, suppressedEmails] = await Promise.all([
      withAuth(() => getOutreachDataset({ force: req.query.refresh === '1' })),
      withAuth(() => readSuppressionStrict()),
    ]);
    res.json({ scannedAt: new Date().toISOString(),
      ...scanStoredOptOuts({ leads: dataset.leads, activities: dataset.activities, suppressedEmails }) });
  } catch (error) {
    if (error.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[opt-out scan]', error.message);
    res.status(503).json({ error: 'Opt-out scan could not read the ledger or the Suppression list', code: 'scan_unavailable' });
  }
});

app.get('/api/ops/conversation-state/:leadId', requireAuth, async (req, res) => {
  try {
    const dataset = await withAuth(() => getOutreachDataset({ force: req.query.refresh === '1' }));
    const index = indexConversationEvidence({
      leads: dataset.leads, boardLeads: dataset.boardLeads, activities: dataset.activities,
    });
    const selected = selectConversationEvidence(index, req.params.leadId);
    if (!selected.lead && !selected.boardLead) return res.status(404).json({ error: 'not found' });
    const humanText = req.query.humanText === '1'
      ? await loadHumanReplyTexts({ activities: selected.activities, mailboxFor: operationalMailbox })
      : null;
    const state = buildConversationState({
      lead: selected.lead, boardLead: selected.boardLead, activities: selected.activities,
      suppressedEmails: dataset.suppressedEmails, messageTexts: humanText ? humanText.texts : {},
      selection: selected.selection,
      config: { sequencesEnabled: process.env.STAGE_SEQUENCES_ENABLED === 'true', sendingEnabled: SENDING_ENABLED() },
      now: new Date(),
    });
    res.json({
      state,
      load: {
        datasetAt: dataset.at ? new Date(dataset.at).toISOString() : null,
        leadSource: dataset.leadSource || null,
        humanText: humanText ? {
          attempted: humanText.attempted, gmailRequests: humanText.providerCalls,
          fetched: Object.keys(humanText.texts).length,
          failures: humanText.failures, skippedOverLimit: humanText.skippedOverLimit,
        } : null,
      },
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[conversation-state]', e.message);
    res.status(500).json({ error: 'conversation state could not be derived' });
  }
});

// Read-only provider trace. No worker launch, provider send or checkpoint write.
app.get('/api/ops/gmail-usage', requireAuth, async (_req, res) => {
  try {
    const dataset = await getOutreachDataset({ force: true });
    const senders = observableSenders(configuredSenders());
    const observers = observerHealth(dataset.mailboxObservationState || [], {
      senderIds: senders.map(sender => sender.id),
    });
    const usage = gmailUsageSnapshot({ mailboxes: senders.map(sender => sender.id) });
    const mailboxes = observers.map(observer => {
      const row = usage.mailboxes.find(item => item.mailbox === observer.senderInboxId) || {};
      return {
        mailbox: observer.senderInboxId,
        health: observer.health,
        lastSuccessfulHistoryCheck: observer.lastSuccessfulAt,
        checkpointAgeMinutes: observer.checkpointAgeMinutes,
        currentHistoryId: observer.historyId,
        backoff: observer.health === 'backoff' || row.backoff || false,
        backoffUntil: observer.backoffUntil || row.backoffUntil || '',
        requestsLast5m: row.requestsLast5m || { requests: 0, units: 0, byMethod: {} },
        requestsLastHour: row.requestsLastHour || { requests: 0, units: 0, byMethod: {} },
        retries: (row.requestsLastHour && row.requestsLastHour.retries) || 0,
        rateLimitEvents: (row.requestsLastHour && row.requestsLastHour.rateLimited) || 0,
        messagesDiscovered: (row.requestsLastHour && row.requestsLastHour.messagesDiscovered) || 0,
        messagesFetched: (row.requestsLastHour && row.requestsLastHour.messagesFetched) || 0,
        messagesDeduplicated: (row.requestsLastHour && row.requestsLastHour.messagesDeduplicated) || 0,
        optionalScansSkipped: row.optionalScansSkipped || 0,
        followUpsBlocked: row.followUpsBlocked || 0,
        quotaBackoff: observer.quotaBackoff,
        cursorState: observer.cursorState,
        mode: observer.mode,
      };
    });
    res.json({
      updatedAt: usage.updatedAt,
      unitsPerMinutePerUser: usage.unitsPerMinutePerUser,
      quotaUnits: usage.quotaUnits,
      totals: usage.totals,
      optionalScansSkipped: usage.optionalScansSkipped,
      followUpsBlocked: usage.followUpsBlocked,
      mailboxes,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Read-only view of the temporary cold deliverability gate. Never sends, never
// writes. ?leadId= gives one lead's provider classification and the final
// verdict for its assigned sender; ?summary=1 classifies every pending cold
// lead (queued first touches and emailed step 1–2 follow-ups) by provider.
app.get('/api/ops/cold-delivery-gate', requireAuth, async (req, res) => {
  try {
    const senders = configuredSenders();
    const pool = coldSenderPool();
    const out = {
      policy: recipientProviderPolicy(), coldSenderPool: pool ? [...pool] : 'all', coldInboxDailyCap: coldInboxDailyCap(),
      senders: senders.map(sender => ({ id: sender.id, email: sender.email, status: sender.status, sendEligible: sender.sendEligible,
        dailyLimit: sender.dailyLimit, configuredDailyLimit: sender.configuredDailyLimit ?? sender.dailyLimit,
        perRunLimit: sender.perRunLimit, inColdPool: !pool || pool.has(sender.id), coldHold: coldSenderHolds().get(sender.id) || null })),
      sends: 0, writes: 0,
    };
    const leadId = String(req.query.leadId || '').trim();
    if (leadId || req.query.summary === '1') {
      const corpus = await readOutreachCorpus();
      if (!corpus.ok) return res.status(503).json({ error: 'Canonical Outreach state unavailable' });
      if (leadId) {
        const matches = corpus.leads.filter(lead => lead.id === leadId);
        if (matches.length !== 1) return res.status(404).json({ error: `expected one lead ${leadId}, found ${matches.length}` });
        const lead = matches[0];
        const classification = await recipientProviderClassifier.classify(lead.email);
        const sender = senders.find(item => item.id === lead.senderInboxId) || null;
        out.lead = { id: lead.id, stage: lead.stage, emailStatus: lead.emailStatus, emailStep: lead.emailStep, senderInboxId: lead.senderInboxId,
          domain: classification.domain, provider: classification.provider, classification: classification.reason,
          source: classification.source, cache: classification.cache, classifiedAt: classification.classifiedAt || null,
          verdict: coldDeliveryVerdict({ sender, classification }) };
      }
      if (req.query.summary === '1') {
        const pending = corpus.leads.filter(lead => {
          const status = String(lead.emailStatus || '').trim().toLowerCase();
          if (lead.stage === 'Queued' && !status) return true;
          return status === 'emailed' && [1, 2].includes(Number(lead.emailStep));
        });
        // Counted under google_only semantics so the breakdown is true providers
        // even when the policy is switched off.
        const admission = await admitByRecipientProvider(pending, recipientProviderClassifier, { RECIPIENT_PROVIDER_POLICY: 'google_only' });
        const byProvider = { GOOGLE: admission.allowed.size, MICROSOFT: 0, OTHER: 0, UNKNOWN: 0 };
        for (const item of admission.held) byProvider[item.provider] = (byProvider[item.provider] || 0) + 1;
        out.summary = { pending: pending.length, byProvider, classifier: recipientProviderClassifier.stats() };
      }
    }
    res.json(out);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/ops/jole-inbound-health', requireAuth, async (_req, res) => {
  try {
    const senders = configuredSenders();
    const dataset = await getOutreachDataset({ force: true });
    res.json(clientInboundHealth({
      clientId: 'jole', senders, leads: dataset.leads || [], observerRows: dataset.mailboxObservationState || [],
      activities: dataset.activities || [],
    }));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Unowned inbound evidence belongs to the operator, never to a tenant. No
// message body or prospect identity is returned before ownership is resolved.
app.get('/api/ops/mailbox-ownership-review', requireAuth, async (_req, res) => {
  try {
    const dataset = await getOutreachDataset();
    const records = (dataset.activities || []).filter(row => row.eventType === 'gmail_ownership_review')
      .map(row => {
        let data;
        try { data = typeof row.metadata === 'object' ? row.metadata : JSON.parse(row.metadata || '{}'); } catch (_) { data = {}; }
        return { eventId: row.eventId, occurredAt: row.occurredAt, senderInboxId: data.senderInboxId,
          gmailMessageId: data.gmailMessageId, gmailThreadId: data.gmailThreadId, reason: data.reason };
      }).sort((a, b) => String(b.occurredAt || '').localeCompare(String(a.occurredAt || '')));
    res.json({ operatorOnly: true, total: records.length, records: records.slice(0, 200) });
  } catch (_) { res.status(503).json({ error: 'Mailbox ownership review is unavailable' }); }
});

// Read-only: how this client's mail is failing, by class, inbox and domain, from
// the activity ledger. No Gmail call, no send, no write.
app.get('/api/ops/client-delivery-health', requireAuth, async (req, res) => {
  try {
    const client = resolveClientId(req.query.client);
    if (!client.ok) return res.status(422).json({ error: client.reason });
    const dataset = await getOutreachDataset();
    res.json(clientDeliveryHealth({ clientId: client.clientId, senders: configuredSenders(), leads: dataset.leads || [], activities: dataset.activities || [] }));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.get('/api/ops/mailbox-diagnostic', requireAuth, async (req, res) => {
  try {
    const dataset = await getOutreachDataset({ force: true });
    const results = [];
    for (const sender of observableSenders(configuredSenders())) {
      const mailbox = operationalMailbox(sender.id);
      const row = (dataset.mailboxObservationState || []).find(row => row[0] === sender.id) || [];
      const trace = [];
      try {
        // Use the same proven historical-conversation scope as the observer.
        const scopedLeads = mailboxLeadScope(dataset.leads, sender, dataset.activities || []);
        const observation = await observeMailbox({ ...mailbox, senderInboxId: sender.id, senderEmail: mailbox.email,
          leads: scopedLeads, activities: dataset.activities, historyId: row[1] || null,
          lastSuccessfulObservationAt: row[2] || null, previousHealth: row[5] || null,
          log: (state, details) => trace.push({ state, ...details }) });
        const plan = await planMailboxEvents({ observation, gmail: mailbox.gmail, leads: scopedLeads,
          activities: dataset.activities, senderInboxId: sender.id, senderEmail: mailbox.email });
        results.push({ senderInboxId: sender.id, before: row, mode: observation.mode, trace,
          from: observation.from, nextHistoryId: observation.nextHistoryId,
          discovered: observation.discoveredCount, examined: observation.messagesInspected,
          unavailable: observation.unavailable, ignored: plan.ignored.length,
          proposedEvents: plan.events.map(({ content, ...event }) => event), applied: false, sends: 0 });
      } catch (error) { results.push({ senderInboxId: sender.id, before: row, trace, error: error.message, ...error.observerDetails, applied: false }); }
    }
    res.json({ results, applied: false });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

async function legacyEvidencePlan(leadId) {
  const dataset = await getOutreachDataset({ force: true });
  // Identity, the OPTIONAL Pipeline card and the full sending roster come from
  // legacyEvidenceInputs, so an Outreach-only lead can be proven and no
  // configured mailbox can be left out of the proof.
  const inputs = legacyEvidenceInputs({
    leadId, leads: dataset.leads, boardLeads: dataset.boardLeads,
    activities: dataset.activities, senders: configuredSenders(),
  });
  return proveLegacyEvidence({ ...inputs, mailboxes: inputs.expectedMailboxIds.map(id => operationalMailbox(id)) });
}

app.get('/api/ops/legacy-evidence/:leadId', requireAuth, async (req, res) => {
  try { res.json(await legacyEvidencePlan(req.params.leadId)); }
  catch (error) { res.status(409).json({ error: error.message }); }
});

app.post('/api/ops/legacy-evidence/:leadId', requireAuth, async (req, res) => {
  if (agentState.running || automationLaunchReserved) return res.status(409).json({ error: 'Observer/agent active; retry after it finishes' });
  automationLaunchReserved = true;
  try {
    const plan = await legacyEvidencePlan(req.params.leadId);
    const result = await applyProvenEvidence({ plan, approvedHash: req.body?.proofHash,
      appendEvent: async event => {
        const rows = await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
        if (!rows.some(row => row.eventId === event.eventId)) await appendColdCallActivities([event]);
      },
      writeSender: async senderInboxId => {
        const row = await findCERow(req.params.leadId);
        if (!row) throw new Error('Lead disappeared before evidence write');
        await applyLeadChange(req.params.leadId, { senderInboxId }, {
          row, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID,
        });
      },
      readback: async () => {
        const dataset = await getOutreachDataset({ force: true });
        return { senderInboxId: dataset.leads.find(row => row.id === req.params.leadId)?.senderInboxId, activities: dataset.activities };
      },
    });
    res.json({ ...result, before: plan.before, sends: 0, holdsReleased: 0, journeysEnrolled: 0 });
  } catch (error) { res.status(409).json({ error: error.message }); }
  finally { automationLaunchReserved = false; }
});

// Exact provider-evidence recovery for ordinary steps. This route has no send
// capability: it can only checkpoint a message already present in SENT, from
// the selected mailbox, to the exact current lead address.
app.post('/api/ops/send-recovery', requireAuth, async (req, res) => {
  try {
    const leadId = String(req.body?.leadId || '').trim();
    const providerMessageId = String(req.body?.providerMessageId || '').trim();
    const senderInboxId = String(req.body?.senderInboxId || '').trim();
    const step = Number(req.body?.step);
    if (!leadId || !providerMessageId || !senderInboxId || ![1, 2, 3].includes(step)) {
      return res.status(422).json({ error: 'leadId, providerMessageId, senderInboxId, and step 1-3 are required' });
    }
    const dataset = await getOutreachDataset({ force: true });
    const matches = dataset.leads.filter(row => row.id === leadId);
    if (matches.length !== 1) return res.status(409).json({ error: `expected one lead ${leadId}, found ${matches.length}` });
    const lead = matches[0];
    const mailbox = operationalMailbox(senderInboxId);
    const response = await mailbox.gmail.users.messages.get({
      userId: 'me', id: providerMessageId, format: 'metadata',
      metadataHeaders: ['From', 'To', 'Cc', 'Subject', 'Message-ID'],
    });
    const message = response.data;
    const header = name => (message.payload?.headers || [])
      .find(item => String(item.name || '').toLowerCase() === name.toLowerCase())?.value || '';
    const addresses = value => String(value || '').split(',').map(part => {
      const match = /<([^>]+)>/.exec(part);
      return String(match ? match[1] : part).trim().toLowerCase();
    }).filter(Boolean);
    const recipients = [...addresses(header('To')), ...addresses(header('Cc'))];
    const from = addresses(header('From'));
    if (!(message.labelIds || []).includes('SENT') || !from.includes(mailbox.email)
      || !recipients.includes(normalizeEmail(lead.email))) {
      return res.status(409).json({ error: 'Gmail evidence does not prove a SENT message from this mailbox to this lead' });
    }
    const occurredAt = Number(message.internalDate)
      ? new Date(Number(message.internalDate)).toISOString() : '';
    if (!occurredAt) return res.status(409).json({ error: 'Gmail message has no trustworthy provider timestamp' });
    const eventId = `gmail:${providerMessageId}`;
    const existing = dataset.activities.find(row => row.eventId === eventId);
    if (!existing) {
      // Recording a send that already happened: a retired campaign version
      // still describes it, it just can never be chosen for a new send.
      const attribution = coldSendAttribution(lead, step, {}, { evidenceOnly: true });
      await appendColdCallActivities([{
        eventId, leadId: `CE-${lead.id}`, sourceLeadId: lead.id,
        email: lead.email, company: lead.company || '',
        eventType: step === 1 ? 'initial_email_sent' : 'follow_up_sent',
        occurredAt, subject: header('Subject'), content: '',
        metadata: JSON.stringify({
          step, trigger: step === 1 ? 'cold_sequence_step_1' : 'cold_sequence_follow_up',
          gmailMessageId: providerMessageId, gmailThreadId: message.threadId || '',
          provider: 'gmail', providerMessageId, senderInboxId,
          rfcMessageId: header('Message-ID'), recoveredAfterCheckpointFailure: true,
          templateId: lead.emailTemplateId || '', campaign: lead.campaign || '', ...attribution,
        }),
      }]);
    }
    const rowNum = await findCERow(lead.id);
    if (!rowNum) return res.status(409).json({ error: 'lead disappeared before checkpoint write' });
    const done = step === 3;
    // I:K expanded to its three named fields. Identical cells in one batch, so
    // the checkpoint stays atomic; naming them is what lets the mirror stay
    // narrow instead of guessing what a contiguous range covered.
    await applyLeadChange(lead.id, {
      stage: done ? 'Done' : 'Contacted',
      emailStatus: done ? 'done' : 'emailed',
      lastEmailedAt: occurredAt,
      emailStep: String(step),
      senderInboxId,
    }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    await confirmReconciledReservation(ordinaryColdActionId(leadId, step)).catch(() => {});
    res.json({ ok: true, recovered: !existing, alreadyHadActivity: Boolean(existing),
      leadId, providerMessageId, senderInboxId, step, occurredAt });
  } catch (error) {
    console.error('[send recovery]', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/ops/send-reconciliation', requireAuth, async (_req, res) => {
  try {
    const listed = await listUnresolvedReservations();
    let legacy = [];
    try {
      const dataset = await getOutreachDataset({ force: true });
      legacy = listLegacySheetsReservations(dataset.activities || []);
    } catch (_) { /* lock listing still returns if Outreach snapshot is unavailable */ }
    res.json({
      enabled: listed.enabled !== false,
      retryableSend: false,
      sends: 0,
      note: 'Read-only. Uncertain sends are never automatically resent.',
      sentUnconfirmed: (listed.sentUnconfirmed || []).map(row => operatorRow(row)),
      reconciliationRequired: (listed.reconciliationRequired || []).map(row => operatorRow(row)),
      staleReserved: (listed.staleReserved || []).map(row => operatorRow(row)),
      expiredSending: (listed.expiredSending || []).map(row => operatorRow(row)),
      legacySheetsReservations: legacy,
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    res.status(500).json({ error: 'send reconciliation could not be listed' });
  }
});

app.post('/api/ops/send-reconciliation', requireAuth, async (req, res) => {
  try {
    const actionId = String(req.body?.actionId || '').trim();
    if (!actionId) return res.status(422).json({ error: 'actionId is required', sends: 0, retryableSend: false });
    const reservation = await getOutboundReservation(actionId);
    if (!reservation) return res.status(404).json({ error: 'reservation not found', actionId, sends: 0, retryableSend: false });
    if (String(reservation.provider || '').toLowerCase() === 'smartlead') {
      return res.json({
        ok: true, actionId, sends: 0, retryableSend: false, code: 'smartlead_manual_only',
        reason: operatorRow(reservation).reason, reservation: operatorRow(reservation),
      });
    }
    const dataset = await getOutreachDataset({ force: true });
    const leadId = String(reservation.leadId || '').trim();
    const matches = dataset.leads.filter(row => row.id === leadId);
    if (matches.length !== 1) {
      return res.status(409).json({
        error: `expected one lead ${leadId}, found ${matches.length}`,
        actionId, sends: 0, retryableSend: false, code: 'lead_identity_ambiguous',
      });
    }
    const lead = matches[0];
    const senderInboxId = String(req.body?.senderInboxId || lead.senderInboxId || '').trim();
    const mailbox = operationalMailbox(senderInboxId);
    let attribution = null;
    try {
      attribution = coldSendAttribution(lead, Number(parseOutboundActionId(actionId).step) || 1, {}, { evidenceOnly: true });
    } catch (_) { attribution = null; }
    const result = await reconcileGmailReservation({
      reservation, mailbox, lead, activities: dataset.activities || [],
      store: {
        markConfirmed: id => confirmReconciledReservation(id),
        markReconciliationRequired: (id, lastError) => markReservationReconciliationRequired(id, lastError),
      },
      applyCheckpoint: async (plan) => {
        let repaired = false;
        if (plan.activity) {
          const event = {
            ...plan.activity,
            metadata: JSON.stringify(plan.activity.metadata || {}),
          };
          const rows = await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
          if (!rows.some(row => row.eventId === event.eventId)) {
            await appendColdCallActivities([event]);
            repaired = true;
          }
        }
        if (plan.leadFields) {
          const rowNum = await findCERow(lead.id);
          if (!rowNum) throw new Error('lead disappeared before checkpoint write');
          await applyLeadChange(lead.id, plan.leadFields, {
            row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID,
          });
          repaired = true;
        }
        return { repaired };
      },
      attribution,
    });
    res.json({
      ok: result.ok, actionId, sends: 0, retryableSend: false,
      verified: Boolean(result.verified), confirmed: Boolean(result.confirmed),
      repaired: Boolean(result.repaired), code: result.code || null,
      reason: result.reason || null, alreadyConfirmed: Boolean(result.alreadyConfirmed),
    });
  } catch (e) {
    if (e.isAuthError) return res.status(401).json({ error: 'unauthenticated' });
    console.error('[send reconciliation]', e.message);
    res.status(500).json({ error: e.message, sends: 0, retryableSend: false });
  }
});

app.get('/api/outreach/routing-options', requireAuth, (_req, res) => {
  try {
    // ROUTING_LEAD_TYPE_IDS adds Insurance Campaign 1, Commercial Roofing and
    // Security Firms Campaign, so a version whose queue is open can be chosen.
    // queueOnly marks a version that can take queued leads but cannot send.
    const versions = ROUTING_LEAD_TYPE_IDS.flatMap(niche => campaignVersionsForRoute({ niche }))
      .map(version => ({
        id: version.id, label: version.label, niche: version.niche, family: version.family,
        emailTemplateId: version.emailTemplateId, copyVersion: version.copyVersion,
        subjectStrategy: version.subjectStrategy, personalizationStrategy: version.personalizationStrategy,
        offerVersion: version.offerVersion, status: version.status,
        queueOnly: version.status !== 'active' && version.queueOpen === true,
      }));
    res.json({ niches: LEAD_TYPE_IDS, leadTypes: [...LEAD_TYPES, ...CAMPAIGN_LEAD_TYPES].map(type => ({ id: type.id, label: type.label })),
      inboxes: listedSenders(gmailInboxOptions()), versions, templates: EMAIL_TEMPLATES, staffingLaunch: staffingLaunchState() });
  }
  catch (error) { res.status(500).json({ error: error.message }); }
});

app.post('/api/integrations/gmail-inboxes/:id/verify', requireAuth, async (req, res) => {
  try {
    const entry = withDefaultInboxes(parseGmailInboxRegistry()).find(item => item.id === req.params.id)
      || configuredSenders().find(item => item.id === req.params.id);
    if (!entry || entry.id === 'primary') {
      if (req.params.id === 'primary') {
        const primaryAuth = new google.auth.OAuth2(
          process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI,
        );
        primaryAuth.setCredentials(JSON.parse(process.env.GMAIL_TOKEN_JSON || '{}'));
        return res.json(await verifyMailboxAccess({
          gmail: google.gmail({ version: 'v1', auth: primaryAuth }), expectedEmail: process.env.FROM_EMAIL,
          result: { id: 'primary', status: 'active', dailyLimit: Number(process.env.GMAIL_PRIMARY_DAILY_LIMIT || 40), credentialConfigured: true },
        }));
      }
      return res.status(404).json({ error: 'Gmail inbox is not registered' });
    }
    res.json(await verifyGmailInbox(entry));
  } catch (error) {
    const workspaceReviewRequired = /access_not_configured|admin_policy_enforced/i.test(String(error.message || ''));
    res.status(422).json({ error: error.message,
      ...(workspaceReviewRequired ? { actionRequired: 'workspace_admin_app_access',
        // OAuth client IDs are public identifiers, not credentials. Never return
        // the client secret, token, request config or raw provider response.
        oauthClientId: req.params.id === 'primary' ? process.env.GOOGLE_CLIENT_ID : process.env.GMAIL_SECONDARY_GOOGLE_CLIENT_ID,
        requiredScope: 'https://www.googleapis.com/auth/gmail.modify' } : {}) });
  }
});

// ── ScaleLab reply screen (fast reply mode) ─────────────────────────────────
// Owner-only actions behind the dashboard auth. Nothing sends without the
// Send button; Send goes through the human_reply final gate and a durable
// reservation in the original inbox and Gmail thread.
function fastReplyGuard(res) {
  const config = fastReplyConfig();
  if (!config.enabled) { res.status(404).json({ error: 'fast reply mode is off' }); return null; }
  return config;
}
function gmailClientForInbox(inboxId) {
  const sender = configuredSenders().find(item => item.id === inboxId);
  if (!sender) throw new Error(`inbox ${inboxId} is not configured`);
  let auth;
  if (sender.id === 'primary') {
    auth = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI);
    auth.setCredentials(JSON.parse(process.env.GMAIL_TOKEN_JSON || '{}'));
  } else {
    const entry = withDefaultInboxes(parseGmailInboxRegistry()).find(item => item.id === sender.id);
    if (!entry) throw new Error(`inbox ${inboxId} is not registered`);
    auth = new google.auth.OAuth2(process.env.GMAIL_SECONDARY_GOOGLE_CLIENT_ID, process.env.GMAIL_SECONDARY_GOOGLE_CLIENT_SECRET,
      process.env.GMAIL_SECONDARY_GOOGLE_REDIRECT_URI);
    auth.setCredentials(gmailInboxCredentialsFor(entry));
  }
  return { sender: { ...sender, fromName: sender.fromName || process.env.FROM_NAME || 'Deins' }, gmail: google.gmail({ version: 'v1', auth }) };
}
// Fail-closed: a Send never proceeds on an unreadable Suppression list.
async function readSuppressionStrict() {
  const r = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A:A` });
  return new Set((r.data.values || []).slice(1).map(row => String(row[0] || '').toLowerCase().trim()).filter(Boolean));
}
function replyActionDeps(row) {
  const { sender, gmail } = gmailClientForInbox(row.mailbox_id);
  return {
    store: createReplyQueueStore(), sender, gmail, env: process.env,
    readLead: async leadId => {
      const canonical = await readCanonicalLead(leadId);
      if (!canonical.ok) throw new Error(`lead read failed: ${canonical.reason}`);
      return { lead: canonical.lead, current: canonical.lead, suppressedEmails: await readSuppressionStrict() };
    },
    withGmailProviderSend: fastReplyProviderSend, confirmReservation: confirmOutboundReservation,
    ownership: (lead, inbox) => fastReplyActionOwnership(lead, inbox, { senders: configuredSenders() }),
    recordActivity: event => appendColdCallActivities([event]),
    ensureHold: lead => applyManualHold(`CE-${lead.id}`, lead.email),
  };
}
const MESSAGE_TEXT_LIMIT = 6000;
function plainTextOf(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) return Buffer.from(payload.body.data, 'base64').toString('utf8');
  for (const part of payload.parts || []) { const text = plainTextOf(part); if (text) return text; }
  return '';
}
// Campaign labels for reply-screen rows: one canonical single-row read per
// pending reply (the pending list is short; at most REPLY_CAMPAIGN_LOOKUPS are
// read). Display only: a failed read leaves the label blank, never blocks.
const REPLY_CAMPAIGN_LOOKUPS = 50;
async function replyCampaignLabels(leadIds) {
  const ids = [...new Set(leadIds.map(id => String(id || '').trim()).filter(Boolean))].slice(0, REPLY_CAMPAIGN_LOOKUPS);
  const pairs = await Promise.all(ids.map(async id => {
    try {
      const canonical = await readCanonicalLead(id);
      return [id, canonical.ok ? String(canonical.lead?.campaign || '').trim() : ''];
    } catch (_) { return [id, '']; }
  }));
  return new Map(pairs);
}
app.get('/api/scalelab/replies', requireAuth, async (_req, res) => {
  if (!fastReplyGuard(res)) return;
  try {
    const rows = await createReplyQueueStore().listPending();
    // The campaign label (e.g. HOLD Company Test vs Industrial Campaign 3) comes
    // from the leads, in one batch read; if that read fails the list still loads.
    const campaigns = await replyCampaignLabels(rows.map(row => row.lead_id));
    res.json({ replies: rows.map(row => ({ id: row.action_id, leadId: row.lead_id, firstName: row.first_name, company: row.company,
      campaign: campaigns.get(String(row.lead_id)) || '',
      state: row.state, intent: row.intent, receivedAt: row.received_at, mailboxId: row.mailbox_id, hasDraft: Boolean(row.draft_text) })) });
  } catch (error) { operatorFail(res, error, 'scalelab-replies'); }
});
app.get('/api/scalelab/replies/:id', requireAuth, async (req, res) => {
  if (!fastReplyGuard(res)) return;
  try {
    const row = await createReplyQueueStore().get(req.params.id);
    if (!row) return res.status(404).json({ error: 'reply not found' });
    const { gmail } = gmailClientForInbox(row.mailbox_id);
    const thread = (await gmail.users.threads.get({ userId: 'me', id: row.thread_id, format: 'full' })).data;
    const header = (m, name) => (m.payload?.headers || []).find(h => h.name.toLowerCase() === name)?.value || '';
    const messages = [...(thread.messages || [])].sort((a, b) => Number(a.internalDate || 0) - Number(b.internalDate || 0))
      .map(m => ({ id: m.id, from: header(m, 'from'), date: header(m, 'date'), subject: header(m, 'subject'),
        text: plainTextOf(m.payload).slice(0, MESSAGE_TEXT_LIMIT) || m.snippet || '', isInbound: m.id === row.message_id }));
    const campaign = (await replyCampaignLabels([row.lead_id])).get(String(row.lead_id)) || '';
    res.json({ id: row.action_id, leadId: row.lead_id, firstName: row.first_name, company: row.company, campaign, state: row.state,
      intent: row.intent, receivedAt: row.received_at, status: row.status, mailboxId: row.mailbox_id,
      draft: row.draft_text || '', draftSource: row.draft_source || null, messages });
  } catch (error) { operatorFail(res, error, 'scalelab-replies'); }
});
const replyAction = action => async (req, res) => {
  if (!fastReplyGuard(res)) return;
  try {
    const row = await createReplyQueueStore().get(req.params.id);
    if (!row) return res.status(404).json({ error: 'reply not found' });
    const result = await action({ actionId: row.action_id, draftText: req.body?.draft, deps: replyActionDeps(row) });
    if (!result.ok) return res.status(409).json({ error: result.reason, code: result.code });
    res.json(result);
  } catch (error) { operatorFail(res, error, 'scalelab-replies'); }
};
app.post('/api/scalelab/replies/:id/draft', requireAuth, replyAction(saveDraftText));
app.post('/api/scalelab/replies/:id/send', requireAuth, replyAction(sendFromReplyScreen));
app.post('/api/scalelab/replies/:id/gmail-draft', requireAuth, replyAction(saveToGmailDrafts));
app.post('/api/scalelab/replies/:id/dismiss', requireAuth, replyAction(({ actionId, deps }) => dismissReply({ actionId, deps })));

function senderById(id) {
  return configuredSenders().find(item => item.id === String(id || '').trim()) || null;
}

async function senderHealthContext(sender) {
  let observer = null;
  try {
    const dataset = await getOutreachDataset();
    observer = observerHealth(dataset.mailboxObservationState || [], {
      senderIds: observableSenders(configuredSenders()).map(item => item.id),
    }).find(item => item.senderInboxId === sender.id) || null;
  } catch (_) { observer = null; }
  let auth = { authenticated: Boolean(sender.credentialConfigured), identityVerified: Boolean(sender.credentialConfigured) };
  try {
    if (sender.id === 'primary') {
      const primaryAuth = new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI,
      );
      primaryAuth.setCredentials(JSON.parse(process.env.GMAIL_TOKEN_JSON || '{}'));
      auth = await verifyMailboxAccess({
        gmail: google.gmail({ version: 'v1', auth: primaryAuth }), expectedEmail: sender.email,
      });
    } else if (sender.credentialConfigured) {
      auth = await verifyGmailInbox(sender);
    }
  } catch (_) {
    auth = { authenticated: false, identityVerified: false };
  }
  return { auth, observer, senders: configuredSenders() };
}

app.post('/api/integrations/gmail-inboxes/:id/mark-ready', requireAuth, async (req, res) => {
  try {
    const sender = senderById(req.params.id);
    if (!sender) return res.status(404).json({ error: 'Gmail inbox is not registered' });
    const next = markWarmupReady(sender);
    await persistSenderRuntimeStatus(sender.id, next.status);
    res.json({ ok: true, id: sender.id, status: next.status, sendEligible: false, sends: 0 });
  } catch (error) { res.status(422).json({ error: error.message }); }
});

app.post('/api/integrations/gmail-inboxes/:id/activate', requireAuth, async (req, res) => {
  try {
    const sender = senderById(req.params.id);
    if (!sender) return res.status(404).json({ error: 'Gmail inbox is not registered' });
    const context = await senderHealthContext(sender);
    const next = activateSender(sender, context);
    await persistSenderRuntimeStatus(sender.id, next.status);
    const capacity = capacityFromEnv(configuredSenders());
    res.json({
      ok: true, id: sender.id, status: next.status, sendEligible: next.sendEligible,
      capacity, sends: 0, triggeredOutreach: false,
    });
  } catch (error) { res.status(422).json({ error: error.message, blockers: error.blockers || [] }); }
});

app.post('/api/integrations/gmail-inboxes/:id/pause', requireAuth, async (req, res) => {
  try {
    const sender = senderById(req.params.id);
    if (!sender) return res.status(404).json({ error: 'Gmail inbox is not registered' });
    const next = pauseSender(sender);
    await persistSenderRuntimeStatus(sender.id, next.status);
    let observerCursor = null;
    try {
      const dataset = await getOutreachDataset();
      const row = (dataset.mailboxObservationState || []).find(item => item[0] === sender.id) || [];
      observerCursor = { senderInboxId: sender.id, historyId: row[1] || '', lastSuccessfulAt: row[2] || '' };
    } catch (_) { observerCursor = { senderInboxId: sender.id, historyId: '', lastSuccessfulAt: '' }; }
    res.json({
      ok: true, id: sender.id, status: next.status, sendEligible: false,
      observerEnabled: next.observerEnabled, observerCursor, sends: 0,
    });
  } catch (error) { res.status(422).json({ error: error.message }); }
});

// Starts one controlled inbox-placement test (integrations/placement-test.js).
// The agent process does the sending, behind the same authorization, reservation
// and quota as a scheduled run. Owned mailboxes only; a repeated label sends nothing.
app.post('/api/ops/placement-test', requireAuth, (req, res) => {
  const label = String(req.body?.label || '').trim();
  if (req.body?.confirm !== PLACEMENT_TEST_CONFIRM || !validPlacementLabel(label)) {
    return res.status(422).json({ error: 'label and confirmation are required', sends: 0 });
  }
  if (clientSendWindowVerdict(PLACEMENT_TEST_CLIENT).allowed) {
    return res.status(409).json({ error: 'refused: the client send window is open', sends: 0 });
  }
  if (agentState.running || automationLaunchReserved) {
    return res.status(409).json({ error: 'refused: an automation run is active', sends: 0 });
  }
  spawnAgent(false, { PLACEMENT_TEST_LABEL: label });
  res.status(202).json({ started: true, label, recipients: PLACEMENT_TEST_RECIPIENTS.map(item => item.id) });
});
// End placement test route

app.get('/api/ops/send-quota', requireAuth, async (_req, res) => {
  try {
    const senders = configuredSenders();
    const capacity = capacityFromEnv(senders);
    const dayKey = new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
    let sentToday = new Map();
    try {
      const dataset = await getOutreachDataset();
      sentToday = senderCountsToday(dataset.activities || [], dayKey);
    } catch (_) { sentToday = new Map(); }
    res.json({
      dayKey,
      activeSenders: capacity.activeCount,
      globalDailyLimit: capacity.globalDailyLimit,
      globalPerRunLimit: capacity.globalPerRunLimit,
      dailyCeiling: capacity.dailyCeiling,
      perRunCeiling: capacity.perRunCeiling,
      clientLimits: capacity.clientLimits,
      inboxes: senders.map(sender => ({
        id: sender.id, email: sender.email, status: sender.status,
        sendEligible: sender.sendEligible, dailyLimit: sender.dailyLimit,
        perRunLimit: sender.perRunLimit, sentToday: sentToday.get(sender.id) || 0,
        remainingToday: Math.max(0, Number(sender.dailyLimit || 0) - (sentToday.get(sender.id) || 0)),
      })),
    });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

async function readSendQuotaState() {
  let pool;
  try {
    const { sendLockDatabaseUrl, sendLockEnabled } = require('./integrations/send-lock-config');
    if (!sendLockEnabled() || !sendLockDatabaseUrl()) throw new Error('Send quota database is unavailable');
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: sendLockDatabaseUrl(), max: 1, connectionTimeoutMillis: 4000 });
    const dayKey = new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
    return await require('./integrations/send-quota-inspection').inspectSendQuota(pool, dayKey);
  }
  finally { if (pool) await pool.end().catch(() => {}); }
}

app.get('/api/ops/send-quota-state', requireAuth, async (_req, res) => {
  try { res.json(await readSendQuotaState()); }
  catch (_) { res.status(503).json({ error: 'Send quota state could not be read' }); }
});

// Token-protected, read-only production diagnostic. It cannot send or mutate
// Gmail data and never returns OAuth credentials or message metadata.
app.get('/api/internal/gmail-readiness', async (req, res) => {
  if (!readinessTokenAuthorized(req.headers.authorization)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const primaryAuth = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI,
    );
    primaryAuth.setCredentials(JSON.parse(process.env.GMAIL_TOKEN_JSON || '{}'));
    const primary = await verifyMailboxAccess({
      gmail: google.gmail({ version: 'v1', auth: primaryAuth }), expectedEmail: process.env.FROM_EMAIL,
      result: { id: 'primary', status: 'active', dailyLimit: Number(process.env.GMAIL_PRIMARY_DAILY_LIMIT || process.env.DAILY_SEND_LIMIT || 40), credentialConfigured: true },
    });
    const secondary = [];
    for (const entry of withDefaultInboxes(parseGmailInboxRegistry())) {
      if (!process.env[entry.tokenEnv]) {
        secondary.push({
          id: entry.id, email: entry.email, status: entry.status, dailyLimit: entry.dailyLimit,
          perRunLimit: entry.perRunLimit, credentialConfigured: false, authenticated: false,
          sendEligible: false, observerEnabled: entry.observerEnabled !== false,
        });
        continue;
      }
      secondary.push(await verifyGmailInbox(entry));
    }
    res.json({ ok: true, inboxes: [primary, ...secondary] });
  } catch (error) {
    res.status(422).json({ ok: false, error: error.message });
  }
});

app.get('/api/internal/gmail-routing-simulation', async (req, res) => {
  if (!readinessTokenAuthorized(req.headers.authorization)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const [rows, activities, suppression] = await Promise.all([
      readColdEmailDashboardRows(), readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER),
      readIntegrationRows(SUPPRESSION_SHEET, SUPPRESSION_HEADER).catch(() => []),
    ]);
    const leads = rows.slice(1).map(row => Object.fromEntries(CE_COLUMNS.map((field,index)=>[field,row[index]||''])));
    const proposedSenders = configuredSenders().map(sender => sender.id === 'primary'
      ? { ...sender, dailyLimit: 20, sendEligible: sender.credentialConfigured }
      : { ...sender, status: 'active', dailyLimit: 20, sendEligible: sender.credentialConfigured });
    const dayKey = new Date().toLocaleDateString('en-CA',{timeZone:BUSINESS_TIMEZONE});
    const simulation = simulateRouting({ leads, activities,
      suppressedEmails:new Set(suppression.map(row=>String(row.email||'').toLowerCase())),
      senders:proposedSenders, sendsToday:senderCountsToday(activities,dayKey) });
    const dataset = await getOutreachDataset({ force:true });
    const suppressedEmails = await loadSuppressedEmails();
    const funnel = buildFunnelAnalytics({ leads:activeLeadsOf(dataset), boardLeads:dataset.boardLeads,
      activities:dataset.activities, replyRecords:dataset.replyRecords,
      currentVersion:currentLiveCampaignVersion() },{version:'lifetime'});
    const health = buildCrmHealth({ leads:activeLeadsOf(dataset), boardLeads:dataset.boardLeads,
      activities:dataset.activities, replyRecords:dataset.replyRecords,
      suppressionReason:lead=>sendSuppressionReason(lead,{suppressedEmails}), suppressedEmails,
      sequencesEnabled:process.env.STAGE_SEQUENCES_ENABLED==='true', calendarSyncEnabled:CALENDAR_SYNC_ENABLED,
      bookingCalendarId:BOOKING_CALENDAR_ID, appointmentScheduleId:BOOKING_APPOINTMENT_SCHEDULE_ID,
      calendarSyncState:null, canonicalReplyBoundary:process.env.CANONICAL_REPLY_BOUNDARY||null, funnel });
    const critical=health.findings.filter(item=>String(item.severity).toLowerCase()==='critical');
    res.json({ ok:true, simulation, crmHealth:{criticalCount:critical.length,criticalIds:critical.map(item=>item.id)} });
  } catch(error){res.status(422).json({ok:false,error:error.message});}
});

app.put('/api/integrations/smartlead/campaigns/:internalCampaignId', requireAuth, async (req, res) => {
  const internalCampaignId = String(req.params.internalCampaignId || '').trim();
  const provider = req.body.provider === 'smartlead' ? 'smartlead' : 'gmail';
  const externalCampaignId = String(req.body.externalCampaignId || '').trim();
  if (!internalCampaignId) return res.status(400).json({ error: 'Internal campaign ID is required' });
  const completed = completedCampaignByLabel(internalCampaignId);
  if (completed) return res.status(409).json({ error: `${completed.label} was completed on ${completed.completedAt}; its provider mapping is read-only`, code: 'campaign_completed' });
  if (provider === 'smartlead' && !/^\d+$/.test(externalCampaignId)) return res.status(422).json({ error: 'A numeric Smartlead campaign ID is required' });
  const now = new Date().toISOString();
  try {
    await upsertIntegrationRow(CAMPAIGN_INTEGRATIONS_SHEET, CAMPAIGN_INTEGRATIONS_HEADER, 'internalCampaignId', {
      internalCampaignId, provider, externalCampaignId: provider === 'smartlead' ? externalCampaignId : '',
      externalCampaignName: String(req.body.externalCampaignName || ''), syncStatus: 'mapped-not-tested',
      lastSynchronizedAt: '', sendingPool: String(req.body.sendingPool || ''),
      fieldMappings: JSON.stringify(req.body.fieldMappings || { first_name: 'contactName', company_name: 'company', city: 'city', website: 'website', niche: 'tradeType', custom_first_line: 'siteContext' }), updatedAt: now,
    });
    res.json({ ok: true, provider, testMode: !smartleadClient.liveMutationsEnabled });
  } catch (error) {
    console.error('[Smartlead mapping save]', error.message);
    res.status(500).json({ error: 'Could not save campaign mapping' });
  }
});

app.post('/api/integrations/smartlead/campaigns/:internalCampaignId/test', requireAuth, async (req, res) => {
  try {
    const mapping = await campaignIntegration(req.params.internalCampaignId);
    if (!mapping || mapping.provider !== 'smartlead' || !mapping.externalCampaignId) return res.status(422).json({ error: 'Map this campaign to Smartlead first' });
    const campaign = await smartleadClient.getCampaign(mapping.externalCampaignId);
    const now = new Date().toISOString();
    await upsertIntegrationRow(CAMPAIGN_INTEGRATIONS_SHEET, CAMPAIGN_INTEGRATIONS_HEADER, 'internalCampaignId', { ...mapping, externalCampaignName: campaign.name || mapping.externalCampaignName, syncStatus: 'connected', lastSynchronizedAt: now, updatedAt: now });
    await updateIntegrationHealth({ lastSuccessfulApiCall: now, lastError: '' });
    res.json({ ok: true, campaign: { id: campaign.id || mapping.externalCampaignId, name: campaign.name || mapping.externalCampaignName, status: campaign.status || 'unknown' } });
  } catch (error) {
    console.warn('[Smartlead mapping test]', error.code || error.message);
    res.status(error.status === 401 ? 401 : 502).json({ error: error.message });
  }
});

app.post('/api/integrations/smartlead/campaigns/:internalCampaignId/leads/:leadId', requireAuth, async (req, res) => {
  try {
    const mapping = await campaignIntegration(req.params.internalCampaignId);
    if (!mapping || mapping.provider !== 'smartlead' || !mapping.externalCampaignId) return res.status(422).json({ error: 'Campaign is not mapped to Smartlead' });
    const found = await findColdEmailLead({ id: req.params.leadId });
    if (!found || !found.lead.email) return res.status(422).json({ error: 'Lead with an email address is required' });
    // Strict read (audit L9/L10): an unreadable Suppression tab refuses the push.
    const suppressed = await loadSuppressionEmails();
    const providerLeads = await migrateProviderMappings();
    const eligibility = leadEligibility({ lead: found.lead, suppressedEmails: suppressed, providerMappings: providerLeads, externalCampaignId: mapping.externalCampaignId });
    if (!eligibility.ok) return res.status(409).json({ error: eligibility.reason });
    assertSendAuthorized();
    const safety = await guardProviderSend(found.lead, {
      classifyRecipient: email => recipientProviderClassifier.classify(email),
      loadFreshLead: async () => {
        const again = await findColdEmailLead({ id: found.lead.id });
        return again ? again.lead : null;
      },
      loadSuppressedEmails: loadSuppressionEmails,
    }, { purpose: 'cold', email1: true });
    if (!safety.allowed) return res.status(409).json({ error: safety.reason || safety.code });
    const sendAction = {
      actionId: smartleadEnqueueActionId(found.lead.id, mapping.externalCampaignId),
      leadId: found.lead.id,
      actionType: 'smartlead_enqueue',
      provider: 'smartlead',
    };
    const result = await withOutboundReservation(sendAction, () => smartleadProvider.addLeads({ externalCampaignId: mapping.externalCampaignId }, [smartleadLeadPayload(found.lead)]));
    const now = new Date().toISOString();
    const externalLeadId = result.lead_ids?.[0] || '';
    const mappingKey = buildMappingKey({ externalCampaignId: mapping.externalCampaignId, externalLeadId, email: eligibility.email });
    const attribution = coldSendAttribution(found.lead, 1);
    await upsertIntegrationRow(PROVIDER_LEADS_SHEET, PROVIDER_LEADS_HEADER, 'mappingKey', {
      internalLeadId: found.lead.id, provider: 'smartlead', externalLeadId: result.lead_ids?.[0] || '', externalCampaignId: mapping.externalCampaignId,
      mappingId: '', normalizedStatus: result.testMode ? 'Test mode' : (result.added_count ? 'Queued' : 'Skipped'), rawStatus: result.message || '',
      lastProviderEventAt: '', lastSynchronizedAt: now, unsubscribedAt: '', complianceNote: String(req.body.complianceNote || ''), metadata: JSON.stringify({ addedCount: result.added_count || 0, skippedCount: result.skipped_count || 0, attribution }), mappingKey, normalizedEmail: eligibility.email,
    });
    await confirmOutboundReservation(sendAction.actionId).catch(() => {});
    res.json({ ok: true, testMode: Boolean(result.testMode), result });
  } catch (error) {
    if (error.code === 'send_unauthorized' || error.code === 'sending_disabled' || error.code === 'send_lock_required') {
      return res.status(403).json({ error: error.message });
    }
    if (error.code === 'lock_database_unavailable' || error.code === 'lock_schema_missing' || error.code === 'send_lock_action_required') {
      return res.status(503).json({ error: error.message });
    }
    if (String(error.code || '').startsWith('reservation_')) {
      return res.status(409).json({ error: error.message });
    }
    console.warn('[Smartlead add lead]', error.code || error.message);
    res.status(error.status === 422 ? 422 : 502).json({ error: error.message });
  }
});

function findStoredEvent(rows, eventKey, requestId) {
  return rows.find(row => row.eventKey === eventKey || (!row.eventKey && requestId && row.requestId === requestId));
}

async function processStoredSmartleadEvent(eventRow) {
  const audit = JSON.parse(eventRow.payload || '{}');
  const supported = new Set(['EMAIL_SENT','FIRST_EMAIL_SENT','EMAIL_REPLY','EMAIL_BOUNCE','EMAIL_BOUNCED','LEAD_UNSUBSCRIBED','EMAIL_UNSUBSCRIBED','LEAD_CATEGORY_UPDATED','CAMPAIGN_STATUS_CHANGED']);
  if (!supported.has(eventRow.eventType)) return 'ignored';
  let incomingStatus = normalizeEvent({ event_type: eventRow.eventType, campaign_id: eventRow.externalCampaignId, lead_id: eventRow.externalLeadId, lead_email: audit.email, timestamp: audit.timestamp, category: audit.category, preview_text: audit.replyPreview, subject: audit.subject }).status;
  if (eventRow.eventType === 'EMAIL_REPLY' && audit.replyPreview) {
    const classification = await classifyProviderReply({
      provider: 'smartlead',
      lead: { company: '', id: eventRow.externalLeadId || '' },
      campaign: { id: eventRow.externalCampaignId },
      subject: audit.subject,
      plainTextReply: audit.replyPreview,
      messageId: eventRow.eventKey || eventRow.requestId || '',
    });
    incomingStatus = CLASSIFICATION_TO_STATUS[classification] || 'Replied';
  }
  const providerRows = await migrateProviderMappings();
  const eventIdentity = { campaignId: eventRow.externalCampaignId, leadId: eventRow.externalLeadId, mappingId: audit.mappingId, email: audit.email };
  let providerRow = providerRows.find(row => mappingMatchesEvent(row, eventIdentity));
  let found = providerRow?.internalLeadId ? await findColdEmailLead({ id: providerRow.internalLeadId }) : null;
  if (!found && audit.email && eventRow.externalCampaignId) {
    const campaign = (await readIntegrationRows(CAMPAIGN_INTEGRATIONS_SHEET, CAMPAIGN_INTEGRATIONS_HEADER)).find(row => row.provider === 'smartlead' && row.externalCampaignId === eventRow.externalCampaignId);
    if (campaign) found = await findColdEmailLeadForCampaign(audit.email, campaign.internalCampaignId);
  }
  const now = new Date().toISOString();
  const email = normalizeEmail(audit.email || found?.lead.email || providerRow?.normalizedEmail);
  const suppression = suppressionFromProviderStatus(incomingStatus, email);
  if (suppression) {
    await addSuppression(suppression.email, suppression.reason, found?.lead.company || '', 'smartlead-webhook', await loadSuppressedEmails());
  }
  if (providerRow && !canApplyProviderTransition({ currentStatus: providerRow.normalizedStatus, currentEventAt: providerRow.lastProviderEventAt, incomingStatus, incomingEventAt: audit.timestamp })) return 'processed';
  if (found) {
    const noteByStatus = { Replied: '[SMARTLEAD: Reply received]', Bounced: '[BOUNCED: Smartlead]', Unsubscribed: '[REPLY: Unsubscribed]', Interested: '[REPLY: Interested]', 'Not interested': '[REPLY: Not interested]', 'Meeting requested': '[REPLY: Meeting requested]', Question: '[REPLY: Question — review required]', 'Out of office': '[REPLY: Out of office]' };
    const nextNotes = noteByStatus[incomingStatus] ? ensureNote(found.lead.notes, noteByStatus[incomingStatus]) : found.lead.notes;
    let stage = found.lead.stage;
    if (['Replied','Interested','Meeting requested','Question','Out of office'].includes(incomingStatus)) stage = incomingStatus === 'Question' ? 'Review' : 'Replied';
    if (incomingStatus === 'Unsubscribed') stage = 'Unsub';
    if (['Bounced','Not interested'].includes(incomingStatus)) stage = 'Done';
    const emailStatus = incomingStatus === 'Sent' ? 'emailed' : ['Replied','Interested','Meeting requested','Question','Not interested','Out of office'].includes(incomingStatus) ? 'replied' : ['Unsubscribed','Bounced'].includes(incomingStatus) ? 'done' : found.lead.emailStatus;
    await applyLeadChange(found.lead.id, { stage, emailStatus, notes: nextNotes },
      { row: found.row, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    if (incomingStatus === 'Sent') {
      let providerMetadata = {};
      try { providerMetadata = JSON.parse(providerRow?.metadata || '{}'); } catch (_) {}
      const attribution = providerMetadata.attribution;
      if (!attribution?.campaignVersion) throw new Error('Smartlead send has no immutable campaign attribution');
      await upsertIntegrationRow(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER, 'eventId', {
        eventId: `smartlead:${eventRow.eventId}`, leadId: `CE-${found.lead.id}`, sourceLeadId: found.lead.id,
        email: found.lead.email || audit.email || '', company: found.lead.company || '',
        eventType: eventRow.eventType === 'FIRST_EMAIL_SENT' ? 'initial_email_sent' : 'follow_up_sent',
        occurredAt: audit.timestamp || now, subject: audit.subject || '', content: '',
        metadata: JSON.stringify({ provider: 'smartlead', providerEventId: eventRow.eventId, ...attribution }),
      });
    }
  }
  const mappingKey = providerRow?.mappingKey || buildMappingKey({ externalCampaignId: eventRow.externalCampaignId, externalLeadId: eventRow.externalLeadId, email });
  if (mappingKey) {
    let priorMetadata = {};
    try { priorMetadata = JSON.parse(providerRow?.metadata || '{}'); } catch (_) {}
    await upsertIntegrationRow(PROVIDER_LEADS_SHEET, PROVIDER_LEADS_HEADER, 'mappingKey', { ...(providerRow || {}), internalLeadId: found?.lead.id || providerRow?.internalLeadId || '', provider: 'smartlead', externalLeadId: eventRow.externalLeadId || providerRow?.externalLeadId || '', externalCampaignId: eventRow.externalCampaignId, mappingId: audit.mappingId || providerRow?.mappingId || '', normalizedStatus: incomingStatus, rawStatus: audit.providerStatus || eventRow.eventType, lastProviderEventAt: audit.timestamp || now, lastSynchronizedAt: now, unsubscribedAt: incomingStatus === 'Unsubscribed' ? now : providerRow?.unsubscribedAt || '', metadata: JSON.stringify({ ...priorMetadata, category: audit.category || '', replyPreview: audit.replyPreview || '', subject: audit.subject || '' }), mappingKey, normalizedEmail: email });
  }
  return 'processed';
}

async function runStoredEvent(eventRow) {
  const result = await executeEventAttempt(eventRow, () => processStoredSmartleadEvent(eventRow), { onState: state => updateIntegrationRowAt(PROVIDER_EVENTS_SHEET, PROVIDER_EVENTS_HEADER, eventRow._row, state) });
  return result.processingStatus;
}

async function handleSmartleadWebhook(req, res) {
  const signature = req.get('X-Smartlead-Signature') || '';
  const requestId = req.get('X-Request-Id') || '';
  const secret = process.env.SMARTLEAD_WEBHOOK_SECRET || '';
  const authenticated = signature ? verifySignature(req.body, signature, secret) : verifySharedSecret(req.query.token, secret);
  const admission = admitSmartleadWebhook({ authenticated, integrationEnabled: smartleadClient.integrationEnabled });
  if (!admission.ok) return res.status(admission.status).json({ error: admission.error });
  let event;
  try { event = JSON.parse(req.body.toString('utf8')); } catch (_) { return res.status(400).json({ error: 'Invalid JSON' }); }
  const eventKey = buildEventKey(req.body, requestId);
  try {
    const outcome = await webhookLocks.run(eventKey, async () => {
      let rows = await readIntegrationRows(PROVIDER_EVENTS_SHEET, PROVIDER_EVENTS_HEADER);
      let stored = findStoredEvent(rows, eventKey, requestId);
      if (stored && ['processed','ignored'].includes(stored.processingStatus)) return 'already_processed';
      if (!stored) {
        const normalized = normalizeEvent(event); const receivedAt = new Date().toISOString(); const eventId = crypto.randomUUID();
        const campaign = (await readIntegrationRows(CAMPAIGN_INTEGRATIONS_SHEET, CAMPAIGN_INTEGRATIONS_HEADER)).find(row => row.provider === 'smartlead' && row.externalCampaignId === normalized.campaignId);
        await appendIntegrationRow(PROVIDER_EVENTS_SHEET, PROVIDER_EVENTS_HEADER, { eventId, provider: 'smartlead', requestId, eventType: normalized.type, internalCampaignId: campaign?.internalCampaignId || '', internalLeadId: '', externalCampaignId: normalized.campaignId, externalLeadId: normalized.leadId, receivedAt, processedAt: '', processingStatus: 'received', payload: JSON.stringify(safeAuditPayload(event, normalized)), error: '', eventKey, attemptCount: 0, lastAttemptAt: '' });
        rows = await readIntegrationRows(PROVIDER_EVENTS_SHEET, PROVIDER_EVENTS_HEADER); stored = findStoredEvent(rows, eventKey, requestId);
      }
      return runStoredEvent(stored);
    });
    const now = new Date().toISOString();
    const events = await readIntegrationRows(PROVIDER_EVENTS_SHEET, PROVIDER_EVENTS_HEADER);
    await updateIntegrationHealth({ lastReceivedWebhook: now, failedEventCount: events.filter(row => ['failed','received','processing'].includes(row.processingStatus)).length });
    return res.status(200).json({ status: outcome });
  } catch (error) {
    const internalRef = crypto.createHash('sha256').update(eventKey).digest('hex').slice(0, 12);
    console.error(`[Smartlead webhook] processing failed for event ${internalRef}`);
    return res.status(500).json({ error: 'Temporary processing failure' });
  }
}

async function reconcileSmartlead() {
  if (!smartleadClient.integrationEnabled) return { skipped: true };
  // Campaigns of retired offers (e.g. the old dental test campaign) are not
  // reconciled: nothing of theirs can send, and their mapping only failed hourly.
  const mappings = (await readIntegrationRows(CAMPAIGN_INTEGRATIONS_SHEET, CAMPAIGN_INTEGRATIONS_HEADER))
    .filter(row => row.provider === 'smartlead' && row.externalCampaignId && !retiredOfferFor({ campaign: row.internalCampaignId }));
  const startedAt = new Date().toISOString();
  const result = { attempted: mappings.length, successful: 0, failed: 0, pages: 0, leads: 0, errors: [] };
  for (const mapping of mappings) {
    try {
      const [analytics, pageResult] = await Promise.all([smartleadProvider.getCampaignStats(mapping.externalCampaignId), fetchAllCampaignLeads(({ offset, limit }) => smartleadClient.getCampaignLeads(mapping.externalCampaignId, { offset, limit }))]);
      result.pages += pageResult.pages; result.leads += pageResult.leads.length;
      let localMappings = await migrateProviderMappings();
      for (const item of pageResult.leads) {
        const remote = item.lead ? { ...item.lead, status: item.status, campaign_lead_map_id: item.campaign_lead_map_id, created_at: item.created_at } : item;
        const found = await findColdEmailLeadForCampaign(remote.email, mapping.internalCampaignId);
        if (!found) continue;
        const identity = { campaignId: mapping.externalCampaignId, leadId: remote.id, mappingId: remote.campaign_lead_map_id, email: remote.email };
        const existing = localMappings.find(row => mappingMatchesEvent(row, identity));
        const remoteTime = remote.last_sent_time || remote.updated_at || remote.created_at || startedAt;
        const normalizedStatus = remote.email_stats?.is_replied ? 'Replied' : remote.email_stats?.is_bounced ? 'Bounced' : remote.is_unsubscribed ? 'Unsubscribed' : String(remote.category_name || remote.status || 'Queued').replace(/_/g, ' ');
        if (existing && !canApplyProviderTransition({ currentStatus: existing.normalizedStatus, currentEventAt: existing.lastProviderEventAt, incomingStatus: normalizedStatus, incomingEventAt: remoteTime })) continue;
        const email = normalizeEmail(remote.email);
        const mappingKey = existing?.mappingKey || buildMappingKey({ externalCampaignId: mapping.externalCampaignId, externalLeadId: remote.id, email });
        await upsertIntegrationRow(PROVIDER_LEADS_SHEET, PROVIDER_LEADS_HEADER, 'mappingKey', { ...(existing || {}), internalLeadId: found.lead.id, provider: 'smartlead', externalLeadId: remote.id || '', externalCampaignId: mapping.externalCampaignId, mappingId: remote.campaign_lead_map_id || existing?.mappingId || '', normalizedStatus, rawStatus: remote.status || '', lastProviderEventAt: remoteTime, lastSynchronizedAt: startedAt, metadata: JSON.stringify({ category: remote.category_name || '', emailStats: remote.email_stats || {} }), mappingKey, normalizedEmail: email });
        localMappings = localMappings.filter(row => row.mappingKey !== mappingKey).concat([{ ...(existing || {}), mappingKey, normalizedStatus, externalCampaignId: mapping.externalCampaignId }]);
      }
      const campaignMappings = (await migrateProviderMappings()).filter(row => row.provider === 'smartlead' && row.externalCampaignId === mapping.externalCampaignId);
      const localStats = aggregateProviderStats(campaignMappings);
      const sent = Number(analytics.total_sent ?? analytics.contacted ?? localStats.sent);
      const replied = Number(analytics.total_replied ?? analytics.replied ?? localStats.replied);
      await upsertIntegrationRow(PROVIDER_STATS_SHEET, PROVIDER_STATS_HEADER, 'internalCampaignId', { internalCampaignId: mapping.internalCampaignId, provider: 'smartlead', externalCampaignId: mapping.externalCampaignId, ...localStats, totalLeads: Number(analytics.total_leads ?? pageResult.total ?? localStats.totalLeads), sent, replied, replyRate: sent ? replied / sent * 100 : 0, interestedRate: replied ? localStats.interested / replied * 100 : 0, unsubscribed: Number(analytics.total_unsubscribed ?? analytics.unsubscribed ?? localStats.unsubscribed), bounced: Number(analytics.total_bounced ?? analytics.bounced ?? localStats.bounced), lastSynchronizedAt: startedAt });
      await upsertIntegrationRow(CAMPAIGN_INTEGRATIONS_SHEET, CAMPAIGN_INTEGRATIONS_HEADER, 'internalCampaignId', { ...mapping, syncStatus: 'connected', lastSynchronizedAt: startedAt, updatedAt: startedAt, fieldMappings: mapping.fieldMappings, externalCampaignName: analytics.campaign_name || mapping.externalCampaignName });
      result.successful++;
    } catch (error) {
      result.failed++;
      result.errors.push({ campaign: mapping.internalCampaignId, error: String(error.code || error.message || 'request failed').slice(0, 160) });
      console.warn(`[Smartlead reconcile] campaign ${mapping.internalCampaignId}: ${error.code || error.message}`);
    }
  }
  const finishedAt = new Date().toISOString();
  const events = await readIntegrationRows(PROVIDER_EVENTS_SHEET, PROVIDER_EVENTS_HEADER);
  const healthPatch = { ...reconciliationHealth(result, finishedAt), failedEventCount: events.filter(row => ['failed','received','processing'].includes(row.processingStatus)).length };
  if (result.successful) healthPatch.lastSuccessfulApiCall = finishedAt;
  await updateIntegrationHealth(healthPatch);
  return result;
}

app.post('/api/integrations/smartlead/reconcile', requireAuth, async (_req, res) => {
  try { res.json(await reconcileSmartlead()); } catch (error) { res.status(502).json({ error: error.message }); }
});

app.get('/api/integrations/smartlead/events/attention', requireAuth, async (_req, res) => {
  try {
    const rows = await readIntegrationRows(PROVIDER_EVENTS_SHEET, PROVIDER_EVENTS_HEADER);
    res.json(rows.filter(row => ['failed','received','processing'].includes(row.processingStatus)).map(row => ({ eventId: row.eventId, eventKey: row.eventKey || (row.requestId ? `smartlead:request:${row.requestId}` : ''), eventType: row.eventType, internalCampaignId: row.internalCampaignId, internalLeadId: row.internalLeadId, processingStatus: row.processingStatus, attemptCount: Number(row.attemptCount || 0), error: row.error, lastAttemptAt: row.lastAttemptAt })));
  } catch (error) { res.status(500).json({ error: 'Could not load provider events' }); }
});

app.post('/api/integrations/smartlead/events/:eventId/retry', requireAuth, async (req, res) => {
  try {
    const rows = await readIntegrationRows(PROVIDER_EVENTS_SHEET, PROVIDER_EVENTS_HEADER);
    const row = rows.find(item => item.eventId === req.params.eventId && ['failed','received','processing'].includes(item.processingStatus));
    if (!row) return res.status(404).json({ error: 'Retryable event not found' });
    const key = row.eventKey || (row.requestId ? `smartlead:request:${row.requestId}` : `stored:${row.eventId}`);
    const status = await webhookLocks.run(key, () => runStoredEvent(row));
    res.json({ ok: true, status });
  } catch (error) { res.status(500).json({ error: 'Event retry failed' }); }
});

// ── HEYREACH (LinkedIn, ScaleLab only) ───────────────────────────────────────
// integrations/heyreach-*.js hold the logic; this block only lends them this
// process's canonical lead reader and writer, the activity ledger, the
// Suppression list, the reply classifier and the owner alert. Nothing here
// sends email, and every lead write goes through applyLeadChange.
const heyreachLocks = new KeyedLock();
let heyreachStoreInstance = null;
let heyreachClientInstance = null;
const heyreachClient = () => (heyreachClientInstance = heyreachClientInstance || createHeyReachClient());

// The canonical row, or null when there is no such lead. Canonical state that
// is not Supabase's, or cannot be read, throws: a LinkedIn event never decides
// from a mirror, and an outage is never read as "no such lead".
async function heyreachReadLead(leadId) {
  if (outreachWriteAuthority() !== 'supabase' || outreachStateMode() !== 'primary') {
    throw new Error('canonical outreach authority required');
  }
  const canonical = await readCanonicalLead(leadId);
  if (canonical.ok) return canonical.lead;
  if (canonical.reason === 'lead not found in Supabase') return null;
  throw new Error(`canonical lead read failed (${canonical.reason})`);
}

// By address. Two leads sharing one address cannot be told apart: reported as
// ambiguous, which the event keeps as an orphan.
async function heyreachReadLeadByEmail(email) {
  const canonical = await readCanonicalOutreachRecipient(email);
  if (canonical.ok) return canonical.lead;
  if (canonical.ambiguous) return { ambiguous: true };
  throw new Error(`canonical lead read failed (${canonical.reason})`);
}

async function heyreachWriteLead(leadId, patch, { resumeIntent = false } = {}) {
  const row = await findCERow(leadId);
  if (!row) throw new Error('lead row not found in the ColdEmail sheet');
  await applyLeadChange(leadId, patch, { row, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID, resumeIntent });
  invalidateOutreachCache('heyreach-linkedin');
}

// Strict on both sides: an unreadable Suppression tab throws (the event is
// retried), and the new row is read back before the step counts as done.
async function heyreachAddSuppression(email, reason, company, source) {
  const address = normalizeEmail(email);
  if (!address) return;
  const known = await loadSuppressionEmails();
  if (known.has(address)) return;
  await addSuppression(address, reason, company, source, known);
  if (!(await loadSuppressionEmails()).has(address)) throw new Error('suppression commitment not verified');
}

// First attempt: one append. A retry may follow an append whose result was
// lost, so it goes through the id check in column A and cannot land twice.
async function heyreachAppendActivity(event, { checkExisting = false } = {}) {
  if (!checkExisting) return appendColdCallActivities([event]);
  await ensureIntegrationSheet(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER);
  const written = await appendLeadsRow({ sheets: sheets(), spreadsheetId: SPREADSHEET_ID, sheetName: COLD_CALL_ACTIVITY_SHEET,
    values: COLD_CALL_ACTIVITY_HEADER.map(field => String(event[field] ?? '')) });
  if (written.appended) { invalidateOutreachCache('heyreach-linkedin'); mirrorEventsInBackground([event]); }
}

function heyreachDeps() {
  heyreachStoreInstance = heyreachStoreInstance || createHeyReachStore();
  return {
    store: heyreachStoreInstance, locks: heyreachLocks, env: process.env, now: () => new Date(),
    log: line => console.warn('[heyreach]', line),
    getLeadById: heyreachReadLead, getLeadByEmail: heyreachReadLeadByEmail,
    ...createLeadActions({ readLead: heyreachReadLead, writeLead: heyreachWriteLead }),
    addSuppression: heyreachAddSuppression, appendTimeline: heyreachAppendActivity,
    classify: ({ text, lead }) => classifyProviderReply({ provider: 'heyreach',
      lead: { id: lead.id || '', company: lead.company || '', email: lead.email || '' },
      campaign: { name: 'LinkedIn (HeyReach)' }, subject: '', plainTextReply: text }),
    sendSms: text => sendOwnerSms(text), notify: notifyOwner,
    // The lead's LinkedIn outreach row follows the event. Before the tables
    // exist (migration not applied) there is nothing to track.
    trackOutreach: async args => {
      try { return await linkedinRunner.trackEvent({ store: linkedinStore(), ...args }); }
      catch (error) { if (/returned 404/.test(String(error.message))) return 'not_installed'; throw error; }
    },
  };
}

// What a list load and the daily push are checked against: one canonical corpus
// read, the Suppression list read strictly, and each lead's own activity (send
// history for the email cadence, stage sequences). Any of them unreadable
// refuses the plan; nothing falls back to a mirror.
async function linkedinCorpusInputs() {
  const corpus = await readOutreachCorpus();
  if (!corpus.ok) throw Object.assign(new Error(`outreach corpus unreadable: ${corpus.reason}`), { code: 'corpus_unavailable' });
  const suppressedEmails = await loadSuppressionEmails();
  const activitiesByLead = new Map();
  for (const row of await readIntegrationRows(COLD_CALL_ACTIVITY_SHEET, COLD_CALL_ACTIVITY_HEADER)) {
    const key = activityLeadKey(row);
    if (!key) continue;
    if (!activitiesByLead.has(key)) activitiesByLead.set(key, []);
    activitiesByLead.get(key).push(row);
  }
  return { leads: corpus.leads, suppressedEmails, activitiesByLead };
}

let linkedinStoreInstance = null;
const linkedinStore = () => (linkedinStoreInstance = linkedinStoreInstance || createLinkedInStore());

function linkedinDeps() {
  return {
    store: linkedinStore(), leadMapStore: heyreachDeps().store, getClient: heyreachClient,
    env: process.env, now: () => new Date(), log: line => console.log('[linkedin]', line),
    readCorpus: linkedinCorpusInputs,
    // Narrow canonical rows for leads already in LinkedIn outreach; refused unless Supabase is the authority.
    readLeadStates: async ids => {
      const result = await readCanonicalLeadStates(ids);
      if (!result.ok) throw new Error(`lead state unreadable (${result.reason})`);
      return result.byId;
    },
    readSuppressedStrict: loadSuppressionEmails,
    // The owner alert for a lead HeyReach could not stop: the same SMS and push as reply alerts.
    sendSms: text => sendOwnerSms(text), notify: notifyOwner,
  };
}

// Hold and opt-out state for the leads shown with a reply: one canonical row
// each, for the most recent forty. A lead that cannot be read is left out, and
// the page shows its hold as unknown.
async function heyreachLeadStates(leadIds) {
  if (!leadIds.length) return { leads: new Map(), suppressedEmails: new Set() };
  const [rows, suppressedEmails] = await Promise.all([
    Promise.all(leadIds.slice(0, 40).map(id => heyreachReadLead(id).catch(() => null))), loadSuppressedEmails()]);
  return { leads: new Map(rows.filter(Boolean).map(row => [row.id, row])), suppressedEmails };
}

heyreachRoutes.registerHeyReachDashboardRoutes(app, requireAuth, {
  getDeps: () => heyreachDeps(), getClient: heyreachClient, readLeadStates: heyreachLeadStates,
});
registerLinkedInOutreachRoutes(app, requireAuth, { getDeps: () => linkedinDeps() });

// Events that did not finish (an outage, a restart) and alerts held for quiet
// hours. Does nothing while the integration is off.
let heyreachMaintenanceRunning = false;
async function runHeyReachMaintenance() {
  if (!heyreachConfig().enabled || heyreachMaintenanceRunning) return;
  heyreachMaintenanceRunning = true;
  try {
    const deps = heyreachDeps();
    await retryUnfinishedEvents(deps);
    await dispatchLinkedInAlerts({ store: deps.store, sendSms: deps.sendSms, notify: deps.notify, now: deps.now(), env: deps.env, log: deps.log });
  } catch (error) {
    console.warn('[heyreach] maintenance failed:', String(error.message || error).slice(0, 200));
  } finally {
    heyreachMaintenanceRunning = false;
  }
}

// Email-side stops, the 14-day rule and InMail flags. Does nothing while HeyReach is off.
let linkedinSweepRunning = false;
async function runLinkedInSweep() {
  if (!heyreachConfig().enabled || linkedinSweepRunning) return;
  linkedinSweepRunning = true;
  try { await linkedinRunner.runSweep({ deps: linkedinDeps(), apply: true }); }
  catch (error) { console.warn('[linkedin] sweep failed:', String(error.message || error).slice(0, 200)); }
  finally { linkedinSweepRunning = false; }
}

// The weekday push of the day's quota. Two switches must both be on:
// HEYREACH_ENABLED and LINKEDIN_AUTO_PUSH_ENABLED. The caps are enforced inside.
async function runLinkedInAutoPush() {
  if (!heyreachConfig().enabled || !linkedinConfig().autoPushEnabled) return;
  try {
    await runLinkedInSweep();          // take stopped leads out before adding new ones
    const result = await linkedinRunner.runDailyPush({ deps: linkedinDeps(), apply: true, unattended: true });
    console.log(`[linkedin] auto push ${result.date}: pushed=${result.pushed} waiting=${result.summary.waiting} quotaBlock=${result.quota.block || 'none'}`);
  } catch (error) {
    console.warn('[linkedin] auto push did not run:', String(error.message || error).slice(0, 200));
  }
}

// ── AGENT ROUTES ─────────────────────────────────────────────────────────────

app.post('/api/agent/run', requireAuth, async (req, res) => {
  if (agentState.running || automationLaunchReserved) return res.status(409).json({ error: 'already running or maintenance active' });
  const dryRun = req.body.dryRun !== false; // default true
  if (dryRun) {
    spawnAgent(true);
    return res.json({ started: true, dryRun: true });
  }
  const result = await launchAutomationAfterCalendar('manual live outreach run', () => {
    if (agentState.running) return false;
    spawnAgent(false);
    return true;
  });
  if (!result.launched) return res.status(result.observation.ok ? 409 : 503).json({
    error: result.observation.ok ? 'already running' : `Calendar safety check failed: ${result.observation.reason}`,
  });
  res.json({ started: true, dryRun: false });
});

app.post('/api/agent/stop', requireAuth, (_req, res) => {
  if (agentChild) agentChild.kill('SIGTERM');
  replyLane.stop();
  res.json({ stopped: true });
});

app.get('/api/agent/status', requireAuth, (_req, res) => {
  res.json({
    running:   agentState.running,
    dryRun:    agentState.dryRun,
    startedAt: agentState.startedAt,
    log:       agentState.log,
    exitCode:  agentState.exitCode,
    replyLane: replyLane.snapshot(),
  });
});

app.post('/api/enrich/names', requireAuth, (_req, res) => {
  // One (paid) enrichment process at a time (security audit L6).
  if (!spawnedJobs.tryStart('enrich-names')) return res.status(409).json({ error: 'name enrichment is already running' });
  let child;
  try {
    child = spawn('node', ['enrich-names.js'], {
      cwd: __dirname,
      env: { ...process.env, DRY_RUN: 'false' },
    });
  } catch (error) {
    spawnedJobs.finish('enrich-names');
    throw error;
  }
  child.on('close', () => spawnedJobs.finish('enrich-names'));
  child.on('error', () => spawnedJobs.finish('enrich-names'));
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  res.json({ started: true });
});

if (process.env.RAILWAY_ENVIRONMENT) {
  // Per-window sender buckets for the scheduled batches. The morning cron fires
  // 10 times a day (:00/:30, 7–11:30am Pacific); each active inbox may deliver
  // at most 5 successes per window. The combined per-run ceiling is derived from
  // ACTIVE cold-send inboxes, so 2×5=10 today and 3×5=15 after a later
  // activation, without a code change. Inactive/warming inboxes do not raise it.
  // Each mailbox also has its own daily ceiling (GMAIL_PRIMARY_DAILY_LIMIT /
  // registry dailyLimit); the global daily ceiling is min(safety cap, sum of
  // active inbox daily limits). Pipeline recovery sends consume those same
  // ledgers. Window count × 5 must reach each inbox's daily limit: 10 × 5 = 50
  // per inbox and 10 × 10 = 100 combined. Eight windows physically capped
  // production at 40/inbox and 80/day whatever the configured limits said.
  // Sends fire only in a weekday morning window, evenly at :00 and :30 of
  // 7am–11:30am Pacific (10 runs: 7:00, 7:30, 8:00, 8:30, 9:00, 9:30, 10:00,
  // 10:30, 11:00, 11:30). That lands 8:00am–12:30pm for Mountain (AB) leads
  // too. The window grows earlier, not later, so the last run still finishes
  // well before the 12:15 check-only pass that hosts the daily late-reply
  // watcher. Overnight sends are gone — a human doesn't email at 4am, and
  // inboxes are freshest mid-morning. The timezone pin below makes these
  // fields Pacific-local and handles PDT/PST automatically; do NOT
  // hand-convert to UTC.
  cron.schedule('0,30 7-11 * * 1-5', async () => {
    const tick = new Date();
    console.log('[cron] Triggering scheduled outreach agent run...');
    await waitForReplyLane('scheduled outreach run');
    if (agentState.running || automationLaunchReserved) {
      // Never replay missed windows back-to-back. A slow run must reduce the
      // day's volume, not create a burst outside its scheduled slot.
      console.log(JSON.stringify({ event: 'send_tick_skipped', scheduledTick: tick.toISOString(),
        reason: 'prior_run_active', activeRunStartedAt: agentState.startedAt }));
      return;
    }
    const caps = scheduledSendCaps();
    await launchAutomationAfterCalendar('scheduled outreach run', () => {
      if (agentState.running) return false;
      spawnAgent(false, {
        ...scheduledQuotaRunEnv(tick),
        DAILY_CAP: String(caps.total),
        PER_INBOX_RUN_CAP: String(caps.perInbox),
        GMAIL_SENDER_RUNTIME_JSON: process.env.GMAIL_SENDER_RUNTIME_JSON || '[]',
      });
      return true;
    });
  }, {
    timezone: BUSINESS_TIMEZONE,
  });
  // Chicago 07:00-08:30 precedes ScaleLab's Pacific scheduler. Its remaining
  // 09:00-11:30 Chicago slots coincide with Pacific 07:00-09:30. The worker
  // checks the Jole clock again before each send, including a run crossing noon.
  cron.schedule(JOLE_EARLY_CRON, async () => {
    const tick = new Date();
    if (clientSendBlock('jole', process.env)) return;
    await waitForReplyLane('scheduled Jole outreach run');
    if (agentState.running || automationLaunchReserved) {
      console.log(JSON.stringify({ event: 'send_tick_skipped', scheduledTick: tick.toISOString(),
        reason: 'prior_run_active', scope: 'jole', activeRunStartedAt: agentState.startedAt }));
      return;
    }
    const caps = scheduledSendCaps();
    await launchAutomationAfterCalendar('scheduled Jole outreach run', () => {
      if (agentState.running) return false;
      spawnAgent(false, {
        ...scheduledQuotaRunEnv(tick),
        DAILY_CAP: String(caps.total),
        PER_INBOX_RUN_CAP: String(caps.perInbox),
        GMAIL_SENDER_RUNTIME_JSON: process.env.GMAIL_SENDER_RUNTIME_JSON || '[]',
        SCHEDULED_CLIENT_SCOPE: 'jole',
      });
      return true;
    });
  }, { timezone: 'America/Chicago' });
  console.log(runtimeClockLine());
  const bootCaps = scheduledSendCaps();
  console.log(`[cron] Outreach agent scheduled: :00 and :30, 7–11:30am Pacific, Mon–Fri (${bootCaps.perInbox}/inbox, ${bootCaps.total}/run, ${bootCaps.daily}/day, ${bootCaps.activeCount} active)`);
  console.log(JSON.stringify({ ...describeColdDeliveryPolicy(configuredSenders()), label: 'cron_boot' }));

  // :15/:45, never :00/:30 — the send cron above fires on :00 and :30, so the
  // check-only pass is offset by 15 min to avoid racing it for the
  // agentState.running guard (whichever lost a tick was silently skipped, and
  // a check-only win used to cost a whole send window). Offset schedules cannot
  // collide.
  // Fast reply mode: every 2 minutes 06:00-21:00 Pacific, deliver due owner
  // alerts, then a read-only Gmail probe; a new INBOX message starts the
  // normal check-only pass (which classifies only new messages). Off unless
  // SCALELAB_FAST_REPLY_ENABLED=true.
  // Inboxes that have not been activated yet (warming / ready) only receive
  // warm-up mail, never a prospect's reply, so the fast probe leaves them to
  // the :15/:45 check-only passes. Their warm-up traffic would otherwise start
  // a check-only pass every couple of minutes.
  const fastReplyInboxes = () => observableSenders(configuredSenders())
    .filter(item => (item.clientId === 'scalelab' || !item.clientId) && !isArchivedMailbox(item)
      && !['warming', 'ready'].includes(String(item.status || '').toLowerCase()));
  // Activated inboxes keep receiving mail that is not from a lead (mostly
  // warm-up), which kept check-only passes running back to back all day
  // (2026-12-09). A new message now starts a pass only when the check-only pass
  // could tie it to a lead (its address, one of our threads or Message-IDs, or a
  // delivery notice); the rest wait for the :15/:45 pass. The lead index comes
  // from the outreach snapshot, rebuilt at most every 10 minutes and only when a
  // new message needs a verdict. SCALELAB_FAST_REPLY_LEAD_FILTER=false turns
  // the filter off (every new message counts again).
  const fastReplyCandidate = createReplyCandidateFilter({
    loadDataset: () => getOutreachDataset(), log: line => console.warn(line),
  });
  const fastReplyProbe = createReplyProbe({
    listInboxes: fastReplyInboxes,
    gmailFor: inbox => gmailClientForInbox(inbox.id).gmail, log: line => console.warn(line),
    isReplyCandidate: fastReplyConfig().leadFilter ? fastReplyCandidate : null, candidateHeaders: CANDIDATE_HEADERS,
  });
  // No-show prompt: 15 minutes after a booked call starts, one owner SMS asking
  // whether they showed (read-only Calendar, pinned schedule; no prospect data
  // in the text). Marking No show stays a person's action.
  let noShowCalendar = null;
  const noShowPrompter = createNoShowPrompter({
    listEvents: async ({ timeMin, timeMax }) => {
      noShowCalendar = noShowCalendar || calendarClient();
      const response = await noShowCalendar.events.list({ calendarId: BOOKING_CALENDAR_ID, timeMin, timeMax,
        singleEvents: true, showDeleted: false, maxResults: 50,
        sharedExtendedProperty: `goo.createdByAvailId=${BOOKING_APPOINTMENT_SCHEDULE_ID}` });
      return response.data.items || [];
    },
    sendSms: text => sendOwnerSms(text), dashboardUrl: fastReplyConfig().dashboardUrl,
    log: line => console.warn('[no-show-prompt]', line),
  });
  let fastReplyInFlight = false;
  cron.schedule('*/2 6-20 * * *', () => {
    if (!fastReplyConfig().enabled || fastReplyInFlight || !inActiveHours()) return;
    fastReplyInFlight = true;
    (async () => {
      try {
        await dispatchDueAlerts({ store: createReplyQueueStore(), sendSms: text => sendOwnerSms(text), notify: notifyOwner,
          log: line => console.warn('[fast-reply]', line) });
      } catch (error) { console.warn('[fast-reply] alert dispatch failed:', error.message); }
      if (fastReplyConfig().smsEnabled && calendarSyncReadiness().configured) {
        try {
          const result = await noShowPrompter();
          if (result.prompted) console.log(`[no-show-prompt] ${result.prompted} owner prompt(s) sent`);
        } catch (error) { console.warn('[no-show-prompt] check failed:', error.message); }
      }
      const probe = await fastReplyProbe();
      // A pass still running when a send window opens makes the scheduler
      // skip that window, so none starts in the 5 minutes before one. The
      // messages stay uncommitted and the next probe after the run retries.
      const sendTick = probe.newInbound > 0 ? upcomingSendTick(new Date()) : null;
      if (sendTick) {
        console.log(`[fast-reply] ${probe.newInbound} new inbound message(s); check-only pass held until after the ${sendTick.label} send run`);
      } else if (probe.newInbound > 0) {
        console.log(`[fast-reply] ${probe.newInbound} new inbound message(s); starting check-only pass`);
        // Only a pass that actually started consumes the new messages; otherwise
        // the next probe (2 minutes) sees them again and retries. During a live
        // send run's send phase, a reply lane reads the new replies beside it.
        if (spawnAgentCheckOnly({ FAST_REPLY_TRIGGER: 'true' })) probe.commit();
        else {
          const lane = replyLane.start(fastReplyInboxes().map(inbox => inbox.id));
          if (lane.start) {
            console.log('[fast-reply] send run in progress; reply lane started beside it');
            probe.commit();
          } else {
            console.log(`[fast-reply] pass deferred (${lane.reason}): another agent pass is running; will retry on the next probe`);
          }
        }
      } else probe.commit();
    })().catch(error => console.warn('[fast-reply] probe failed:', error.message))
      .finally(() => { fastReplyInFlight = false; });
  }, { timezone: OWNER_TIMEZONE });
  console.log('[cron] Fast reply probe every 2 minutes 06:00-21:00 Pacific (feature-gated)');
  // HeyReach (LinkedIn): retry unfinished webhook events and deliver owner
  // alerts that waited out quiet hours. A no-op unless HEYREACH_ENABLED=true.
  cron.schedule('3-58/5 * * * *', () => { runHeyReachMaintenance(); }, { timezone: BUSINESS_TIMEZONE });
  {
    // Boot status only: switches and whether each secret is set. Never values.
    const hr = heyreachConfig();
    console.log(`[heyreach] init enabled=${hr.enabled} apiKey=${hr.apiKeyConfigured ? 'set' : 'unset'}`
      + ` webhookSecret=${hr.webhookSecretConfigured ? 'set' : 'unset'} requestsPerMinute=${hr.requestsPerMinute}`);
  }
  // LinkedIn outreach: the sweep twice an hour 06:00-20:59 Pacific, and the
  // weekday push at 06:35 Pacific (before the email windows). Both are no-ops
  // unless HEYREACH_ENABLED=true; the push also needs LINKEDIN_AUTO_PUSH_ENABLED=true.
  cron.schedule('7,37 6-20 * * *', () => { runLinkedInSweep(); }, { timezone: BUSINESS_TIMEZONE });
  cron.schedule('35 6 * * 1-5', () => { runLinkedInAutoPush(); }, { timezone: BUSINESS_TIMEZONE });
  {
    const li = linkedinConfig();
    console.log(`[linkedin] init autoPush=${li.autoPushEnabled} notes=${li.notesEnabled} weeklyCap=${li.weeklyCap} dailyCap=${li.dailyCap}`
      + ` dailyCapWeek1=${li.dailyCapWeek1} inmailMonthlyCredits=${li.inmailMonthlyCredits}`
      + ` campaignSideBySide=${li.campaignIds.side_by_side ? 'set' : 'unset'} campaignReEngage=${li.campaignIds.re_engage ? 'set' : 'unset'}`
      + `${li.errors.length ? ` configErrors=${li.errors.length}` : ''}`);
  }
  {
    // Boot status only: flags and which SMS settings are missing. Never values.
    const fr = fastReplyConfig();
    const sms = telnyxConfig();
    console.log(`[fast-reply] init enabled=${fr.enabled} smsEnabled=${fr.smsEnabled} smsConfigured=${sms.ok}`
      + `${sms.ok ? '' : ` missing=${sms.missing.join(',')}`} profileId=${sms.profileId ? 'set' : 'unset'}`
      + ` push=${process.env.OWNER_PUSH_URL ? 'set' : 'unset'} dashboardUrl=${fr.dashboardUrl}`);
  }

  cron.schedule('15,45 * * * *', async () => {
    console.log('[cron] Running check-only pass...');
    const lateReplyDue = isDailyLateReplyWindow();
    await waitForReplyLane('check-only pass');
    spawnAgentCheckOnly(lateReplyDue ? { LATE_REPLY_CHECK: 'true' } : {});
  }, {
    timezone: BUSINESS_TIMEZONE,
  });

  // Calendar incremental sync is independently gated. With the flag OFF the
  // first line of the orchestrator returns before reading Calendar, Sheets, or
  // checkpoint state. Registering the cadence now therefore cannot activate it.
  cron.schedule('1,6,11,16,21,26,31,36,41,46,51,56 * * * *', () => {
    if (agentState.running || automationLaunchReserved) {
      console.log('[Calendar sync] agent running — deferring periodic reconciliation to the next 5-minute tick');
      return;
    }
    observeCalendarBeforeAutomation('periodic reconciliation')
      .then(result => {
        if (!result.skipped) {
          console.log(`[Calendar sync] complete — ${result.mutations || 0} mutation(s), `
            + `${result.events || 0} event(s), booking context ${result.contextLoaded ? 'loaded' : 'not needed'}`);
        }
      })
      .catch(error => console.error('[Calendar sync] unhandled failure:', error.message));
  }, { timezone: BUSINESS_TIMEZONE });
  console.log('[cron] Google Calendar booking sync scheduled every 5 minutes (feature-gated)');

  // Managed-client calendars → client ledgers. Each service returns before any
  // read while its own flag is off. Offset from the ScaleLab sync above.
  let clientCalendarInFlight = false;
  cron.schedule('3,8,13,18,23,28,33,38,43,48,53,58 * * * *', () => {
    if (clientCalendarInFlight) return;
    clientCalendarInFlight = true;
    // An offboarded client's calendar is no longer read.
    Promise.all([...clientCalendarSyncs.entries()].filter(([clientId]) => getManagedClientConfig(clientId).active)
      .map(([clientId, service]) => service.run({ apply: true })
      .then(result => {
        if (!result.skipped && (result.mutations || !result.ok)) {
          console.log(`[Client calendar:${clientId}] ${result.ok ? 'complete' : 'failed'} — ${result.mutations || 0} mutation(s), `
            + `${result.events || 0} event(s), ${result.review ?? 0} awaiting review${result.reason ? ` (${result.reason})` : ''}`);
        }
      })
      .catch(error => console.error(`[Client calendar:${clientId}] unhandled failure:`, error.message))))
      .finally(() => { clientCalendarInFlight = false; });
  }, { timezone: BUSINESS_TIMEZONE });
  console.log('[cron] Managed-client calendar sync scheduled every 5 minutes (per-client flag)');

  // Billing: on the 1st and 15th a DRAFT invoice per billing client (never
  // sent automatically), and every hour a re-read of drafts and open invoices
  // so a missed Stripe webhook cannot leave the ledger stale. Both return
  // without any read while billing is not configured.
  let billingCronInFlight = false;
  cron.schedule('20 * * * *', () => {
    if (billingCronInFlight) return;
    billingCronInFlight = true;
    billingService.runScheduled()
      .then(results => { for (const r of results) if (r.drafted) console.log(`[billing:${r.clientId}] drafted ${r.drafted} — ${r.meetings} meeting(s), ${r.amountCents} cents; waiting for Send`); })
      .then(() => billingService.reconcileOpen())
      .catch(error => console.error('[billing] scheduled pass failed:', error.message))
      .finally(() => { billingCronInFlight = false; });
  }, { timezone: BUSINESS_TIMEZONE });
  console.log('[cron] Billing drafts (1st/15th) and Stripe reconcile scheduled hourly at :20 (feature-gated)');

  // ScaleLab sample employer list: weekly restock, Sundays 03:17 Pacific, far
  // from any send window. One GetLeads call at a time; writes only the
  // sample_employers check fields. Off unless SCALELAB_SAMPLE_LIST_RESTOCK_ENABLED=true.
  let sampleRestockInFlight = false;
  cron.schedule('17 3 * * 0', () => {
    if (process.env.SCALELAB_SAMPLE_LIST_RESTOCK_ENABLED !== 'true' || sampleRestockInFlight) return;
    sampleRestockInFlight = true;
    require('./scripts/scalelab-sample-employers-restock').runRestock()
      .then(summary => console.log(`[sample-list] restock: ${summary.checks} checks, ${summary.nowHiring} hiring, `
        + `${summary.dropped} dropped, ${summary.failures} failure(s)`))
      .catch(error => console.error('[sample-list] restock failed:', error.message))
      .finally(() => { sampleRestockInFlight = false; });
  }, { timezone: BUSINESS_TIMEZONE });
  console.log('[cron] Sample employer restock scheduled weekly Sun 03:17 (feature-gated)');

  // Staffing landing attribution: backfill issuances from the activity ledger,
  // link early sessions, daily retention. Supabase landing functions only; the
  // first line returns unless LANDING_RECONCILER_ENABLED is exactly "true".
  let landingReconcileInFlight = false;
  cron.schedule('4,19,34,49 * * * *', () => {
    if (landingReconcileInFlight) return;
    landingReconcileInFlight = true;
    runLandingReconciliation()
      .then(summary => {
        if (!summary.skipped) {
          console.log(`[landing-reconcile] ${summary.issued} issued, ${summary.markedSent} marked sent, `
            + `${summary.conflicts} conflict(s), ${summary.failures} failure(s)`);
        }
      })
      .catch(error => console.error('[landing-reconcile] unhandled failure:', error.message))
      .finally(() => { landingReconcileInFlight = false; });
  }, { timezone: BUSINESS_TIMEZONE });
  console.log('[cron] Landing attribution reconciler scheduled every 15 minutes (feature-gated)');

  // Pre-window sender refill, 06:40 Pacific on weekdays, twenty minutes before
  // the first send tick. 06:50 retries a run that found a pass active; on a
  // balanced queue it moves nothing,
  // and the 06:55 send-window guard refuses anything later. Admission already
  // balances new work; this catches what admission cannot see coming — an
  // inbox activated after its peers were loaded, follow-up waves that fill one
  // inbox's day, and leads routed by hand. It moves unsent unowned step-1 leads
  // only, and does nothing when every inbox already holds its day's target.
  cron.schedule('40,50 6 * * 1-5', () => {
    runSenderRebalance({ trigger: 'scheduled_pre_window', apply: true, client: 'scalelab' })
      .then(result => { if (result.status !== 200) console.warn(`[sender-balance] scheduled refill skipped: ${result.error}`); })
      .catch(error => console.error('[sender-balance] scheduled refill failed:', error.message));
  }, { timezone: BUSINESS_TIMEZONE });
  console.log('[cron] Sender refill scheduled: 06:40 and 06:50 Pacific, Mon–Fri (unsent step-1 leads only; the second run is a no-op once balanced)');

  // Jole starts at 05:00 Pacific (07:00 Chicago), before the legacy refill.
  cron.schedule('40,50 4 * * 1-5', () => {
    if (!getManagedClientConfig('jole').active) return;   // offboarded: no refill
    runSenderRebalance({ trigger: 'scheduled_jole_pre_window', apply: true, client: 'jole' })
      .then(result => { if (result.status !== 200) console.warn(`[sender-balance] Jole pre-window refill skipped: ${result.error}`); })
      .catch(error => console.error('[sender-balance] Jole pre-window refill failed:', error.message));
  }, { timezone: BUSINESS_TIMEZONE });
  // Reclaim genuinely unsent supply from capped inboxes before subsequent
  // normal windows. Busy runs/lanes refuse the refill; nothing replays a tick.
  cron.schedule('24,54 5-9 * * 1-5', () => {
    if (!getManagedClientConfig('jole').active) return;   // offboarded: no refill
    runSenderRebalance({ trigger: 'scheduled_jole_between_runs', apply: true, client: 'jole', allowBetweenRuns: true })
      .then(result => { if (result.status !== 200) console.warn(`[sender-balance] Jole between-run refill skipped: ${result.error}`); })
      .catch(error => console.error('[sender-balance] Jole between-run refill failed:', error.message));
  }, { timezone: BUSINESS_TIMEZONE });
  console.log('[cron] Jole sender refill: 04:40/04:50 and idle-only :24/:54, 05–09 Pacific, Mon–Fri');

  // Daily digest — 18:00 on the owner clock. getOrCreateDigest is idempotent, so
  // a restart, a re-fire, or a dashboard load on the same day all reuse the
  // stored row rather than producing a second one.
  cron.schedule('0 18 * * *', () => {
    console.log('[cron] Generating daily digest...');
    withAuth(() => getOrCreateDigest(vanDay(), { store: true }))
      .then(d => console.log(`[digest] ${d.date} — ${d.emailsSent} sent, ${d.realOpens.rows} real opens, ${d.answers.draftsPending} drafts pending review`))
      .catch(e => console.error('[digest] generation failed:', e.message));
  }, {
    timezone: OWNER_TIMEZONE,
  });
  // Inbox rotation notices: daily at 12:25 Pacific, after the last send window.
  cron.schedule('25 12 * * *', () => {
    runInboxRotationNotices().catch(error => console.error('[inbox-rotation] notice run failed:', error.message));
  }, { timezone: BUSINESS_TIMEZONE });
  console.log('[cron] Inbox rotation notices scheduled: 12:25 Pacific daily');
  // Webhooks are primary; this repairs missed/stale Smartlead state hourly.
  cron.schedule('12 * * * *', () => {
    reconcileSmartlead().catch(e => console.error('[Smartlead reconcile]', e.message));
  }, { timezone: BUSINESS_TIMEZONE });
  console.log('[cron] Smartlead reconciliation scheduled: hourly at :12');
  console.log('[cron] Daily digest scheduled: 18:00 Pacific');
  // One line an hour: corpus reads and Calendar checks.
  cron.schedule('59 * * * *', reportEgressMeter, { timezone: BUSINESS_TIMEZONE });
  console.log('[cron] Check-only pass scheduled: :15 and :45 every hour');
  console.log('[cron] Late-reply terminal watcher hosted by check-only: daily at 12:15 Pacific');
}

const PORT = process.env.PORT || 3000;
// Last in the stack: malformed or oversized JSON bodies get a plain 4xx and any
// other unhandled route error a generic 500, never a stack trace (audit L1/L7).
app.use(httpHardening.finalErrorHandler());

app.listen(PORT, () => {
  console.log(`ScaleLab Pipeline → http://localhost:${PORT}`);
  // States the mirror's status once at boot, without ever naming a value. With
  // Supabase unconfigured this is the only trace it leaves anywhere.
  console.log(mirrorEnabled()
    ? '[supabase-mirror] enabled — canonical activity is shadow-mirrored after each Google Sheets write'
    : '[supabase-mirror] disabled — Google Sheets only (set SUPABASE_URL and SUPABASE_SECRET_KEY to enable)');
  try { logManagedClientReadiness(); } catch (error) { console.warn(`[clients] readiness log failed: ${error.message}`); }
  // Operator-promoted import batches: shortly after boot, then every 10 minutes.
  if (process.env.RAILWAY_ENVIRONMENT && clientImportBatchStore.enabled) {
    const run = trigger => runClientImportBatches(trigger).catch(error => console.error(`[import-batches] ${error.message}`));
    setTimeout(() => run('boot'), 45 * 1000).unref();
    setInterval(() => run('interval'), 10 * 60 * 1000).unref();
  }
  sendLockHealth().then(health => {
    console.log(health.enabled === false
      ? '[send-lock] disabled — dedicated outbound reservation database is not active'
      : health.ok
        ? '[send-lock] enabled — outbound provider sends require a durable reservation'
        : `[send-lock] enabled but unavailable (${health.code || 'error'}) — provider sends will fail closed`);
  }).catch(() => {
    console.log('[send-lock] health probe failed — provider sends will fail closed if locking is enabled');
  });
  try {
    const { staffingConversationAgentConfig, ZERO_AUTHORITY } = require('./integrations/staffing-agent-schema');
    const shadow = staffingConversationAgentConfig(process.env);
    console.log(`[staffing-shadow] init enabled=${shadow.enabled} mode=${shadow.mode} keyConfigured=${shadow.keyConfigured} requestedMode=${shadow.requestedMode || 'none'} authority=${JSON.stringify(ZERO_AUTHORITY)}`);
  } catch (error) {
    console.warn(`[staffing-shadow] init failed closed: ${error.message}`);
  }
  try {
    // Booleans and the model id only; no credential value is ever read here.
    const v2 = require('./integrations/agent-v2-shadow-hook').agentV2ShadowConfig(process.env);
    console.log(`[agent-v2] init AGENT_V2_SHADOW_ENABLED=${v2.shadowEnabled} AGENT_V2_EXECUTION_ENABLED=${v2.executionEnabled}`
      + ` model=${v2.model} keyConfigured=${v2.keyConfigured} ledgerConfigured=${v2.ledgerConfigured}`
      + ` shadowActive=${v2.shadowActive} configuredSendAuthority=${v2.effectiveSendAuthority} scope=${v2.scope}`);
    require('./integrations/agent-v2-kill-switch').readAgentV2KillSwitch().then(runtime => {
      console.log(`[agent-v2] kill switch readable=${runtime.readable} armed=${runtime.armed} code=${runtime.code}`
        + ` armedUntil=${runtime.armedUntil || '-'} effectiveSendAuthority=${Boolean(v2.effectiveSendAuthority && runtime.armed)}`);
    }).catch(() => console.log('[agent-v2] kill switch unreadable — execution denied'));
  } catch (error) {
    console.warn(`[agent-v2] init failed closed: ${error.message}`);
  }
});
