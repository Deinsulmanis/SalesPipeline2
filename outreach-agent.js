/**
 * ScaleLab Outreach Agent — Phase 1
 * ---------------------------------
 * Reads QUEUED leads from the same Google Sheet your pipeline dashboard uses,
 * sends one cold email per lead through your own Gmail (via the Gmail API),
 * then writes the result back to the sheet.
 *
 * It REUSES the auth pattern from server.js (token.json + auto-refresh) and the
 * same .env, so it drops into your existing project folder with no new plumbing.
 *
 * SAFETY (read this once):
 *   - DRY_RUN defaults to TRUE. Nothing is sent until you explicitly run with
 *     DRY_RUN=false. In dry-run it prints exactly what it WOULD send.
 *   - DAILY_CAP is a hard ceiling the loop cannot exceed.
 *   - It only touches leads whose `stage` === QUEUE_STAGE (default "Queued"),
 *     so it can never blast your whole sheet by accident.
 *   - It writes its own bookkeeping to columns R/S/T — it never overwrites the
 *     A:Q columns your dashboard manages.
 *
 * PREREQUISITES:
 *   1. In server.js, add the Gmail send scope and re-auth once (see chat notes).
 *   2. In .env add:
 *        FROM_EMAIL=deins@scalelabai.ca
 *        FROM_NAME=Deins (ScaleLab AI)
 *        # optional overrides:
 *        DAILY_CAP=12
 *        QUEUE_STAGE=Queued
 *        SENT_STAGE=Contacted
 *        MAILING_ADDRESS=ScaleLab AI, New Westminster, BC
 *
 * RUN:
 *   node outreach-agent.js            # dry run — sends nothing, just logs
 *   DRY_RUN=false node outreach-agent.js   # actually sends
 */

require('dotenv').config();
const { google }  = require('googleapis');
const { createTrackedAnthropic, wrapCreateMessage, FEATURES: ANTHROPIC_FEATURES } = require('./integrations/anthropic-usage');
const axios        = require('axios');
const cheerio      = require('cheerio');
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
// Junk classifier shared with check-leads.js (CLI) and server.js import —
// legacy junk rows predate the import choke point, so selection re-checks.
const { classify: classifyLeadEmail } = require('./check-leads');
// WARM-ONLY booking asset — see booking.js. Imported here for reply-driven
// booking links (question replies) and NOT by any cold template.
const { bookingSnippet, pricingDeflection, BOOKING_URL, containsBookingLink } = require('./booking');
// The only source of truth the reply-answering model may state as fact.
const { factsForLead } = require('./product-facts');
// Fixed commercial promise for the cold email. Deliberately NOT in booking.js:
// that module is the warm-only booking asset and the cold path is guarded
// against importing it.
const { guaranteeFor, hasIntactGuarantee } = require('./guarantee');
const { GmailOutreachProvider } = require('./integrations/outreach-providers');
const { SmartleadClient } = require('./integrations/smartlead-client');
const { SmartleadOutreachProvider } = require('./integrations/outreach-providers');
const { classifyReplyDetailed: classifyProviderReplyDetailed, deterministicReplyCategory } = require('./integrations/reply-classifier');
const {
  interpretInboundReply, recordPolicy: recordReplyPolicy, recordExecution: recordReplyExecution,
  addEffect: addReplyEffect, executionForRoute, executionForDelivery, finalizeReplyDecision,
  replyDecisionActivity, replyDecisionFor, productionFactsFromDecision,
  ROUTE: REPLY_ROUTE, EXECUTION_STATUS: REPLY_EXECUTION_STATUS, EFFECT: REPLY_EFFECT,
  POLICY_SOURCE: REPLY_POLICY_SOURCE,
} = require('./integrations/reply-decision');
const { orphanedHumanReplies, watchdogAlertEvent, resolvedWatchdogAlerts, watchdogResolutionEvent } = require('./integrations/reply-watchdog');
const { classifyReplyText, isUsableReplyIdentity, REPLY_STATE,
  NEEDS_HUMAN_REASON } = require('./integrations/canonical-reply');
// ONE ownership model, shared with the CRM. The sender asks it rather than
// keeping a second opinion about who may act on a lead.
const { NON_COLD_STAGES, deriveAutomationOwnership, mayColdSend } = require('./integrations/automation-ownership');
const { planHumanOutboundIngestion, matchOutbound, latestHumanOutboundAt } = require('./integrations/human-outbound');
const { latestResponseAt } = require('./integrations/prospect-response');
// Stage 1 Supabase mirror. Optional and non-blocking: the agent's authoritative
// write is the Google Sheets append above it, and this cannot affect it.
const { mirrorEventsInBackground } = require('./integrations/supabase-mirror');
const { mirrorCycleSnapshotInBackground, outreachStateMode, applyLeadChange, applyLeadChanges,
  readOutreachCorpus, sheetsFallbackAllowed, outreachWriteAuthority, getOutreachLeadById } = require('./integrations/outreach-state');
const { freshLeadFromSnapshot, createFreshSendStateLoader } = require('./integrations/fresh-send-state');
const { buildSendRunPlan } = require('./integrations/send-run-plan');
const { createPgSendQuotaStore } = require('./integrations/send-quota-store');
const { createSendQuotaCoordinator, preDeliveryRefusal } = require('./integrations/send-quota-coordinator');
const { createSenderPacer } = require('./integrations/sender-pacer');
const { runSenderLanes, runClientOverlappedSenderLanes, concurrentSenderLanesEnabled } = require('./integrations/sender-lanes');
// Stage 3D: dual-read measurement only. No decision below reads its result.
const { probeOutreachParity, formatProbeLine } = require('./integrations/outreach-dual-read');
const { normalizeEmail, buildMappingKey, ACTIVE_STATUSES } = require('./integrations/smartlead-safety');
const { parseGoogleServiceAccountJson } = require('./integrations/google-service-account');
const { staffingSendBlockReason, assertStaffingSendAllowed } = require('./integrations/staffing-launch-gate');
const { assertSendAuthorized, sendAuthorization } = require('./integrations/send-authorization');
const { evaluateFreshSendSafety, guardProviderSend } = require('./integrations/send-safety-revalidate');
const {
  createProviderClassifier, coldDeliveryVerdict, admitByRecipientProvider, recipientProviderPolicy,
  describeColdDeliveryPolicy,
} = require('./integrations/cold-delivery-policy');
// Temporary recipient-provider gate: one domain-level MX cache per worker run.
const recipientProviderClassifier = createProviderClassifier();
const {
  withGmailProviderSend, withOutboundReservation, confirmOutboundReservation,
  isDefinitePreDeliveryFailure, getOutboundReservation, assertSendLockReady,
  sendLockEnabled, STATUS: SEND_RESERVATION_STATUS,
  confirmReconciledReservation, markReservationReconciliationRequired,
} = require('./integrations/send-lock');
const {
  ordinaryColdActionId, stageSequenceActionId, smartleadEnqueueActionId,
} = require('./integrations/outbound-action-id');
const { routedLeadReady } = require('./integrations/campaign-routing');
const { outreachBlockForLead, isArchivedLead, archiveReasonFromNotes, ARCHIVED_REPLY_EVENT_TYPE } = require('./integrations/lead-archive');
// Managed clients: ownership travels with every send action and reply.
const { actionOwnership, resolveLeadClient } = require('./integrations/clients/ownership');
const { resolveReplyClientContext } = require('./integrations/clients/reply-policy');
const { handleManagedClientReply, managedReplyNeedsHandler } = require('./integrations/clients/reply-pipeline');
const { buildClientSuppression } = require('./integrations/clients/suppression');
const { getClient: getManagedClient } = require('./integrations/clients/registry');
const { getLedgerStore } = require('./integrations/clients/ledger-store');
const { loadClientMeetingHolds, clientMeetingHoldReason, describeClientMeetingHolds } = require('./integrations/clients/meeting-hold');
// Loaded once per send run (see run()). null = not loaded, which holds nothing.
let CLIENT_MEETING_HOLDS = null;
const { leadsInEmailScope, tenantOf } = require('./integrations/clients/email-scope');
const { mailboxLeadScope } = require('./integrations/mailbox-conversation-ownership');
const {
  createClientCapacityState, clientSendCountsToday, clientCapacityVerdict, recordClientSend, clientCapacitySnapshot,
} = require('./integrations/clients/capacity');
const { DEFAULT_CLIENT_ID, offboardedClientIds } = require('./integrations/clients/registry');
const { planDeliveryLeadOutcomes } = require('./integrations/delivery-lead-outcome');
const { PLACEMENT_TEST_EVENT, PLACEMENT_TEST_CLIENT, PLACEMENT_TEST_RECIPIENTS, validPlacementLabel, placementMessage, placementSenders, runPlacementTest } = require('./integrations/placement-test');
const { clientSendBlock } = require('./integrations/clients/send-policy');
const { clientSendWindowVerdict } = require('./integrations/clients/send-windows');
// Staffing supplies its own locked copy only. Sender selection, thread pinning,
// quota, observer, suppression and ownership all stay on the shared path.
const {
  renderStaffingEmail, validateStaffingEmail, isStaffingCampaign, staffingCampaignFor, isStaffingTemplateId,
} = require('./integrations/staffing-campaign');
const { landingLinkMetadata, PLAN_STATUS: LANDING_PLAN_STATUS } = require('./integrations/landing-link-token');
const {
  staffingColdStepLandingPlan, staffingWarmReplyLandingPlan, warmReplyTemplate,
  buildIssuanceRecord, ensureLandingIssuance, recordLandingLinkSent,
} = require('./integrations/landing-link-issuance');
// Every staffing version (V1, V2) shares the staffing send path; only its copy differs.
// Managed clients' cold copy (clients/client-email.js): same delivery, cadence
// and safety gates as ScaleLab's; only the copy and its personalization differ.
const { isClientTemplateId, renderClientLeadEmail, validateClientLeadEmail, clientSelectionHold, clientFollowUpHold } = require('./integrations/clients/client-email');
// The reactivation gate is defined once, in the shared pipeline-state model.
const { manualHoldReleased, applyHoldToNotes, applyResumeToNotes, stageRequiresHold,
  deriveCallLifecycle, deriveHotState, sendSuppressionReason } = require('./integrations/pipeline-state');
const {
  evaluateStageSequence, buildSequenceEmail, sequenceStepEventId, SEQUENCE_EVENTS,
  resolveSequenceThread, provenSequenceSenderId, automaticEnrollmentDecision,
  automaticEnrollmentEventId, deriveSequenceState,
} = require('./integrations/stage-sequences');
const {
  GENERIC_SEQUENCE_ID, genericConfig, genericEligibility, genericJourneyThread,
  genericEnrollmentEventId,
} = require('./integrations/generic-reengagement');
const {
  sequenceRfcMessageId, coldStepRfcMessageId, verifyThreadOwnership, findSuccessfulSequenceSend,
} = require('./integrations/gmail-stage-sequence');
const { wrapSheetsReadClient } = require('./integrations/google-sheets-resilience');
const { persistActivityEvents } = require('./integrations/activity-ledger-batch');
const { stageSendGate } = require('./integrations/pipeline-sequence-safety');
const { PROMOTION_TRIGGER, resolvePromotionIdentity, promotionDecision } = require('./integrations/promotion-policy');
const {
  coldSendAttribution, stageSequenceAttribution, acquisitionAttribution,
  attributionFromActivity, replyTouchAttribution, latestSendAttribution, promotionAttribution,
  LEGACY_UNKNOWN, familyForLead, CAMPAIGN_FAMILY, resolveLeadFamily, isManagedFamily,
} = require('./integrations/campaign-versions');
const { findOriginalSentThread, resolveColdFollowUpThread } = require('./integrations/gmail-threading');
const { appendLeadsRow } = require('./integrations/leads-sheet-append');
const { readCanonicalOutreachRecipient } = require('./integrations/outreach-state');
const { scaleLabOwner, observationForIntent, verifiedContext } = require('./integrations/scalelab-response-classification');
const { routingConfig } = require('./integrations/scalelab-reply-router');
const { createScaleLabReplyActionStore } = require('./integrations/scalelab-reply-action-store');
const { activityMetadata, laterEvidence, runScaleLabReplyRouting, ownsActionMessage } = require('./integrations/scalelab-reply-pass');
const { INTENT: SAMPLE_LIST_INTENT } = require('./integrations/scalelab-sample-list');
const { sampleListConfig, makeRecheck, draftSampleListForAction, autoSendReadyDrafts,
  recordSentAndOutcomes } = require('./integrations/scalelab-sample-list-flow');
const { createSampleListStore } = require('./integrations/scalelab-sample-list-store');
const { createGetLeadsJobsClient } = require('./integrations/getleads-jobs');
const { fastReplyConfig } = require('./integrations/scalelab-fast-reply');
const { queueRoutedReplies, dispatchDueAlerts } = require('./integrations/scalelab-reply-alerts');
const { createReplyQueueStore } = require('./integrations/scalelab-reply-queue-store');
const { createReplyDrafter, claudeEngine } = require('./integrations/scalelab-reply-drafter');
const { sendOwnerSms } = require('./integrations/telnyx-sms');
const { notifyOwner } = require('./integrations/owner-notify');
const { appendStaffingComplianceFooter, staffingSenderIdentity } = require('./integrations/staffing-compliance');
const gmailMailboxObserver = require('./integrations/gmail-mailbox-observer');
const { DELIVERY_CLASS, classifyDeliveryStatus } = require('./integrations/delivery-status');
const { planMailboxEvents, commitObservation, ownReplyText } = require('./integrations/mailbox-observation-events');
const { SEND_PHASE_MARKER, replyLaneObservation, replyLaneMayPlan, replyLaneSenderIds } = require('./integrations/reply-lane');
const { inboxMayRoute, preferNextReply } = require('./integrations/reply-candidate-selection');
const { stripQuotedReply } = require('./integrations/reply-reconciliation');
const {
  wrapGmail, runWithGmailFeature, gmailUsageSnapshot, recordGmailRequest,
  getMailboxBackoff, hydrateMailboxBackoff, clearMailboxBackoff, shouldSkipOptionalGmail,
  recordFollowUpBlocked, persistedGmailMessageIds,
} = require('./integrations/gmail-api-guard');
const {
  classifyOutboundTouch, observerFollowUpVerdict, DEFAULT_MAX_AGE_MINUTES: GMAIL_OBSERVER_FOLLOWUP_MAX_AGE_MINUTES,
} = require('./integrations/gmail-followup-safety');
const { observeStaffingConversationShadows, evaluateStaffingConversationShadow } = require('./integrations/staffing-agent-shadow');
const { offerForLead, warmResponse, bookingUrlForFamily } = require('./integrations/offer-config');
const { ACTION: REPLY_RESPONSE_ACTION, decideReplyResponse, numericConfidence, POSITIVE_AUTOSEND_FLOOR,
  isStaffingReplyContext } = require('./integrations/reply-response-policy');
const { classifyStaffingReply, unroutedReplyDecision, STAFFING_CLARIFICATION,
  overlayStaffingReplyClassification, notesForStaffingWarmAction, inboundWarmReplyAlreadySent,
  staffingReplyHistory, staffingRepeatReason, staffingHumanTouchBlock,
} = require('./integrations/staffing-reply-policy');
const {
  inboundAlreadyEvaluated, committedInboundClassification, inboundMessageIdOf,
  skipHandlerForEvaluatedMessage, recordedTerminalReply, NOTE_ALREADY_HANDLED,
} = require('./integrations/inbound-reply-guard');
const { commercialListUnsubscribeHeaders } = require('./integrations/commercial-email-headers');
const {
  staffingFunnelFromSend, staffingFunnelFromReply, staffingFunnelFromWarmDelivery,
} = require('./integrations/staffing-funnel');
const { STAFFING_CAMPAIGN_REF } = require('./integrations/staffing-compliance');
const { authoritativeProvider, assertGmailProviderAllowed, assertSmartleadEnqueueAllowed } = require('./integrations/provider-ownership');
const { deliverProspectReply, responseActionId } = require('./integrations/prospect-reply-delivery');
const { buildConversationState } = require('./integrations/conversation-state');
const { indexConversationEvidence, selectConversationEvidence } = require('./integrations/conversation-evidence');
const { createPgAgentV2Store } = require('./integrations/agent-v2-store');
const { agentV2ShadowConfig, shadowCandidate, runAgentV2ShadowPass } = require('./integrations/agent-v2-shadow-hook');
const { agentV2FinalFreshness } = require('./integrations/agent-v2-freshness');
const { readAgentV2KillSwitch } = require('./integrations/agent-v2-kill-switch');
const { CANARY: AGENT_V2_CANARY, canaryPreScope, canaryCapVerdict } = require('./integrations/agent-v2-canary');
const { ACTION_HEADER: AGENT_V2_ACTION_HEADER, locateAgentV2Send, reconcileAgentV2Send } = require('./integrations/agent-v2-send-recovery');
const { runAgentV2OneShotReadiness } = require('./integrations/agent-v2-orchestration');
const { executeAgentV2Qualification, FLAG: AGENT_V2_EXECUTION_FLAG } = require('./integrations/agent-v2-execution');
const { QUALIFY_ACTION: AGENT_V2_QUALIFY_ACTION, pendingDecisionActivity,
  pendingDecisionFor, pendingProofMatches,
  confirmedQualificationActivity } = require('./integrations/agent-v2-pending-decision');
const { findLiveBooking } = require('./integrations/live-booking-gate');
const { createMeetingTimes, calendarEventLister } = require('./integrations/meeting-times');
// Historical demo pairs (the retired voice-receptionist demo) still keep a lead
// out of ordinary cold follow-ups; nothing creates or delivers new ones.
const { hasUndeliveredDemoPair } = require('./integrations/demo-intent-state');
const { oldestDueFirst, followUpSuccessTarget } = require('./integrations/scheduler-fairness');
const { isFollowUpDue, FOLLOW_UP_STEP_COUNT, addVancouverDays, vancouverDayStart } = require('./integrations/sequence-timing');
const { sendCalendarDay } = require('./integrations/send-calendar');
const { BUSINESS_TIMEZONE } = require('./integrations/business-clock');
const { unrecoveredTouchBlock } = require('./integrations/same-touch-recovery');
const { planOooResume, buildOooResumeEvent, oooResumeCopy } = require('./integrations/ooo-pause');
const { fairShareQueuedOrder } = require('./integrations/scheduled-slot-allocator');
const {
  franchiseDomainOfEmail, franchiseDomainSendsToday, createFranchiseDomainThrottle, interleaveFranchiseLeads,
} = require('./integrations/staffing-franchise');
// Campaign 3 / Campaign 4 (HOLD Company Test) daily split of ScaleLab's cap.
const {
  campaignSplitFromEnv, campaignSendsToday, planDailySplit, splitLogLine, createCampaignSplitThrottle,
  interleaveCampaign4Leads, campaign4Email1Fraction,
} = require('./integrations/campaign-4-share');
const { isCampaign4Marked } = require('./integrations/staffing-campaign');
// Insurance Campaign 1: its own share bucket (0 today), outside the Campaign 3 /
// Campaign 4 split, and catch-all addresses last among its own queued leads.
const { isInsuranceMarked, insuranceCatchAllsLast, insuranceC1Live, insuranceQueueBlock } = require('./integrations/insurance-campaign');
const { commercialRoofingQueueBlock } = require('./integrations/commercial-roofing-campaign');
const { isReengagementStaffingMarked } = require('./integrations/reengagement-staffing-campaign');
const {
  RS_ACTION_TYPE, RS_JOURNEY_PURPOSE, RS_BUCKET, reengagementStaffingSendConfig, reengagementShare, businessDayKey,
  capAfterReengagement,
} = require('./integrations/reengagement-staffing-send');
const { runReengagementStaffingPass } = require('./integrations/reengagement-staffing-pass');
const { reengagementReplyPolicy, reengagementHumanReplyReason } = require('./integrations/reengagement-staffing-replies');
const { securityFirmsQueueBlock } = require('./integrations/security-firms-campaign');

// A queued lead of a paused campaign whose queue is open (queueing only,
// sending paused) is held by its send block on every run by design: one log
// line per campaign per run, not one warning per lead. Anything else such a
// lead's queue block refuses still warns per lead.
const PAUSED_QUEUE_GATES = Object.freeze({
  insurance_campaign_1_held: Object.freeze({ label: 'Insurance Campaign 1', queueBlock: insuranceQueueBlock }),
  commercial_roofing_held: Object.freeze({ label: 'Commercial Roofing', queueBlock: commercialRoofingQueueBlock }),
  security_firms_held: Object.freeze({ label: 'Security Firms Campaign', queueBlock: securityFirmsQueueBlock }),
});
const {
  INSURANCE_BUCKET, insuranceShareFromEnv, capForCampaignSplit, insuranceSendsToday, insuranceShareLogLine,
  createInsuranceShareThrottle,
} = require('./integrations/insurance-campaign-1-share');
const {
  credentialsFor: gmailCredentialsFor, parseRegistry: parseGmailRegistry, withDefaultInboxes: withDefaultGmailInboxes,
} = require('./integrations/gmail-inbox-registry');
const {
  configuredSenders, observableSenders, chooseSender, pinnedSenderId, senderCountsToday, successfulSendCountToday,
} = require('./integrations/gmail-sender-routing');
const { capacityFromEnv } = require('./integrations/gmail-sender-capacity');
const {
  createSendingWindowQuota, sendingWindowVerdict, consumeSendingWindowSuccess,
  sendingWindowRemainingBySender, sendingWindowSnapshot,
} = require('./integrations/sending-window-quota');
const {
  assembleFinalEmail,
  splitPersonalization,
  dedupePersonalizationBlocks,
  canonicalCta,
  validateFinalEmail,
} = require('./integrations/final-email');
const {
  COLD_CALL_ACTIVITY_SHEET,
  COLD_CALL_ACTIVITY_HEADER,
  COLD_CALL_STAGE_IDS,
} = require('./integrations/cold-call-pipeline');
const {
  DEFAULT_LATE_REPLY_LOOKBACK_DAYS,
  DEFAULT_LATE_REPLY_BATCH_LIMIT,
  selectLateReplyCandidates,
  existingLateReplyEventIds,
  processLateReply,
} = require('./integrations/late-reply');
// Email templates of retired offers (lead-archive RETIRED_OFFERS). Their copy
// was removed; a lead still carrying one of these ids can never be sent to, and
// is excluded from cold follow-up selection.
const RETIRED_EMAIL_TEMPLATE_IDS = new Set(['dental-guarantee-v1', 'roofing-survey-v1']);
const RETIRED_ROOFING_TEMPLATE_ID = 'roofing-survey-v1';

// ── CONFIG ────────────────────────────────────────────────────────────────────

const TOKEN_PATH     = path.join(__dirname, 'token.json');
const SPREADSHEET_ID = process.env.SPREADSHEET_ID;
const SHEET_NAME     = 'ColdEmail';

const DRY_RUN          = process.env.DRY_RUN !== 'false';          // default TRUE
// CHECK_ONLY runs reply/bounce detection with REAL sheet writes, but skips
// every email send. Distinct from DRY_RUN, which also
// skips the writes. Used by the 30-minute cron for near-real-time detection.
const CHECK_ONLY       = process.env.CHECK_ONLY === 'true';
// Reply lane (integrations/reply-lane.js): a check-only pass started beside a
// live send run. Incoming replies only, no mailbox cursor, no sends.
const REPLY_LANE       = process.env.REPLY_LANE === 'true';
const SCHEDULED_CLIENT_SCOPE = process.env.SCHEDULED_CLIENT_SCOPE === 'jole' ? 'jole' : '';
const PLACEMENT_TEST_LABEL = String(process.env.PLACEMENT_TEST_LABEL || '').trim();
// Terminal leads are checked only when the existing check-only scheduler
// explicitly enables this flag for its once-daily window.
const LATE_REPLY_CHECK = process.env.LATE_REPLY_CHECK === 'true';
const LATE_REPLY_LOOKBACK_DAYS = parseInt(process.env.LATE_REPLY_LOOKBACK_DAYS || String(DEFAULT_LATE_REPLY_LOOKBACK_DAYS), 10);
const LATE_REPLY_BATCH_LIMIT = parseInt(process.env.LATE_REPLY_BATCH_LIMIT || String(DEFAULT_LATE_REPLY_BATCH_LIMIT), 10);
// High-frequency sent-mail and terminal-thread scans are owned by the
// incremental Gmail History observer. These flags restore the legacy Gmail
// fan-out only for a deliberate audit — never the default check-only path.
const GMAIL_HUMAN_OUTBOUND_SCAN = process.env.GMAIL_HUMAN_OUTBOUND_SCAN === 'true';
const GMAIL_LATE_REPLY_THREAD_SCAN = process.env.GMAIL_LATE_REPLY_THREAD_SCAN === 'true';
// Master kill switch. Fail-safe: sending is OFF unless the env var is the
// literal string 'true' — an absent or mistyped value means no mail leaves.
// Checked immediately before every sendEmail call, not at startup, so a
// mid-run config change can never race past it. Reply/bounce detection is
// unaffected: those passes only ever PREVENT mail.
const SENDING_ENABLED  = process.env.SENDING_ENABLED === 'true';
// Temporary backlog lever: follow-ups may use each sender's whole window bucket
// and initials only fill what is left. No cap, window or limit changes.
const FOLLOW_UP_DRAIN_MODE = process.env.FOLLOW_UP_DRAIN_MODE === 'true';
// Stage-specific recovery journeys (Hot follow-up, no-show, cancelled call,
// demo, timing). SEPARATE from SENDING_ENABLED on purpose: the original cold
// campaign keeps running on its own switch, and this one defaults OFF so the
// engine can ship, be previewed and be tested without a single stage email
// leaving. Both must be true for a stage step to send.
const STAGE_SEQUENCES_ENABLED = process.env.STAGE_SEQUENCES_ENABLED === 'true';
const GMAIL_SENDERS_BOOT = configuredSenders();
const SENDER_CAPACITY = capacityFromEnv(GMAIL_SENDERS_BOOT);
const DAILY_CAP        = SENDER_CAPACITY.globalPerRunLimit;
const PER_INBOX_RUN_CAP = parseInt(process.env.PER_INBOX_RUN_CAP || '5', 10);
const DAILY_SEND_LIMIT = SENDER_CAPACITY.globalDailyLimit;
// Below this, a drafted answer goes to the review queue instead of the prospect.
// Deliberately high: a wrong auto-answer costs more than a slower human one.
const ANSWER_CONFIDENCE_FLOOR = parseInt(process.env.ANSWER_CONFIDENCE_FLOOR || '85', 10);
const QUEUE_STAGE = process.env.QUEUE_STAGE || 'Queued';      // set a lead's stage to this to queue it
const SENT_STAGE  = process.env.SENT_STAGE  || 'Contacted';   // stage the agent moves it to after sending
const FROM_EMAIL  = process.env.FROM_EMAIL;                   // must be the authed Google account
const FROM_NAME   = process.env.FROM_NAME || 'ScaleLab AI';
const MAILING_ADDRESS   = process.env.MAILING_ADDRESS || 'ScaleLab AI, New Westminster, BC';
const SIGNATURE_NAME    = process.env.SIGNATURE_NAME    || 'Deins Ulmanis';
const SIGNATURE_COMPANY = process.env.SIGNATURE_COMPANY || 'ScaleLabAi';
const SIGNATURE_SITE    = process.env.SIGNATURE_SITE    || 'scalelabai.ca';
const SIGNATURE_PHONE   = process.env.SIGNATURE_PHONE   || '604 836 9902';
const EMAIL_SIGNATURE   = `— ${SIGNATURE_NAME}\n${SIGNATURE_COMPANY}\n${SIGNATURE_SITE}\n${SIGNATURE_PHONE}`;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
// Optional safety scope for controlled owned-address tests. When set, every
// detection and send phase is restricted to this one durable lead ID. Normal
// scheduled runs leave it unset and retain their existing behavior.
const TARGET_LEAD_ID = String(process.env.TARGET_LEAD_ID || '').trim();
const anthropicClient = ANTHROPIC_API_KEY
  ? createTrackedAnthropic({ apiKey: ANTHROPIC_API_KEY })
  : null;
const _rawProposalBase = (process.env.PROPOSAL_BASE || '').trim();
const PROPOSAL_BASE    = (/^https?:\/\//i.test(_rawProposalBase) ? _rawProposalBase : 'https://scalelabaireceptionistproposal.netlify.app').replace(/\/$/, '');

// Random pause between sends so traffic looks human (ms). A 21-send window
// averages ~22 min at this range, so a pass ends well before the next :00/:30
// slot; a pass still running there makes that slot skip (no catch-up).
const MIN_DELAY = 30 * 1000;
const MAX_DELAY = 90 * 1000;

// ColdEmail columns A:Y — must stay in sync with CE_COLUMNS in server.js
//   A=id  B=company  C=contactName  D=email  E=city  F=tradeType  G=website
//   H=stage  I=emailStatus  J=lastEmailedAt  K=emailStep  L=notes
//   M=reviewCount  N=rating  O=tier  P=siteContext … X=intendedCampaignVersion
//   Y=clientId (explicit tenant owner; blank only on rows not yet backfilled)
const COLUMNS = [
  'id','company','contactName','email','city','tradeType','website',
  'stage','emailStatus','lastEmailedAt','emailStep','notes',
  'reviewCount','rating','tier','siteContext','campaign','campaign_notes','enrichment_attempted',
  'leadNiche','senderInboxId','emailTemplateId','routingRequired','intendedCampaignVersion',
  'clientId',
];
const AGENT_COLS  = []; // integrated into COLUMNS for ColdEmail
const READ_RANGE  = `${SHEET_NAME}!A:Y`;
const CAMPAIGN_INTEGRATIONS_SHEET = 'CampaignIntegrations';
const PROVIDER_LEADS_SHEET = 'ProviderLeadMappings';
const GMAIL_OBSERVATION_STATE_SHEET = 'GmailObservationState';
// J..O carry recovery so a bounded catch-up survives a restart, a crash, a
// deploy or a Gmail quota stop and resumes from the exact proven high-water
// instead of the original stale point.
const GMAIL_OBSERVATION_STATE_HEADER = ['senderInboxId','historyId','lastSuccessfulAt','lastAttemptAt','lastError','health','mode','bootstrapState','messagesObserved',
  'recoveryActive','recoverySince','recoveryAnchor','recoveryThroughId','recoveryProcessed','backoffUntil'];
let CAMPAIGN_PROVIDERS = new Map();
let ACTIVE_PROVIDER_LEADS = new Set();
let ACTIVE_PROVIDER_EMAILS = new Set();
let EXISTING_PROVIDER_CAMPAIGN_EMAILS = new Set();
const SCRAPE_SKIP = '__scraped__'; // stored in siteContext when site returned no usable text

// Cold Calls (Leads) sheet — used when auto-promoting interested replies
const LEADS_SHEET   = 'Leads';
const LEADS_RANGE   = `${LEADS_SHEET}!A:W`;
const LEADS_COLUMNS = [
  'id','type','first','last','brokerage','tradeType','company',
  'city','cityTrade','phone','email','website',
  'stage','priority','followup','notes','created',
];

let coldCallActivityReady = false;

async function ensureColdCallActivitySheet() {
  if (coldCallActivityReady) return;
  const s = sheets();
  const ss = await s.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const exists = ss.data.sheets.find(sh => sh.properties.title === COLD_CALL_ACTIVITY_SHEET);
  if (!exists) {
    await s.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: COLD_CALL_ACTIVITY_SHEET } } }] },
    });
  }
  await s.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `${COLD_CALL_ACTIVITY_SHEET}!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [COLD_CALL_ACTIVITY_HEADER] },
  });
  coldCallActivityReady = true;
}

// Activity recording is additive and best-effort. A logging problem must never
// turn a successful Gmail send into a retry or change outbound selection.
async function recordColdCallActivity(record) {
  try {
    await ensureColdCallActivitySheet();
    const complete = { eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), ...record };
    await sheets().spreadsheets.values.append({
      spreadsheetId: SPREADSHEET_ID,
      range: `${COLD_CALL_ACTIVITY_SHEET}!A:J`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [COLD_CALL_ACTIVITY_HEADER.map(key => String(complete[key] ?? ''))] },
    });
    // Shadow mirror, only once the authoritative append succeeded.
    mirrorEventsInBackground([complete]);
  } catch (error) {
    console.warn(`[ColdCallActivity] non-blocking log failure for ${record.email || record.leadId}: ${error.message}`);
  }
}

// How many ColdEmail rows share this address. resolvePromotionIdentity() fails
// closed when an address is ambiguous across twins, but that guard only works
// if it is told the count -- the server passes it, and until now the agent did
// not, so the protection was inert on every automatic promotion path. Counting
// from the lead array the caller already holds keeps it read-free.
function coldEmailTwinCount(allLeads, email) {
  const key = normEmail(email);
  if (!key || !Array.isArray(allLeads)) return 1;
  return allLeads.filter(row => normEmail(row.email) === key).length || 1;
}

async function upsertColdCallLeadFromEvent(lead, stage, note, options = {}) {
  if (!COLD_CALL_STAGE_IDS.has(stage)) return null;
  try {
    const response = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: LEADS_RANGE });
    const rows = response.data.values || [];
    const boardLeads = rows.slice(1).map(row => Object.fromEntries(LEADS_COLUMNS.map((field, index) => [field, row[index] || ''])));
    const identity = resolvePromotionIdentity(lead, boardLeads, { coldEmailTwinCount: options.coldEmailTwinCount || 1 });
    const decision = promotionDecision({
      trigger: options.trigger || PROMOTION_TRIGGER.MANUAL, targetStage: stage,
      coldEmailLead: lead, identity, verifiedDemoPair: options.verifiedDemoPair,
      bookingLinkSent: options.bookingLinkSent, meetingAt: options.meetingAt, outcome: options.outcome,
      suppressedEmails: SUPPRESSED_EMAILS,
    });
    if (!decision.shouldPromote) {
      console.warn(`[promotion] ${lead.email} not promoted (${decision.safety}: ${decision.reason})`);
      return null;
    }
    const targetId = `CE-${lead.id}`;
    const existingId = identity.boardLead?.id || '';
    const existingIndex = existingId ? rows.findIndex((row, index) => index > 0 && row[0] === existingId) : -1;
    if (existingIndex >= 1) {
      if (decision.shouldMove) {
        await sheets().spreadsheets.values.update({
          spreadsheetId: SPREADSHEET_ID,
          range: `${LEADS_SHEET}!M${existingIndex + 1}`,
          valueInputOption: 'RAW',
          requestBody: { values: [[decision.targetStage]] },
        });
      }
      return existingId;
    }

    const parts = String(lead.contactName || '').trim().split(/\s+/).filter(Boolean);
    const promotedLead = {
      id: targetId, type: 'trade', first: parts[0] || '', last: parts.slice(1).join(' '),
      brokerage: '', tradeType: lead.tradeType || '', company: lead.company || '',
      city: lead.city || '', cityTrade: lead.city || '', phone: '', email: lead.email || '',
      website: lead.website || '', stage: decision.targetStage, priority: decision.targetStage === 'hot' ? 'hot' : 'warm',
      followup: new Date().toISOString().split('T')[0], notes: note || '', created: new Date().toISOString(),
    };
    await appendLeadsRow({ sheets: sheets(), spreadsheetId: SPREADSHEET_ID, sheetName: LEADS_SHEET,
      atomicIdentity: scaleLabOwner(lead) && routingConfig()?.mode === 'apply',
      values: LEADS_COLUMNS.map(col => String(promotedLead[col] ?? '')) });
    return targetId;
  } catch (error) {
    console.warn(`[ColdCalls] non-blocking automation failure for ${lead.email}: ${error.message}`);
    return null;
  }
}

// ── AUTH (same pattern as server.js) ──────────────────────────────────────────

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI,
);

let _tokenRefreshLogged = false;

function saveToken(newTokens) {
  const existing = fs.existsSync(TOKEN_PATH)
    ? JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'))
    : (oauth2Client.credentials || {});
  const merged = { ...existing, ...newTokens };   // never lose refresh_token
  oauth2Client.setCredentials(merged);
  if (process.env.RAILWAY_ENVIRONMENT) {
    if (!_tokenRefreshLogged) {
      console.log('[token] Railway env detected — token refreshes handled in memory');
      _tokenRefreshLogged = true;
    }
    return merged;
  }
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(merged));
  return merged;
}

oauth2Client.on('tokens', t => saveToken(t));

function loadToken() {
  if (process.env.GMAIL_TOKEN_JSON) {
    oauth2Client.setCredentials(JSON.parse(process.env.GMAIL_TOKEN_JSON));
    return true;
  }
  if (!fs.existsSync(TOKEN_PATH)) {
    throw new Error('token.json not found — authenticate via the dashboard first.');
  }
  oauth2Client.setCredentials(JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8')));
  return false;
}

function isTokenError(e) {
  const status = e?.response?.status || e?.code;
  const msg    = (e?.message || '').toLowerCase();
  return status === 401 || msg.includes('invalid_grant') ||
         msg.includes('expired') || msg.includes('invalid credentials') ||
         msg.includes('unauthorized');
}

async function withAuth(fn) {
  loadToken();
  try {
    return await fn();
  } catch (e) {
    if (!isTokenError(e)) throw e;
    console.log('[Auth] token error — refreshing once...');
    const { credentials } = await oauth2Client.refreshAccessToken();
    oauth2Client.setCredentials(credentials);
    saveToken(credentials);
    return await fn();
  }
}

const sheets = () => wrapSheetsReadClient(google.sheets({ version: 'v4', auth: oauth2Client }));
const gmail  = () => google.gmail({ version: 'v1', auth: oauth2Client });
const GMAIL_SENDERS = GMAIL_SENDERS_BOOT;
const senderRuntimeStatus = new Map();
process.on('message', message => {
  if (message?.type !== 'sender_runtime_status' || typeof message.senderId !== 'string') return;
  senderRuntimeStatus.set(message.senderId, String(message.status || '').toLowerCase());
  if (message.requestId && process.connected) {
    process.send({ type: 'sender_runtime_status_ack', requestId: message.requestId });
  }
});
function senderMayStillSend(sender) {
  return Boolean(sender?.sendEligible) &&
    (!senderRuntimeStatus.has(sender.id) || senderRuntimeStatus.get(sender.id) === 'active');
}
const PRIMARY_GMAIL_SENDER = GMAIL_SENDERS.find(sender => sender.id === 'primary');
// Each mailbox's registered per-run cap, bounded above by PER_INBOX_RUN_CAP
// inside the window quota. Senders at the default keep today's bucket size. A
// malformed value keeps the uniform bucket: the quota is built before the
// reply-check pass, which must never be skipped over a pacing typo.
const SENDER_PER_RUN_LIMITS = new Map(GMAIL_SENDERS
  .filter(sender => Number.isInteger(sender.perRunLimit) && sender.perRunLimit >= 0)
  .map(sender => [sender.id, sender.perRunLimit]));
const gmailObservationHistoryBySender = new Map();
const gmailObservationDetailsBySender = new Map();
let activeWindowQuota = null;
let activeQuotaState = null;
let activeSenderCounts = null;
let activeSendQuota = null;
let activeSendQuotaStore = null;
let activeSenderPacer = null;
const observerAutomationReadyBySender = new Map();
const CALENDAR_SYNC_ENABLED = process.env.GOOGLE_CALENDAR_BOOKING_SYNC_ENABLED === 'true';
const BOOKING_CALENDAR_ID = String(process.env.GOOGLE_BOOKING_CALENDAR_ID || '').trim();
const BOOKING_APPOINTMENT_SCHEDULE_ID = String(process.env.GOOGLE_BOOKING_APPOINTMENT_SCHEDULE_ID || '').trim();
let bookingCalendarClient = null;
function calendarForBookingGate() {
  if (!bookingCalendarClient) {
    const auth = new google.auth.GoogleAuth({
      credentials: parseGoogleServiceAccountJson(process.env.GOOGLE_SERVICE_ACCOUNT_JSON),
      scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
    });
    bookingCalendarClient = google.calendar({ version: 'v3', auth });
  }
  return bookingCalendarClient;
}
const secondaryAuthById = new Map();
function authForSender(sender = PRIMARY_GMAIL_SENDER) {
  if (sender.id === 'primary') { loadToken(); return oauth2Client; }
  if (secondaryAuthById.has(sender.id)) return secondaryAuthById.get(sender.id);
  // Same roster configuredSenders() builds GMAIL_SENDERS from, so a code-default
  // inbox that is observed or sent from can also authenticate.
  const entry = withDefaultGmailInboxes(parseGmailRegistry()).find(item => item.id === sender.id);
  if (!entry) throw new Error(`Gmail sender ${sender.id} is not registered`);
  const auth = new google.auth.OAuth2(process.env.GMAIL_SECONDARY_GOOGLE_CLIENT_ID,
    process.env.GMAIL_SECONDARY_GOOGLE_CLIENT_SECRET, process.env.GMAIL_SECONDARY_GOOGLE_REDIRECT_URI);
  auth.setCredentials(gmailCredentialsFor(entry));
  secondaryAuthById.set(sender.id, auth);
  return auth;
}
const gmailForSender = (sender, { instrument = true, feature } = {}) => {
  const client = google.gmail({ version: 'v1', auth: authForSender(sender) });
  return instrument ? wrapGmail(client, { mailboxId: sender.id, feature }) : client;
};
function senderForPersistedLead(lead) {
  const id = String(lead?.senderInboxId || 'primary').trim() || 'primary';
  const sender = GMAIL_SENDERS.find(item => item.id === id);
  if (!sender?.sendEligible) throw new Error(`persisted sender ${id} is not delivery eligible`);
  return sender;
}

// ── FOLLOW-UP COPY ────────────────────────────────────────────────────────────
// Follow-ups render only staffing or managed-client copy (WHEN each step is due
// lives in integrations/sequence-timing.js). The retired offers' follow-up copy
// was removed; a lead without staffing or client copy is deferred, never sent.

// ── EMAIL TEMPLATE ────────────────────────────────────────────────────────────

// Derives a stable 4-digit reference code from the lead's id.
// Used to append "Ref: SL-XXXX" to the CASL line so every outgoing message
// carries a filterable "SL-" prefix without a visible automation marker.
function refCode(lead) {
  const digits = String(lead.id || '').replace(/\D/g, '') || '0';
  return String(parseInt(digits.slice(-6), 10) % 10000).padStart(4, '0');
}

// Returns the display name of a business by stripping location suffixes and
// multi-listing noise (e.g. "Yaletown Wellness - Hamilton | RMT Vancouver",
// "Kitsilano Smiles • Dr Sandra Huish"). Takes the segment before the first
// occurrence of any separator below, whichever comes first in the string.
// Separators other than "|" are space-padded (" - ", " • ", …) so a bare
// hyphen/dash inside a real word — "Mary-Anne's Dental" — is never cut;
// bullet/middle-dot/en-dash/em-dash never legitimately appear mid-word in a
// business name, but are padded too for consistency with " - ".
// Never mutates stored data — call only at send/display time.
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

// ── RECIPIENT TYPE ────────────────────────────────────────────────────────────
// Single source of truth for "who is actually reading this inbox" — every
// template branches on this instead of re-deriving it. ROLE_LOCAL_PARTS is the
// known-shared-inbox list; anything NOT on it (dr*, *dmd, *dds, *md, or a plain
// personal name) defaults to 'owner', since a personal address is far more
// likely than a role inbox we haven't seen before. This list can never be
// exhaustive — ownerSalutationName() below is the actual fail-safe: it never
// guesses a name from the address itself, so a role-ish local-part that slips
// past this list still can't produce a nonsense "Hi Dr. Hello," salutation,
// it just falls back to a neutral one.
const ROLE_LOCAL_PARTS = [
  'info', 'reception', 'contact', 'frontdesk', 'office', 'appointments',
  'hello', 'hi', 'chat', 'appts', 'appt', 'smile', 'smiles',
  'dentist', 'dental', 'clinic', 'care', 'team', 'admin', 'inquiry', 'inquiries',
  'booking', 'bookings', 'welcome', 'mail', 'general', 'front', 'frontoffice',
  'receptionist', 'newpatients', 'patients', 'service', 'support',
];

function recipientType(lead) {
  // Digits/dots/dashes/underscores are noise around the actual word
  // ("front.office123", "hello-clinic") — strip them before matching.
  const local = (lead.email || '').split('@')[0].trim().toLowerCase().replace(/[.\-_0-9]/g, '');
  return ROLE_LOCAL_PARTS.some(p => local === p || local.startsWith(p)) ? 'role' : 'owner';
}

// Best-effort salutation name for an 'owner' recipient. Tries, in order:
//   1. "Dr. <Last>" parsed from the raw company field (most reliable — pulls
//      from the actual listed name, e.g. "Kitsilano Smiles • Dr Sandra Huish")
//   2. lead.first, if a contactName is on file
// Returns null if neither is present — callers fall back to 'there' rather
// than guess. Deliberately does NOT parse the email local-part for a name:
// ROLE_LOCAL_PARTS can never enumerate every role-inbox word in existence, so
// any address that slips past that classifier and reaches here (an
// unrecognized role word like "chat@" or "smiles@") must degrade to a neutral
// greeting, not a fabricated surname like "Dr. Chat" or "Dr. Smiles".
function ownerSalutationName(lead) {
  const raw = lead.company || '';
  const drMatch = raw.match(/\bDr\.?\s+([A-Z][a-zA-Z'-]+)(?:\s+([A-Z][a-zA-Z'-]+))?/);
  if (drMatch) return `Dr. ${drMatch[2] || drMatch[1]}`;

  if (lead.first) return lead.first;

  return null;
}

// Salutation name used by every template — resolves to a real name for an
// owner inbox where derivable, otherwise falls back to 'there'.
function salutationName(lead) {
  if (recipientType(lead) === 'owner') return ownerSalutationName(lead) || 'there';
  return lead.first || 'there';
}

// Deterministic per-lead token for short proposal links: sha1(lead.id), first
// 10 hex chars. Re-sends always produce the same link; the /p/:token route in
// server.js resolves it back to the lead by hashing column A the same way —
// MUST stay in sync with proposalToken() there.
function proposalToken(lead) {
  return crypto.createHash('sha1').update(String(lead.id)).digest('hex').slice(0, 10);
}

// Builds the proposal URL for the email body.
//
// Token style — <PROPOSAL_BASE>/<token> — when PROPOSAL_BASE points at the
// /p tracker (production: https://receptionist.scalelabai.ca/p). The tracker
// resolves the token to company/contact/niche, logs the open, and 302s to the
// Netlify page with the same query params the old links carried — the page
// itself is untouched and personalization is resolved at CLICK time from the
// sheet, so post-send enrichment (e.g. a contactName found later) is picked up.
//
// Legacy query-param style is kept for any base that is NOT the tracker: if
// PROPOSAL_BASE ever falls back to the bare Netlify URL, a token path would
// 404 there, while ?company=… still personalizes.
// Uses function declaration so it hoists — the follow-up templates call it at
// runtime, not definition time, but being hoisted keeps things clear.
function buildProposalLink(lead) {
  if (/\/p$/.test(PROPOSAL_BASE)) {
    return `${PROPOSAL_BASE}/${proposalToken(lead)}`;
  }
  const co = cleanCompanyName(lead.company);
  const params = [
    co               ? ['company', co]                : null,
    lead.contactName ? ['contact', lead.contactName]  : null,
    lead.tradeType   ? ['niche',   lead.tradeType]    : null,
  ].filter(Boolean);
  if (!params.length) return `${PROPOSAL_BASE}/`;
  const qs = params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return `${PROPOSAL_BASE}/?${qs}`;
}

async function recordColdCallActivityStrict(record) {
  await ensureColdCallActivitySheet();
  const complete = { eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), ...record };
  await sheets().spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: `${COLD_CALL_ACTIVITY_SHEET}!A:J`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [COLD_CALL_ACTIVITY_HEADER.map(key => String(complete[key] ?? ''))] },
  });
  // Shadow mirror. This function is deliberately strict — its callers depend on
  // a send being recorded — so the mirror stays fire-and-forget and cannot turn
  // a durable Sheets append into a thrown error.
  mirrorEventsInBackground([complete]);
}

/**
 * The Sales Pipeline board, read once per pass.
 *
 * The send pass used to know only about ColdEmail rows, which is why ownership
 * could say "this lead is promoted, do not touch it" while the sender had no
 * way to see the pipeline at all. One read, then bounded lookup maps — never a
 * per-candidate fetch.
 */
async function readBoardLeads(rowsOverride = null) {
  try {
    const rows = rowsOverride || (await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: LEADS_RANGE,
    })).data.values || [];
    const header = ['id', 'type', 'first', 'last', 'brokerage', 'tradeType', 'company',
      'city', 'cityTrade', 'phone', 'email', 'website', 'stage', 'priority', 'followup',
      'notes', 'created', 'emailStatus', 'lastEmailedAt', 'emailStep',
      'meetingAt', 'outcome', 'conversationContext'];
    return rows.slice(1).map(row => {
      const lead = {};
      header.forEach((key, index) => { lead[key] = row[index] || ''; });
      return lead;
    }).filter(lead => lead.id);
  } catch (error) {
    // Fail CLOSED: if the board cannot be read we must not assume no lead is
    // promoted. The caller treats a null board as "context unavailable".
    console.warn(`[board] could not read the Sales Pipeline (${error.message}) — failing closed`);
    return null;
  }
}

/**
 * One pass, one set of reads, bounded maps. Everything the ownership model
 * needs about a candidate, without a single per-lead fetch.
 */
function buildOwnershipContext({ boardLeads, activities, outboundObservationOk = true, observationBySender = null, observersBySender = null }) {
  const activitiesByLead = new Map();
  for (const row of activities || []) {
    const key = String(row.sourceLeadId || '').trim()
      || String(row.leadId || '').replace(/^CE-/, '').trim();
    if (!key) continue;
    const bucket = activitiesByLead.get(key) || [];
    bucket.push(row);
    activitiesByLead.set(key, bucket);
  }
  const boardByLead = new Map();
  const boardByEmail = new Map();
  for (const board of boardLeads || []) {
    const direct = String(board.id || '').replace(/^CE-/, '');
    if (String(board.id || '').startsWith('CE-')) boardByLead.set(direct, board);
    const email = String(board.email || '').trim().toLowerCase();
    if (email && !boardByEmail.has(email)) boardByEmail.set(email, board);
  }
  return {
    activitiesByLead, boardByLead, boardByEmail,
    // Explicit: a failed board read must not read as "nothing is promoted".
    boardAvailable: Array.isArray(boardLeads),
    // Explicit: a failed mailbox read must not read as "nobody has replied".
    outboundObservationOk: outboundObservationOk !== false,
    observationBySender,
    observersBySender,
  };
}

async function readColdCallActivities(rowsOverride = null) {
  const rows = rowsOverride || (await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `${COLD_CALL_ACTIVITY_SHEET}!A:J`,
  })).data.values || [];
  return rows.slice(1).map(row => {
    const record = {};
    COLD_CALL_ACTIVITY_HEADER.forEach((field, index) => { record[field] = row[index] || ''; });
    return record;
  });
}

// ── PRE-SEND VALIDATION FOR COLD EMAIL ────────────────────────────────────────
// The guarantee is a commercial promise, so an unresolved merge
// field is not a cosmetic bug — an altered pay-per-booking promise or a literal
// merge artifact would be sent as a contractual claim. Every one of these routes
// to a DRAFT rather than blocking the run, so the lead is preserved for review.
//
// Returns null when the email is safe to send, or a string reason when it is not.
function validateColdEmail(lead, subject, body, link, assembly = {}) {
  const company = cleanCompanyName(lead.company) || '';

  // 1. company must have resolved to something real — no empty, no old fallback
  if (!company) return 'company did not resolve (blank after cleanCompanyName)';
  if (/^your (business|clinic)$/i.test(company)) return `company resolved to the placeholder "${company}"`;

  // 2. no unmerged handlebars anywhere in what would be sent
  const unmerged = `${subject}\n${body}`.match(/\{\{\s*[a-zA-Z_]+\s*\}\}/g);
  if (unmerged) return `unresolved merge field(s): ${[...new Set(unmerged)].join(', ')}`;

  // 3. the guarantee must be present, character-for-character, for THIS company
  if (!hasIntactGuarantee(body, company)) {
    return 'guarantee sentence missing or altered — refusing to send a modified commercial promise';
  }

  const finalValidation = validateFinalEmail({
    subject, body, demoUrl: link, proposalBase: PROPOSAL_BASE,
    demoIncluded: assembly.demoIncluded !== false,
    cta: assembly.cta || '', personalizationBlocks: assembly.personalizationBlocks || [],
    entityHint: company, requiredBlocks: assembly.requiredBlocks || [],
    personalizationClaims: assembly.personalizationClaims || [],
    verifiedFactIds: assembly.verifiedFactIds || [], demoCta: assembly.demoCta || null,
    approvedGuarantee: assembly.approvedGuarantee || guaranteeFor(company),
    subjectValidation: assembly.subjectMetadata?.validation || null,
  });
  if (!finalValidation.valid) {
    return finalValidation.errors.map(error => `${error.code}: ${error.message}`).join('; ');
  }

  // 4. the proposal link must have actually built into a per-lead URL. A bare
  //    base with no token and no params means the personalization silently
  //    failed and every recipient would get the same generic page.
  if (!link || !/^https?:\/\//i.test(link)) return 'proposal link did not build';
  const isTokenLink = /\/p\/[0-9a-f]{6,}$/i.test(link);
  const isParamLink = /[?&]company=/.test(link);
  if (!isTokenLink && !isParamLink) return `proposal link is not lead-specific: ${link}`;
  if (!body.includes(link)) return 'proposal link missing from the body';

  // 5. cold email never carries the warm booking asset or a price
  // Checked against the CONFIGURED link, not a provider name: the old
  // /calendly\.com/ test would have silently stopped guarding anything the
  // moment the booking link moved to Google Calendar.
  if (containsBookingLink(body)) return 'cold email contains the warm-only booking link';
  if (/\$\s?\d|\bper month\b|\bpricing\b/i.test(body)) return 'cold email appears to contain pricing';

  return null;
}

// Tier-2 scraper: fetches a lead's homepage and extracts visible text for personalization.
// Returns '' on ANY failure (timeout, 403, DNS, non-200, malformed URL) — never throws.
async function scrapeSite(url) {
  if (!url || typeof url !== 'string' || !url.trim()) return '';
  let normalized = url.trim();
  if (!/^https?:\/\//i.test(normalized)) normalized = `https://${normalized}`;
  try { new URL(normalized); } catch (_e) { return ''; }

  try {
    const resp = await axios.get(normalized, {
      timeout: 8000,
      maxRedirects: 3,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      validateStatus: s => s >= 200 && s < 300,
    });
    const $ = cheerio.load(resp.data);
    $('script, style, nav, footer').remove();

    const parts = [];
    $('h1, h2, h3').each((_, el) => parts.push($(el).text()));
    $('p').each((_, el) => parts.push($(el).text()));
    $('[class*="about"],[class*="service"],[id*="about"],[id*="service"]').each((_, el) => {
      parts.push($(el).text());
    });

    return parts
      .map(t => t.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' ')
      .slice(0, 1500);
  } catch (_e) {
    return '';
  }
}

// Writes scraped siteContext (or SCRAPE_SKIP marker) to column N for one lead row.
async function writeSiteContext(lead, text) {
  // Resolve the row immediately before writing, like every other agent writer.
  // A corpus-derived row goes stale the moment a delete shifts rows, and a stale
  // number lands the write on the WRONG lead. That matters more once the corpus
  // can come from Supabase, whose sheet_row is explicitly advisory.
  const rowNum = await resolveRow(lead.id);
  if (!rowNum) {
    console.warn(`[writeSiteContext] lead ${lead.id} no longer in sheet — skipping write.`);
    return;
  }
  await applyLeadChange(lead.id, { siteContext: text },
    { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
}

// RFC 2047 encoded-word for a header value containing non-ASCII characters
// (em dash, bullet, curly quotes, etc. from cleanCompanyName/company names).
// Header field bodies are US-ASCII per RFC 5322 — raw UTF-8 bytes dropped
// straight into a header get reinterpreted byte-by-byte by the receiving
// client, which is exactly the "Ã¢Â€Â"" mojibake pattern. Pure-ASCII subjects
// pass through unchanged — encoding them would be valid but needlessly ugly.
// Long subjects are split into multiple encoded-words (RFC 2047 caps each
// word, delimiters included, at 75 octets), folded with CRLF + space, and
// split only on UTF-8 character boundaries so no multi-byte char is torn in
// half across chunks.
function encodeHeaderValue(value) {
  if (!value) return '';
  if (/^[\x00-\x7F]*$/.test(value)) return value; // pure ASCII — leave as-is

  const PREFIX = '=?UTF-8?B?';
  const SUFFIX = '?=';
  const maxB64Len = 75 - PREFIX.length - SUFFIX.length;
  const maxBytesPerChunk = Math.floor(maxB64Len / 4) * 3;

  const bytes = Buffer.from(value, 'utf8');
  const words = [];
  let i = 0;
  while (i < bytes.length) {
    let end = Math.min(i + maxBytesPerChunk, bytes.length);
    while (end < bytes.length && (bytes[end] & 0xC0) === 0x80) end--; // don't split mid-character
    words.push(PREFIX + bytes.slice(i, end).toString('base64') + SUFFIX);
    i = end;
  }
  return words.join('\r\n ');
}

// RFC-822 message → base64url for the Gmail API
// The From display name for a sender: a managed client's own sender identity
// (Jole mail is from Jorge, never "ScaleLab AI"); ScaleLab's inboxes keep FROM_NAME.
// Same proof the staffing branch makes, for a managed client: what is about to
// be delivered is exactly its approved copy for this step. '' when it is (or
// the lead is not a managed client's).
// The activities are the cycle's ledger, which pins the lead's copy version.
function clientDeliveryCopyProblem(lead, step, body, activities = []) {
  if (!isClientTemplateId(lead.emailTemplateId)) return '';
  let clientEmail = null;
  try { clientEmail = renderClientLeadEmail(lead, step, { activities }); } catch (error) { return `client copy could not be rendered: ${error.message}`; }
  return clientEmail.body === body ? '' : 'client delivery body differs from its approved copy';
}

// A managed client's send records the copy version it actually rendered (a
// sent step keeps the version it recorded; an unsent one renders the current
// version), and for an
// evidence-aware version the personalization mode, role and site it used.
// audit: the version the lead's thread began on and why this touch uses
// copyVersion (clients/jole-copy.js resolveJoleCopyVersion), when known.
// ScaleLab attribution is returned untouched.
function withClientCopyVersion(attribution, copyVersion, personalization = null, audit = {}) {
  if (!copyVersion) return attribution;
  const rollout = {
    ...(audit?.threadCopyVersion ? { threadCopyVersion: audit.threadCopyVersion } : {}),
    ...(audit?.copyVersionReason ? { copyVersionReason: audit.copyVersionReason } : {}),
  };
  return personalization?.mode ? {
    ...attribution, copyVersion, ...rollout, personalizationMode: personalization.mode,
    personalizationRole: personalization.role || '', personalizationSite: personalization.location || '',
  } : { ...attribution, copyVersion, ...rollout };
}

function fromNameForSender(sender) {
  if (sender?.delegatedFromClientId && sender.fromName) return sender.fromName;
  // A ScaleLab inbox may carry its own display name in the registry
  // (e.g. the outreachplateau.co inboxes send as Deins Ulmanis).
  const ownClient = String(sender?.clientId || '').trim();
  if (sender?.fromName && (!ownClient || getManagedClient(ownClient).isDefault)) return sender.fromName;
  const clientId = String(sender?.clientId || '').trim();
  if (!clientId) return FROM_NAME;
  const client = getManagedClient(clientId);
  return client.isDefault ? FROM_NAME : (client.senderIdentity?.fromName || client.displayName);
}

function toRawMessage({ to, subject, body, html, inReplyTo, references, messageId, fromEmail = FROM_EMAIL, fromName = FROM_NAME, extraHeaders = [] }) {
  const alternative = html ? require('./integrations/email-alternative').buildMultipartAlternative(body, html) : null;
  const headers = [
    `From: ${fromName} <${fromEmail}>`,
    `To: ${to}`,
    `Subject: ${encodeHeaderValue(subject)}`,
    'MIME-Version: 1.0',
    alternative ? `Content-Type: ${alternative.contentType}` : 'Content-Type: text/plain; charset="UTF-8"',
  ];
  for (const header of extraHeaders) {
    if (header) headers.push(header);
  }
  if (inReplyTo) headers.push(`In-Reply-To: ${inReplyTo}`);
  if (references) headers.push(`References: ${references}`);
  if (messageId) headers.push(`Message-ID: ${messageId}`);
  const msg = headers.join('\r\n') + '\r\n\r\n' + (alternative ? alternative.body : body);
  return Buffer.from(msg)
    .toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sendEmail({ lead, to, subject, body, html, threadId, inReplyTo, references, messageId, sender = PRIMARY_GMAIL_SENDER, sendAction, extraHeaders = [] }) {
  if (!sendLockEnabled()) throw preDeliveryRefusal('send_lock_required', 'durable action reservation is required');
  // The Re-engagement Staffing journey (action type gmail_reengagement_step) names
  // its own purpose and step, so its campaign's hold lets it, and nothing else,
  // through (reengagement-staffing-send.js). Every other send passes no options.
  const journeyGate = sendAction?.actionType === 'gmail_reengagement_step'
    ? { purpose: 'reengagement_staffing', step: Number((/:(\d+)$/.exec(String(sendAction.actionId || '')) || [])[1]) || undefined, senderInboxId: sender?.id || '' }
    : {};
  try { assertSendAuthorized(); assertStaffingSendAllowed(lead, process.env, Date.now(), journeyGate); }
  catch (error) { throw preDeliveryRefusal(error.code || 'send_authorization_refused', error.message); }
  const window = clientSendWindowVerdict(tenantOf(lead), { scheduledClientScope: SCHEDULED_CLIENT_SCOPE });
  if (!window.allowed) throw preDeliveryRefusal('send_window_closed', window.reason);
  if (!senderMayStillSend(sender)) throw preDeliveryRefusal('sender_held', `Gmail sender ${sender?.id || 'unknown'} is not delivery eligible`);
  if (!activeSendQuota) throw preDeliveryRefusal('quota_not_initialized', 'durable quota run is not initialized');
  const owner = resolveLeadClient(lead);
  if (!owner.ok || !sendAction?.actionId) throw preDeliveryRefusal('quota_invalid_identity', 'send client or action identity is unavailable');
  return activeSenderPacer.run(sender.id, () => activeSendQuota.execute({
    actionId: sendAction.actionId, clientId: owner.clientId, senderId: sender.id,
    run: ({ markProviderStart }) => withGmailProviderSend({
      lead, sendAction, sender,
      run: async () => {
        // The candidate checks above remain. This is the final canonical read
        // after quota and action reservations, directly before Gmail dispatch.
        const purpose = sendAction.actionType === 'gmail_warm_reply' ? 'warm'
          : sendAction.actionType === 'gmail_sequence_step' ? 'sequence'
            : sendAction.actionType === 'gmail_reengagement_step' ? 'reengagement_staffing' : 'cold';
        let gate;
        try {
          gate = await guardProviderSend(lead, {
            ...freshSendSafetyDeps(),
            classifyRecipient: email => recipientProviderClassifier.peek(email),
          }, { purpose, senderInboxId: sender.id, coldSender: sender,
            // The step lets the final gate apply the holiday Email 1 freeze (send-calendar.js).
            ...(purpose === 'cold' ? { step: Number((/:step:(\d+)$/.exec(String(sendAction.actionId || '')) || [])[1]) || undefined } : {}),
            ...(purpose === 'reengagement_staffing' ? { step: journeyGate.step } : {}) });
        } catch (error) {
          // This read is before the provider request; classify its failure as
          // definite pre-delivery for both the action and quota reservations.
          throw preDeliveryRefusal('fresh_send_read_failed', error.message);
        }
        if (!gate.allowed) throw preDeliveryRefusal(gate.code || 'fresh_send_refused', gate.reason);
        try { assertSendAuthorized(); assertStaffingSendAllowed(lead, process.env, Date.now(), journeyGate); }
        catch (error) { throw preDeliveryRefusal(error.code || 'send_authorization_refused', error.message); }
        const finalWindow = clientSendWindowVerdict(owner.clientId,
          { scheduledClientScope: SCHEDULED_CLIENT_SCOPE });
        if (!finalWindow.allowed || !senderMayStillSend(sender)) {
          throw preDeliveryRefusal('sender_or_window_closed', finalWindow.reason || 'sender is no longer eligible');
        }
        await markProviderStart();
        return gmailProviderSend(sender, { to, subject, body, html, threadId, inReplyTo, references, messageId }, extraHeaders);
      },
    }),
  }));
}

// The one Gmail provider call. Both callers arrive here through the quota
// coordinator and a durable reservation.
function gmailProviderSend(sender, payload, extraHeaders = []) {
  const provider = new GmailOutreachProvider({ send: message => runWithGmailFeature('send_provider', () => gmailForSender(sender, { feature: 'send_provider' }).users.messages.send({
    userId: 'me',
    requestBody: { raw: toRawMessage({ ...message, fromEmail: sender.email, fromName: fromNameForSender(sender), extraHeaders }), ...(message.threadId ? { threadId: message.threadId } : {}) },
  })) });
  return provider.sendEmail(payload);
}

async function loadOutreachProviderState(campaignRowsOverride = null, mappingRowsOverride = null) {
  CAMPAIGN_PROVIDERS = new Map();
  ACTIVE_PROVIDER_LEADS = new Set();
  ACTIVE_PROVIDER_EMAILS = new Set();
  EXISTING_PROVIDER_CAMPAIGN_EMAILS = new Set();
  try {
    const campaignRows = campaignRowsOverride || (await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${CAMPAIGN_INTEGRATIONS_SHEET}!A:I` })).data.values || [];
    for (const row of campaignRows.slice(1)) CAMPAIGN_PROVIDERS.set(row[0], { provider: row[1] || 'gmail', externalCampaignId: row[2] || '' });
  } catch (e) {
    console.warn(`[Providers] no campaign mappings (${e.message}) — existing Gmail behavior retained`);
  }
  try {
    const mappingRows = mappingRowsOverride || (await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${PROVIDER_LEADS_SHEET}!A:N` })).data.values || [];
    for (const row of mappingRows.slice(1)) {
      const email = normalizeEmail(row[13]);
      if (row[3] && email) EXISTING_PROVIDER_CAMPAIGN_EMAILS.add(`${row[3]}:${email}`);
      if (ACTIVE_STATUSES.has(String(row[5] || '').trim().toLowerCase().replace(/_/g, ' '))) { if (row[0]) ACTIVE_PROVIDER_LEADS.add(row[0]); if (email) ACTIVE_PROVIDER_EMAILS.add(email); }
    }
  } catch (e) {
    console.warn(`[Providers] no lead mappings yet (${e.message})`);
  }
}

function providerForLead(lead) {
  return CAMPAIGN_PROVIDERS.get(String(lead.campaign || '').trim()) || { provider: 'gmail', externalCampaignId: '' };
}

function liveSmartleadMappings(lead = {}) {
  const email = normalizeEmail(lead.email);
  if (ACTIVE_PROVIDER_LEADS.has(lead.id) || (email && ACTIVE_PROVIDER_EMAILS.has(email))) {
    return [{
      internalLeadId: lead.id, normalizedEmail: email, provider: 'smartlead', normalizedStatus: 'Queued',
    }];
  }
  return [];
}

async function enqueueSmartleadLead(lead, mapping) {
  assertSendAuthorized();
  assertStaffingSendAllowed(lead);
  assertSmartleadEnqueueAllowed({
    lead, campaignProviders: CAMPAIGN_PROVIDERS,
    mappings: liveSmartleadMappings(lead),
  });
  if (!mapping.externalCampaignId) throw new Error('Smartlead campaign mapping has no external campaign ID');
  if (ACTIVE_PROVIDER_LEADS.has(lead.id) || ACTIVE_PROVIDER_EMAILS.has(normalizeEmail(lead.email))) throw new Error('lead email already has an active provider assignment');
  if (EXISTING_PROVIDER_CAMPAIGN_EMAILS.has(`${mapping.externalCampaignId}:${normalizeEmail(lead.email)}`)) throw new Error('lead email already has a mapping in this Smartlead campaign');
  const workbook = await sheets().spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  if (!workbook.data.sheets.find(sh => sh.properties.title === PROVIDER_LEADS_SHEET)) {
    await sheets().spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID, requestBody: { requests: [{ addSheet: { properties: { title: PROVIDER_LEADS_SHEET } } }] } });
    await sheets().spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `${PROVIDER_LEADS_SHEET}!A1`, valueInputOption: 'RAW', requestBody: { values: [['internalLeadId','provider','externalLeadId','externalCampaignId','mappingId','normalizedStatus','rawStatus','lastProviderEventAt','lastSynchronizedAt','unsubscribedAt','complianceNote','metadata','mappingKey','normalizedEmail']] } });
  } else {
    const header = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${PROVIDER_LEADS_SHEET}!A1:N1` });
    const values = header.data.values?.[0] || [];
    if (!values.includes('mappingKey')) await sheets().spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID, range: `${PROVIDER_LEADS_SHEET}!A1`, valueInputOption: 'RAW', requestBody: { values: [['internalLeadId','provider','externalLeadId','externalCampaignId','mappingId','normalizedStatus','rawStatus','lastProviderEventAt','lastSynchronizedAt','unsubscribedAt','complianceNote','metadata','mappingKey','normalizedEmail']] } });
  }
  const names = String(lead.contactName || '').trim().split(/\s+/);
  const gate = await guardProviderSend(lead, { ...freshSendSafetyDeps(),
    classifyRecipient: email => recipientProviderClassifier.classify(email) }, { purpose: 'cold', email1: true });
  if (!gate.allowed) throw new Error(gate.reason || gate.code);
  const sendAction = {
    actionId: smartleadEnqueueActionId(lead.id, mapping.externalCampaignId),
    leadId: lead.id,
    actionType: 'smartlead_enqueue',
    provider: 'smartlead',
  };
  const client = new SmartleadClient();
  const provider = new SmartleadOutreachProvider({ client });
  const result = await withOutboundReservation(sendAction, () => provider.addLeads({ externalCampaignId: mapping.externalCampaignId }, [{
    email: lead.email.trim().toLowerCase(), first_name: names[0] || '', last_name: names.slice(1).join(' '), company_name: lead.company || '', website: lead.website || '', location: lead.city || '',
    custom_fields: { practice_name: lead.company || '', city: lead.city || '', website: lead.website || '', niche: lead.tradeType || '', custom_first_line: lead.siteContext || '', service_reference: lead.tier || '', lead_score: lead.rating || '', internal_lead_id: lead.id },
  }]));
  const now = new Date().toISOString();
  const externalLeadId = result.lead_ids?.[0] || '';
  const normalizedEmail = normalizeEmail(lead.email);
  const mappingKey = buildMappingKey({ externalCampaignId: mapping.externalCampaignId, externalLeadId, email: normalizedEmail });
  await sheets().spreadsheets.values.append({ spreadsheetId: SPREADSHEET_ID, range: `${PROVIDER_LEADS_SHEET}!A:N`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS', requestBody: { values: [[lead.id, 'smartlead', externalLeadId, mapping.externalCampaignId, '', result.testMode ? 'Test mode' : (result.added_count ? 'Queued' : 'Skipped'), result.message || '', '', now, '', '', JSON.stringify({ addedCount: result.added_count || 0, skippedCount: result.skipped_count || 0 }), mappingKey, normalizedEmail]] } });
  if (!result.testMode && result.added_count) {
    const rowNum = await resolveRow(lead.id);
    await applyLeadChange(lead.id, { stage: 'Contacted', emailStatus: 'queued' }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
  }
  ACTIVE_PROVIDER_LEADS.add(lead.id);
  ACTIVE_PROVIDER_EMAILS.add(normalizedEmail);
  EXISTING_PROVIDER_CAMPAIGN_EMAILS.add(`${mapping.externalCampaignId}:${normalizedEmail}`);
  await confirmOutboundReservation(sendAction.actionId).catch(error => {
    console.error(JSON.stringify({
      event: 'reservation_confirm_failed', action_id: sendAction.actionId, lead_id: lead.id,
      provider: 'smartlead', status: 'sent_unconfirmed', code: error.code || 'confirm_failed',
    }));
  });
  return result;
}

// Idempotency probe — STEP 1 ONLY. Step 1 fires once ever per lead, so any
// prior send to the address can only mean (a) we already sent it and the
// record write failed, or (b) another row for the same mailbox was emailed.
// Both must skip. NEVER apply this to follow-ups: steps 2/3 are legitimate
// repeat sends to the same address and the probe would block them.
//
// Window: newer_than:7d. Identical quota to 1d (one messages.list either way);
// covers a multi-day outage that would blind a 1d probe, while a deliberate
// re-prospecting of the same business months later stays possible.
//
// Fails CLOSED in the send direction: 'unverifiable' (query error) means we
// cannot rule out a duplicate — the caller must refuse to send. A skipped
// send costs nothing; a duplicate is permanent.
async function stepOneAlreadySent(lead, sender = PRIMARY_GMAIL_SENDER) {
  try {
    const safeEmail = lead.email.trim().replace(/^[^a-zA-Z0-9]+/, '');
    if (!safeEmail || !safeEmail.includes('@')) return 'unverifiable';
    const resp = await gmailForSender(sender).users.messages.list({
      userId: 'me',
      q: `in:sent to:"${safeEmail}" newer_than:7d`,
      maxResults: 1,
    });
    return (resp.data.messages || []).length ? 'found' : 'clear';
  } catch (e) {
    console.warn(`[probe] Gmail error for ${lead.email}: ${e.message} — treating as unverifiable`);
    return 'unverifiable';
  }
}

// Bounce/auto senders whose thread messages must never be treated as a reply.
const DAEMON_FROM = /mailer-daemon|postmaster|no-?reply|do-?not-?reply/i;

// Read a header value off a Gmail message payload (case-insensitive name).
function headerValue(payload, name) {
  const h = (payload?.headers || []).find(x => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}

// Extract the bare address from a From header ("Jill <jill@x.com>" → "jill@x.com").
function parseAddr(fromHeader) {
  const m = /<([^>]+)>/.exec(fromHeader || '');
  return (m ? m[1] : (fromHeader || '')).trim().toLowerCase();
}

// Recursively pull the first text/plain body out of a (possibly deeply nested
// multipart) Gmail payload. Returns '' when no plain-text part exists.
function extractPlainText(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return Buffer.from(payload.body.data, 'base64url').toString('utf8');
  }
  if (payload.parts && payload.parts.length) {
    for (const part of payload.parts) {
      const t = extractPlainText(part);
      if (t) return t;
    }
    return '';
  }
  // Leaf with no explicit mime type (rare) — treat as plain. Never fall through
  // for text/html or other non-plain leaves, which would leak markup.
  if (!payload.mimeType && payload.body?.data) {
    return Buffer.from(payload.body.data, 'base64url').toString('utf8');
  }
  return '';
}

// Concatenates the decoded bodies of ALL text-bearing leaves — text/plain,
// text/html, message/delivery-status, attached-message headers, and untyped
// leaves. Used by bounce confirmation: many NDRs carry the failed address only
// in the machine-readable delivery-status part or the HTML rendering, which
// extractPlainText (first text/plain wins, markup excluded) deliberately skips.
function extractAllText(payload) {
  const chunks = [];
  const walk = p => {
    if (!p) return;
    if (p.parts && p.parts.length) { p.parts.forEach(walk); }
    if (p.body?.data) {
      const mt = p.mimeType || '';
      if (!mt || mt.startsWith('text/') || mt.startsWith('message/')) {
        chunks.push(Buffer.from(p.body.data, 'base64url').toString('utf8'));
      }
    }
  };
  walk(payload);
  return chunks.join('\n');
}

// Phase 4: find a genuine reply from the lead. Two nets, unioned:
//
//   Net 1 — thread walk: our most recent sent message to the address → its full
//           thread. Catches replies sent from a DIFFERENT address than the one
//           we contacted (owner replies from jill@ after we emailed info@).
//
//   Net 2 — direct search: from:"<addr>" after:<lastEmailedAt>. Catches a
//           prospect who composes a FRESH email to us instead of replying —
//           such a message is on no thread of ours, so net 1 cannot see it.
//           includeSpamTrash is set because messages.list EXCLUDES Spam/Trash
//           by default (verified empirically 2026-07-16: identical from: query
//           on a SPAM-labeled message — 0 hits without the flag, 1 with it).
//
// Candidates from both nets are deduped by message id, then the newest inbound
// message wins (not ours, not SENT-labeled, not a bounce daemon, newer than
// lastEmailedAt). Returns { messageId, snippet, body, fromAddr } or null.
// Fails CLOSED — an API error is a distinct result, never "no reply".
async function getReplyMessage(lead) {
  if (!lead.lastEmailedAt || !isValidEmail(lead.email)) return null;
  try {
    const afterMs   = new Date(lead.lastEmailedAt).getTime();
    const afterSec  = Math.floor(afterMs / 1000);
    const safeEmail = lead.email.trim().replace(/^[^a-zA-Z0-9]+/, '');
    if (!safeEmail || !safeEmail.includes('@')) return null;

    const sender = senderForPersistedLead(lead);
    const mailbox = gmailForSender(sender);
    const candidates = new Map();   // message id → full message resource

    // ── Net 1: thread of our most recent sent message to this address ──
    const sentResp = await mailbox.users.messages.list({
      userId: 'me',
      q: `in:sent to:"${safeEmail}"`,
      maxResults: 1,
    });
    const sent = sentResp.data.messages || [];
    if (sent.length) {
      const sentMsg  = await mailbox.users.messages.get({ userId: 'me', id: sent[0].id, format: 'minimal' });
      const threadId = sentMsg.data.threadId;
      if (threadId) {
        const thread = await mailbox.users.threads.get({ userId: 'me', id: threadId, format: 'full' });
        for (const m of thread.data.messages || []) candidates.set(m.id, m);
      }
    }

    // ── Net 2: anything the contacted address sent us after our last send ──
    const directResp = await mailbox.users.messages.list({
      userId: 'me',
      q: `from:"${safeEmail}" after:${afterSec}`,
      maxResults: 5,
      includeSpamTrash: true,
    });
    for (const stub of directResp.data.messages || []) {
      if (candidates.has(stub.id)) continue;
      const full = await mailbox.users.messages.get({ userId: 'me', id: stub.id, format: 'full' });
      candidates.set(stub.id, full.data);
    }

    if (!candidates.size) return null;

    // ── Shared inbound filter over the union; newest wins ──
    const ourAddr = sender.email;
    let best = null;
    for (const m of candidates.values()) {
      const internalMs = parseInt(m.internalDate || '0', 10);
      if (internalMs <= afterMs) continue;
      if ((m.labelIds || []).includes('SENT')) continue;   // our own outbound
      const fromAddr = parseAddr(headerValue(m.payload, 'From'));
      if (!fromAddr) continue;
      if (ourAddr && fromAddr === ourAddr) continue;        // our own address
      if (DAEMON_FROM.test(fromAddr)) continue;             // bounce / auto-reply daemon
      if (!best || internalMs > best.ms) best = { ms: internalMs, msg: m, fromAddr };
    }
    if (!best) return null;

    const snippet = best.msg.snippet || '';
    const body    = extractPlainText(best.msg.payload).trim().slice(0, 1500);
    const rfcMessageId = headerValue(best.msg.payload, 'Message-ID');
    return {
      messageId: best.msg.id, rfcMessageId, threadId: best.msg.threadId || '', snippet, body,
      subject: headerValue(best.msg.payload, 'Subject'),
      fromAddr: best.fromAddr, occurredAt: new Date(best.ms).toISOString(),
      senderInboxId: sender.id,
    };
  } catch (e) {
    console.warn(`[ReplyCheck] API error for ${lead.email}: ${e.message}`);
    return {
      observationFailed: true,
      senderInboxId: String(lead.senderInboxId || 'primary').trim() || 'primary',
      error: e.message,
    };
  }
}

// Terminal polling is intentionally narrower than active polling: it opens a
// known Gmail thread from recorded outbound activity and never searches the
// mailbox. This makes one bounded thread request per eligible lead.
async function getLateReplyMessages(lead, outbound) {
  if (!lead.lastEmailedAt || !outbound?.threadId || !outbound?.messageId) return [];
  try {
    const afterMs = new Date(lead.lastEmailedAt).getTime();
    if (!Number.isFinite(afterMs)) return [];
    const sender = senderForPersistedLead(lead);
    const thread = await gmailForSender(sender, { feature: 'late_reply' }).users.threads.get({
      userId: 'me', id: outbound.threadId, format: 'full',
    });
    const ourAddr = (FROM_EMAIL || '').trim().toLowerCase();
    return (thread.data.messages || [])
      .map(m => ({ m, ms: parseInt(m.internalDate || '0', 10) }))
      .filter(({ m, ms }) => {
        if (ms <= afterMs || (m.labelIds || []).includes('SENT')) return false;
        const fromAddr = parseAddr(headerValue(m.payload, 'From'));
        return fromAddr && (!ourAddr || fromAddr !== ourAddr) && !DAEMON_FROM.test(fromAddr);
      })
      .sort((a, b) => a.ms - b.ms)
      .map(({ m, ms }) => ({
        messageId: m.id,
        rfcMessageId: headerValue(m.payload, 'Message-ID'),
        threadId: m.threadId || outbound.threadId,
        subject: headerValue(m.payload, 'Subject'),
        snippet: m.snippet || '',
        body: ownReplyText(m.payload, m.snippet).slice(0, 1500),
        fromAddr: parseAddr(headerValue(m.payload, 'From')),
        occurredAt: new Date(ms).toISOString(),
      }));
  } catch (error) {
    console.warn(`[LateReply] thread read failed for ${lead.email}: ${error.message}`);
    return [];
  }
}

const REPLY_CATEGORIES = new Set(['QUESTION','INTERESTED','MEETING_REQUEST','NOT_INTERESTED','UNSUBSCRIBE','OUT_OF_OFFICE','WRONG_PERSON','NEEDS_HUMAN']);

// Safe default when classification cannot be trusted. NEEDS_HUMAN stops the
// sequence and surfaces the lead for review rather than silently delaying it —
// an ambiguous-but-real reply must reach a human, not sit for 7 days.
// Never default to INTERESTED: a transient API error would silently promote.
const CLASSIFY_FALLBACK = 'NEEDS_HUMAN';

// The category plus the component that produced it (rule, fail-safe phrase,
// model, model fallback, prior evaluation). The reply decision records both.
async function classifyReplyWithProvenance(company, replyBody, extra = {}) {
  return classifyProviderReplyDetailed({
    provider: 'gmail',
    lead: { company, email: extra.email || '', id: extra.leadId || '' },
    campaign: extra.campaign || {},
    subject: extra.subject || '',
    plainTextReply: replyBody,
    apiKey: ANTHROPIC_API_KEY,
    messageId: extra.messageId || '',
    threadId: extra.threadId || '',
    alreadyEvaluated: Boolean(extra.alreadyEvaluated),
    priorClassification: extra.priorClassification || '',
  });
}

async function classifyReply(company, replyBody, extra = {}) {
  return (await classifyReplyWithProvenance(company, replyBody, extra)).classification;
}

// ── INBOUND QUESTION ANSWERING ────────────────────────────────────────────────
// When a reply is a genuine question, Haiku drafts an answer from
// product-facts.js ONLY, then the warm booking snippet is appended.
//
// The confidence gate is the point of this function. Auto-sending a wrong
// answer to a prospect is worse than answering an hour later, so anything the
// model is not sure of — plus pricing and objections, unconditionally — becomes
// a DRAFT for review instead of an outbound email.
//
// Returns { mode: 'auto' | 'draft', body, reason, confidence }.
// mode 'auto'  → safe to send as-is
// mode 'draft' → write to the review queue, never send
const ANSWER_MAX_TOKENS = 400;

async function answerQuestion(lead, replyText, extra = {}) {
  const scoped = factsForLead(lead);
  const company = cleanCompanyName(lead.company) || scoped.companyFallback || 'your business';
  const draft = (body, reason, confidence = 0) => ({ mode: 'draft', body, reason, confidence });
  if (!scoped.ok) {
    return draft('', scoped.reason || 'unknown niche cannot inherit dental facts', 0);
  }

  const pricingAsked = /\b(pric|cost|fee|charge|how much|\$|rate|budget|quote|monthly|per month)\b/i.test(replyText);
  if (pricingAsked) {
    let offer;
    try { offer = offerForLead(lead); } catch (error) { return draft('', error.message, 0); }
    if (!offer.pricing?.approvedWording) {
      return draft(pricingDeflection(company, { family: scoped.family, companyFallback: scoped.companyFallback }),
        `pricing is not configured; set OFFER_PRICING_JSON.${scoped.family}.approvedWording`, 0);
    }
    return { mode: 'auto', body: warmResponse({ action: REPLY_RESPONSE_ACTION.AUTO_PRICING_RESPONSE, lead, offer }),
      reason: 'approved campaign pricing configuration', confidence: 100,
      action: REPLY_RESPONSE_ACTION.AUTO_PRICING_RESPONSE };
  }

  if (scoped.family === CAMPAIGN_FAMILY.STAFFING) {
    const staffing = classifyStaffingReply(replyText, lead);
    if (staffing.candidateSide) {
      return draft(STAFFING_CLARIFICATION, staffing.reason, 0);
    }
  }

  if (!ANTHROPIC_API_KEY) {
    return draft(bookingSnippet(company, { family: scoped.family, companyFallback: scoped.companyFallback }), 'no ANTHROPIC_API_KEY — cannot answer', 0);
  }

  try {
    const msg = await anthropicClient.messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: ANSWER_MAX_TOKENS,
      system: [
        scoped.systemRole,
        '',
        'You may state ONLY what the FACTS below support. If the question needs anything not in',
        'the facts, do not invent it — lower your confidence instead.',
        '',
        '=== FACTS (your only source of truth) ===',
        scoped.facts,
        '=== END FACTS ===',
        '',
        'NEVER auto-answer questions about:',
        ...scoped.neverAutoAnswer.map(t => `- ${t}`),
        'For any of those, set confidence to 0 and set needs_human to true.',
        '',
        'STYLE — this matters, previous replies have been called out for sounding like AI:',
        '- Plain and short. 2-4 sentences. Answer the question and stop.',
        '- No filler openers ("Great question!", "Thanks for reaching out!", "I hope this finds you well").',
        '- No marketing adjectives, no exclamation marks, no bullet lists.',
        '- Write like a person typing a quick reply on their phone.',
        '- Do NOT add a sign-off, greeting, or booking link — those are added separately.',
        '',
        'Respond with ONLY a JSON object, no prose around it:',
        '{"answer": "<the reply body>", "confidence": <0-100>, "needs_human": <true|false>, "topic": "<2-4 words>"}',
        '',
        'confidence is how sure you are the answer is accurate AND fully supported by the facts.',
        'Use 0-60 if the facts do not clearly cover it. Only use 85+ when the facts answer it directly.',
      ].join('\n'),
      messages: [{ role: 'user', content: `${scoped.audience}: ${company}\nTheir reply:\n${replyText}` }],
    }, {
      feature: ANTHROPIC_FEATURES.reply_question_answer,
      operation: 'answer',
      campaign: lead.campaign || lead.intendedCampaignVersion || scoped.family || '',
      leadId: lead.id || '',
      messageId: extra.messageId || '',
      threadId: extra.threadId || '',
    });

    const raw = (msg.content[0]?.text || '').trim();
    let parsed;
    try {
      parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch (_e) {
      return draft(bookingSnippet(company, { family: scoped.family, companyFallback: scoped.companyFallback }), `model returned unparseable output: ${raw.slice(0, 120)}`, 0);
    }

    const confidence = Number(parsed.confidence) || 0;
    const answer = String(parsed.answer || '').trim();
    const topic = String(parsed.topic || '').trim();
    if (scoped.family === CAMPAIGN_FAMILY.STAFFING && /receptionist|missed calls?|dental|patients?|clinic/i.test(answer)) {
      return draft('', 'staffing answer contained non-staffing offer language', 0);
    }

    // Belt-and-braces pricing catch: the model is told never to answer pricing,
    // but a regex on the INBOUND text means a price question can't slip through
    // on a model mistake either.
    // Same belt-and-braces treatment for objections. classifyReply() is the
    // primary gate and routes pushback to NEEDS_HUMAN (verified), so this only
    // fires if an objection is ever mis-routed here as a QUESTION — at which
    // point the model has been observed rating it answerable at exactly the
    // confidence floor. An objection is a sales conversation, not a fact
    // lookup; it goes to a human.
    const OBJECTION_PATTERNS = /\b(already have|already use|already using|not convinced|don'?t think|do not think|doesn'?t work|won'?t work|skeptical|sceptical|we'?re (fine|good|happy|all set)|no thanks|not for us|waste of|scam|spam)\b/i;
    if (OBJECTION_PATTERNS.test(replyText)) {
      return draft(withBooking(answer, company, scoped), 'reads as an objection — routed to review, not auto-sent', confidence);
    }
    if (parsed.needs_human === true) return draft(withBooking(answer, company, scoped), `model flagged needs_human (${topic})`, confidence);
    if (confidence < ANSWER_CONFIDENCE_FLOOR) return draft(withBooking(answer, company, scoped), `confidence ${confidence} < ${ANSWER_CONFIDENCE_FLOOR} (${topic})`, confidence);
    if (!answer) return draft(bookingSnippet(company, { family: scoped.family, companyFallback: scoped.companyFallback }), 'model returned an empty answer', confidence);
    // Model-written text for a draft-only offer is proposed, never sent: the
    // model's own confidence cannot authorise it.
    if (scoped.draftOnlyModelAnswers) {
      return draft(withBooking(answer, company, scoped), `model-written answer drafted for review (${topic}, confidence ${confidence})`, confidence);
    }

    return { mode: 'auto', body: withBooking(answer, company, scoped), reason: `confident answer (${topic})`, confidence };
  } catch (e) {
    return draft(bookingSnippet(company, { family: scoped.family, companyFallback: scoped.companyFallback }), `answer API error: ${e.message}`, 0);
  }
}

// Answer + the warm booking snippet, in the house voice.
function withBooking(answer, company, scoped = {}) {
  return `${answer.trim()}\n\n${bookingSnippet(company, { family: scoped.family, companyFallback: scoped.companyFallback })}`;
}

// ── SHEET I/O ─────────────────────────────────────────────────────────────────

async function ensureAgentHeaders() {
  // Write siteContext header to N1 — idempotent, server.js only created A:M on sheet init.
  await sheets().spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `${SHEET_NAME}!P1`,
    valueInputOption: 'RAW',
    requestBody: { values: [['siteContext']] },
  });
  const s = sheets();
  const workbook = await s.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  if (!workbook.data.sheets.some(sheet => sheet.properties.title === GMAIL_OBSERVATION_STATE_SHEET)) {
    await s.spreadsheets.batchUpdate({ spreadsheetId: SPREADSHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: GMAIL_OBSERVATION_STATE_SHEET } } }] } });
  }
  await s.spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID,
    range: `${GMAIL_OBSERVATION_STATE_SHEET}!A1:O1`, valueInputOption: 'RAW',
    requestBody: { values: [GMAIL_OBSERVATION_STATE_HEADER] } });
}

function projectLeadRows(rows) {
  return rows.slice(1).map((row, idx) => {
    const lead = { _row: idx + 2 };              // 1-based sheet row (after header)
    COLUMNS.forEach((c, i) => { lead[c] = row[i] || ''; });
    lead.first = (lead.contactName || '').split(' ')[0] || ''; // convenience alias used by templates
    return lead;
  }).filter(l => l.id);
}

/**
 * The AUTOMATION corpus — the rows every send, sequence, routing and ownership
 * decision is made from.
 *
 * In `primary` mode this is served from Supabase. Falling back to Sheets is
 * allowed ONLY while Sheets still owns writes: then Sheets is canonical and a
 * fallback lands on truth. Once write authority moves to Supabase the same
 * fallback would mean deciding a send from a mirror that may lag, so it becomes
 * a refusal instead — the run fails closed rather than sending on stale state.
 */
async function readLeads(rowsOverride = null) {
  if (!rowsOverride && outreachStateMode() === 'primary') {
    const corpus = await readOutreachCorpus();
    if (corpus.ok) {
      console.log(`[outreach-read] automation corpus from Supabase: ${corpus.leads.length} lead(s)`);
      return corpus.leads
        .map(lead => ({ ...lead, first: (lead.contactName || '').split(' ')[0] || '' }))
        .filter(l => l.id);
    }
    const fallback = sheetsFallbackAllowed('automation');
    if (!fallback.allowed) {
      throw new Error(`[outreach-read] Supabase is canonical and unreadable (${corpus.reason}); `
        + `refusing to run automation from a lagging Sheets mirror (${fallback.reason})`);
    }
    console.warn(`[outreach-read] Supabase corpus unavailable (${corpus.reason}) — `
      + `falling back to Google Sheets, which still owns writes (${fallback.reason}).`);
  }
  const rows = rowsOverride || (await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: READ_RANGE,
  })).data.values || [];
  return projectLeadRows(rows);
}

// A scheduled process used to issue one values.get per tab (and then re-read
// several of them in later passes). Google charges those parallel requests
// separately. This immutable cycle snapshot costs one read request and is
// shared by observation, ownership, intent, Pipeline recovery and cold cadence.
async function loadAgentSnapshot({ forceColdEmail = false } = {}) {
  // Named rather than positional, because the ColdEmail range is now CONDITIONAL:
  // in primary mode the operational corpus comes from Supabase and asking Sheets
  // for 1951 rows x 24 columns as well would leave the read cutover costing more
  // than it saves. With names, dropping a range cannot silently shift the others.
  const coldEmailFromSupabase = outreachStateMode() === 'primary' && !forceColdEmail;
  const wanted = [
    ...(coldEmailFromSupabase ? [] : [['coldEmail', READ_RANGE]]),
    ['board', LEADS_RANGE],
    ['activityRows', `${COLD_CALL_ACTIVITY_SHEET}!A:J`],
    ['suppression', `${SUPPRESSION_SHEET}!A:E`],
    ['campaigns', `${CAMPAIGN_INTEGRATIONS_SHEET}!A:I`],
    ['providerMappings', `${PROVIDER_LEADS_SHEET}!A:N`],
    ['gmailObservationState', `${GMAIL_OBSERVATION_STATE_SHEET}!A:O`],
  ];
  const response = await sheets().spreadsheets.values.batchGet({
    spreadsheetId: SPREADSHEET_ID, ranges: wanted.map(([, range]) => range),
  });
  const snapshot = { coldEmail: null };
  wanted.forEach(([name], index) => {
    snapshot[name] = response.data.valueRanges?.[index]?.values || [];
  });
  console.log(`[Sheets snapshot] ${wanted.length} datasets loaded in 1 batch read`
    + (coldEmailFromSupabase ? ' (ColdEmail served from Supabase)' : ''));
  return snapshot;
}

// The last-moment revalidation before every provider send reads the ONE lead
// being sent to, fresh from canonical state — never the whole corpus. See
// integrations/fresh-send-state.js.
function freshSendSafetyDeps() {
  return {
    env: process.env,
    loadFreshState: createFreshSendStateLoader({
      loadSnapshot: () => withAuth(() => loadAgentSnapshot({
        forceColdEmail: outreachWriteAuthority() === 'sheets',
      })),
      readSheetLeads: rows => readLeads(rows),
      getLeadById: id => getOutreachLeadById(id),
      suppressedFrom: snapshot => new Set((snapshot.suppression || []).slice(1).map(row => normEmail(row[0])).filter(Boolean)),
    }),
    // Client isolation at the final gate: the configured senders resolve the
    // sending inbox's client, and the client's own exclusions are read for the
    // one lead being sent (never the corpus). The store never throws; an
    // unreadable list comes back { available: false, error } and refuses.
    senders: GMAIL_SENDERS,
    loadClientSuppression: (clientId, lead) => getLedgerStore().clientSuppressionsFor(clientId, lead),
  };
}

function loadGmailObservationState(rows = []) {
  gmailObservationHistoryBySender.clear();
  gmailObservationDetailsBySender.clear();
  for (const row of rows.slice(1)) {
    const senderInboxId = String(row[0] || '').trim();
    const historyId = String(row[1] || '').trim();
    if (senderInboxId && historyId) gmailObservationHistoryBySender.set(senderInboxId, historyId);
    if (senderInboxId) gmailObservationDetailsBySender.set(senderInboxId,
      { lastSuccessfulObservationAt: row[2] || null, previousHealth: row[5] || null,
        recovery: String(row[9] || '') === 'true'
          ? { active: true, since: row[10] || null, anchor: row[11] || null,
              processedThroughId: row[12] || null, processed: Number(row[13] || 0) }
          : null,
        backoffUntil: row[14] || null });
    if (senderInboxId && row[14]) hydrateMailboxBackoff(senderInboxId, row[14]);
  }
}

async function persistGmailObservationState(senderId, historyId, details = {}) {
  const response = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID,
    range: `${GMAIL_OBSERVATION_STATE_SHEET}!A:O` });
  const rows = response.data.values || [];
  const index = rows.findIndex((row, i) => i > 0 && String(row[0] || '') === String(senderId));
  const now = new Date().toISOString();
  const error = String(details.error || '');
  const previous = index > 0 ? rows[index] : [];
  // A recovery in flight is NOT healthy, however well the slice went: the
  // mailbox has not reached a trustworthy observation point, and reporting it
  // healthy would let send gates treat a partial view as proof.
  const recovery = details.recovery || null;
  const recovering = Boolean(recovery && recovery.active && !recovery.complete);
  const quota = /quota|rate limit|429|userRateLimitExceeded|rateLimitExceeded|backoff/i.test(error);
  const backoffUntil = details.backoffUntil
    || (recovery && recovery.backoff && (recovery.backoff.until || recovery.backoff.at || ''))
    || (quota ? (getMailboxBackoff(senderId)?.until || '') : '');
  const backingOff = Boolean(backoffUntil && Date.parse(backoffUntil) > Date.now());
  const health = backingOff ? 'backoff' : error ? 'unavailable' : (recovering ? (recovery.backoff ? 'backoff' : 'recovering') : 'healthy');
  // lastSuccessfulAt marks a TRUSTWORTHY point. A recovery slice advances the
  // high-water instead, so an interrupted catch-up can never look current.
  const successAt = (error || recovering) ? (previous[2] || '') : now;
  const values = [[senderId, historyId || previous[1] || '', successAt,
    now, error.slice(0, 500), health, details.mode || previous[6] || '',
    details.mode?.startsWith('bootstrap') ? 'complete' : (previous[7] || 'complete'),
    String(details.messagesObserved ?? previous[8] ?? '0'),
    recovering ? 'true' : '',
    recovering ? String(recovery.since || '') : '',
    recovering ? String(recovery.anchor || '') : '',
    recovering ? String(recovery.processedThroughId || '') : '',
    recovering ? String(recovery.processed || 0) : '',
    recovering && recovery.backoff ? String(recovery.backoff.until || recovery.backoff.at || '') : (backingOff ? String(backoffUntil) : '')]];
  if (index > 0) {
    await sheets().spreadsheets.values.update({ spreadsheetId: SPREADSHEET_ID,
      range: `${GMAIL_OBSERVATION_STATE_SHEET}!A${index + 1}:O${index + 1}`,
      valueInputOption: 'RAW', requestBody: { values } });
  } else {
    await sheets().spreadsheets.values.append({ spreadsheetId: SPREADSHEET_ID,
      range: `${GMAIL_OBSERVATION_STATE_SHEET}!A:O`, valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS', requestBody: { values } });
  }
  const readback = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID,
    range: `${GMAIL_OBSERVATION_STATE_SHEET}!A:O` });
  const saved = (readback.data.values || []).find(row => row[0] === senderId);
  if (!saved || values[0].some((value, i) => String(saved[i] || '') !== String(value))) {
    throw new Error(`Observer checkpoint readback mismatch for ${senderId}`);
  }
}

async function recordMailboxActivity(event) {
  await recordMailboxActivities([event]);
}

async function recordMailboxActivities(events) {
  const client = sheets();
  return persistActivityEvents({ events, values: client.spreadsheets.values,
    spreadsheetId: SPREADSHEET_ID, sheetName: COLD_CALL_ACTIVITY_SHEET,
    header: COLD_CALL_ACTIVITY_HEADER, ensureSheet: ensureColdCallActivitySheet,
    mirrorEvents: mirrorEventsInBackground });
}

// Re-resolve a lead's CURRENT sheet row by id, immediately before writing.
// The _row captured by readLeads() goes stale the moment a dashboard delete
// shifts rows mid-run (a live run spans ~25 minutes of send jitter), and a
// stale number lands the write on the WRONG lead — mislabelling an innocent
// row while the real target looks untouched. One column-A read per write;
// writes are rare, so the cost is negligible.
// Returns null when the id is gone (row deleted mid-run): the caller must
// SKIP the write — never fall back to the stale row number.
async function resolveRow(leadId) {
  const resp = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range: `${SHEET_NAME}!A:A`,
  });
  const col = resp.data.values || [];
  for (let i = 1; i < col.length; i++) {
    if ((col[i][0] || '') === leadId) return i + 1;
  }
  return null;
}

// Append-only record of a real outbound send. Step 1 is the cold email itself;
// later steps are sequence follow-ups and are typed distinctly so that
// initial_email_sent keeps meaning exactly one thing (lead scoring and the
// demo-trigger backfill both rely on that).
//
// eventId is derived from the Gmail message id when we have one, so a duplicate
// row is detectable rather than anonymous. No credentials, tokens or provider
// internals are stored — only ids the dashboard already displays.
async function recordSendActivity(lead, step, sendMeta, sentAt) {
  const result    = (sendMeta && sendMeta.result) || null;
  const data      = result?.data || result || {};
  const messageId = data.id || data.providerMessageId || '';
  const threadId  = data.threadId || '';
  const isInitial = Number(step) === 1;
  // Callers build this before provider delivery. Unknown/missing active
  // versions therefore fail before send rather than silently becoming legacy.
  const attribution = sendMeta && sendMeta.attribution;
  const senderInboxId = String(sendMeta?.sender?.id || lead.senderInboxId || 'primary').trim();
  if (!attribution || !attribution.campaignVersion) throw new Error('successful send is missing campaign attribution');
  if (!senderInboxId) throw new Error('successful send is missing sender attribution');
  const activity = {
    eventId: messageId ? `gmail:${messageId}` : `${lead.id}:step${step}:${sentAt}`,
    leadId: `CE-${lead.id}`,
    sourceLeadId: lead.id,
    email: lead.email || '',
    company: cleanCompanyName(lead.company) || lead.company || '',
    eventType: isInitial ? 'initial_email_sent' : 'follow_up_sent',
    occurredAt: sentAt,
    subject: String((sendMeta && sendMeta.subject) || '').slice(0, 500),
    content: String((sendMeta && sendMeta.body) || ''),
    metadata: JSON.stringify({
      step: Number(step), trigger: isInitial ? 'cold_sequence_step_1' : 'cold_sequence_follow_up',
      gmailMessageId: messageId, gmailThreadId: threadId,
      provider: 'gmail', providerMessageId: messageId, senderInboxId,
      templateId: lead.emailTemplateId || '', campaign: lead.campaign || '',
      personalization: (sendMeta && sendMeta.personalizationMetadata) || null,
      staffingFunnel: staffingFunnelFromSend({
        step: Number(step), family: familyForLead(lead), body: String((sendMeta && sendMeta.body) || ''),
      }) || undefined,
      ...attribution,
      // Tracked staffing landing link: the pin (issuance key + key version),
      // never the token. Absent for every untracked send.
      ...(sendMeta?.landingLink ? { landingLink: sendMeta.landingLink } : {}),
    }),
  };
  const activities = sendMeta?.activitiesForCycle;
  if (activities?.some(row => row.eventId === activity.eventId)) return activity;
  await recordColdCallActivityStrict(activity);
  if (activities) activities.push(activity);
  return activity;
}

// sendMeta is the Gmail API response from sendEmail() — passed in by the send
// loops purely so the activity row can carry the real message/thread id. It is
// optional: markSent's existing behaviour is unchanged when it is absent.

// Write stage (H) + agent columns (I:K) for one row, leaving the rest untouched.
// Sets emailStatus='done' when the last step in the sequence has been sent —
// and, on that same last step, writes stage='Done' too (H), matching what
// handleNotInterested and runBounceCheckPass already do for their own terminal
// paths. Non-final steps keep writing SENT_STAGE, unchanged. This only affects
// the display label: emailStatus is what every selector actually gates on
// (selectQueued/selectFollowUps — neither keys off
// stage='Contacted'), so this cannot change what gets sent.
//
// The email is ALREADY SENT when this runs — a failed write here is the
// "sent but unrecorded" state that re-sends on the next run. So the whole
// write (including row resolution) retries with exponential backoff, and a
// final failure alarms loudly instead of throwing: the caller's catch would
// log "Failed", which is false — the send succeeded.
async function markSent(lead, step, sendMeta = null) {
  const now = sendMeta?.occurredAt || new Date().toISOString();
  const isLastStep = step > FOLLOW_UP_STEP_COUNT;
  const status = isLastStep ? 'done' : 'emailed';
  const stageValue = isLastStep ? 'Done' : SENT_STAGE;
  const retryDelays = [5000, 15000, 40000];
  const maxAttempts = retryDelays.length + 1;
  let activityRecorded = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // Provider evidence is durable before mutable lead state advances. If
      // the state write fails, the next run recovers by deterministic Gmail id.
      if (!activityRecorded) {
        await recordSendActivity(lead, step, sendMeta, now);
        activityRecorded = true;
      }
      const rowNum = await resolveRow(lead.id);
      if (!rowNum) {
        console.warn(`[markSent] lead ${lead.id} (${lead.email}) no longer in sheet — row deleted mid-run? Skipping write.`);
        return { recorded: activityRecorded, rowMissing: true };
      }
      // I:K named field by field. Same three cells, same batch, same values —
      // naming them is what keeps the mirror narrow instead of guessing what a
      // contiguous range covered. The sender cell stays conditional.
      await applyLeadChange(lead.id, {
        stage: stageValue, emailStatus: status, lastEmailedAt: now, emailStep: String(step),
        ...(sendMeta?.sender?.id ? { senderInboxId: sendMeta.sender.id } : {}),
      }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
      lead.stage = stageValue;
      lead.emailStatus = status;
      lead.lastEmailedAt = now;
      lead.emailStep = String(step);
      if (sendMeta?.sender?.id) lead.senderInboxId = sendMeta.sender.id;
      return { recorded: true };
    } catch (error) {
      if (attempt < maxAttempts) {
        const delay = retryDelays[attempt - 1];
        console.warn(`[markSent] attempt ${attempt}/${maxAttempts} failed for ${lead.email}: ${error.message} — retrying in ${delay / 1000}s`);
        await sleep(delay);
      } else {
        console.error(`‼️ [UNRECORDED SEND] step ${step} to ${lead.email} (${lead.id}) WAS SENT but could not be recorded after ${maxAttempts} attempts: ${error.message}`);
        console.error('‼️ [UNRECORDED SEND] deterministic Gmail evidence will be recovered next run; this step will not be re-sent.');
        return { recorded: false, error };
      }
    }
  }
}

// Franchise domain throttle (owner decision 2026-11-25; staffing-franchise.js).
// A shared franchise domain (expresspros.com, ...) takes at most
// FRANCHISE_DOMAIN_DAILY_CAP sends per Vancouver day across every inbox and
// step. The run seeds the count from today's successful sends in the ledger;
// each attempt then takes a slot synchronously, before any Gmail probe or
// reservation, so parallel sender lanes cannot overshoot. An attempt that ends
// without delivery keeps its slot for the rest of this run (conservative; the
// next run re-counts from the ledger). With no throttle initialized a franchise
// address is refused (fail closed). Every other address is unaffected.
let activeFranchiseThrottle = null;
function franchiseSendSlot(lead) {
  if (!franchiseDomainOfEmail(lead?.email)) return { ok: true };
  if (!activeFranchiseThrottle) return { ok: false, reason: 'franchise domain throttle unavailable' };
  return activeFranchiseThrottle.reserve(lead.email);
}

// Campaign 3 / Campaign 4 daily split (campaign-4-share.js): every ScaleLab
// follow-up due today goes before any new Email 1; what ScaleLab's daily
// allocation (170) leaves is split between the campaigns' Email 1s, Campaign 4 =
// CAMPAIGN_4_DAILY_SENDS (default 70) of the cap and Campaign 3 (every other
// ScaleLab lead) = the rest, with unused Email 1 share rolling over. The
// plan is made once per run from the ledger, after follow-ups and the queue are
// known; each attempt takes a slot synchronously, before any Gmail probe or
// reservation, like the franchise throttle above. With no plan a ScaleLab
// attempt is refused (fail closed). Managed clients are outside the split.
let activeCampaignSplit = null;
// Insurance Campaign 1 has its own bucket and its own throttle
// (insurance-campaign-1-share.js). It is never Campaign 3's "every other
// ScaleLab lead", so it cannot change Campaign 3's or Campaign 4's demand,
// allowance or rollover. Share 0 today: every insurance attempt is refused here.
let activeInsuranceShare = null;
function campaignSplitBucket(lead) {
  const owner = resolveLeadClient(lead);
  if (owner.ok && owner.clientId !== DEFAULT_CLIENT_ID) return null;
  // Re-engagement Staffing has its own share (reengagement-staffing-send.js) and
  // sends only through its own journey: it never counts as Campaign 3.
  if (isReengagementStaffingMarked(lead)) return RS_BUCKET;
  if (isInsuranceMarked(lead)) return INSURANCE_BUCKET;
  return isCampaign4Marked(lead) ? 'c4' : 'c3';
}
// `senderId` is the inbox this attempt sends from: an inbox's own due
// follow-ups keep their room in that inbox (campaign-4-share.js).
function campaignSplitSlot(lead, step, senderId = '') {
  const bucket = campaignSplitBucket(lead);
  if (!bucket) return { ok: true };
  if (bucket === RS_BUCKET) return { ok: false, reason: 'Re-engagement Staffing Campaign sends only through its own journey' };
  if (bucket === INSURANCE_BUCKET) {
    if (!activeInsuranceShare) return { ok: false, reason: 'Insurance Campaign 1 daily share unavailable' };
    return activeInsuranceShare.reserve(lead, step);
  }
  if (!activeCampaignSplit) return { ok: false, reason: 'Campaign 3 / Campaign 4 daily split unavailable' };
  return activeCampaignSplit.reserve(lead, step, senderId);
}

async function deliverOrdinaryColdStep({
  lead, step, sender, subject, body, attribution, activitiesForCycle,
  personalizationMetadata = null, thread = null, onProviderSuccess = null,
}) {
  // Client send authority first: before any Gmail probe and before the ledger
  // reservation below, so a managed client not named in
  // CLIENT_SENDING_AUTHORIZED leaves no reservation behind. guardProviderSend
  // and the provider boundary re-check it. ScaleLab is never blocked here.
  const leadOwner = resolveLeadClient(lead);
  const clientBlocked = leadOwner.ok ? clientSendBlock(leadOwner.clientId) : null;
  if (clientBlocked) return { delivered: false, reason: `client send authority: ${clientBlocked.reason}` };
  const window = clientSendWindowVerdict(tenantOf(lead), { scheduledClientScope: SCHEDULED_CLIENT_SCOPE });
  if (!window.allowed) return { delivered: false, reason: window.reason };
  const franchiseSlot = franchiseSendSlot(lead);
  if (!franchiseSlot.ok) return { delivered: false, reason: franchiseSlot.reason };
  const splitSlot = campaignSplitSlot(lead, step, sender?.id);
  if (!splitSlot.ok) return { delivered: false, reason: splitSlot.reason };
  // A proven, unrecovered delivery failure of an earlier touch blocks every
  // later one at send time too, not only in selection (same-touch-recovery.js).
  const failedTouch = unrecoveredTouchBlock(lead, activitiesForCycle || [], step);
  if (failedTouch) return { delivered: false, reason: failedTouch.reason };
  // OOO resume (ooo-pause.js): the ledger's next unsent touch, never a stale
  // row's guess; its first touch may open with one line of context.
  const oooResume = Number(step) > 1 ? oooResumeCopy(lead, activitiesForCycle || [], { step: Number(step) }) : null;
  if (oooResume?.refusal) return { delivered: false, reason: oooResume.refusal };
  // Render options. `activities` lets Campaign 3 pin its copy version from the
  // ledger (staffing-v4-copy-version.js); other staffing copy ignores it.
  const resumeContext = { ...(oooResume?.contextLine ? { oooResumeContext: true } : {}), activities: activitiesForCycle || [] };
  // Staffing Follow-up #2 landing link. Pure and pinned: re-derived here from
  // the same action id and earlier attempts the caller rendered from, so the
  // locked-copy comparison below also proves the URL is unchanged. Null for
  // every other step and template.
  const landingPlan = isStaffingTemplateId(lead.emailTemplateId)
    ? staffingColdStepLandingPlan({ lead, step, activities: activitiesForCycle || [] }) : null;
  if (landingPlan?.status === LANDING_PLAN_STATUS.BLOCKED) return { delivered: false, reason: `landing link blocked: ${landingPlan.reason}` };
  const landingLink = landingLinkMetadata(landingPlan);
  const landingRecord = landingPlan?.tracked ? buildIssuanceRecord({
    plan: landingPlan, actionId: ordinaryColdActionId(lead.id, step), lead,
    campaignVersion: attribution?.campaignVersion, templateId: lead.emailTemplateId,
    templateVersion: attribution?.copyVersion, senderInboxId: sender.id,
  }) : null;
  // Preview HTML previously disappeared before Gmail's plain-text-only MIME
  // assembly. Preserve the approved bold phrase without changing the text.
  // Campaign 3 pins its copy version from the ledger (staffing-v4-copy-version.js).
  const staffingEmail = isStaffingTemplateId(lead.emailTemplateId)
    ? renderStaffingEmail(lead, step, landingPlan?.tracked ? { landingPageUrl: landingPlan.url, ...resumeContext } : resumeContext) : null;
  if (staffingEmail && staffingEmail.body !== body) return { delivered: false, reason: 'staffing delivery body differs from locked copy' };
  // Campaign 3: the attribution (recorded on the reservation and the send, and
  // read back to pin the thread) names the copy version this render used.
  if (staffingEmail?.copyVersion && attribution?.staffingCopyVersion !== staffingEmail.copyVersion) {
    attribution = { ...attribution, ...coldSendAttribution(lead, step, { staffingCopyVersion: staffingEmail.copyVersion }) };
  }
  const clientCopyProblem = clientDeliveryCopyProblem(lead, step, body, activitiesForCycle || []);
  if (clientCopyProblem) return { delivered: false, reason: clientCopyProblem };
  const mailbox = gmailForSender(sender);
  const rfcMessageId = coldStepRfcMessageId(lead.id, step, sender.email);
  const metadataOf = row => { try { return JSON.parse(row.metadata || '{}'); } catch (_) { return {}; } };

  // Provider-first recovery: this runs before the legacy recipient probe, so a
  // successful deterministic send with a failed Sheets checkpoint is repaired
  // instead of merely skipped.
  let recovered;
  try {
    recovered = await findSuccessfulSequenceSend({ gmail: mailbox, rfcMessageId });
  } catch (error) {
    return { delivered: false, reason: `idempotency probe failed: ${error.message}` };
  }
  if (recovered) {
    // Quota ledgers advance before the fallible Sheets repair. The callback is
    // idempotent per attempt and deliberately runs for provider recovery too,
    // preserving the existing conservative behavior where a recovered send
    // occupies capacity in the run that repairs it.
    if (onProviderSuccess) onProviderSuccess({ recovered: true, occurredAt: recovered.occurredAt || '' });
    const checkpoint = await markSent(lead, step, {
      result: recovered, subject, body, attribution, sender, personalizationMetadata,
      occurredAt: recovered.occurredAt || new Date().toISOString(), activitiesForCycle,
      ...(landingLink ? { landingLink } : {}),
    });
    console.warn(`[Cold recovery] restored step ${step} for ${lead.email} from Gmail; no duplicate sent`);
    if (landingRecord) await recordLandingLinkSent({ plan: landingPlan, record: landingRecord, sentAt: recovered.occurredAt, result: recovered });
    return { delivered: true, recovered: true, checkpoint };
  }

  // Backward-compatible protection for step 1 messages sent before deterministic
  // Message-IDs existed. Exact historical repair is handled by reconciliation;
  // runtime safety still refuses to send a possible duplicate.
  if (Number(step) === 1) {
    const legacyProbe = await stepOneAlreadySent(lead, sender);
    if (legacyProbe !== 'clear') {
      return { delivered: false, reason: legacyProbe === 'found'
        ? 'a prior step-1 send exists in Gmail and needs reconciliation'
        : 'prior step-1 delivery could not be verified' };
    }
  }

  // Temporary deliverability gate (cold-delivery-policy.js), BEFORE any
  // reservation is written so a hold never leaves an unresolved reservation:
  // the sender must be send-eligible and in the Gmail-healthy pool, and the
  // recipient must be positively Google-hosted. Nothing about the lead changes.
  const recipientProvider = await recipientProviderClassifier.classify(lead.email);
  const coldVerdict = coldDeliveryVerdict({ sender, classification: recipientProvider });
  if (!coldVerdict.allowed) {
    console.log(JSON.stringify({ event: 'cold_send_blocked_by_provider_gate', leadId: lead.id, step: Number(step),
      senderInboxId: sender.id, domain: recipientProvider.domain, provider: recipientProvider.provider,
      classification: recipientProvider.reason, cache: recipientProvider.cache, layer: coldVerdict.layer,
      holdReason: coldVerdict.code }));
    return { delivered: false, holdReason: coldVerdict.code, reason: `${coldVerdict.code}: ${coldVerdict.reason}` };
  }

  const reservations = (activitiesForCycle || []).filter(row =>
    row.eventType === 'ordinary_send_reserved'
    && metadataOf(row).leadId === lead.id && Number(metadataOf(row).step) === Number(step));
  const failed = new Set((activitiesForCycle || []).filter(row => row.eventType === 'ordinary_send_failed')
    .map(row => metadataOf(row).reservationEventId).filter(Boolean));
  if (reservations.some(row => !failed.has(row.eventId))) {
    return { delivered: false, reason: 'an unresolved delivery reservation exists and Gmail has not confirmed it' };
  }

  // Tracked landing link: best-effort issuance write BEFORE the reservation,
  // so a stored row that contradicts this render refuses the send without
  // leaving a reservation behind. A failed or slow write never blocks.
  if (landingRecord) {
    const issuance = await ensureLandingIssuance({ plan: landingPlan, record: landingRecord });
    if (!issuance.proceed) return { delivered: false, reason: issuance.reason };
  }

  const gate = await guardProviderSend(lead, { ...freshSendSafetyDeps(),
    classifyRecipient: email => recipientProviderClassifier.peek(email) },
  { purpose: 'cold', senderInboxId: sender.id, coldSender: sender });
  if (!gate.allowed) {
    return { delivered: false, reason: gate.reason || gate.code };
  }

  const reservationEventId = `cold-reserve:${lead.id}:step${step}:attempt${reservations.length + 1}`;
  const reservation = {
    eventId: reservationEventId, leadId: `CE-${lead.id}`, sourceLeadId: lead.id,
    email: lead.email, company: cleanCompanyName(lead.company) || lead.company || '',
    eventType: 'ordinary_send_reserved', occurredAt: new Date().toISOString(),
    subject, content: '', metadata: JSON.stringify({
      leadId: lead.id, step: Number(step), senderInboxId: sender.id,
      rfcMessageId, gmailThreadId: thread?.threadId || '',
      // Audit: the touch that resumes the sequence after an OOO.
      ...(oooResume?.resumed ? { oooResume: { resumeAt: oooResume.state.resumeAt, contextLine: oooResume.contextLine } } : {}),
      // A managed client's copy version, so even an unconfirmed attempt pins
      // the lead's sequence (clients/jole-copy.js resolveJoleCopyVersion).
      ...(isClientTemplateId(lead.emailTemplateId) && attribution?.copyVersion ? { copyVersion: attribution.copyVersion } : {}),
      // Campaign 3's copy version, so even an unconfirmed attempt pins the
      // lead's sequence (staffing-v4-copy-version.js resolveV4CopyVersion).
      ...(attribution?.staffingCopyVersion ? { staffingCopyVersion: attribution.staffingCopyVersion } : {}),
      ...(isClientTemplateId(lead.emailTemplateId) && attribution?.threadCopyVersion ? { threadCopyVersion: attribution.threadCopyVersion } : {}),
      ...(isClientTemplateId(lead.emailTemplateId) && attribution?.personalizationMode ? {
        personalizationMode: attribution.personalizationMode, personalizationRole: attribution.personalizationRole,
        personalizationSite: attribution.personalizationSite,
      } : {}),
      // The pin every later render of this action must honour.
      ...(landingLink ? { landingLink } : {}),
    }),
  };
  try {
    await recordColdCallActivityStrict(reservation);
    activitiesForCycle?.push(reservation);
  } catch (error) {
    return { delivered: false, reason: `delivery reservation could not be persisted: ${error.message}` };
  }

  const sendAction = {
    actionId: ordinaryColdActionId(lead.id, step),
    leadId: lead.id,
    actionType: 'gmail_cold_step',
    provider: 'gmail',
    ownership: actionOwnership(lead, sender, { senders: GMAIL_SENDERS }),
  };
  let result;
  try {
    result = await sendEmail({
      lead, to: lead.email.trim(), subject, body, html: staffingEmail?.html, sender, messageId: rfcMessageId,
      sendAction,
      extraHeaders: commercialListUnsubscribeHeaders({
        fromEmail: sender.email || FROM_EMAIL,
        campaignRef: isStaffingCampaign(lead) ? STAFFING_CAMPAIGN_REF : '',
      }),
      ...(thread ? { threadId: thread.threadId, inReplyTo: thread.inReplyTo, references: thread.references } : {}),
    });
  } catch (error) {
    if (error.code === 'durable_checkpoint_failed') {
      console.error(JSON.stringify({
        event: 'PROVIDER_SUCCESS_BUT_DURABLE_SEND_STATE_COULD_NOT_BE_CHECKPOINTED',
        action_id: sendAction.actionId, lead_id: lead.id, provider: 'gmail',
      }));
      result = error.providerResult;
    } else {
      const rejectedBeforeDelivery = isDefinitePreDeliveryFailure(error);
      if (rejectedBeforeDelivery) {
        const failure = {
          eventId: `${reservationEventId}:failed`, leadId: `CE-${lead.id}`, sourceLeadId: lead.id,
          email: lead.email, company: cleanCompanyName(lead.company) || lead.company || '',
          eventType: 'ordinary_send_failed', occurredAt: new Date().toISOString(), subject, content: '',
          metadata: JSON.stringify({ leadId: lead.id, step: Number(step), reservationEventId,
            senderInboxId: sender.id, error: String(error.message || '').slice(0, 300) }),
        };
        try { await recordColdCallActivityStrict(failure); activitiesForCycle?.push(failure); } catch (_) { /* reservation remains fail-closed */ }
      }
      return { delivered: false, reason: rejectedBeforeDelivery
        ? `provider rejected before delivery: ${error.message}`
        : `delivery outcome is ambiguous; reservation retained: ${error.message}` };
    }
  }

  // Gmail accepted the message. Consume sender, window and global quota before
  // any checkpoint can fail so a bookkeeping outage cannot create free sends.
  if (onProviderSuccess) onProviderSuccess({ recovered: false, occurredAt: new Date().toISOString() });
  const checkpoint = await markSent(lead, step, {
    result, subject, body, attribution, sender, personalizationMetadata, activitiesForCycle,
    ...(landingLink ? { landingLink } : {}),
  });
  await confirmOutboundReservation(sendAction.actionId).catch(error => {
    console.error(JSON.stringify({
      event: 'reservation_confirm_failed', action_id: sendAction.actionId, lead_id: lead.id,
      provider: 'gmail', status: 'sent_unconfirmed', code: error.code || 'confirm_failed',
    }));
  });
  // After every send-lock and CRM checkpoint: attribution bookkeeping only.
  if (landingRecord) await recordLandingLinkSent({ plan: landingPlan, record: landingRecord, sentAt: new Date().toISOString(), result });
  return { delivered: true, recovered: false, result, checkpoint };
}

// Phase 4: mark a lead as replied — sets stage to 'Replied' and emailStatus to 'replied'.
async function markReplied(leadId, rowNum) {
  await applyLeadChange(leadId, { stage: 'Replied', emailStatus: 'replied' }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
}

// ── REPLY ROUTING ─────────────────────────────────────────────────────────────

// Never accumulate the same tag twice — handlers may re-run on a lead whose
// notes already carry their tag (retry, overlapping cron run, manual re-trigger).
function prependNote(existing, tag) {
  if (existing && existing.includes(tag)) return existing;
  return existing ? `${tag} ${existing}` : tag;
}

const TAG_INTERESTED = '[REPLY: Interested]';

// True if this lead was already promoted to the Cold Calls sheet. Guards the
// append against overlapping runs that both read before either wrote.
async function isAlreadyPromoted(leadId) {
  const resp = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID,
    range:         `${LEADS_SHEET}!A:A`,
  });
  const ids = (resp.data.values || []).flat();
  return ids.includes(`CE-${leadId}`);
}

// Idempotent: a lead whose notes already carry the Interested tag is skipped
// entirely. Callers must not rely on lead.emailStatus — runReplyCheckPass sets
// it to 'replied' in memory before dispatching here.
async function handleInterested(lead, message = {}, replyText = '', eventType = 'positive_reply', allLeads = null, activities = []) {
  if ((lead.notes || '').includes(TAG_INTERESTED)) {
    console.log(`  ↺ ${lead.company} — already tagged Interested, skipping`);
    return;
  }
  const rowNum = await resolveRow(lead.id);
  if (!rowNum) {
    console.warn(`[handleInterested] lead ${lead.id} (${lead.email}) no longer in sheet — skipping write.`);
    return;
  }
  // A normal positive reply belongs to deterministic reply automation, not a
  // person. MANUAL HOLD is reserved for intentional human ownership.
  const interestedNotes = prependNote(lead.notes, TAG_INTERESTED);
  lead.notes = interestedNotes;
  await applyLeadChange(lead.id,
    { stage: 'Replied', emailStatus: 'replied', notes: interestedNotes }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
  const coldCallLeadId = await upsertColdCallLeadFromEvent(
    lead, 'hot',
    `Auto-promoted from cold email outreach. Reply classified: ${eventType === 'meeting_requested' ? 'Meeting requested' : 'Interested'}.`,
    { trigger: PROMOTION_TRIGGER.POSITIVE_REPLY, coldEmailTwinCount: coldEmailTwinCount(allLeads, lead.email) },
  );
  const touch = replyTouchAttribution({ occurredAt: message.occurredAt, threadId: message.threadId }, activities);
  if (!activities.some(row => row.eventId === `gmail-reply:${message.messageId}`)) await recordColdCallActivityStrict({
    eventId: message.messageId ? `gmail-reply:${message.messageId}` : `${lead.id}:reply:${message.occurredAt || Date.now()}`,
    leadId: coldCallLeadId || `CE-${lead.id}`, sourceLeadId: lead.id,
    email: lead.email, company: cleanCompanyName(lead.company) || lead.company || '',
    eventType, occurredAt: message.occurredAt || new Date().toISOString(),
    subject: '', content: replyText || message.snippet || '',
    metadata: JSON.stringify({
      from: message.fromAddr || lead.email,
      classification: eventType === 'meeting_requested' ? 'MEETING_REQUEST' : 'INTERESTED',
      gmailMessageId: message.messageId || '', gmailThreadId: message.threadId || '',
      rfcMessageId: message.rfcMessageId || '', detectedAfterSequence: false,
      replyTouch: touch,
    }),
  });
  await recordColdCallActivityStrict({
    eventId: `promotion:${message.messageId || `${lead.id}:${message.occurredAt || 'reply'}`}:hot`,
    leadId: coldCallLeadId || `CE-${lead.id}`, sourceLeadId: lead.id,
    email: lead.email, company: cleanCompanyName(lead.company) || lead.company || '',
    eventType: 'pipeline_promoted', occurredAt: message.occurredAt || new Date().toISOString(),
    subject: 'Promoted to Hot — positive reply', content: '',
    metadata: JSON.stringify({ fromStage: '', toStage: 'hot', trigger: 'positive_reply', sourceEventId: message.messageId ? `gmail-reply:${message.messageId}` : '', ...promotionAttribution(touch) }),
  });
  console.log(`  🔥 Auto-promoted ${lead.company} to Cold Calls kanban`);
  return coldCallLeadId || `CE-${lead.id}`;
}

const ACTIVE_REPLY_EVENT_TYPES = Object.freeze({
  QUESTION: 'question_reply', NOT_INTERESTED: 'negative_reply', UNSUBSCRIBE: 'unsubscribe_reply',
  WRONG_PERSON: 'wrong_person_reply', OUT_OF_OFFICE: 'out_of_office_reply', NEEDS_HUMAN: 'needs_human_reply',
  ALREADY_HANDLED: 'needs_human_reply',
});

// The legacy category the send path routes on, mapped to the canonical state
// analytics reads. Both are stored on every event, so a later change to either
// vocabulary can still be traced back to what was actually observed.
const LEGACY_TO_CANONICAL_STATE = Object.freeze({
  INTERESTED: REPLY_STATE.POSITIVE, MEETING_REQUEST: REPLY_STATE.POSITIVE,
  NOT_INTERESTED: REPLY_STATE.NEGATIVE, UNSUBSCRIBE: REPLY_STATE.NEGATIVE,
  QUESTION: REPLY_STATE.NEEDS_HUMAN, NEEDS_HUMAN: REPLY_STATE.NEEDS_HUMAN,
  WRONG_PERSON: REPLY_STATE.NEEDS_HUMAN, OUT_OF_OFFICE: REPLY_STATE.AUTOMATED_REPLY,
});

async function recordActiveReplyActivity(lead, message, replyText, classification, activities = []) {
  const eventType = ACTIVE_REPLY_EVENT_TYPES[classification];
  if (!eventType) return; // positive/meeting replies are logged by handleInterested after promotion
  // Fail closed on identity: a malformed address cannot have received our mail,
  // so anything "matched" through it would be manufactured evidence.
  if (!isUsableReplyIdentity(lead.email)) {
    console.warn(`[reply] refusing to record reply for malformed identity ${lead.email}`);
    return;
  }
  // Idempotency. recordColdCallActivity appends unconditionally, so a stable
  // event id prevents nothing on its own — the duplicate has to be caught here,
  // against the activities already loaded for this pass. Keyed on the Gmail
  // message id, so reprocessing the same inbound message is a no-op no matter
  // how many times the reply scan sees it.
  const eventId = message.messageId
    ? `gmail-reply:${message.messageId}`
    : `${lead.id}:reply:${message.occurredAt || Date.now()}`;
  if (activities.some(row => String(row.eventId || '') === eventId)) {
    return; // already recorded
  }
  const touch = replyTouchAttribution({ occurredAt: message.occurredAt, threadId: message.threadId }, activities);
  // Re-derive the canonical meaning from the message text, so the stored event
  // carries evidence rather than only a category label.
  const canonical = classifyReplyText(String(replyText || message.snippet || ''), {
    subject: message.subject || '', currentEmail: lead.email, now: message.occurredAt || null,
  });
  await recordColdCallActivityStrict({
    eventId,
    leadId: `CE-${lead.id}`, sourceLeadId: lead.id, email: lead.email,
    company: cleanCompanyName(lead.company) || lead.company || '', eventType,
    occurredAt: message.occurredAt || new Date().toISOString(), subject: message.subject || '',
    content: String(replyText || message.snippet || '').slice(0, 1500),
    metadata: JSON.stringify({
      classification, from: message.fromAddr || lead.email,
      gmailMessageId: message.messageId || '', gmailThreadId: message.threadId || '',
      rfcMessageId: message.rfcMessageId || '', detectedAfterSequence: false,
      requiresHumanAttention: ['QUESTION', 'WRONG_PERSON', 'NEEDS_HUMAN', 'ALREADY_HANDLED'].includes(classification),
      replyTouch: touch,
      // ── canonical reply evidence ──────────────────────────────────────────
      // Stored so analytics never re-reads Gmail, and so a reply's meaning is
      // provable from the event itself rather than reconstructed from a notes
      // tag years later.
      provider: 'gmail',
      matchedColdEmailId: lead.id,
      receivedAt: message.occurredAt || new Date().toISOString(),
      canonicalState: canonical.state || LEGACY_TO_CANONICAL_STATE[classification] || null,
      subtype: canonical.subtype || null,
      reason: canonical.reason || null,
      classifierVersion: canonical.classifierVersion || null,
      confidence: canonical.confidence || null,
      evidenceSignals: canonical.signals || [],
      genuineHuman: canonical.genuineHuman === undefined ? null : canonical.genuineHuman,
      returnDate: canonical.returnDate || null,
      revisitDate: canonical.revisitDate || null,
      // Evidence only. Nothing may act on this without a human approving it.
      proposedEmail: canonical.proposedEmail || null,
      suppliedContact: canonical.suppliedContact || null,
      identityMutationAllowed: false,
      staffingFunnel: staffingFunnelFromReply({
        classification, family: familyForLead(lead),
      }) || undefined,
    }),
  });
}

// Append-only and idempotent: one reply_decision_recorded event per lead and
// inbound Gmail message. The in-memory check covers this pass; recordMailboxActivity
// re-reads the ledger before appending, which covers a retried or overlapping run.
// Best-effort by design: the decision describes what the handlers already did,
// and failing the pass over it would re-run handlers and the classifier for a
// message that has been acted on.
async function persistReplyDecision(lead, decision, activities = [], { strict = false } = {}) {
  const row = replyDecisionActivity(decision, { company: cleanCompanyName(lead.company) || lead.company || '' });
  if (!row) {
    console.warn(`[reply-decision] not persisted for ${lead.email}: inbound message id missing`);
    return null;
  }
  if (activities.some(item => String(item.eventId || '') === row.eventId)) return strict ? row : null;
  try {
    await withAuth(() => recordMailboxActivity(row));
    activities.push(row);
    return row;
  } catch (error) {
    console.warn(`[reply-decision] persist failed for ${row.eventId}: ${error.message}`);
    if (strict) throw error;
    return null;
  }
}

async function handleNotInterested(lead) {
  const rowNum = await resolveRow(lead.id);
  if (!rowNum) {
    console.warn(`[handleNotInterested] lead ${lead.id} (${lead.email}) no longer in sheet — skipping write.`);
    return { skipped: 'lead_row_missing' };
  }
  const notes = String(lead.notes || '');
  const already = /\[REPLY:\s*Not Interested\]/i.test(notes) && String(lead.stage) === 'Done' && String(lead.emailStatus) === 'done';
  if (!already) {
    await applyLeadChange(lead.id, {
      stage: 'Done', emailStatus: 'done',
      notes: /\[REPLY:\s*Not Interested\]/i.test(notes) ? notes : prependNote(notes, '[REPLY: Not Interested]'),
    }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    lead.stage = 'Done';
    lead.emailStatus = 'done';
  }
  await addSuppression(lead.email, 'not_interested', lead.company, 'reply-auto');
  console.log(`  ✗ ${lead.company} — ${already ? 'already Done; suppression confirmed' : 'marked Done (not interested)'}`);
}

async function handleUnsubscribe(lead) {
  const rowNum = await resolveRow(lead.id);
  if (!rowNum) {
    console.warn(`[handleUnsubscribe] lead ${lead.id} (${lead.email}) no longer in sheet — skipping write.`);
    return { skipped: 'lead_row_missing' };
  }
  const notes = String(lead.notes || '');
  const already = /\[REPLY:\s*Unsubscribed\]/i.test(notes) && String(lead.stage) === 'Unsub';
  if (!already) {
    await applyLeadChange(lead.id, {
      stage: 'Unsub', emailStatus: 'done',
      notes: /\[REPLY:\s*Unsubscribed\]/i.test(notes) ? notes : prependNote(notes, '[REPLY: Unsubscribed]'),
    }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    lead.stage = 'Unsub';
    lead.emailStatus = 'done';
  }
  await addSuppression(lead.email, 'unsubscribe', lead.company, 'reply-auto');
  console.log(`  ⊘ ${lead.company} — ${already ? 'already Unsub; suppression confirmed' : 'marked Unsub (unsubscribe request)'}`);
}

// An autoresponder pauses cold automation; it never becomes a [MANUAL HOLD].
// A manual hold is absolute and only Resume releases it, which is how OOO
// leads used to stay stopped forever. A reliable stated return date becomes one
// append-only ooo_resume_scheduled activity (integrations/ooo-pause.js):
// reply-operations turns it into WAIT_UNTIL_RETURN, and ownership keeps cold
// sends off until the resume instant. With no reliable date nothing is
// scheduled — no date is invented — and the lead waits for a person to set one
// (OOO_REVIEW). A later human reply, booking, opt-out or suppression — or a
// hold a PERSON applies — still outranks it. The notes marker is history only.
async function handleOutOfOffice(lead, { returnDate = '', occurredAt = '', messageId = '', subtype = null, activities = [] } = {}) {
  const rowNum = await resolveRow(lead.id);
  if (!rowNum) {
    console.warn(`[handleOutOfOffice] lead ${lead.id} (${lead.email}) no longer in sheet — skipping write.`);
    return { skipped: 'lead_row_missing' };
  }
  const plan = planOooResume({ returnDate, occurredAt, subtype });
  if (plan.resumeAt) {
    const event = buildOooResumeEvent({
      lead, oooMessageId: messageId, oooOccurredAt: occurredAt,
      resumeAt: plan.resumeAt, resumeSource: plan.resumeSource, statedReturnDate: plan.statedReturnDate,
      company: cleanCompanyName(lead.company) || lead.company || '',
    });
    // The same autoresponder is handled once; re-processing it records nothing new.
    if (!(activities || []).some(row => row.eventId === event.eventId)) {
      // Recorded BEFORE the notes marker: if this append fails the handler throws
      // and the lead stays exactly as it was, still protected by the OOO reply
      // itself (with no resume record it waits for a person).
      await recordColdCallActivityStrict(event);
      if (Array.isArray(activities)) activities.push(event);
    }
  }
  // One OOO marker, describing the newest autoresponder.
  const notes = String(lead.notes || '');
  const marker = plan.statedReturnDate && plan.resumeAt ? `[REPLY: OOO until ${plan.statedReturnDate}]`
    : plan.resumeAt ? '[REPLY: OOO — retry in 7d]'
      : '[REPLY: OOO — no return date, review]';
  const existing = (notes.match(/\[REPLY:\s*OOO[^\]]*\]/i) || [''])[0];
  if (existing !== marker) {
    const nextNotes = existing ? notes.replace(existing, marker) : prependNote(notes, marker);
    await applyLeadChange(lead.id, {
      notes: nextNotes,
    }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    lead.notes = nextNotes;
  }
  if (!plan.resumeAt) {
    console.log(`  ⏸ ${lead.company} — OOO with no reliable return date (${plan.reason}); held for human review, no resume scheduled`);
    return { oooReviewRequired: true };
  }
  console.log(`  ⏸ ${lead.company} — OOO pause until ${plan.resumeAt} (${plan.resumeSource}); no manual hold`);
  return undefined;
}

async function handleWrongPerson(lead, { replyText = '', suppliedContact = '', proposedEmail = '' } = {}) {
  const rowNum = await resolveRow(lead.id);
  if (!rowNum) {
    console.warn(`[handleWrongPerson] lead ${lead.id} (${lead.email}) no longer in sheet — skipping write.`);
    return { skipped: 'lead_row_missing' };
  }
  const notes = String(lead.notes || '');
  if (/\[REPLY:\s*Wrong Person/i.test(notes) && String(lead.emailStatus) === 'replied') {
    console.log(`  ↪ ${lead.company} — already flagged wrong person`);
    return;
  }
  const evidence = [
    '[REPLY: Wrong Person — needs re-enrichment]',
    suppliedContact || proposedEmail ? `[REFERRAL CONTACT: ${suppliedContact || proposedEmail}]` : '',
    replyText ? `[REFERRAL EVIDENCE: ${String(replyText).replace(/\s+/g, ' ').trim().slice(0, 280)}]` : '',
  ].filter(Boolean).join(' ');
  const nextNotes = notes.includes('[REPLY: Wrong Person') ? notes : prependNote(notes, evidence);
  await applyLeadChange(lead.id, {
    stage: 'Review', emailStatus: 'replied',
    notes: nextNotes,
  }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
  lead.stage = 'Review';
  lead.emailStatus = 'replied';
  lead.notes = nextNotes;
  console.log(`  ↪ ${lead.company} — wrong person, flagged for human review`);
}

async function handleAlreadyHandled(lead, { replyText = '' } = {}) {
  const rowNum = await resolveRow(lead.id);
  if (!rowNum) {
    console.warn(`[handleAlreadyHandled] lead ${lead.id} (${lead.email}) no longer in sheet — skipping write.`);
    return { skipped: 'lead_row_missing' };
  }
  const notes = String(lead.notes || '');
  if (notes.includes(NOTE_ALREADY_HANDLED) && String(lead.stage) === 'Review') {
    console.log(`  ⚑ ${lead.company} — already queued as already-handled`);
    return;
  }
  const evidence = replyText
    ? `${NOTE_ALREADY_HANDLED} ${String(replyText).replace(/\s+/g, ' ').trim().slice(0, 280)}`
    : NOTE_ALREADY_HANDLED;
  const nextNotes = notes.includes(NOTE_ALREADY_HANDLED) ? notes : prependNote(notes, evidence);
  await applyLeadChange(lead.id, {
    stage: 'Review', emailStatus: 'replied', notes: nextNotes,
  }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
  lead.stage = 'Review';
  lead.emailStatus = 'replied';
  lead.notes = nextNotes;
  console.log(`  ⚑ ${lead.company} — already handled / internal team, human review`);
}

// Ambiguous-but-real reply: stop the sequence and surface for a human. When the
// reply came from a different address than the one we emailed, record it so the
// human knows where to look.
// Review queue for answers that must not auto-send. One row per drafted reply;
// the dashboard surfaces the pending count as Deins's action queue.
const DRAFTS_SHEET  = 'ReplyDrafts';
const DRAFTS_HEADER = ['createdAt','leadId','company','email','topic','confidence','reason','draftBody','status','campaignProfile','classification','reasonCode'];

async function ensureDraftsSheet() {
  const s  = sheets();
  const ss = await s.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  const exists = ss.data.sheets.find(sh => sh.properties.title === DRAFTS_SHEET);
  if (!exists) await s.spreadsheets.batchUpdate({
      spreadsheetId: SPREADSHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: DRAFTS_SHEET } } }] },
    });
  const current = exists ? await s.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${DRAFTS_SHEET}!A1:L1` }) : null;
  if (current && DRAFTS_HEADER.every((value, index) => current.data.values?.[0]?.[index] === value)) return;
  await s.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID, range: `${DRAFTS_SHEET}!A1`,
    valueInputOption: 'RAW', requestBody: { values: [DRAFTS_HEADER] },
  });
  console.log(`[Drafts] ${DRAFTS_SHEET} headers ready`);
}

async function queueDraft(lead, answer) {
  await ensureDraftsSheet();
  const before = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: `${DRAFTS_SHEET}!A:A`,
  });
  const beforeRows = (before.data.values || []).length;

  await sheets().spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID, range: `${DRAFTS_SHEET}!A:L`,
    valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [[
      new Date().toISOString(), lead.id, cleanCompanyName(lead.company) || lead.company || '',
      lead.email, answer.reason || '', String(answer.confidence ?? ''), answer.reason || '',
      answer.body || '', 'pending', answer.campaignProfile || '', answer.classification || '', answer.reasonCode || '',
    ]] },
  });

  // post-write verification — exactly one row added
  const after = await sheets().spreadsheets.values.get({
    spreadsheetId: SPREADSHEET_ID, range: `${DRAFTS_SHEET}!A:A`,
  });
  const added = (after.data.values || []).length - beforeRows;
  if (added !== 1) console.warn(`[Drafts] expected 1 new row, saw ${added}`);
  console.log(`  ✎ Draft queued for review — ${lead.email} (${answer.reason})`);
}

// The emailStatus a step-1 lead carries once its cold copy failed validation
// and a draft is waiting for a human. selectQueued() already refuses any
// non-empty emailStatus, so this one value is the whole mechanism: no new
// state machine, no new sheet, and the existing "clear emailStatus to
// re-queue" rule is how remediation puts the lead back.
const COLD_DRAFT_STATUS = 'draft';

/**
 * Take a validation-failed step-1 lead out of queued selection.
 *
 * NOT suppression and NOT a terminal state: the lead keeps its stage, its
 * address and its place in the CRM, and nothing here can ever cause a send.
 * It exists so one permanently invalid lead cannot re-consume an opener call,
 * a draft row and a scheduled window's attention twice an hour forever.
 */
async function markColdStepDrafted(lead, reason) {
  try {
    const rowNum = await resolveRow(lead.id);
    await applyLeadChange(lead.id, { emailStatus: COLD_DRAFT_STATUS },
      { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    // Same-cycle visibility: later selectors in THIS pass must not pick it up.
    lead.emailStatus = COLD_DRAFT_STATUS;
    console.log(`  ⏸️  Parked for review — ${lead.email} (emailStatus="${COLD_DRAFT_STATUS}"; clear it to re-queue)`);
  } catch (error) {
    // A failed park is not a reason to send anything. The draft row already
    // exists, so the worst case is the previous behaviour: it is reconsidered.
    console.warn(`[Drafts] could not park ${lead.email} after validation failure (${error.message}) — ${reason}`);
  }
}

// A genuine question. Answer it from the facts if we're confident; otherwise
// draft it for Deins. Either way the lead is tagged so the dashboard shows it.
async function handleQuestion(lead, message, replyText, todaySent, activities = [], outboundObservationOk = true, sender = senderForPersistedLead(lead), decision = null) {
  if (isStaffingCampaign(lead)) {
    const overlay = overlayStaffingReplyClassification({
      text: replyText, lead, classification: 'QUESTION',
      canonical: classifyReplyText(replyText, { subject: message.subject || '', currentEmail: lead.email }),
    });
    if (['SEND_INFO', 'INTERESTED', 'STAFFING_QUALIFICATION'].includes(overlay.classification)) {
      return handlePositiveAutomation(lead, message, overlay.classification, activities, overlay.canonical,
        { decision, overlay, outboundObservationOk });
    }
  }
  const rowNum = await resolveRow(lead.id);
  const answer = await answerQuestion(lead, replyText, {
    messageId: message.messageId || '',
    threadId: message.threadId || '',
  });
  // A question's policy is the answerer's verdict: a confident, grounded
  // answer is meant to auto-send; pricing without approved wording, objections,
  // model doubt and low confidence go to a human. The gates below may still
  // stop the send, which is recorded as execution, not as a different policy.
  const answerAction = answer.action || REPLY_RESPONSE_ACTION.AUTO_QUESTION_RESPONSE;
  recordReplyPolicy(decision, {
    action: answer.mode === 'auto' ? answerAction : REPLY_RESPONSE_ACTION.HUMAN_REVIEW,
    send: answer.mode === 'auto', reason: answer.reason, classification: 'QUESTION',
    source: REPLY_POLICY_SOURCE.QUESTION_ANSWERER,
    confidence: answer.confidence, confidenceSource: 'answer_model', floor: ANSWER_CONFIDENCE_FLOOR,
  });

  // ── gates that apply to auto-send only ──
  // A drafted reply is never sent by the agent, so it needs no send gate; a
  // human reviews and sends it, at which point these no longer apply.
  let mode = answer.mode;
  let gateReason = '';
  let gateCode = '';
  if (mode === 'auto' && isStaffingCampaign(lead)
    && process.env[AGENT_V2_EXECUTION_FLAG] === 'true') {
    mode = 'draft';
    gateCode = 'agent_v2_question_draft_only';
    gateReason = 'staffing questions require human review during the Agent v2 qualification rollout';
    answer.reason = `${answer.reason} — held: ${gateReason}`;
  }
  // Re-engagement Staffing Campaign: no automated reply is approved for its
  // copy (reengagement-staffing-replies.js). A confident answer is a draft for
  // a person, never a send; the final gate refuses the warm purpose too.
  // A lead that is suppressed in its own right (opt-out, bounce, hold,
  // Suppression list) stays blocked below, exactly as before the campaign.
  if (mode === 'auto' && isReengagementStaffingMarked(lead)
    && !sendSuppressionReason(lead, { suppressedEmails: SUPPRESSED_EMAILS })) {
    mode = 'draft';
    gateCode = 'reengagement_staffing_reply_by_person';
    gateReason = reengagementHumanReplyReason(lead);
    answer.reason = `${answer.reason} — held: ${gateReason}`;
  }
  if (mode === 'auto') {
    const humanTouchAt = latestHumanOutboundAt(activities);
    const suppressed = suppressionReason(lead);
    if (CHECK_ONLY) {
      mode = 'draft';
      gateCode = 'check_only';
      gateReason = 'CHECK_ONLY is observation-only and cannot send';
      answer.reason = `${answer.reason} — held: ${gateReason}`;
    } else if (!outboundObservationOk) {
      mode = 'draft';
      gateCode = 'outbound_observation_failed';
      gateReason = 'manual outbound observation failed, so mailbox state may be stale';
      answer.reason = `${answer.reason} — held: ${gateReason}`;
    } else if (humanTouchAt) {
      mode = 'draft';
      gateCode = 'human_response_observed';
      gateReason = `a human response was already observed at ${humanTouchAt}`;
      answer.reason = `${answer.reason} — held: ${gateReason}`;
    } else if (suppressed) {
      mode = 'blocked';
      gateCode = 'suppressed';
      gateReason = `suppressed (${suppressed})`;
    } else if (todaySent >= DAILY_SEND_LIMIT) {
      // Touch cap: an auto-answer is a real send and counts against the same
      // daily ceiling as outreach, so a busy day can't over-mail.
      mode = 'draft';
      gateCode = 'daily_send_cap';
      gateReason = `daily send cap reached (${todaySent}/${DAILY_SEND_LIMIT})`;
      answer.reason = `${answer.reason} — held: ${gateReason}`;
    }
  }

  if (mode === 'blocked') {
    console.warn(`  🚫 [SUPPRESSED] not answering ${lead.email} — ${gateReason}`);
    if (rowNum) {
      await applyLeadChange(lead.id, {
        stage: 'Replied', emailStatus: 'replied',
        notes: prependNote(lead.notes, `[REPLY: Question — not answered, ${gateReason}]`),
      }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    }
    recordReplyExecution(decision, {
      executedAction: null, status: REPLY_EXECUTION_STATUS.BLOCKED, code: gateCode, reason: gateReason,
    });
    return;
  }

  if (mode === 'draft') {
    await queueDraft(lead, answer);
    if (rowNum) {
      await applyLeadChange(lead.id, {
        stage: 'Review', emailStatus: 'replied',
        notes: prependNote(lead.notes, '[REPLY: Question — draft awaiting review]'),
      }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    }
    recordReplyExecution(decision, gateCode
      ? { executedAction: null, status: REPLY_EXECUTION_STATUS.BLOCKED, code: gateCode, reason: gateReason,
        fallbackAction: REPLY_RESPONSE_ACTION.HUMAN_REVIEW, effects: [REPLY_EFFECT.DRAFT_QUEUED] }
      : { executedAction: REPLY_RESPONSE_ACTION.HUMAN_REVIEW, status: REPLY_EXECUTION_STATUS.ROUTED_TO_HUMAN,
        effects: [REPLY_EFFECT.DRAFT_QUEUED] });
    return;
  }

  // ── auto-send ──
  const scoped = factsForLead(lead);
  const company = cleanCompanyName(lead.company) || scoped.companyFallback || 'your business';
  const subject = /^re:/i.test(message.subject || '') ? message.subject : `Re: ${message.subject || 'your reply'}`;
  const casl = `---\n${MAILING_ADDRESS}\nReply "unsubscribe" and I'll remove you immediately.`;
  const body = `Hi ${salutationName(lead)},\n\n${answer.body}\n\n${EMAIL_SIGNATURE}\n\n${casl}`;

  if (!SENDING_ENABLED) {
    console.log(`⛔ [kill-switch] would auto-answer → ${lead.email}`);
    await queueDraft(lead, { ...answer, reason: `${answer.reason} — sending disabled; urgent human reply required` });
    await handleNeedsHuman(lead, message.fromAddr);
    recordReplyExecution(decision, {
      executedAction: null, status: REPLY_EXECUTION_STATUS.BLOCKED, code: 'sending_disabled',
      fallbackAction: REPLY_RESPONSE_ACTION.HUMAN_REVIEW, effects: [REPLY_EFFECT.DRAFT_QUEUED],
    });
    return;
  }
  const attribution = stageSequenceAttribution({
    acquisition: latestSendAttribution(activities), sequenceId: 'question_auto_answer_v1', step: 1,
  });
  const delivered = await deliverHardenedWarmReply({ lead, message,
    action: answerAction, body, subject,
    activities, classification: 'QUESTION', replyDecisionId: decision?.decisionId || '' });
  recordReplyExecution(decision, executionForDelivery(answerAction, delivered));
  if (!delivered.delivered) {
    await queueDraft(lead, { ...answer, reason: `${answer.reason} — hardened delivery blocked: ${delivered.code}` });
    addReplyEffect(decision, REPLY_EFFECT.DRAFT_QUEUED);
    await handleNeedsHuman(lead, message.fromAddr);
    return;
  }
  const sentAt = new Date().toISOString();
  console.log(`  ✅ Auto-answered ${lead.email} (confidence ${answer.confidence})`);

  if (rowNum) {
    await applyLeadChange(lead.id, {
      stage: 'Replied', emailStatus: 'replied', lastEmailedAt: new Date().toISOString(),
      notes: prependNote(lead.notes, `[REPLY: Question — auto-answered, booking link sent]`),
    }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
  }
}

// Reply from an archived lead. Idempotent: a replayed opt-out writes nothing
// twice, and the observation event has a stable id per message.
async function handleArchivedLeadReply(lead, message, replyText, activities = [], { historical = false } = {}) {
  const verdict = classifyReplyText(replyText, {
    subject: message.subject || '', currentEmail: lead.email, now: message.occurredAt || null,
  });
  const optOut = verdict.reason === 'unsubscribe_request';
  const rejection = verdict.reason === 'explicit_rejection';
  if (optOut || rejection) {
    const tag = optOut ? '[REPLY: Unsubscribed]' : '[REPLY: Not Interested]';
    const notes = String(lead.notes || '');
    if (!notes.includes(tag)) {
      const rowNum = await resolveRow(lead.id);
      if (rowNum) {
        // Notes only: the stage stays Archived and nothing re-enters a sequence.
        await applyLeadChange(lead.id, { notes: prependNote(notes, tag) },
          { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
        lead.notes = prependNote(notes, tag);
      }
    }
    await addSuppression(lead.email, optOut ? 'unsubscribe' : 'not_interested', lead.company, 'archived-reply');
  }
  // A replayed, already-recorded reply (historical / terminal replay) is not
  // news: only a message observed fresh gets the after-archive event.
  const eventId = `archived-reply:${message.messageId || message.rfcMessageId || ''}`;
  if (!historical && (message.messageId || message.rfcMessageId) && !activities.some(row => row.eventId === eventId)) {
    const event = {
      eventId, leadId: `CE-${lead.id}`, sourceLeadId: lead.id, email: lead.email, company: lead.company || '',
      eventType: ARCHIVED_REPLY_EVENT_TYPE, occurredAt: message.occurredAt || new Date().toISOString(),
      subject: 'Reply received after archive — no automation', content: '',
      metadata: JSON.stringify({
        gmailMessageId: message.messageId || '', gmailThreadId: message.threadId || '',
        senderInboxId: message.senderInboxId || '', classification: verdict.reason || '',
        archiveReason: archiveReasonFromNotes(lead.notes) || '', optOutApplied: optOut || rejection,
      }),
    };
    await recordColdCallActivityStrict(event);
    activities.push(event);
  }
  console.log(`  ↩ archived lead ${lead.email} replied (${verdict.reason || 'unclassified'}) — recorded; no automation`);
}

async function handleNeedsHuman(lead, fromAddr) {
  const rowNum = await resolveRow(lead.id);
  if (!rowNum) {
    console.warn(`[handleNeedsHuman] lead ${lead.id} (${lead.email}) no longer in sheet — skipping write.`);
    return { skipped: 'lead_row_missing' };
  }
  const emailedAddr = (lead.email || '').trim().toLowerCase();
  const from        = (fromAddr || '').trim().toLowerCase();
  const differs     = from && from !== emailedAddr;
  const note        = differs ? `[REPLY: Needs human] (replied from ${from})` : '[REPLY: Needs human]';
  const priority = '[REPLY PRIORITY: HIGH]';
  if (String(lead.notes || '').includes(note) && String(lead.notes || '').includes(priority)
    && String(lead.stage) === 'Review') {
    console.log(`  ⚑ ${lead.company} — already queued for human review`);
    return;
  }
  await applyLeadChange(lead.id, {
    stage: 'Review', emailStatus: 'replied', notes: prependNote(prependNote(lead.notes, note), priority),
  }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
  console.log(`  ⚑ ${lead.company} — needs human review${differs ? ` (replied from ${from})` : ''}`);
}

// ── REPLY-CHECK PASS ─────────────────────────────────────────────────────────
// Runs unconditionally on every agent invocation — independent of whether there
// are queued sends or follow-ups due. Fetches each emailed lead's reply body,
// classifies it with Haiku, and routes to the appropriate handler. Mutates
// lead.emailStatus in-place so selectFollowUps() excludes replied leads.
async function runReplyCheckPass(leads, todaySentOverride = null, outboundObservationOk = true,
  activitiesForCycle = null, senderIds = null, { advanceCheckpoint = true, inboundOnly = false } = {}) {
  const candidates = leads.filter(l => isValidEmail(l.email) && (l.lastEmailedAt || Number(l.emailStep) > 0));
  const candidatesById = new Map(candidates.map(item => [item.id, item]));
  activitiesForCycle = activitiesForCycle || await withAuth(() => readColdCallActivities());
  // inboundOnly is the reply lane (integrations/reply-lane.js): it routes
  // ScaleLab replies like a regular pass but never moves the cursor.
  const scaleLab = !DRY_RUN && (advanceCheckpoint || inboundOnly) ? routingConfig() : null;
  const ownsScaleLab = (lead, senderInboxId, activities = activitiesForCycle) => {
    if (!scaleLabOwner(lead)) return false;
    const owner = resolveReplyClientContext({ senderInboxId, lead, senders: GMAIL_SENDERS, activities });
    return owner.ok && owner.clientId === 'scalelab';
  };
  console.log(`[ReplyCheck] Checking ${candidates.length} emailed lead${candidates.length === 1 ? '' : 's'} for replies...`);

  let found = 0;
  const classCounts = {};
  // Auto-answers are real sends and share the daily ceiling with outreach, so
  // the pass starts from today's actual count rather than assuming zero.
  let replyPassTodaySent = todaySentOverride ?? countTodaySends(leads);
  let attributionActivities = null;
  const failedSenderIds = new Set();
  const repliesByLead = new Map();
  const staffingShadowProduction = new Map();
  // Genuine-human staffing replies decided in THIS pass, for the Agent v2
  // shadow. Collected only after the authoritative decision is persisted.
  const agentV2ShadowCandidates = [];
  const scaleLabDrafts = [];
  const pendingHistory = new Map();
  const observedStateBySender = new Map();

  // One incremental mailbox observation per inbox. Gmail query volume now
  // grows with new mailbox messages, not with the number of CRM leads.
  for (const sender of observableSenders(GMAIL_SENDERS).filter(item =>
    !senderIds || senderIds.has(item.id))) {
    // Include every CRM identity: an already-replied lead can write again, and
    // an unknown legacy sender is evidence to observe, never a default inbox.
    // A transferred mailbox observes only conversations with confirmed physical
    // mailbox history. Each conversation keeps its original client ownership.
    const senderLeads = mailboxLeadScope(candidates, sender, activitiesForCycle || []);
    const log = (state, details) => console.log(`[GmailObserver:${sender.id}] ${state} ${JSON.stringify(details)}`);
    const backoff = getMailboxBackoff(sender.id);
    if (backoff) {
      failedSenderIds.add(sender.id);
      observerAutomationReadyBySender.set(sender.id, false);
      log('mailbox_backoff_skip', { until: backoff.until, reason: backoff.reason });
      recordGmailRequest({
        mailbox: sender.id, method: 'mailbox.optional_skip', feature: 'gmail_history_observer',
        status: 'skipped', skippedDueToBackoff: true, at: new Date().toISOString(),
      });
      continue;
    }
    // The lane reads only from a settled cursor. A mailbox with no cursor yet
    // or a recovery in flight is left to the regular check.
    if (inboundOnly && (!gmailObservationHistoryBySender.get(sender.id)
      || (gmailObservationDetailsBySender.get(sender.id) || {}).recovery)) {
      log('reply_lane_skip', { reason: 'cursor_not_settled' });
      continue;
    }
    try {
      const observed = await withAuth(() => runWithGmailFeature('gmail_history_observer', () => gmailMailboxObserver.observeMailbox({
        gmail: gmailForSender(sender, { instrument: false }), leads: senderLeads,
        activities: activitiesForCycle || [], senderInboxId: sender.id,
        senderEmail: sender.email, historyId: gmailObservationHistoryBySender.get(sender.id) || null,
        ...gmailObservationDetailsBySender.get(sender.id), log,
        recovery: (gmailObservationDetailsBySender.get(sender.id) || {}).recovery || null,
        knownMessageIds: persistedGmailMessageIds(activitiesForCycle || []),
      })));
      if (inboundOnly && !replyLaneMayPlan(observed)) {
        log('reply_lane_skip', { reason: 'observation_not_incremental', mode: observed.mode || null,
          trustworthy: observed.trustworthy !== false });
        continue;
      }
      // The lane plans from incoming mail only: sent mail and delivery notices
      // wait for the regular check, after the send run has recorded its sends.
      const plan = await planMailboxEvents({ observation: inboundOnly ? replyLaneObservation(observed) : observed,
        gmail: gmailForSender(sender, { instrument: false }),
        leads: senderLeads, activities: activitiesForCycle, senderInboxId: sender.id, senderEmail: sender.email,
        scaleLab: scaleLab ? { ...scaleLab, owns: lead => ownsScaleLab(lead, sender.id) } : null });
      if (!DRY_RUN) {
        await commitObservation({ observation: observed, plan, activities: activitiesForCycle,
          appendEvents: events => withAuth(() => recordMailboxActivities(events)),
          suppress: item => withAuth(() => routeObserverSuppression(item, senderLeads)),
          checkpoint: state => advanceCheckpoint
            ? withAuth(() => persistGmailObservationState(
              sender.id,
              // A recovery still in flight, or an incremental history read cut
              // short by quota, keeps the OLD cursor. Advancing it now would
              // jump the mailbox past mail that has not been classified.
              (state.recovery && !state.recovery.complete) || state.historyIncomplete || state.trustworthy === false
                ? (gmailObservationHistoryBySender.get(sender.id) || '')
                : state.nextHistoryId,
              { mode: state.historyIncomplete ? 'history_incomplete'
                : (state.recovery && !state.recovery.complete ? 'recovering' : 'history'),
                messagesObserved: state.messagesInspected, recovery: state.recovery,
                error: state.historyIncomplete
                  ? JSON.stringify({
                    message: 'incomplete Gmail history read; quota exhausted; cursor not advanced',
                    rateLimited: true, observerHealth: state.observerHealth || 'unhealthy_quota',
                  })
                  : undefined }))
            : Promise.resolve(),
        });
        const incomplete = (observed.recovery && !observed.recovery.complete)
          || observed.historyIncomplete
          || observed.trustworthy === false;
        if (advanceCheckpoint && !incomplete) {
          gmailObservationHistoryBySender.set(sender.id, observed.nextHistoryId);
          if (observed.recovery) log('mailbox_recovery_caught_up',
            { processed: observed.recovery.processed, nextHistoryId: observed.nextHistoryId });
        } else if (advanceCheckpoint && observed.recovery && !observed.recovery.complete) {
          log('mailbox_recovery_progress_saved', { processedThroughId: observed.recovery.processedThroughId,
            processed: observed.recovery.processed, remaining: observed.recovery.remaining });
        } else if (advanceCheckpoint && incomplete) {
          log('mailbox_history_incomplete', {
            historyIncomplete: Boolean(observed.historyIncomplete),
            observerHealth: observed.observerHealth || 'unhealthy_incomplete',
            cursorKept: gmailObservationHistoryBySender.get(sender.id) || '',
          });
        } else {
          log('candidate_observation_no_cursor_advance', {
            candidates: senderLeads.length, messages: observed.messagesInspected,
          });
        }
      }
      // Classification always runs, including CHECK_ONLY and recovery. Send
      // handlers stay gated separately so a recovered opt-out still suppresses.
      for (const item of plan.replies) {
        const next = {
          ...item.message, observedSenderId: sender.id,
          historical: Boolean(item.historical), canonical: item.canonical,
        };
        // Inboxes are read in turn; a message from an inbox that may not route
        // this lead never displaces one that may (reply-candidate-selection.js).
        if (preferNextReply(repliesByLead.get(item.leadId), next, candidatesById.get(item.leadId))) {
          repliesByLead.set(item.leadId, next);
        }
      }
      // A mailbox mid-recovery has NOT proven that no newer prospect or manual
      // activity exists, so it stays observation-unavailable for every send
      // gate: no cold follow-up, no stage-sequence send, no autoresponse.
      // `trustworthy` is false for the whole of a bounded catch-up, including a
      // slice that succeeded, and including a quota backoff.
      observerAutomationReadyBySender.set(sender.id,
        !DRY_RUN && observed.mode !== 'bootstrap' && observed.trustworthy !== false);
      if (observerAutomationReadyBySender.get(sender.id)) clearMailboxBackoff(sender.id);
      observedStateBySender.set(sender.id, observed);
      recordGmailRequest({
        mailbox: sender.id, method: 'mailbox.observe', feature: 'gmail_history_observer',
        status: 200, messagesDiscovered: observed.discoveredCount,
        messagesFetched: observed.messagesFetched || 0,
        messagesDeduplicated: observed.messagesDeduplicated || 0,
      });
      const observationIncomplete = (observed.recovery && !observed.recovery.complete)
        || observed.historyIncomplete
        || observed.trustworthy === false;
      log(observed.recovered ? 'mailbox_catchup_completed'
        : (observationIncomplete ? 'history_incomplete' : 'history_incremental_ok'), {
        historyId: observed.nextHistoryId, from: observed.from || null, messages: observed.messagesInspected,
        fetched: observed.messagesFetched || 0, deduplicated: observed.messagesDeduplicated || 0,
        unavailable: observed.unavailable.length, eventsPersisted: plan.events.length, ignored: plan.ignored.length,
        replies: plan.replies.length, historicalReview: plan.replies.filter(item => item.historical).length,
        trustworthy: observed.trustworthy !== false, observerHealth: observed.observerHealth || null,
      });
      console.log(`[ReplyCheck:${sender.id}] ${observed.mode} observation inspected ${observed.messagesInspected} new/recent message(s) in ${observed.pages} page(s)`);
    } catch (error) {
      failedSenderIds.add(sender.id);
      observerAutomationReadyBySender.set(sender.id, false);
      // The lane never writes observer state; the regular check records health.
      if (advanceCheckpoint) try { await withAuth(() => persistGmailObservationState(sender.id,
        gmailObservationHistoryBySender.get(sender.id) || '',
        { error: JSON.stringify({ message: error.message, ...error.observerDetails }),
          backoffUntil: getMailboxBackoff(sender.id)?.until || '' })); } catch (_) { /* already unavailable */ }
      log('observer_unhealthy', { message: error.message, ...error.observerDetails });
    }
  }

  // The lane routes only conversations in mailboxes it has just read.
  if (inboundOnly) {
    for (const sender of GMAIL_SENDERS) if (!observedStateBySender.has(sender.id)) failedSenderIds.add(sender.id);
  }

  // Fresh pending replies still retry send-capable handlers. Terminal
  // unsubscribe/negative evidence also retries CRM mutation even in CHECK_ONLY
  // and even after the Gmail cursor has moved past the message.
  for (const row of activitiesForCycle) {
    let metadata; try { metadata = JSON.parse(row.metadata || '{}'); } catch (_) { continue; }
    if (failedSenderIds.has(metadata.senderInboxId)) continue;
    const pendingFresh = Boolean(metadata.responsePending) && !metadata.recoveredDuringOutage
      && Date.now() - Date.parse(row.occurredAt) <= 90 * 60000;
    const inbound = /reply|meeting_requested/.test(String(row.eventType || ''));
    if (!pendingFresh && !inbound) continue;
    const mine = activitiesForCycle.filter(item => item.sourceLeadId === row.sourceLeadId);
    if (pendingFresh && !CHECK_ONLY) {
      if (mine.some(item => item.eventType === 'gmail_reply_evaluated' && JSON.parse(item.metadata || '{}').sourceEventId === row.eventId)) continue;
      if (mine.some(item => ['human_response_sent','booking_link_sent'].includes(item.eventType) && item.occurredAt >= row.occurredAt)) continue;
      const old = repliesByLead.get(row.sourceLeadId);
      if (old && Number(old.internalDate) >= Date.parse(row.occurredAt)) continue;
      repliesByLead.set(row.sourceLeadId, { id: metadata.gmailMessageId, threadId: metadata.gmailThreadId,
        internalDate: String(Date.parse(row.occurredAt)), snippet: row.content,
        observedSenderId: metadata.senderInboxId, payload: { mimeType: 'text/plain', body: { data: Buffer.from(row.content || '').toString('base64url') },
          headers: [{ name:'From',value:metadata.from }, { name:'Subject',value:row.subject }, { name:'Message-ID',value:metadata.rfcMessageId }] } });
      continue;
    }
    if (!inbound) continue;
    const lead = candidates.find(item => item.id === row.sourceLeadId);
    if (!lead || repliesByLead.has(lead.id)) continue;
    // Re-read from the prospect's own words, not from a type our quoted
    // footer may have produced; see recordedTerminalReply.
    const recorded = recordedTerminalReply(row, { currentEmail: lead.email });
    const unsub = recorded.unsubscribe;
    const neg = recorded.rejection;
    if (!unsub && !neg) {
      // Managed clients have no gmail_reply_evaluated / 90-minute send retry.
      // A persisted gmail-reply that never reached handleManagedClientReply
      // must replay here — including CHECK_ONLY and after a long outage.
      const inboundId = metadata.gmailMessageId || inboundMessageIdOf(row);
      const managedContext = resolveReplyClientContext({
        senderInboxId: metadata.senderInboxId || lead.senderInboxId, lead, senders: GMAIL_SENDERS, activities: activitiesForCycle,
      });
      if (!(managedContext.ok && managedContext.policyMode === 'managed'
        && managedReplyNeedsHandler(activitiesForCycle, inboundId, managedContext.clientId))) continue;
    }
    const notes = String(lead.notes || '');
    const optOutApplied = /\[REPLY:\s*Unsubscribed\]/i.test(notes) && String(lead.stage) === 'Unsub'
      && SUPPRESSED_EMAILS.has(normEmail(lead.email));
    if (unsub && optOutApplied) continue;
    // An applied opt-out already outranks a rejection. Without this, re-reading
    // an old footer-contaminated opt-out as "not interested" would move a lead
    // that is correctly Unsub back to Done.
    if (neg && !unsub && (optOutApplied || (/\[REPLY:\s*Not Interested\]/i.test(notes) && String(lead.emailStatus) === 'done'
      && SUPPRESSED_EMAILS.has(normEmail(lead.email))))) continue;
    repliesByLead.set(lead.id, {
      id: metadata.gmailMessageId, threadId: metadata.gmailThreadId,
      internalDate: String(Date.parse(row.occurredAt) || Date.now()), snippet: row.content,
      observedSenderId: metadata.senderInboxId || lead.senderInboxId || 'primary',
      historical: true, terminalReplay: true,
      payload: { mimeType: 'text/plain', body: { data: Buffer.from(row.content || '').toString('base64url') },
        headers: [{ name:'From',value:metadata.from || lead.email }, { name:'Subject',value:row.subject },
          { name:'Message-ID',value:metadata.rfcMessageId }] },
    });
  }

  for (const lead of candidates) {
    const rawMessage = repliesByLead.get(lead.id) || null;
    if (!rawMessage) continue;

    const sender = GMAIL_SENDERS.find(item => item.id === (rawMessage.observedSenderId || lead.senderInboxId || 'primary'))
      || GMAIL_SENDERS[0];
    if (!sender) continue;
    if (!inboxMayRoute(lead, sender.id, rawMessage)) continue;
    const message = {
      messageId: rawMessage.id, rfcMessageId: gmailMailboxObserver.headerValue(rawMessage.payload, 'Message-ID'),
      threadId: rawMessage.threadId || '', snippet: rawMessage.snippet || '',
      // The prospect's own words only; quote-stripped before the length cap,
      // because an HTML head alone can exceed it.
      body: ownReplyText(rawMessage.payload, rawMessage.snippet).slice(0, 1500),
      subject: gmailMailboxObserver.headerValue(rawMessage.payload, 'Subject'),
      fromAddr: gmailMailboxObserver.parseAddr(gmailMailboxObserver.headerValue(rawMessage.payload, 'From')),
      occurredAt: new Date(Number(rawMessage.internalDate) || Date.now()).toISOString(), senderInboxId: sender.id,
    };

    found++;
    const company        = cleanCompanyName(lead.company) || lead.email;
    const replyText      = stripQuotedReply(message.body || message.snippet || '');
    const historical     = Boolean(rawMessage.historical || rawMessage.terminalReplay);
    const maySend        = !CHECK_ONLY && !historical;
    // Resolve the original conversation owner before applying a reply. An
    // explicit opt-out is still honoured — refusing to protect is never safe.
    const replyContext = resolveReplyClientContext({ senderInboxId: sender.id, lead, senders: GMAIL_SENDERS, activities: activitiesForCycle });
    if (!replyContext.ok) {
      console.error(JSON.stringify({
        event: 'client_reply_isolation_blocked', lead_id: lead.id, sender_inbox_id: sender.id,
        message_id: message.messageId || '', code: replyContext.code, reason: replyContext.reason,
      }));
      const isolatedVerdict = classifyReplyText(replyText, { subject: message.subject || '', currentEmail: lead.email });
      if (isolatedVerdict.reason === 'unsubscribe_request' && !DRY_RUN) await withAuth(() => handleUnsubscribe(lead));
      continue;
    }
    // An ARCHIVED lead's reply is evidence, never a trigger. The observer has
    // already persisted the inbound message; nothing here may promote, answer,
    // draft, requeue or move the lead. An explicit opt-out or rejection is still
    // applied to the notes and the Suppression list — protecting never pauses.
    if (isArchivedLead(lead)) {
      if (DRY_RUN) { console.log(`  ↩ archived lead ${lead.email} replied — no writes in dry run`); continue; }
      try {
        await withAuth(() => handleArchivedLeadReply(lead, message, replyText, activitiesForCycle || [], { historical }));
      } catch (error) {
        console.error(`[archive] reply for archived lead ${lead.id} was not fully recorded: ${error.message}`);
      }
      continue;
    }
    // A managed client's reply never reaches ScaleLab's answer / promote /
    // book handlers. It is classified under the client's policy and recorded;
    // ScaleLab continues the conversation by hand. Nothing here sends.
    if (replyContext.policyMode === 'managed') {
      if (DRY_RUN) {
        console.log(`  ↩ [${replyContext.clientId}] reply from ${lead.email} (${company}) — managed client, no writes in dry run`);
        continue;
      }
      try {
        await withAuth(() => handleManagedClientReply({ lead, message, replyText, context: replyContext }, {
          recordActivity: async row => { await recordColdCallActivityStrict(row); activitiesForCycle?.push(row); },
          applyLeadChange: async (target, patch) => {
            const rowNum = await resolveRow(target.id);
            if (!rowNum) throw new Error(`lead ${target.id} row is missing`);
            await applyLeadChange(target.id, patch, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
          },
          applyGlobalUnsubscribe: target => handleUnsubscribe(target),
          addGlobalSuppression: (target, reason) => addSuppression(target.email, reason, target.company, 'client-reply-auto'),
          store: getLedgerStore(),
          activities: activitiesForCycle || [],
        }));
      } catch (error) {
        console.error(JSON.stringify({
          event: 'client_reply_failed', client_id: replyContext.clientId, lead_id: lead.id,
          message_id: message.messageId || '', error: error.message,
        }));
      }
      continue;
    }
    // A lead on the retired roofing survey that is somehow not archived goes to
    // a person, exactly as it did while the roofing reply flow was switched off.
    if (lead.emailTemplateId === RETIRED_ROOFING_TEMPLATE_ID) {
      lead.emailStatus = 'replied';
      if (!DRY_RUN) await withAuth(() => handleNeedsHuman(lead, message.fromAddr));
      else console.log(`  ↩ retired-offer reply from ${lead.email} (${company}) — no writes in dry run`);
      continue;
    }
    const alreadyEvaluated = inboundAlreadyEvaluated(activitiesForCycle, message.messageId);
    const priorClassification = committedInboundClassification(activitiesForCycle, message.messageId);
    const canonicalReply = classifyReplyText(replyText, {
      subject: message.subject || '', currentEmail: lead.email, now: message.occurredAt || null,
    });
    const scaleLabAction = ownsActionMessage(activitiesForCycle, lead, message.messageId, scaleLab);
    const terminalScaleLab = scaleLabAction && !scaleLabAction.verdict.requiresModel
      && ['opt_out', 'explicit_rejection'].includes(scaleLabAction.verdict.intent);
    // Apply-mode evidence belongs to the new route. It must not also promote
    // to legacy Hot or enter an automated response handler.
    if (scaleLabAction && !terminalScaleLab && scaleLabAction.verdict.intent !== 'out_of_office') {
      if (scaleLab.draftsEnabled && !scaleLabAction.historical
          && ['interest', 'information_request', 'pricing_request', 'meeting_request'].includes(scaleLabAction.verdict.intent)) {
        const draft = shadowCandidate({ lead, message, decision: { route: 'scalelab_human_review' },
          internalDomains: GMAIL_SENDERS.map(item => String(item.email || '').split('@')[1]).filter(Boolean) });
        if (draft.eligible) scaleLabDrafts.push({ id: scaleLabAction.id, item: draft.item });
      }
      continue;
    }
    if (scaleLabAction) Object.assign(canonicalReply, observationForIntent(scaleLabAction.verdict, canonicalReply));
    if (alreadyEvaluated && skipHandlerForEvaluatedMessage({
      alreadyEvaluated, classification: priorClassification, lead, suppressedEmails: SUPPRESSED_EMAILS,
    }) && canonicalReply.reason !== 'unsubscribe_request' && canonicalReply.reason !== 'explicit_rejection') {
      if (message.messageId) {
        // Production decided this message on an earlier pass. The shadow is
        // compared with that recorded decision, never a recomputation of it.
        const prior = replyDecisionFor(activitiesForCycle, message.messageId, lead.id);
        staffingShadowProduction.set(message.messageId, {
          classification: prior?.finalClassification || priorClassification, lead, message, replyText,
          decision: productionFactsFromDecision(prior),
        });
      }
      console.log(`  ↩ ${lead.email} (${company}) — inbound ${message.messageId} already evaluated, skipping model`);
      continue;
    }
    // ONE decision for this inbound message. It names every component
    // classification, the final one production acts on, the policy action and,
    // once the handlers below have run, what was actually executed. Routing,
    // the persisted record, analytics and the shadow comparison all read it.
    // Explicit opt-out and rejection are decided before any classifier call.
    const { decision: replyDecision, overlay: staffingOverlay } = await interpretInboundReply({
      lead, message, replyText, ruleCanonical: canonicalReply, maySend,
      reviewIfNoSend: CHECK_ONLY && !historical,
      ruleCategory: deterministicReplyCategory,
      classify: () => scaleLabAction?.verdict.intent === 'out_of_office'
        ? Promise.resolve({ classification: 'OUT_OF_OFFICE', source: 'rule', ruleClassification: 'OUT_OF_OFFICE' })
        : classifyReplyWithProvenance(lead.company, replyText, {
        subject: message.subject, email: lead.email, leadId: lead.id,
        campaign: { id: lead.campaign || lead.intendedCampaignVersion || '', name: lead.campaign || '' },
        messageId: message.messageId, threadId: message.threadId,
        alreadyEvaluated, priorClassification,
      }),
    });
    const classification = replyDecision.finalClassification;
    classCounts[classification] = (classCounts[classification] || 0) + 1;

    const fromNote = (message.fromAddr && message.fromAddr !== lead.email.trim().toLowerCase())
      ? ` (from ${message.fromAddr})` : '';
    console.log(`  ↩ Reply from ${lead.email}${fromNote} (${company}) — ${classification}`
      + ` [${replyDecision.finalClassificationSource}; route ${replyDecision.route}]`);
    lead.emailStatus = 'replied'; // exclude from follow-ups this run regardless of classification

    if (!DRY_RUN) {
      await withAuth(async () => {
        if (!attributionActivities) attributionActivities = activitiesForCycle || await readColdCallActivities();
        await recordActiveReplyActivity(lead, message, replyText, classification, attributionActivities);
        const decisionOptions = { decision: replyDecision, overlay: staffingOverlay, outboundObservationOk };
        // If delivery was recorded but the final reply-decision append failed,
        // finish that same inbound lifecycle without rerunning a handler or a
        // model. The delivered event must carry the exact response identity.
        const pending = process.env[AGENT_V2_EXECUTION_FLAG] === 'true'
          ? pendingDecisionFor(attributionActivities, message.messageId, lead.id) : null;
        if (pending && confirmedQualificationActivity(attributionActivities,
          lead.id, message.messageId, message.senderInboxId)) {
          return handlePositiveAutomation(lead, message, pending.finalClassification,
            attributionActivities, staffingOverlay?.canonical || canonicalReply, decisionOptions);
        }
        const route = replyDecision.route;
        let result;
        switch (route) {
          case REPLY_ROUTE.UNSUBSCRIBE: result = await handleUnsubscribe(lead); break;
          case REPLY_ROUTE.NOT_INTERESTED: result = await handleNotInterested(lead); break;
          case REPLY_ROUTE.TIMING:
            result = await handleTimingReply(lead, message, replyText, canonicalReply.revisitDate || '', leads, attributionActivities);
            break;
          case REPLY_ROUTE.ALREADY_HANDLED: result = await handleAlreadyHandled(lead, { replyText }); break;
          case REPLY_ROUTE.WRONG_PERSON:
            result = await handleWrongPerson(lead, {
              replyText, suppliedContact: canonicalReply.suppliedContact || '',
              proposedEmail: canonicalReply.proposedEmail || '',
            });
            break;
          case REPLY_ROUTE.OUT_OF_OFFICE:
            result = await handleOutOfOffice(lead, {
              returnDate: canonicalReply.returnDate || '', occurredAt: message.occurredAt,
              messageId: message.messageId || '', activities: attributionActivities,
              // Only the rule reading names the subtype; a model-decided OOO
              // is treated as an absence (reviewed), never a generic retry.
              subtype: canonicalReply.state === 'automated_reply' ? canonicalReply.subtype || null : null,
            });
            break;
          // Historical or CHECK_ONLY: no send-capable handler may run.
          case REPLY_ROUTE.HISTORICAL_REVIEW: result = await handleNeedsHuman(lead, message.fromAddr); break;
          case REPLY_ROUTE.HISTORICAL_NO_ACTION: result = undefined; break;
          // A genuine question is answered from product-facts.js when we're
          // confident, otherwise drafted for review. Both paths append the
          // warm booking snippet. todaySent enforces the touch cap.
          case REPLY_ROUTE.QUESTION:
            return handleQuestion(lead, message, replyText, replyPassTodaySent, attributionActivities, outboundObservationOk, senderForPersistedLead(lead), replyDecision);
          case REPLY_ROUTE.SEND_INFO:
            return handlePositiveAutomation(lead, message, 'SEND_INFO', attributionActivities, staffingOverlay?.canonical || canonicalReply, decisionOptions);
          case REPLY_ROUTE.STAFFING_QUALIFICATION: {
            if (staffingOverlay?.fit === 'clear') {
              const promoted = await handleInterested(lead, message, replyText, 'positive_reply', leads, attributionActivities);
              if (promoted) addReplyEffect(replyDecision, REPLY_EFFECT.PROMOTED_HOT);
            }
            return handlePositiveAutomation(lead, message, 'STAFFING_QUALIFICATION', attributionActivities, staffingOverlay?.canonical || canonicalReply, decisionOptions);
          }
          case REPLY_ROUTE.INTERESTED:
          case REPLY_ROUTE.MEETING_REQUEST: {
            const meeting = route === REPLY_ROUTE.MEETING_REQUEST;
            const blocked = unroutedReplyDecision(lead) || (classifyStaffingReply(replyText, lead).promote === false
              ? classifyStaffingReply(replyText, lead) : null);
            if (blocked && blocked.promote === false) {
              await queueDraft(lead, {
                mode: 'draft', body: blocked.clarification || '', reason: blocked.reason, confidence: 0,
              });
              recordReplyPolicy(replyDecision, {
                action: REPLY_RESPONSE_ACTION.HUMAN_REVIEW, reason: blocked.reason,
                source: REPLY_POLICY_SOURCE.STAFFING_GUARD, classification,
              });
              const routed = await handleNeedsHuman(lead, message.fromAddr);
              recordReplyExecution(replyDecision, {
                ...executionForRoute(REPLY_ROUTE.NEEDS_HUMAN, routed), effects: [REPLY_EFFECT.DRAFT_QUEUED],
              });
              return routed;
            }
            const promoted = await handleInterested(lead, message, replyText, meeting ? 'meeting_requested' : 'positive_reply', leads, attributionActivities);
            if (promoted) addReplyEffect(replyDecision, REPLY_EFFECT.PROMOTED_HOT);
            return handlePositiveAutomation(lead, message, classification, attributionActivities,
              meeting ? canonicalReply : (staffingOverlay?.canonical || canonicalReply), decisionOptions);
          }
          // NEEDS_HUMAN and anything unforeseen surface for review rather than
          // silently delaying — never promote or close on an ambiguous reply.
          case REPLY_ROUTE.NEEDS_HUMAN:
          default: result = await handleNeedsHuman(lead, message.fromAddr);
        }
        recordReplyExecution(replyDecision, executionForRoute(route, result));
        return result;
      });
      finalizeReplyDecision(replyDecision);
      // A Phase 6 pending record must get a durable final outcome. A failed
      // append leaves the inbound unevaluated so its deterministic IDs can be
      // reconciled on the next pass; legacy best-effort behavior stays intact.
      await persistReplyDecision(lead, replyDecision, activitiesForCycle, {
        strict: process.env[AGENT_V2_EXECUTION_FLAG] === 'true'
          && Boolean(pendingDecisionFor(activitiesForCycle, message.messageId, lead.id)),
      });
      await recordMailboxActivity({ eventId: `gmail-evaluated:${sender.id}:${message.messageId}`,
        leadId: `CE-${lead.id}`, sourceLeadId: lead.id, email: lead.email, company: lead.company,
        eventType: 'gmail_reply_evaluated', occurredAt: new Date().toISOString(), subject: '', content: '',
        metadata: JSON.stringify({
          sourceEventId: `gmail-reply:${message.messageId}`,
          gmailMessageId: message.messageId,
          senderInboxId: sender.id,
          classification,
          replyDecisionId: replyDecision.decisionId || undefined,
        }) });
      try {
        const v2Candidate = shadowCandidate({ lead, message, decision: replyDecision,
          internalDomains: GMAIL_SENDERS.map(item => String(item.email || '').split('@')[1]).filter(Boolean) });
        if (v2Candidate.eligible) agentV2ShadowCandidates.push(v2Candidate.item);
      } catch (error) {
        console.warn(`[agent-v2-shadow] candidate check failed closed: ${error.message}`);
      }
    }
    if (message.messageId) {
      staffingShadowProduction.set(message.messageId, {
        classification, action: replyDecision.policyAction || '', lead, message, replyText,
        decision: productionFactsFromDecision(replyDecision),
      });
    }
  }

  if (scaleLab) {
    try {
      const records = await withAuth(() => runScaleLabReplyCycle({ config: scaleLab, activities: activitiesForCycle,
        leads, owns: ownsScaleLab, failedSenderIds }));
      for (const draft of scaleLabDrafts) {
        if (records.get(draft.id)?.step === 'complete') agentV2ShadowCandidates.push(draft.item);
      }
      // Fast reply mode: queue the routed reply for the reply screen, attach a
      // draft, alert the owner. Never sends email; off unless enabled.
      if (scaleLab.mode === 'apply' && fastReplyConfig().enabled) {
        try {
          await withAuth(() => runFastReplyPass({ records, activities: activitiesForCycle, leads }));
        } catch (error) {
          console.warn('[fast-reply] pass failed closed:', error.message);
        }
      }
      // Sample employer list: a Gmail DRAFT for the owner after the routing
      // step committed the hold and the human task. Off unless enabled.
      if (scaleLab.mode === 'apply' && sampleListConfig().enabled) {
        try {
          await withAuth(() => runSampleListPass({ records, activities: activitiesForCycle, leads }));
        } catch (error) {
          console.warn('[sample-list] pass failed closed:', error.message);
        }
      }
    } catch (error) {
      console.warn('[scalelab-reply] routing ledger unavailable', error.message);
    }
  }

  const LABELS = {
    INTERESTED:     'Interested (auto-promoted)',
    NOT_INTERESTED: 'Not Interested',
    UNSUBSCRIBE:    'Unsubscribe',
    OUT_OF_OFFICE:  'OOO',
    WRONG_PERSON:   'Wrong Person',
    ALREADY_HANDLED:'Already handled',
    NEEDS_HUMAN:    'Needs human review',
  };
  const breakdown = Object.entries(classCounts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${LABELS[k] || k}`)
    .join(' · ');

  console.log(`[ReplyCheck] ${found} repl${found === 1 ? 'y' : 'ies'} found / ${candidates.length} checked`);
  if (breakdown) console.log(`  → ${breakdown}`);
  console.log();
  if (!DRY_RUN) {
    try {
      await observeStaffingConversationShadows({
        leads: candidates,
        activities: activitiesForCycle,
        checkOnly: CHECK_ONLY,
        persistEvent: event => withAuth(() => recordMailboxActivity(event)),
        productionByMessageId: staffingShadowProduction,
      });
    } catch (error) {
      console.warn(`[staffing-shadow] failed closed: ${error.message}`);
    }
    // Agent v2 production shadow: zero authority, never read by routing, and
    // independent of AGENT_V2_EXECUTION_ENABLED. Its only write is the shadow ledger.
    try {
      await observeAgentV2Shadows(agentV2ShadowCandidates);
    } catch (error) {
      console.warn(`[agent-v2-shadow] failed closed: ${error.message}`);
    }
  }
  // The caller advances checkpoints only AFTER bounce writes and durable
  // suppression have also succeeded. Returning the pending cursors here keeps
  // a crash between reply and bounce processing replayable and idempotent.
  return { ok: failedSenderIds.size === 0, failedSenderIds,
    pendingHistory, observedStateBySender };
}

async function runScaleLabReplyCycle({ config, activities, leads, owns, failedSenderIds }) {
  if (config.mode === 'apply' && (outreachWriteAuthority() !== 'supabase' || outreachStateMode() !== 'primary')) {
    throw new Error('ScaleLab apply requires canonical compare-and-set outreach writes');
  }
  const store = createScaleLabReplyActionStore();
  const readSheets = async () => {
    const response = await sheets().spreadsheets.values.batchGet({ spreadsheetId: SPREADSHEET_ID,
      ranges: [LEADS_RANGE, `${COLD_CALL_ACTIVITY_SHEET}!A:J`, `${SUPPRESSION_SHEET}!A:A`] });
    const [board, activityRows, suppression] = (response.data.valueRanges || []).map(range => range.values || []);
    if (!board?.length || !activityRows?.length || !suppression?.length) throw new Error('ScaleLab routing snapshot incomplete');
    return { board, activityRows, suppression };
  };
  let shadowSnapshot;
  const readState = async candidate => {
    const observedLead = leads.find(item => item.id === candidate.leadId);
    const canonical = config.mode === 'apply' ? await readCanonicalOutreachRecipient(observedLead?.email) : null;
    const lead = canonical ? canonical.lead : observedLead;
    const snapshot = config.mode === 'apply' ? await readSheets() : (shadowSnapshot ||= await readSheets());
    const boards = await readBoardLeads(snapshot.board);
    const freshEvents = await readColdCallActivities(snapshot.activityRows);
    const board = boards?.find(item => item.id === 'CE-' + candidate.leadId
      || (lead?.email && normEmail(item.email) === normEmail(lead.email)));
    const suppressed = new Set(snapshot.suppression.slice(1).map(row => normEmail(row[0])));
    const same = freshEvents.find(row => row.eventId === candidate.eventId && row.sourceLeadId === candidate.leadId);
    const metadata = activityMetadata(same);
    const identified = lead?.id === candidate.leadId && same && normEmail(same.email) === normEmail(lead.email)
      && metadata.senderInboxId === candidate.senderInboxId && metadata.gmailThreadId === candidate.threadId
      && metadata.clientId === 'scalelab' && metadata.scalelabMode === config.mode
      && Boolean(metadata.scalelabReply);
    const lostCard = !board && freshEvents.some(row => row.sourceLeadId === candidate.leadId && row.eventType === 'pipeline_promoted');
    const unsafe = (canonical && !canonical.ok) || !identified
      || !owns(lead, candidate.senderInboxId, freshEvents) ? 'fresh_identity_unproven'
        : lostCard ? 'previously_promoted_card_missing' : null;
    return { lead, boards, suppressed, unsafe, newer: laterEvidence(freshEvents, candidate, board),
      twins: canonical ? (canonical.ambiguous ? 2 : 1) : coldEmailTwinCount(leads, lead?.email),
      current: identified ? same.content : '', subject: identified ? same.subject : '',
      context: identified ? verifiedContext(freshEvents, { ...candidate, occurredAt: candidate.at }) : [] };
  };
  const hold = async lead => {
    const row = await resolveRow(lead.id);
    if (!row) throw new Error('ScaleLab lead row missing');
    await applyLeadChange(lead.id, { notes: applyHoldToNotes(lead.notes), emailStatus: 'replied' }, {
      row, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID,
      expectedState: { email: lead.email, clientId: lead.clientId, stage: lead.stage, notes: lead.notes, emailStatus: lead.emailStatus },
    });
  };
  const appendCard = async (lead, boardId) => {
    const [first = '', ...rest] = String(lead.contactName || '').trim().split(/\s+/);
    const card = { id: boardId, type: 'trade', first, last: rest.join(' '), tradeType: lead.tradeType,
      company: lead.company, city: lead.city, cityTrade: lead.city, email: lead.email,
      website: lead.website, stage: 'follow_up', priority: 'warm', created: new Date().toISOString() };
    await appendLeadsRow({ sheets: sheets(), spreadsheetId: SPREADSHEET_ID, sheetName: LEADS_SHEET,
      atomicIdentity: true, values: LEADS_COLUMNS.map(field => String(card[field] || '')) });
  };
  const publishTask = async event => {
    await appendLeadsRow({ sheets: sheets(), spreadsheetId: SPREADSHEET_ID, sheetName: COLD_CALL_ACTIVITY_SHEET,
      atomicIdentity: true, values: COLD_CALL_ACTIVITY_HEADER.map(key => String(event[key] ?? '')) });
    const rows = (await readColdCallActivities()).filter(row => row.eventId === event.eventId);
    if (rows.length !== 1 || rows[0].eventType !== event.eventType || rows[0].sourceLeadId !== event.sourceLeadId
        || rows[0].metadata !== event.metadata) throw new Error('ScaleLab human task commitment not verified');
    if (!activities.some(row => row.eventId === event.eventId)) activities.push(event);
    mirrorEventsInBackground([event]);
  };
  return runScaleLabReplyRouting({ config, activities: [...activities], leads, store, readState,
    owns: (lead, senderInboxId) => !failedSenderIds.has(senderInboxId) && owns(lead, senderInboxId),
    hold, appendCard, publishTask, onError: (id, error) =>
      console.warn('[scalelab-reply] action pending', id, error.message) });
}

// Two specific meeting times for reply drafts: the booking calendar, read-only,
// through the warm-reply booking gate's client. The link alone when unavailable.
function replyMeetingTimes() {
  return createMeetingTimes({ calendarId: BOOKING_CALENDAR_ID, link: bookingUrlForFamily(CAMPAIGN_FAMILY.STAFFING),
    // Lazy: building the client inside the call keeps any credential error in
    // the meeting-times fallback (booking link only) instead of failing the pass.
    listEvents: BOOKING_CALENDAR_ID ? args => calendarEventLister(calendarForBookingGate())(args) : null,
    log: line => console.warn('[meeting-times]', line) });
}

// Fast reply pass: reply queue rows, a v0 draft, and the owner alert (SMS +
// push). Nothing here sends email; the owner sends from the reply screen.
async function runFastReplyPass({ records, activities, leads, now = new Date() }) {
  const store = createReplyQueueStore();
  const threads = new Map();
  for (const record of records.values()) {
    const inbound = activities.find(row => row.eventId === record.source_event_id && row.sourceLeadId === record.lead_id);
    const meta = activityMetadata(inbound);
    const receivedAt = Date.parse(record.received_at || inbound?.occurredAt || '') || 0;
    // A reply already sent to this lead after the inbound (by the owner in Gmail or any reply path) means it is handled.
    const answered = activities.some(row => row.sourceLeadId === record.lead_id
      && ['human_response_sent', 'booking_link_sent'].includes(row.eventType)
      && (Date.parse(row.occurredAt || '') || 0) > receivedAt);
    if (meta.gmailThreadId) threads.set(record.action_id, { threadId: meta.gmailThreadId, text: inbound.content || '', answered });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  // Existing Claude setup and budgets: the tracked client, feature reply_question_answer.
  const engine = apiKey ? claudeEngine({ createMessage: createTrackedAnthropic({ apiKey, timeout: 20000,
    defaultContext: { feature: ANTHROPIC_FEATURES.reply_question_answer, operation: 'scalelab_reply_draft', maxAttempts: 1 } }).messages.create })
    : undefined;
  const drafter = createReplyDrafter({ ...(engine ? { engine } : {}), log: line => console.warn('[fast-reply]', line) });
  await queueRoutedReplies({ records: [...records.values()], leads, threads, store, drafter, meetingTimes: replyMeetingTimes(), now,
    log: line => console.warn('[fast-reply]', line) });
  await dispatchDueAlerts({ store, sendSms: text => sendOwnerSms(text), notify: message => notifyOwner(message), now,
    log: line => console.warn('[fast-reply]', line) });
}

// Sample employer list pass. Drafts only; nothing here sends. Auto-send (OFF
// by default) hands a ready draft to deliverHardenedWarmReply, which applies
// the final fresh gate, reservation and thread checks like every warm reply.
async function runSampleListPass({ records, activities, leads, now = new Date() }) {
  const store = createSampleListStore();
  const recheck = makeRecheck(createGetLeadsJobsClient(), now);
  const publishTask = async event => {
    if (activities.some(row => row.eventId === event.eventId)) return;
    await recordColdCallActivityStrict(event);
    activities.push(event);
  };
  for (const record of records.values()) {
    if (record.mode !== 'apply' || record.step !== 'complete' || record.verdict?.intent !== SAMPLE_LIST_INTENT) continue;
    const inbound = activities.find(row => row.eventId === record.source_event_id && row.sourceLeadId === record.lead_id);
    const meta = activityMetadata(inbound);
    const sender = GMAIL_SENDERS.find(item => item.id === record.mailbox_id);
    const observed = leads.find(item => item.id === record.lead_id);
    try {
      const canonical = await readCanonicalOutreachRecipient(observed?.email);
      const lead = canonical?.ok && canonical.lead?.id === record.lead_id ? canonical.lead : null;
      const result = await draftSampleListForAction({ now, suppressedEmails: SUPPRESSED_EMAILS, lead,
        action: { id: record.action_id, leadId: record.lead_id, messageId: record.message_id, mailboxId: record.mailbox_id,
          step: record.step, verdict: record.verdict, receivedAt: record.received_at },
        inbound: inbound && meta.gmailThreadId ? { threadId: meta.gmailThreadId,
          subject: inbound.subject || '', rfcMessageId: meta.rfcMessageId || '', text: inbound.content || '' } : null,
        deps: { store, recheck, publishTask, log: message => console.warn('[sample-list]', message),
          notify: message => notifyOwner(message),
          appendFooter: text => appendStaffingComplianceFooter(text, staffingSenderIdentity()),
          meetingTimes: replyMeetingTimes(), bookingLink: bookingUrlForFamily(CAMPAIGN_FAMILY.STAFFING),
          createDraft: draft => createSampleListGmailDraft({ sender, ...draft }) } });
      if (result.status !== 'skipped' && result.status !== 'existing') {
        console.log(`[sample-list] lead ${record.lead_id}: ${result.status}${result.reason ? ` (${result.reason})` : ''}`);
      }
    } catch (error) {
      console.warn('[sample-list] draft pending', record.action_id, error.message);
    }
  }
  const events = await store.listEvents({ since: new Date(now.getTime() - 60 * 86400000).toISOString() });
  await recordSentAndOutcomes({ events, activities, store, now });
  await autoSendReadyDrafts({ events, now, deps: { store, notify: message => notifyOwner(message),
    deliver: row => deliverSampleListDraft(row, { activities, leads }) } });
}

async function createSampleListGmailDraft({ sender, lead, inbound, subject, body, html }) {
  if (!sender) throw new Error('sample list sender inbox unavailable');
  // multipart/alternative: the plain-text table is the text/plain fallback.
  const raw = toRawMessage({ to: String(lead.email || '').trim(), subject, body, html,
    inReplyTo: inbound.rfcMessageId || undefined, references: inbound.rfcMessageId || undefined,
    fromEmail: sender.email, fromName: fromNameForSender(sender) });
  const response = await runWithGmailFeature('other', () => gmailForSender(sender).users.drafts.create({
    userId: 'me', requestBody: { message: { raw, threadId: inbound.threadId } } }));
  return { id: response.data?.id || null };
}

async function deliverSampleListDraft(row, { activities, leads }) {
  const sender = GMAIL_SENDERS.find(item => item.id === row.mailbox_id);
  const observed = leads.find(item => item.id === row.lead_id);
  const canonical = await readCanonicalOutreachRecipient(observed?.email);
  if (!sender || !canonical?.ok || canonical.lead?.id !== row.lead_id) return { delivered: false, code: 'identity_unavailable' };
  const inbound = activities.find(item => item.eventId === `gmail-reply:${row.message_id}`);
  if (!inbound) return { delivered: false, code: 'inbound_unavailable' };
  const draft = await runWithGmailFeature('other', () => gmailForSender(sender).users.drafts.get({
    userId: 'me', id: row.gmail_draft_id, format: 'full' }));
  const message = draft.data?.message || {};
  const body = gmailMailboxObserver.firstPlainText(message.payload || {});
  const subject = (message.payload?.headers || []).find(item => /^subject$/i.test(item.name))?.value || '';
  if (!body || message.threadId !== row.thread_id) return { delivered: false, code: 'draft_changed_or_missing' };
  return deliverHardenedWarmReply({ lead: canonical.lead, subject, body, activities, classification: 'SAMPLE_LIST_REQUEST',
    action: 'scalelab_sample_list', message: { messageId: row.message_id, threadId: row.thread_id,
      occurredAt: inbound.occurredAt, fromAddr: normEmail(canonical.lead.email) } });
}

async function observeAgentV2Shadows(candidates = []) {
  if (!agentV2ShadowConfig(process.env).shadowEnabled) return null;
  let snapshot = null;
  const result = await runAgentV2ShadowPass({
    candidates, env: process.env,
    createStore: () => createPgAgentV2Store({ connectionString: process.env.AGENT_V2_SUPABASE_DATABASE_URL,
      expectedSupabaseUrl: process.env.SUPABASE_URL, caCert: process.env.AGENT_V2_SUPABASE_CA_CERT }),
    // One fresh snapshot per pass, read after this pass's decisions were written.
    loadEvidence: async leadId => {
      snapshot = snapshot || await withAuth(() => loadAgentSnapshot({
        forceColdEmail: outreachWriteAuthority() === 'sheets',
      }));
      return loadAgentV2ReplyEvidence(leadId, null, snapshot);
    },
    log: entry => console.log(`[agent-v2-shadow] ${JSON.stringify(entry)}`),
  });
  if (result.status !== 'ok' || result.considered) console.log(`[agent-v2-shadow] pass ${JSON.stringify(result)}`);
  return result;
}

async function commitMailboxObservationCheckpoints(observation = {}) {
  for (const [senderId, historyId] of observation.pendingHistory || []) {
    const state = observation.observedStateBySender?.get(senderId) || {};
    await withAuth(() => persistGmailObservationState(senderId, historyId,
      { mode: state.mode, messagesObserved: state.messagesInspected }));
    gmailObservationHistoryBySender.set(senderId, historyId);
  }
}

async function deliverHardenedWarmReply({ lead, message, action, body, subject, activities, classification,
  ownerMode = 'reply', sequenceId = 'prospect_reply_v1', validateFresh = null, replyDecisionId = '', landingPlan = null,
  agentV2Send = false }) {
  const sender = senderForPersistedLead(lead);
  const metadataOf = row => { try { return JSON.parse(row.metadata || '{}'); } catch (_) { return {}; } };
  // Staffing positive-reply landing link (automated delivery only; null for
  // every other caller). A blocked plan refuses before any provider work.
  if (landingPlan?.status === LANDING_PLAN_STATUS.BLOCKED) {
    return { delivered: false, code: 'landing_link_blocked', reason: `landing link blocked: ${landingPlan.reason}` };
  }
  const landingLink = landingLinkMetadata(landingPlan);
  const landingRecord = landingPlan?.tracked ? buildIssuanceRecord({
    plan: landingPlan, actionId: responseActionId(lead.id, message.messageId, action), lead, triggerAction: action,
    campaignVersion: latestSendAttribution(activities)?.campaignVersion, ...warmReplyTemplate(action), senderInboxId: sender.id,
  }) : null;
  let landingSent = null;
  const result = await deliverProspectReply({
    lead, sender, thread: { threadId: message.threadId }, inboundMessage: message,
    action, subject, body, checkOnly: CHECK_ONLY,
    classification,
  }, {
    // Agent v2 proves an earlier send from Gmail's own thread state and its
    // action header, never from the Message-ID Gmail rewrites. Proven: reuse.
    // Nothing of ours after the inbound: send. Anything else: reconcile first.
    findDelivered: agentV2Send ? async rfcMessageId => {
      const located = await locateAgentV2Send({ gmail: gmailForSender(sender),
        actionId: responseActionId(lead.id, message.messageId, action), threadId: message.threadId,
        senderEmail: sender.email, recipientEmail: lead.email,
        afterInternalDate: Date.parse(message.occurredAt || '') || 0 });
      if (located.status === 'SENT') return { providerMessageId: located.providerMessageId,
        threadId: located.threadId, rfcMessageId, occurredAt: null };
      if (located.reason === 'no_send_found') return null;
      const error = new Error(`Agent v2 send state is inconclusive (${located.reason}); reconciliation required`);
      error.code = 'reconciliation_required';
      throw error;
    } : rfcMessageId => findSuccessfulSequenceSend({ gmail: gmailForSender(sender), rfcMessageId }),
    existingDelivery: async actionId => activities.some(row => row.eventId === actionId),
    existingReservation: async actionId => {
      const reservations = activities.filter(row => row.eventType === 'prospect_reply_reserved' && metadataOf(row).actionId === actionId);
      const failed = new Set(activities.filter(row => row.eventType === 'prospect_reply_failed').map(row => metadataOf(row).reservationEventId));
      return { unresolved: reservations.some(row => !failed.has(row.eventId)), attempts: reservations.length };
    },
    finalRevalidate: async () => {
      if (staffingSendBlockReason(lead)) return { allowed: false, code: 'staffing_launch_paused' };
      const auth = sendAuthorization();
      if (!auth.allowed) return { allowed: false, code: auth.code, reason: auth.reason };
      if (observerAutomationReadyBySender.get(sender.id) !== true) return { allowed: false, code: 'observer_not_incremental' };
      // Warm responses are rare, so pay for one fresh batched snapshot at the
      // last possible moment. This catches a booking, hold, suppression, sender
      // conflict, or operator change that happened while the reply was classified.
      // forceColdEmail: this is the last gate before a warm send, and it exists to
      // catch a booking, hold, suppression or sender conflict that landed since
      // classification. It therefore reads from the store that owns WRITES —
      // Sheets while Sheets is canonical — rather than from a mirror that could
      // be carrying a deferred write for exactly the lead being checked.
      const fresh = await withAuth(() => loadAgentSnapshot({
        forceColdEmail: outreachWriteAuthority() === 'sheets',
      }));
      const current = await freshLeadFromSnapshot({ snapshot: fresh, leadId: lead.id,
        readSheetLeads: rows => readLeads(rows), getLeadById: id => getOutreachLeadById(id) });
      const suppressed = new Set((fresh.suppression || []).slice(1).map(row => normEmail(row[0])).filter(Boolean));
      const safety = evaluateFreshSendSafety(lead, current, suppressed, { purpose: 'warm' });
      if (!safety.allowed) return { allowed: false, code: safety.code, reason: safety.reason };
      if (String(current.notes || '').includes('[MANUAL HOLD]')) return { allowed: false, code: 'manual_hold' };
      const freshActivities = await readColdCallActivities(fresh.activityRows);
      const mine = freshActivities.filter(row => row.sourceLeadId === lead.id || row.leadId === `CE-${lead.id}` || normEmail(row.email) === normEmail(lead.email));
      let freshSender;
      try { freshSender = pinnedSenderId(current, mine); } catch (_) { return { allowed: false, code: 'sender_conflict' }; }
      if (freshSender !== sender.id) return { allowed: false, code: 'sender_changed' };
      // null, NOT {}. An Outreach-only lead has no Pipeline card, and an empty
      // object is truthy: deriveAutomationOwnership would read it as a board lead
      // whose stage happens to be blank, take the pipeline_stage branch, find no
      // journey defined for "" and answer human / no_eligible_journey. That is
      // how a verified demo pair on a lead with no Pipeline card — Silver 7 —
      // sat deferred: every real safety gate passed and the lead was refused for
      // having no Pipeline stage it was never supposed to have.
      // deriveCallLifecycle already does `boardLead || {}` internally, so null is
      // safe there and is the honest answer here.
      const board = (await readBoardLeads(fresh.board)).find(row => row.id === `CE-${lead.id}` || normEmail(row.email) === normEmail(lead.email)) || null;
      const callState = deriveCallLifecycle(board, { activities: mine });
      if (['scheduled','rescheduled'].includes(callState.status)) return { allowed: false, code: 'meeting_booked' };
      if (CALENDAR_SYNC_ENABLED) {
        try {
          const booked = await findLiveBooking({ calendar: calendarForBookingGate(), leadEmail: current.email,
            calendarId: BOOKING_CALENDAR_ID, appointmentScheduleId: BOOKING_APPOINTMENT_SCHEDULE_ID,
            ownerEmails: GMAIL_SENDERS.map(item => item.email) });
          if (booked) return { allowed: false, code: 'meeting_booked_live' };
        } catch (error) {
          return { allowed: false, code: 'calendar_unavailable', reason: error.message };
        }
      }
      if (validateFresh) {
        const extra = await validateFresh({ fresh, current, mine, board, callState, currentRows });
        if (!extra?.allowed) return { allowed: false, code: extra?.code || 'warm_trigger_stale', reason: extra?.reason };
      }
      const ownership = deriveAutomationOwnership(current, { boardLead: board, activities: mine, callState,
        suppressionReason: row => sendSuppressionReason(row, { suppressedEmails: suppressed }),
        sendingEnabled: SENDING_ENABLED, sequencesEnabled: STAGE_SEQUENCES_ENABLED,
        coldCadenceDue: ownerMode === 'cold',
        replyResponseDecision: ownerMode === 'reply' ? { send: true, action } : null });
      const expectedOwner = ownerMode === 'cold' ? 'cold_automation' : 'reply_automation';
      if (ownership.owner !== expectedOwner || !ownership.sendAllowed) {
        return { allowed: false, code: ownership.blockedBy || 'ownership', reason: ownership.reason };
      }
      const senderCount = activeSenderCounts?.get(sender.id) || 0;
      if (senderCount >= sender.dailyLimit) return { allowed: false, code: 'sender_quota' };
      if ((activeQuotaState?.globalCount || 0) >= DAILY_SEND_LIMIT) return { allowed: false, code: 'global_quota' };
      if (activeWindowQuota) {
        const window = sendingWindowVerdict(activeWindowQuota, sender.id);
        if (!window.allowed) return { allowed: false, code: 'window_quota', reason: window.reason };
      }
      // Last, after every existing gate and before the reservation: best-effort
      // issuance write. Only a stored row that contradicts this render refuses.
      if (landingRecord) {
        const issuance = await ensureLandingIssuance({ plan: landingPlan, record: landingRecord });
        if (!issuance.proceed) return { allowed: false, code: 'landing_link_conflict', reason: issuance.reason };
      }
      return { allowed: true };
    },
    verifyThread: async ({ threadId, senderEmail, recipientEmail, inboundMessageId }) => {
      const base = await verifyThreadOwnership({ gmail: gmailForSender(sender), threadId, senderEmail, recipientEmail });
      if (!base.ok) return base;
      const current = await gmailForSender(sender).users.threads.get({ userId: 'me', id: threadId, format: 'metadata', metadataHeaders: ['From'] });
      const ordered = (current.data.messages || []).sort((a, b) => Number(a.internalDate || 0) - Number(b.internalDate || 0));
      const latest = ordered[ordered.length - 1];
      return latest?.id === inboundMessageId ? { ok: true } : { ok: false, reason: 'newer thread activity appeared before send' };
    },
    persistReservation: async ({ actionId, rfcMessageId, attempt }) => {
      const eventId = `${actionId}:attempt:${attempt}`;
      const row = { eventId, leadId: `CE-${lead.id}`, sourceLeadId: lead.id, email: lead.email,
        company: cleanCompanyName(lead.company) || lead.company || '', eventType: 'prospect_reply_reserved',
        occurredAt: new Date().toISOString(), subject, content: '', metadata: JSON.stringify({
          actionId, action, senderInboxId: sender.id, gmailThreadId: message.threadId,
          inboundMessageId: message.messageId, rfcMessageId, classification,
          ...(replyDecisionId ? { replyDecisionId } : {}),
          ...(landingLink ? { landingLink } : {}),
        }) };
      await recordColdCallActivityStrict(row); activities.push(row); return row;
    },
    sendProvider: payload => {
      assertGmailProviderAllowed({
        lead, campaignProviders: CAMPAIGN_PROVIDERS, mappings: liveSmartleadMappings(lead),
      });
      return sendEmail({
      ...payload, lead,
      ...(agentV2Send ? { extraHeaders: [`${AGENT_V2_ACTION_HEADER}: ${String(payload.actionId || '').replace(/[^A-Za-z0-9:._-]/g, '')}`] } : {}),
      sendAction: {
        actionId: payload.sendAction?.actionId || payload.actionId,
        leadId: lead.id,
        actionType: 'gmail_warm_reply',
        provider: 'gmail',
      },
    });
    },
    consumeQuota: () => {
      if (activeWindowQuota) consumeSendingWindowSuccess(activeWindowQuota, sender.id);
      if (activeSenderCounts) activeSenderCounts.set(sender.id, (activeSenderCounts.get(sender.id) || 0) + 1);
      if (activeQuotaState) activeQuotaState.globalCount = Number(activeQuotaState.globalCount || 0) + 1;
    },
    persistDelivered: async ({ actionId, rfcMessageId, result, recovered, recovery }) => {
      const data = result?.data || result || {};
      const eventId = actionId;
      if (activities.some(row => row.eventId === eventId)) return;
      const attribution = stageSequenceAttribution({ acquisition: latestSendAttribution(activities), sequenceId, step: 1 });
      const row = { eventId, leadId: `CE-${lead.id}`, sourceLeadId: lead.id, email: lead.email,
        company: cleanCompanyName(lead.company) || lead.company || '', eventType: 'booking_link_sent',
        occurredAt: recovered?.occurredAt || new Date().toISOString(), subject, content: body,
        metadata: JSON.stringify({ actionId, action, classification, senderInboxId: sender.id,
          gmailMessageId: data.id || data.providerMessageId || '', gmailThreadId: data.threadId || message.threadId,
          rfcMessageId: data.rfcMessageId || rfcMessageId, inboundMessageId: message.messageId,
          ...(replyDecisionId ? { replyDecisionId } : {}),
          recoveredAfterCheckpointFailure: Boolean(recovery),
          staffingFunnelEvents: staffingFunnelFromWarmDelivery({
            action, body, family: familyForLead(lead),
          }),
          ...attribution,
          ...(landingLink ? { landingLink } : {}) }) };
      await recordColdCallActivityStrict(row); activities.push(row);
      if (landingRecord) {
        landingSent = { sentAt: row.occurredAt, result: recovered || result };
        // A recovery has no send-lock confirmation after it, so mark it here.
        if (recovery) await recordLandingLinkSent({ plan: landingPlan, record: landingRecord, ...landingSent });
      }
    },
    confirmDurableReservation: async actionId => {
      const confirmed = await confirmOutboundReservation(actionId);
      // After the send-lock confirmation: attribution bookkeeping only.
      if (landingRecord && landingSent) await recordLandingLinkSent({ plan: landingPlan, record: landingRecord, ...landingSent });
      return confirmed;
    },
    persistFailure: async ({ actionId, reservation, error }) => {
      const row = { eventId: `${actionId}:failed`, leadId: `CE-${lead.id}`, sourceLeadId: lead.id,
        email: lead.email, company: cleanCompanyName(lead.company) || lead.company || '', eventType: 'prospect_reply_failed',
        occurredAt: new Date().toISOString(), subject, content: '', metadata: JSON.stringify({
          actionId, reservationEventId: reservation.eventId, senderInboxId: sender.id,
          error: String(error.message || '').slice(0, 300),
        }) };
      await recordColdCallActivityStrict(row); activities.push(row);
    },
  });
  return result;
}

// Phase 6 reads the same canonical stores as the existing warm-send final gate.
// A fixed asOf clock preserves Phase 2's digest while fresh rows expose any
// intervening human, suppression, or provider activity as a digest change.
async function loadAgentV2ReplyEvidence(leadId, asOf = null, snapshot = null) {
  const fresh = snapshot || await withAuth(() => loadAgentSnapshot({
    forceColdEmail: outreachWriteAuthority() === 'sheets',
  }));
  const [leads, boardLeads, allActivities] = await Promise.all([
    readLeads(fresh.coldEmail), readBoardLeads(fresh.board), readColdCallActivities(fresh.activityRows),
  ]);
  const suppressedEmails = new Set((fresh.suppression || []).slice(1)
    .map(row => normEmail(row[0])).filter(Boolean));
  const selected = selectConversationEvidence(indexConversationEvidence({
    leads, boardLeads, activities: allActivities,
  }), leadId);
  if (!selected.lead || selected.lead.id !== leadId) throw new Error('Agent v2 lead identity unavailable');
  const state = buildConversationState({ lead: selected.lead, boardLead: selected.boardLead,
    activities: selected.activities, selection: selected.selection, suppressedEmails,
    config: { sequencesEnabled: STAGE_SEQUENCES_ENABLED, sendingEnabled: SENDING_ENABLED },
    now: asOf || new Date().toISOString() });
  return { fresh, lead: selected.lead, activities: selected.activities,
    allActivities, suppressedEmails, state };
}

async function phase0ForAgentV2Reply({ state, leadId, messageId }, senderId, outboundObservationOk) {
  const fresh = await loadAgentV2ReplyEvidence(leadId, state.asOf);
  const current = fresh.lead;
  return { leadId, messageId, stateDigest: fresh.state.evidenceDigest,
    observedAt: new Date().toISOString(),
    outboundObservationOk: outboundObservationOk === true
      && observerAutomationReadyBySender.get(senderId) === true,
    alreadyHandled: inboundWarmReplyAlreadySent(fresh.activities, messageId)
      || Boolean(replyDecisionFor(fresh.activities, messageId, leadId)),
    humanTouchBlock: staffingHumanTouchBlock({ lead: current, activities: fresh.activities,
      outboundObservationOk }),
    repeatReason: staffingRepeatReason(AGENT_V2_QUALIFY_ACTION,
      staffingReplyHistory({ lead: current, activities: fresh.activities })),
    suppressionReason: sendSuppressionReason(current, { suppressedEmails: fresh.suppressedEmails }) || '',
  };
}

async function liveSafetyForAgentV2Reply({ leadId, messageId, decisionId, stateDigest,
  senderInboxId, phase1State }, originalLead, originalMessage, outboundObservationOk) {
  const fresh = await loadAgentV2ReplyEvidence(leadId, phase1State.asOf);
  const current = fresh.lead;
  const state = fresh.state;
  const sender = GMAIL_SENDERS.find(item => item.id === senderInboxId);
  let pinned = null;
  try { pinned = pinnedSenderId(current, fresh.activities); } catch (_) { /* fail closed */ }
  const day = new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
  const freshSenderCount = senderCountsToday(fresh.allActivities, day).get(senderInboxId) || 0;
  const freshGlobalCount = successfulSendCountToday(fresh.allActivities, day);
  let providerThreadLatest = false;
  if (sender?.sendEligible && originalMessage.threadId && originalMessage.messageId) {
    try {
      const gmail = gmailForSender(sender);
      const ownership = await verifyThreadOwnership({ gmail, threadId: originalMessage.threadId,
        senderEmail: sender.email, recipientEmail: current.email });
      if (ownership.ok) {
        const thread = await gmail.users.threads.get({ userId: 'me', id: originalMessage.threadId,
          format: 'metadata', metadataHeaders: ['From'] });
        const ordered = (thread.data.messages || []).sort((a, b) =>
          Number(a.internalDate || 0) - Number(b.internalDate || 0));
        providerThreadLatest = ordered.at(-1)?.id === messageId;
      }
    } catch (_) { /* fail closed */ }
  }
  const humanClear = !staffingHumanTouchBlock({ lead: current, activities: fresh.activities,
    outboundObservationOk }) && state.ownership.humanTakeover.value === false;
  const repeatClear = !inboundWarmReplyAlreadySent(fresh.activities, messageId)
    && !staffingRepeatReason(AGENT_V2_QUALIFY_ACTION,
      staffingReplyHistory({ lead: current, activities: fresh.activities }));
  const suppressionClear = !sendSuppressionReason(current, { suppressedEmails: fresh.suppressedEmails })
    && evaluateFreshSendSafety(originalLead, current, fresh.suppressedEmails, { purpose: 'warm' }).allowed;
  const windowAvailable = Boolean(activeWindowQuota
    && sendingWindowVerdict(activeWindowQuota, senderInboxId).allowed);
  const quotaAvailable = Boolean(sender && activeSenderCounts && activeQuotaState
    && Math.max(activeSenderCounts.get(senderInboxId) || 0, freshSenderCount) < sender.dailyLimit
    && Math.max(activeQuotaState.globalCount || 0, freshGlobalCount) < DAILY_SEND_LIMIT);
  const currentSendAuthorized = Boolean(process.env[AGENT_V2_EXECUTION_FLAG] === 'true'
    && process.env.AGENT_V2_SHADOW_ENABLED === 'true' && !CHECK_ONLY && !DRY_RUN
    && sendAuthorization().allowed && !staffingSendBlockReason(current)
    && observerAutomationReadyBySender.get(senderInboxId) === true);
  const noConflictingEvidence = !state.evidenceWarnings.length && !state.ambiguities.length
    && state.thread.threadIds.length === 1;
  const killSwitch = await readAgentV2KillSwitch();
  const canaryCap = canaryCapVerdict(fresh.allActivities, { day, messageId });
  const safety = { leadId, messageId, decisionId, stateDigest,
    killSwitchArmed: killSwitch.readable === true && killSwitch.armed === true,
    canaryCapAvailable: canaryCap.allowed === true && senderInboxId === AGENT_V2_CANARY.senderInboxId,
    senderInboxId, providerThreadLatest, humanClear, repeatClear,
    suppressionClear, senderOwnershipProven: pinned === senderInboxId
      && state.thread.ownershipStatus === 'proven',
    senderEligible: Boolean(sender?.sendEligible && isStaffingCampaign(current)
      && senderForPersistedLead(current).id === senderInboxId),
    quotaAvailable, windowAvailable, currentSendAuthorized,
    noNewerInbound: state.latest?.inbound?.messageId === messageId,
    noConflictingEvidence };
  safety.allowed = state.evidenceDigest === stateDigest && state.identity.leadId === leadId
    && current.id === originalLead.id && normEmail(current.email) === normEmail(originalLead.email)
    && state.identity.family === 'industrial_staffing' && !state.terminalState.isTerminal
    && state.responseState.answered === 'no'
    && Object.entries(safety).every(([key, value]) =>
      !['providerThreadLatest', 'humanClear', 'repeatClear', 'suppressionClear',
        'senderOwnershipProven', 'senderEligible', 'quotaAvailable', 'windowAvailable',
        'currentSendAuthorized', 'noNewerInbound', 'noConflictingEvidence',
        'killSwitchArmed', 'canaryCapAvailable'].includes(key) || value === true);
  return safety;
}

async function deliverAgentV2Qualification({ lead, message, activities, decision,
  outboundObservationOk, subject }) {
  // Configured flags and the live runtime kill switch, before anything is
  // recorded: a disarmed canary leaves no pending record and spends no cap.
  if (process.env[AGENT_V2_EXECUTION_FLAG] !== 'true' || process.env.AGENT_V2_SHADOW_ENABLED !== 'true'
    || !process.env.ANTHROPIC_AGENT_V2_KEY)
    return { delivered: false, code: 'agent_v2_execution_unavailable' };
  const runtime = await readAgentV2KillSwitch();
  if (!runtime.readable || !runtime.armed) return { delivered: false, code: `agent_v2_${runtime.code}` };
  const sources = activities.filter(row => row.eventId === `gmail-reply:${message.messageId}`);
  if (sources.length !== 1) return { delivered: false, code: 'provider_proof_unavailable' };
  const pending = pendingDecisionActivity({ lead, message, decision, sourceRow: sources[0] });
  if (!pending) return { delivered: false, code: 'provider_proof_invalid' };
  const existingPending = activities.some(row => row.eventId === pending.eventId);
  if (existingPending && !pendingDecisionFor(activities, message.messageId, lead.id))
    return { delivered: false, code: 'pending_decision_conflict' };
  if (!existingPending) {
    try {
      await recordMailboxActivity(pending);
      activities.push(pending);
    } catch (_) { return { delivered: false, code: 'pending_decision_not_durable' }; }
  }
  if (process.env[AGENT_V2_EXECUTION_FLAG] !== 'true'
    || process.env.AGENT_V2_SHADOW_ENABLED !== 'true'
    || !process.env.ANTHROPIC_AGENT_V2_KEY)
    return { delivered: false, code: 'agent_v2_execution_unavailable' };
  let store;
  try {
    store = createPgAgentV2Store({ connectionString: process.env.AGENT_V2_SUPABASE_DATABASE_URL,
      expectedSupabaseUrl: process.env.SUPABASE_URL, caCert: process.env.AGENT_V2_SUPABASE_CA_CERT });
    await store.verifyPrivileges();
    const loadCurrentState = async ({ leadId, asOf } = {}) =>
      (await loadAgentV2ReplyEvidence(leadId, asOf)).state;
    const checkPhase0 = args => phase0ForAgentV2Reply(args, message.senderInboxId,
      outboundObservationOk);
    const initial = await loadAgentV2ReplyEvidence(lead.id);
    const target = initial.state.turns.find(turn => turn.direction === 'inbound'
      && turn.messageId === message.messageId);
    if (!pendingProofMatches(initial.state, target)
      || initial.state.latest?.inbound?.messageId !== message.messageId)
      return { delivered: false, code: 'pending_state_unverified' };
    await runAgentV2OneShotReadiness({ leadId: lead.id,
      messageId: message.messageId, store, loadCurrentState, checkPhase0,
      apiKey: process.env.ANTHROPIC_AGENT_V2_KEY });
    const execution = await executeAgentV2Qualification({ leadId: lead.id,
      messageId: message.messageId, store, loadCurrentState, checkPhase0,
      liveSafety: args => liveSafetyForAgentV2Reply(args, lead, message, outboundObservationOk),
      killSwitch: () => readAgentV2KillSwitch(),
      recoverSend: ({ reservation, actionId }) => recoverAgentV2Send({ lead, message, reservation, actionId, activities, subject }),
      deliver: async ({ body, action, decisionId, stateDigest, stateAsOf }) =>
        deliverHardenedWarmReply({ lead, message, action, body, subject, activities,
          classification: decision.finalClassification, replyDecisionId: decision.decisionId,
          agentV2Send: true,
          validateFresh: async ({ fresh, current, mine }) => {
            if (process.env[AGENT_V2_EXECUTION_FLAG] !== 'true'
              || !sendAuthorization().allowed || !isStaffingCampaign(current))
              return { allowed: false, code: 'agent_v2_kill_switch_or_campaign_changed' };
            // Last moment: the live switch, today's canary cap and the primary inbox.
            const lastRuntime = await readAgentV2KillSwitch();
            if (!lastRuntime.readable || !lastRuntime.armed) return { allowed: false, code: `agent_v2_${lastRuntime.code}` };
            const freshRows = await readColdCallActivities(fresh.activityRows);
            if (!canaryCapVerdict(freshRows, { messageId: message.messageId }).allowed)
              return { allowed: false, code: 'agent_v2_canary_daily_cap' };
            if (message.senderInboxId !== AGENT_V2_CANARY.senderInboxId
              || senderForPersistedLead(current).id !== AGENT_V2_CANARY.senderInboxId)
              return { allowed: false, code: 'agent_v2_canary_sender' };
            const checked = await loadAgentV2ReplyEvidence(lead.id, stateAsOf, fresh);
            const inbound = checked.state.turns.find(turn => turn.direction === 'inbound'
              && turn.messageId === message.messageId);
            if (!pendingProofMatches(checked.state, inbound))
              return { allowed: false, code: 'agent_v2_state_changed_before_send' };
            // Final freshness on state read at this moment: newest inbound, no
            // human reply or answer since, no takeover/hold, same lead, thread,
            // sender and client, no booking, no suppression. The Gmail thread
            // check (verifyThread) then runs after this, right before the send.
            const freshness = agentV2FinalFreshness({ leadId: lead.id, messageId: message.messageId,
              senderInboxId: message.senderInboxId, threadId: message.threadId, stateDigest,
              original: lead, current, state: checked.state, guards: {
                suppressed: Boolean(sendSuppressionReason(current, { suppressedEmails: checked.suppressedEmails })),
                alreadySent: inboundWarmReplyAlreadySent(mine, message.messageId),
                humanTouch: Boolean(staffingHumanTouchBlock({ lead: current, activities: mine, outboundObservationOk })),
                repeat: Boolean(staffingRepeatReason(action, staffingReplyHistory({ lead: current, activities: mine }))),
              } });
            if (!freshness.allowed) return { allowed: false, code: `agent_v2_${freshness.code}` };
            const row = await store.getDecisionRow(decisionId);
            return row?.completed_at && row.record?.stateDigest === stateDigest
              && row.record?.decision?.actionId === 'SUGGEST_QUALIFICATION'
              ? { allowed: true } : { allowed: false, code: 'agent_v2_decision_changed_before_send' };
          } }),
    });
    if (execution.executionStatus === 'SENT') return { delivered: true,
      actionId: responseActionId(lead.id, message.messageId, AGENT_V2_QUALIFY_ACTION),
      result: { data: { id: execution.providerMessageId } } };
    if (execution.executionStatus === 'ALREADY_SENT') return { delivered: true,
      recovered: true, alreadyCheckpointed: true,
      actionId: responseActionId(lead.id, message.messageId, AGENT_V2_QUALIFY_ACTION),
      result: { data: { id: execution.providerMessageId } } };
    const reconciliationRequired = execution.executionStatus === 'RECONCILIATION_REQUIRED';
    return { delivered: false,
      code: reconciliationRequired ? 'provider_ambiguous'
        : execution.executionReasonCode || 'agent_v2_blocked',
      reason: execution.executionReasonCode || null, reconciliationRequired };
  } catch (_) { return { delivered: false, code: 'agent_v2_execution_unavailable' }; }
  finally { await store?.close().catch(() => {}); }
}

// Reconcile an Agent v2 send whose durable reservation is unresolved, from
// Gmail's own identifiers (agent-v2-send-recovery.js). Never sends.
async function recoverAgentV2Send({ lead, message, reservation, actionId, activities, subject }) {
  const sender = senderForPersistedLead(lead);
  return reconcileAgentV2Send({ reservation, deps: {
    locate: () => locateAgentV2Send({ gmail: gmailForSender(sender), actionId, reservation,
      threadId: message.threadId, senderEmail: sender.email, recipientEmail: lead.email,
      afterInternalDate: Date.parse(message.occurredAt || '') || 0 }),
    hasDelivered: async () => activities.some(row => row.eventId === actionId),
    writeDelivered: async ({ providerMessageId, threadId }) => {
      const row = { eventId: actionId, leadId: `CE-${lead.id}`, sourceLeadId: lead.id, email: lead.email,
        company: cleanCompanyName(lead.company) || lead.company || '', eventType: 'booking_link_sent',
        occurredAt: new Date().toISOString(), subject, content: '',
        metadata: JSON.stringify({ actionId, action: AGENT_V2_QUALIFY_ACTION, senderInboxId: sender.id,
          gmailMessageId: providerMessageId, gmailThreadId: threadId || message.threadId,
          inboundMessageId: message.messageId, recoveredAfterCheckpointFailure: true,
          recoveredBy: 'agent_v2_provider_reconciliation' }) };
      await recordColdCallActivityStrict(row); activities.push(row);
    },
    confirm: () => confirmReconciledReservation(actionId),
    markReconciliation: reason => markReservationReconciliationRequired(actionId, reason),
  } });
}

async function handlePositiveAutomation(lead, message, classification, activities, canonical = {},
  { decision = null, overlay: decidedOverlay, outboundObservationOk = false } = {}) {
  // Routes to human review and records that as this reply's execution.
  const routeToHuman = async ({ policy = null, effects = [] } = {}) => {
    if (policy) recordReplyPolicy(decision, { action: REPLY_RESPONSE_ACTION.HUMAN_REVIEW, send: false, classification, ...policy });
    const routed = await handleNeedsHuman(lead, message.fromAddr);
    recordReplyExecution(decision, { ...executionForRoute(REPLY_ROUTE.NEEDS_HUMAN, routed), effects });
    return routed;
  };
  const priorPending = process.env[AGENT_V2_EXECUTION_FLAG] === 'true'
    && isStaffingCampaign(lead)
    ? pendingDecisionFor(activities, message.messageId, lead.id) : null;
  const priorDelivery = priorPending && confirmedQualificationActivity(activities,
    lead.id, message.messageId, message.senderInboxId);
  if (priorDelivery) {
    recordReplyPolicy(decision, { action: AGENT_V2_QUALIFY_ACTION, send: true,
      reason: 'previous qualification delivery confirmed by the activity ledger',
      source: REPLY_POLICY_SOURCE.STAFFING_GUARD, classification: priorPending.finalClassification });
    let reservation;
    try { reservation = await getOutboundReservation(responseActionId(lead.id,
      message.messageId, AGENT_V2_QUALIFY_ACTION)); } catch (_) { /* fail closed */ }
    if (reservation?.status !== SEND_RESERVATION_STATUS.CONFIRMED
      || !reservation.providerMessageId
      || reservation.actionId !== responseActionId(lead.id, message.messageId, AGENT_V2_QUALIFY_ACTION)
      || reservation.leadId !== lead.id || reservation.actionType !== 'gmail_warm_reply'
      || reservation.provider !== 'gmail') {
      const routed = await handleNeedsHuman(lead, message.fromAddr);
      recordReplyExecution(decision, { executedAction: null,
        status: REPLY_EXECUTION_STATUS.FAILED, code: 'agent_v2_reservation_reconciliation_required',
        fallbackAction: REPLY_RESPONSE_ACTION.HUMAN_REVIEW });
      return routed;
    }
    recordReplyExecution(decision, { executedAction: AGENT_V2_QUALIFY_ACTION,
      status: REPLY_EXECUTION_STATUS.ALREADY_SENT, code: 'prior_agent_v2_delivery_confirmed' });
    return { delivered: true, alreadyCheckpointed: true };
  }
  const unrouted = unroutedReplyDecision(lead);
  if (unrouted) {
    return routeToHuman({ policy: { reason: unrouted.reason, source: REPLY_POLICY_SOURCE.STAFFING_GUARD } });
  }
  const replyText = stripQuotedReply(message.body || message.snippet || '');
  const staffing = classifyStaffingReply(replyText, lead);
  if (staffing.promote === false) {
    await queueDraft(lead, { mode: 'draft', body: staffing.clarification || '', reason: staffing.reason, confidence: 0 });
    return routeToHuman({
      policy: { reason: staffing.reason, source: REPLY_POLICY_SOURCE.STAFFING_GUARD },
      effects: [REPLY_EFFECT.DRAFT_QUEUED],
    });
  }
  // The reply pass already applied the staffing overlay when it built this
  // message's decision. Reuse that result rather than classifying the message
  // a second time, so the policy below sees the classification the decision
  // records. Only a caller without a decision recomputes it.
  const overlay = decidedOverlay !== undefined
    ? decidedOverlay
    : (isStaffingCampaign(lead)
      ? overlayStaffingReplyClassification({ text: replyText, lead, classification, canonical })
      : null);
  const effectiveClassification = overlay?.classification || classification;
  const effectiveCanonical = overlay?.canonical || canonical;
  if (overlay?.notesTag) {
    const rowNum = await resolveRow(lead.id);
    if (rowNum) {
      const notes = prependNote(lead.notes, overlay.notesTag);
      lead.notes = notes;
      await applyLeadChange(lead.id, { notes }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    }
  }
  let offer;
  try { offer = offerForLead(lead); } catch (_) {
    return routeToHuman({ policy: {
      reason: 'offer configuration unavailable for this lead', source: REPLY_POLICY_SOURCE.REPLY_RESPONSE_POLICY,
      classification: effectiveClassification,
    } });
  }
  let policy = decideReplyResponse({
    classification: effectiveClassification,
    canonical: effectiveCanonical,
    confidence: overlay?.confidence || numericConfidence({ classification: effectiveClassification, canonical: effectiveCanonical }),
    offer,
    text: replyText,
    family: familyForLead(lead),
    qualificationFit: overlay?.fit || '',
  });
  // Re-engagement Staffing Campaign: every automated response becomes human
  // review naming the next step ("more info": the demand count for the lead's
  // metro; "yes": book the call). The lead was already promoted as hot.
  policy = reengagementReplyPolicy(lead, policy, { intent: overlay?.intent || '' });
  // A staffing reply this conversation has already had is not sent again: a
  // qualified lead is not re-asked, and the information is not re-sent.
  const repeated = policy.send
    ? staffingRepeatReason(policy.action, staffingReplyHistory({ lead, activities }))
    : '';
  if (repeated) policy = { ...policy, action: REPLY_RESPONSE_ACTION.HUMAN_REVIEW, send: false, reason: repeated };
  // The auto-send score is not a classification confidence: it is the staffing
  // overlay's marker score when the overlay set one, otherwise a score derived
  // from the rule classifier's signals. Both are compared with the same floor.
  recordReplyPolicy(decision, {
    action: policy.action, send: policy.send, reason: policy.reason, classification: effectiveClassification,
    source: repeated ? REPLY_POLICY_SOURCE.STAFFING_GUARD : REPLY_POLICY_SOURCE.REPLY_RESPONSE_POLICY,
    confidence: policy.confidence,
    confidenceSource: overlay?.confidence ? 'staffing_overlay' : 'rule_signals', floor: POSITIVE_AUTOSEND_FLOOR,
  });
  if (!policy.send) {
    if (policy.action === REPLY_RESPONSE_ACTION.HUMAN_REVIEW) {
      await queueDraft(lead, {
        mode: 'draft', body: '', reason: policy.reason, confidence: policy.confidence || 0,
      });
    }
    return routeToHuman({
      effects: policy.action === REPLY_RESPONSE_ACTION.HUMAN_REVIEW ? [REPLY_EFFECT.DRAFT_QUEUED] : [],
    });
  }
  if (inboundWarmReplyAlreadySent(activities, message.messageId)) {
    recordReplyExecution(decision, {
      executedAction: policy.action, status: REPLY_EXECUTION_STATUS.ALREADY_SENT, code: 'inbound_already_answered',
    });
    return { delivered: true, alreadyCheckpointed: true };
  }
  const body = warmResponse({ action: policy.action, lead, offer });
  const subject = /^re:/i.test(message.subject || '') ? message.subject : `Re: ${message.subject || 'your reply'}`;
  // A person who replied by hand owns a staffing conversation: the automated
  // reply is held as a draft, exactly as the question auto-answer is.
  const humanHold = isStaffingReplyContext({ family: familyForLead(lead), offer })
    ? staffingHumanTouchBlock({ lead, activities, outboundObservationOk })
    : null;
  if (humanHold) {
    await queueDraft(lead, {
      mode: 'draft', body, reason: `${policy.reason} — held: ${humanHold.reason}`, confidence: policy.confidence || 0,
    });
    await handleNeedsHuman(lead, message.fromAddr);
    recordReplyExecution(decision, {
      executedAction: null, status: REPLY_EXECUTION_STATUS.BLOCKED, code: humanHold.code, reason: humanHold.reason,
      fallbackAction: REPLY_RESPONSE_ACTION.HUMAN_REVIEW, effects: [REPLY_EFFECT.DRAFT_QUEUED],
    });
    return { delivered: false, code: humanHold.code, reason: humanHold.reason };
  }
  // Agent v2 executes ONLY inside the canary (agent-v2-canary.js): configured
  // flag, live kill switch armed, today's cap open, and a first, fresh,
  // genuine-human ScaleLab staffing reply on primary that the deterministic
  // policy would answer with the qualification question. Every other message
  // takes the legacy path exactly as when execution is disabled.
  let agentV2Cutover = false;
  if (process.env[AGENT_V2_EXECUTION_FLAG] === 'true' && process.env.AGENT_V2_SHADOW_ENABLED === 'true') {
    const scope = canaryPreScope({ lead, message, policy, activities });
    let gate = scope.inScope ? null : scope.code;
    if (!gate) {
      const runtime = await readAgentV2KillSwitch();
      if (!runtime.readable || !runtime.armed) gate = runtime.code;
      else if (!canaryCapVerdict(activities, { messageId: message.messageId }).allowed) gate = 'canary_daily_cap';
    }
    agentV2Cutover = !gate;
    console.log(JSON.stringify({ event: 'agent_v2_canary_route', lead_id: lead.id, message_id: message.messageId,
      canary: agentV2Cutover, reason: gate || 'in_scope' }));
  }
  // Tracked staffing landing link for AUTOMATED delivery only. Every draft
  // (above, and on an Agent v2 hold below) keeps the plain URL in `body`, and
  // the Agent v2 branch is untouched.
  const landingPlan = agentV2Cutover ? null : staffingWarmReplyLandingPlan({
    lead, inboundMessageId: message.messageId, action: policy.action, activities,
  });
  const deliveryBody = landingPlan?.tracked
    ? warmResponse({ action: policy.action, lead, offer, landingPageUrl: landingPlan.url }) : body;
  const delivered = agentV2Cutover
    ? await deliverAgentV2Qualification({ lead, message, activities, decision,
      outboundObservationOk, subject })
    : await deliverHardenedWarmReply({ lead, message, action: policy.action, body: deliveryBody, subject, activities,
      classification: effectiveClassification, replyDecisionId: decision?.decisionId || '', landingPlan });
  recordReplyExecution(decision, executionForDelivery(policy.action, delivered));
  if (!delivered.delivered) {
    if (agentV2Cutover && !delivered.reconciliationRequired) {
      await queueDraft(lead, { mode: 'draft', body,
        reason: `Agent v2 execution held: ${delivered.code}`, confidence: policy.confidence || 0 });
      addReplyEffect(decision, REPLY_EFFECT.DRAFT_QUEUED);
    }
    await handleNeedsHuman(lead, message.fromAddr);
    return delivered;
  }
  const staffingNotes = notesForStaffingWarmAction(policy.action);
  if (staffingNotes.length) {
    const rowNum = await resolveRow(lead.id);
    if (rowNum) {
      let notes = lead.notes;
      for (const tag of staffingNotes) notes = prependNote(notes, tag);
      lead.notes = notes;
      await applyLeadChange(lead.id, {
        stage: 'Replied', emailStatus: 'replied', notes,
      }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    }
  }
  return delivered;
}

async function handleTimingReply(lead, message, replyText, recontactAt, allLeads, activities) {
  const at = new Date(recontactAt);
  const dated = Number.isFinite(at.getTime()) && at.getTime() > Date.now();
  const rowNum = await resolveRow(lead.id);
  if (!rowNum) {
    console.warn(`[handleTimingReply] lead ${lead.id} (${lead.email}) no longer in sheet — skipping write.`);
    return { skipped: 'lead_row_missing' };
  }
  const notes = String(lead.notes || '');
  if (/\[REPLY:\s*Timing/i.test(notes) && String(lead.emailStatus) === 'replied') {
    console.log(`  ⏳ ${lead.company} — already on timing hold`);
    return { scheduled: dated, recontactAt: dated ? at.toISOString() : null };
  }
  if (dated) {
    const boardId = await upsertColdCallLeadFromEvent(lead, 'follow_up',
      `Prospect requested recontact at ${at.toISOString()}.`, {
        trigger: PROMOTION_TRIGGER.TIMING_REPLY, recontactAt: at.toISOString(),
        coldEmailTwinCount: coldEmailTwinCount(allLeads, lead.email),
      });
    if (boardId) {
      const eventId = automaticEnrollmentEventId(boardId, 'timing_recontact_v1', at.toISOString());
      if (!activities.some(row => row.eventId === eventId)) {
        const row = { eventId, leadId: boardId, sourceLeadId: lead.id, email: lead.email,
          company: cleanCompanyName(lead.company) || lead.company || '', eventType: SEQUENCE_EVENTS.ENROLLED,
          occurredAt: message.occurredAt || new Date().toISOString(), subject: '', content: '',
          metadata: JSON.stringify({ sequenceId: 'timing_recontact_v1', recontactAt: at.toISOString(),
            enrollmentMode: 'automatic', authorization: 'prospect_stated_date',
            senderInboxId: message.senderInboxId, gmailThreadId: message.threadId,
            sourceReplyMessageId: message.messageId,
            staffingFunnel: familyForLead(lead) === 'industrial_staffing' ? 'staffing_not_now' : undefined }) };
        await recordColdCallActivityStrict(row); activities.push(row);
      }
    }
  }
  const evidence = String(replyText || message.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 280);
  const marker = dated
    ? `[REPLY: Timing — recontact ${at.toISOString()}]`
    : '[REPLY: Timing — hold for human review]';
  let nextNotes = /\[REPLY:\s*Timing/i.test(notes) ? notes : prependNote(notes, evidence ? `${marker} ${evidence}` : marker);
  nextNotes = applyHoldToNotes(nextNotes);
  if (dated) nextNotes = applyResumeToNotes(nextNotes, at.toISOString());
  await applyLeadChange(lead.id, {
    stage: 'Review', emailStatus: 'replied', notes: nextNotes,
  }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
  lead.stage = 'Review';
  lead.emailStatus = 'replied';
  lead.notes = nextNotes;
  return { scheduled: dated, recontactAt: dated ? at.toISOString() : null };
}

async function writeLateReplyNotes(lead, notes) {
  const rowNum = await resolveRow(lead.id);
  if (!rowNum) throw new Error(`lead ${lead.id} disappeared before late-reply note write`);
  await applyLeadChange(lead.id, { notes }, { row: rowNum, sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
}

// Once-daily, bounded watcher for completed sequences. It performs no mailbox
// search, no stage/status/timestamp writes, and has no path to sendEmail.
async function runLateReplyCheckPass(leads, activitiesForCycle = null) {
  if (!LATE_REPLY_CHECK) return;
  if (DRY_RUN) {
    console.log('[LateReply] Dry run — terminal watcher skipped (no classification or writes).');
    return;
  }

  const activities = activitiesForCycle || await withAuth(readColdCallActivities);
  const plan = selectLateReplyCandidates(leads, activities, {
    lookbackDays: LATE_REPLY_LOOKBACK_DAYS,
    batchLimit: LATE_REPLY_BATCH_LIMIT,
    suppressedEmails: SUPPRESSED_EMAILS,
  });
  console.log(`[LateReply] ${plan.stats.terminal} terminal · ${plan.stats.insideLookback} inside ${plan.lookbackDays}d · ${plan.stats.usableIdentity} with Gmail identity · ${plan.candidates.length}/${plan.stats.eligible} checking`);
  if (!plan.candidates.length) return;
  if (!GMAIL_LATE_REPLY_THREAD_SCAN) {
    console.log('[LateReply] Gmail thread scan retired from the high-frequency path; inbound is owned by the history observer');
    return;
  }
  if (GMAIL_SENDERS.some(sender => shouldSkipOptionalGmail(sender.id, 'late_reply'))) {
    console.log('[LateReply] skipped — mailbox is in shared Gmail backoff');
    return;
  }

  const eventIds = existingLateReplyEventIds(activities);
  let recorded = 0;
  const classes = {};
  for (const { lead, outbound } of plan.candidates) {
    const messages = await withAuth(() => getLateReplyMessages(lead, outbound));
    for (const message of messages) {
      const result = await processLateReply({
        lead, outbound,
        message,
        classify: classifyReply,
        existingEventIds: eventIds,
        writeNotes: (target, notes) => withAuth(() => writeLateReplyNotes(target, notes)),
        addSuppression: (target, reason = 'unsubscribe') => withAuth(() => addSuppression(target.email, reason, target.company, 'late-reply-auto')),
        recordActivity: activity => withAuth(() => recordColdCallActivityStrict(activity)),
      });
      if (result.status !== 'recorded') continue;
      try {
        await evaluateStaffingConversationShadow({
          lead, message, replyText: message.body || message.snippet || '',
          activities, leads,
          productionClassification: result.classification,
          persistEvent: event => withAuth(() => recordMailboxActivity(event)),
        });
      } catch (error) {
        console.warn(`[staffing-shadow] late-reply failed closed: ${error.message}`);
      }
      if (result.classification === 'INTERESTED' || result.classification === 'MEETING_REQUEST') {
        const coldCallLeadId = await withAuth(() => upsertColdCallLeadFromEvent(
          lead, 'hot', 'Auto-promoted from a canonical late positive reply.',
          { trigger: PROMOTION_TRIGGER.LATE_POSITIVE_REPLY, coldEmailTwinCount: coldEmailTwinCount(leads, lead.email) },
        ));
        if (coldCallLeadId) {
          const heldNotes = applyHoldToNotes(lead.notes || '');
          if (heldNotes !== lead.notes) {
            await withAuth(() => writeLateReplyNotes(lead, heldNotes));
            lead.notes = heldNotes;
          }
          await withAuth(() => recordColdCallActivityStrict({
            eventId: `promotion:${result.activity.eventId}:hot`,
            leadId: coldCallLeadId, sourceLeadId: lead.id, email: lead.email,
            company: cleanCompanyName(lead.company) || lead.company || '',
            eventType: 'pipeline_promoted', occurredAt: result.activity.occurredAt,
            subject: 'Promoted to Hot — late positive reply', content: '',
            metadata: JSON.stringify({
              fromStage: '', toStage: 'hot', trigger: 'late_positive_reply', sourceEventId: result.activity.eventId,
              ...promotionAttribution((JSON.parse(result.activity.metadata || '{}').replyTouch || {})),
            }),
          }));
        }
      }
      recorded++;
      classes[result.classification] = (classes[result.classification] || 0) + 1;
      console.log(`  ↩ Late reply from ${lead.email} — ${result.classification} (human review; automation remains stopped)`);
    }
  }
  const breakdown = Object.entries(classes).map(([key, count]) => `${count} ${key}`).join(' · ');
  console.log(`[LateReply] ${recorded} new late repl${recorded === 1 ? 'y' : 'ies'} recorded${breakdown ? ` · ${breakdown}` : ''}`);
}

// ── BOUNCE-CHECK PASS ─────────────────────────────────────────────────────────

// Bounce/NDR subject lines seen across providers.
//   Gmail      → "Delivery Status Notification (Failure)" / "Address not found"
//   Office365  → "Undeliverable: <subject>"
//   Exchange   → "Delivery has failed to these recipients or groups"
//   Postfix    → "Undelivered Mail Returned to Sender"  (NOT "Undeliverable"!)
//   Sendmail   → "Returned mail: see transcript for details"
//   qmail      → "failure notice"
//   Exim/cPanel→ "Mail delivery failed: returning message to sender"
const BOUNCE_SUBJECTS = [
  'Undeliverable',
  'Undelivered',
  'Delivery Status Notification',
  'Delivery has failed',
  'Mail delivery failed',
  'Returned mail',
  'failure notice',
  'returning message to sender',
  'Message blocked',
  'Address not found',
];

// Recipient-invalid vs delay vs sender-authentication: integrations/delivery-status.js.
// Only recipient_invalid closes the lead; a delay notice or an SPF/DKIM/DMARC
// rejection of our own domain never does.

// Detects a PERMANENT bounce for this lead from any provider.
// Returns true (permanent bounce), false (no bounce / transient delay only),
// null (API error — fail closed, caller leaves the lead active).
async function checkForBounce(lead) {
  if (!lead.lastEmailedAt || !isValidEmail(lead.email)) return false;
  try {
    const afterSec  = Math.floor(new Date(lead.lastEmailedAt).getTime() / 1000);
    const safeEmail = lead.email.trim().replace(/^[^a-zA-Z0-9]+/, '');
    if (!safeEmail || !safeEmail.includes('@')) return false;
    const lowerEmail = safeEmail.toLowerCase();
    const sender = senderForPersistedLead(lead);
    const mailbox = gmailForSender(sender, { feature: 'bounce_check' });

    // Two nets, unioned by message id:
    //   subject net — known NDR subjects from any sender;
    //   sender net  — anything from a mailer-daemon/postmaster mentioning the
    //                 address, catching NDR subjects we've never seen (other
    //                 languages, exotic MTAs). False positives are gated below
    //                 by the address-in-body and permanent-failure checks.
    // includeSpamTrash on both: Gmail files forged-looking daemon mail to Spam,
    // and messages.list excludes Spam/Trash by default (verified 2026-07-16).
    const subjectQuery = BOUNCE_SUBJECTS.map(s => `"${s}"`).join(' OR ');
    const [bySubject, bySender] = await Promise.all([
      mailbox.users.messages.list({
        userId:     'me',
        q:          `after:${afterSec} "${safeEmail}" subject:(${subjectQuery})`,
        maxResults: 5,
        includeSpamTrash: true,
      }),
      mailbox.users.messages.list({
        userId:     'me',
        q:          `from:(mailer-daemon OR postmaster) "${safeEmail}" after:${afterSec}`,
        maxResults: 5,
        includeSpamTrash: true,
      }),
    ]);
    const ids = new Set([
      ...(bySubject.data.messages || []).map(m => m.id),
      ...(bySender.data.messages  || []).map(m => m.id),
    ]);
    if (!ids.size) return false;

    for (const id of ids) {
      const full = await mailbox.users.messages.get({ userId: 'me', id, format: 'full' });
      // All text parts, including message/delivery-status — some NDRs carry the
      // failed address only in the machine-readable part.
      const body = extractAllText(full.data.payload).toLowerCase();
      // Broad matches can hit unrelated NDRs — require the lead's own
      // address in the body before trusting it.
      if (!gmailMailboxObserver.bounceMentionsRecipient(body, lowerEmail)) continue;
      const verdict = classifyDeliveryStatus(full.data.payload, { recipient: lowerEmail,
        subject: gmailMailboxObserver.headerValue(full.data.payload, 'Subject') });
      if (tenantOf(lead) === DEFAULT_CLIENT_ID ? verdict.legacyBounce : verdict.suppress) return true;
      if (verdict.category !== DELIVERY_CLASS.UNKNOWN) {
        console.log(`  ⏳ ${lead.email} — ${verdict.category}, not marking bounced`);
      }
    }
    return false;
  } catch (e) {
    console.warn(`[BounceCheck] API error for ${lead.email}: ${e.message}`);
    return null;
  }
}

// Bounce-check pass: the observer's committed delivery events become lead state.
// mailbox-observation-events.js records email_bounced / email_delivery_failed
// rows and suppresses hard bounces, but never writes a lead (by design). This
// pass reads those rows from the cycle's ledger, which includes the rows the
// reply pass just committed, and applies delivery-lead-outcome.js: a [BOUNCED]
// or [DELIVERY BLOCKED] note, emailStatus done, Stage Done only from an
// automation stage. It suppresses nothing: the observer suppressed every hard
// bounce, and a policy refusal suppresses nothing. A check-only pass writes
// everything outstanding; a send run writes a few, so a backlog never delays
// its sends. Every write is compare-and-set against this cycle's lead.
const BOUNCE_LEAD_WRITES_PER_CHECK = 200;
const BOUNCE_LEAD_WRITES_PER_SEND_RUN = 10;
const OFFBOARDED_CLIENT_IDS = offboardedClientIds();

// An offboarded client's lead, or one whose owner cannot be resolved, takes the
// note alone: its stage and status are history, not live sequence state.
function deliveryOutcomeNoteOnly(lead) {
  const owner = resolveLeadClient(lead);
  return !owner.ok || OFFBOARDED_CLIENT_IDS.has(owner.clientId);
}

async function runBounceCheckPass(leads, activities = []) {
  const plans = planDeliveryLeadOutcomes({ leads, activities, noteOnly: deliveryOutcomeNoteOnly });
  if (!plans.length) {
    console.log('[BounceCheck] 0 unrecorded bounces / 0 unrecorded delivery blocks in the observer ledger\n');
    return;
  }
  const limit = CHECK_ONLY ? BOUNCE_LEAD_WRITES_PER_CHECK : BOUNCE_LEAD_WRITES_PER_SEND_RUN;
  const batch = plans.slice(0, limit);
  const deferred = plans.length - batch.length;
  const describe = plan => `${plan.leadId} ${plan.tag} via ${plan.senderInboxId || 'unknown inbox'} `
    + `(${plan.deliveryClass}${plan.enhancedCode ? ` ${plan.enhancedCode}` : ''}) `
    + `${plan.from.stage || '-'}/${plan.from.emailStatus || '-'} -> ${plan.to.stage || '-'}/${plan.to.emailStatus || '-'}`;
  if (DRY_RUN) {
    for (const plan of batch) console.log(`  ⚠ [dry-run] ${describe(plan)}`);
    console.log(`[BounceCheck] [dry-run] ${batch.length} of ${plans.length} lead write(s) planned; nothing written\n`);
    return;
  }

  // A failure here is logged and retried next pass: lead bookkeeping must never
  // stop a run (the observer already suppressed and recorded every failure).
  const results = await withAuth(async () => {
    // One column read resolves every row; a lead that is not exactly one
    // ColdEmail row is reported and retried next pass, never guessed.
    const column = await sheets().spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: `${SHEET_NAME}!A:A` });
    const rowsById = new Map();
    (column.data.values || []).forEach((cells, index) => {
      if (index > 0 && cells[0]) rowsById.set(cells[0], [...(rowsById.get(cells[0]) || []), index + 1]);
    });
    const resolvable = batch.filter(plan => (rowsById.get(plan.leadId) || []).length === 1);
    const unresolved = batch.filter(plan => !resolvable.includes(plan))
      .map(plan => ({ leadId: plan.leadId, status: 'failed', reason: 'lead is not exactly one ColdEmail row' }));
    if (!resolvable.length) return unresolved;
    const written = await applyLeadChanges(resolvable.map(plan => ({
      leadId: plan.leadId, patch: plan.patch, row: rowsById.get(plan.leadId)[0], expectedState: plan.expectedState,
    })), { sheetsClient: sheets(), spreadsheetId: SPREADSHEET_ID });
    return [...unresolved, ...written.results];
  }).catch(error => {
    console.error(`[BounceCheck] lead writes failed, retried next pass: ${(error && error.message) || error}`);
    return batch.map(plan => ({ leadId: plan.leadId, status: 'failed', reason: 'write pass failed' }));
  });

  const byLead = new Map(leads.map(lead => [lead.id, lead]));
  const statusOf = new Map(results.map(result => [result.leadId, result]));
  const landed = batch.filter(plan => ['succeeded', 'unchanged'].includes(statusOf.get(plan.leadId)?.status));
  for (const plan of landed) {
    // Follow-up selection later in this run reads the same objects.
    const lead = byLead.get(plan.leadId);
    if (lead) Object.assign(lead, plan.patch);
  }
  // A recorded lead is printed once (it is never planned again). A lead that
  // could not be written is retried every pass, so failures are summarised.
  for (const plan of landed) console.log(`  ⚠ ${describe(plan)}`);
  const failed = batch.filter(plan => !landed.includes(plan));
  const failedBy = new Map();
  for (const plan of failed) {
    const result = statusOf.get(plan.leadId) || {};
    const key = `${result.status || 'failed'} — ${result.reason || 'no result'}`;
    failedBy.set(key, [...(failedBy.get(key) || []), plan.leadId]);
  }
  for (const [reason, ids] of failedBy) {
    console.warn(`[BounceCheck] ${ids.length} not written (${reason}): ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ', …' : ''}`);
  }
  const count = (list, outcome) => list.filter(plan => plan.outcome === outcome).length;
  console.log(`[BounceCheck] ${count(landed, 'bounced')} bounce(s) and ${count(landed, 'delivery_blocked')} delivery block(s) `
    + `recorded on leads (${landed.filter(plan => plan.patch.stage === 'Done').length} moved to Done); `
    + `${failed.length} not written; ${deferred} left for the next check-only pass\n`);
}

// ── SELECTION ─────────────────────────────────────────────────────────────────

function isValidEmail(e) {
  return typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim());
}

// Hard suppression: a lead whose notes carry one of these tags must NEVER be
// emailed again, regardless of stage, status, or how it re-entered a batch.
// '[BOUNCED' is a deliberate prefix — it matches both '[BOUNCED]' (agent) and
// '[BOUNCED - manual cleanup]' (mark-bounced.js). Checked immediately before
// every send as a last line of defense; selection filters are the first line.
// [MANUAL HOLD] is written by the CRM when a lead is moved into a human-owned
// or terminal stage (Hot / Call Booked / Closed Won / Closed Lost). Adding it
// here is the entire agent-side change: suppressionReason() is the single guard
// every send loop already calls, so one tag closes new sends, warm follow-ups,
// standard follow-ups, intent emails and auto-answers at once.
// This can only ever REMOVE a lead from a send — it can never cause one.
const MANUAL_HOLD_TAG = '[MANUAL HOLD]';
// The tag list itself now lives in pipeline-state as SEND_SUPPRESSION_TAGS,
// beside the rule that reads it, so there is exactly one copy for the sender
// and the health checker to share.

// ── GLOBAL SUPPRESSION LIST (durable, keyed by email) ─────────────────────────
// The per-row notes tag above is fragile: delete the row (manual cleanup, a
// re-scrape churn) and the opt-out is gone, so a later re-import of the same
// address re-enters as sendable — a CASL violation. The Suppression tab is the
// durable record: keyed by EMAIL, it survives row deletion and is checked at
// BOTH import (server.js) and send (here). Every suppression origin
// (auto-unsubscribe, auto-bounce, manual dashboard unsubscribe) writes to it.
const SUPPRESSION_SHEET = 'Suppression';
const SUPPRESSION_HEADER = ['email', 'reason', 'company', 'suppressedAt', 'source'];
let SUPPRESSED_EMAILS = new Set();   // populated by loadSuppressionList() at run() start
let suppressionSheetReady = false;

const normEmail = e => (e || '').toLowerCase().trim();

async function ensureSuppressionSheet() {
  if (suppressionSheetReady) return;
  const s  = sheets();
  const ss = await s.spreadsheets.get({ spreadsheetId: SPREADSHEET_ID });
  if (ss.data.sheets.find(sh => sh.properties.title === SUPPRESSION_SHEET)) {
    suppressionSheetReady = true;
    return;
  }
  await s.spreadsheets.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: { requests: [{ addSheet: { properties: { title: SUPPRESSION_SHEET } } }] },
  });
  await s.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A1`,
    valueInputOption: 'RAW', requestBody: { values: [SUPPRESSION_HEADER] },
  });
  suppressionSheetReady = true;
  console.log('[Suppression] tab created with headers');
}

// Reads the tab into SUPPRESSED_EMAILS. Tolerant: a missing tab just yields an
// empty set (nothing is ever un-suppressed by a read failure).
async function loadSuppressionList(rowsOverride = null) {
  try {
    const rows = rowsOverride || (await sheets().spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A:A`,
    })).data.values || [];
    SUPPRESSED_EMAILS = new Set(rows.slice(1).map(row => normEmail(row[0])).filter(Boolean));
    console.log(`[Suppression] loaded ${SUPPRESSED_EMAILS.size} suppressed email(s)`);
  } catch (e) {
    // Suppression uncertainty can only remove permission to send. Treating a
    // quota failure as an empty list silently re-enables opted-out addresses.
    throw new Error(`suppression list unavailable; refusing send-capable run: ${e.message}`);
  }
}

// Appends an email to the durable tab (and the in-memory set). Idempotent: an
// email already present is not re-appended. No-op in DRY_RUN.
async function addSuppression(email, reason, company, source) {
  const e = normEmail(email);
  if (!e || SUPPRESSED_EMAILS.has(e)) return;
  SUPPRESSED_EMAILS.add(e);
  if (DRY_RUN) return;
  await sheets().spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A:E`,
    valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [[e, reason || '', cleanCompanyName(company) || company || '', new Date().toISOString(), source || '']] },
  });
  console.log(`[Suppression] + ${e} (${reason})`);
}

// Observer-planned suppression, routed by scope. Unsubscribe and bounce are
// global for every client. A negative reply is global for the default client
// (unchanged) and client-scoped for a managed client whose policy says so —
// it is never widened to global. If the client entry cannot be written the
// lead row still carries its sticky reply tag; the failure is logged for an
// operator rather than thrown, so the mailbox cursor is not held back.
async function routeObserverSuppression(item, leads = []) {
  if (item.scaleLabLeadId) {
    const lead = leads.find(candidate => candidate.id === item.scaleLabLeadId);
    if (!scaleLabOwner(lead) || normEmail(lead.email) !== normEmail(item.email)) throw new Error('ScaleLab suppression identity changed');
    const hasEntry = async () => {
      const response = await sheets().spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID, range: `${SUPPRESSION_SHEET}!A:A`,
      });
      return (response.data.values || []).slice(1).some(row => normEmail(row[0]) === normEmail(item.email));
    };
    if (!(await hasEntry())) {
      SUPPRESSED_EMAILS.delete(normEmail(item.email));
      try { await addSuppression(item.email, item.reason, item.company, 'scalelab-reply-observer'); }
      catch (error) { if (!(await hasEntry())) throw error; }
      if (!(await hasEntry())) throw new Error('ScaleLab suppression commitment not verified');
    }
    SUPPRESSED_EMAILS.add(normEmail(item.email));
    return;
  }
  if (item.reason === 'not_interested') {
    const lead = leads.find(candidate => normEmail(candidate.email) === normEmail(item.email));
    const owner = lead ? resolveLeadClient(lead) : null;
    if (owner?.ok && getManagedClient(owner.clientId).replyPolicy.negativeReplySuppressionScope === 'client') {
      const store = getLedgerStore();
      try {
        if (!store.enabled) throw new Error('client ledger store is not enabled');
        await store.addClientSuppression(buildClientSuppression({
          clientId: owner.clientId, matchType: 'email', value: item.email, reason: 'not_interested', source: 'gmail-observer',
        }));
        console.log(JSON.stringify({ event: 'client_suppression_added', client_id: owner.clientId, lead_id: lead.id, source: 'gmail-observer' }));
      } catch (error) {
        console.error(JSON.stringify({ event: 'client_suppression_write_failed', client_id: owner.clientId, lead_id: lead.id, source: 'gmail-observer', error: error.message }));
      }
      return;
    }
  }
  return addSuppression(item.email, item.reason, item.company, 'gmail-observer');
}

// A lead must not be emailed if EITHER its notes carry a suppression tag OR its
// address is on the global suppression list (survives row deletion / re-import).
// Delegates to the canonical definition in pipeline-state. The rule itself is
// unchanged — moving it out means the health checker can ask the SAME function
// the sender asks, instead of reimplementing it and quietly disagreeing.
function suppressionReason(lead) {
  const staffingBlocked = staffingSendBlockReason(lead);
  if (staffingBlocked) return staffingBlocked;
  return sendSuppressionReason(lead, { suppressedEmails: SUPPRESSED_EMAILS });
}

/**
 * THE send gate. Every provider call passes through here.
 *
 * The sender no longer keeps its own opinion about eligibility: it asks the
 * shared ownership model and refuses anything that is not positively a
 * permitted cold send. Fails CLOSED — an unrecognised state is a refusal, not
 * a default-allow.
 *
 * Board and activity context is not loaded in the send pass, so the verdict
 * here is the lead-level one: identity, terminal stage, suppression, MANUAL
 * HOLD and pipeline promotion. Reply- and meeting-owned leads are already
 * excluded upstream, because runReplyCheckPass moves them off `emailed`.
 */
// How far back the outbound observation looks each cycle. Idempotency is what
// guarantees correctness — this only bounds the work. A few days of overlap
// costs one extra list page and makes a missed cycle self-healing.
const OUR_ADDRESS_PATTERN = /scalelabai|tryscalelab|scalelabaiteam/i;
const HUMAN_OUTBOUND_LOOKBACK_DAYS = parseInt(process.env.HUMAN_OUTBOUND_LOOKBACK_DAYS || '3', 10);

/**
 * Observe manual Gmail replies and turn them into canonical activity.
 *
 * WHY THIS RUNS BEFORE SEND SELECTION
 *
 * Someone answers a prospect from their inbox at 09:00; the agent wakes at
 * 09:05. Without this pass the CRM has no idea the conversation moved, and
 * ownership happily reports the lead as ordinary cold cadence. Six such
 * messages existed in production while the CRM believed nobody had answered.
 * So observation happens first, its activities are persisted, and only then is
 * ownership derived — the send gate reasons about a mailbox that is current.
 *
 * COST: one messages.list, one metadata get per listed message, and one
 * threads.get per message that matched a lead. Never per CRM lead.
 *
 * Returns { ok } — a false result makes automated sends fail closed for the
 * rest of the cycle. Reply checks, bounce checks and the dashboard are
 * unaffected: a stale mailbox is a reason not to SEND, not a reason to stop
 * observing.
 */
async function runHumanOutboundPass(leads, activitiesForCycle, sender = null, { candidateOnly = false } = {}) {
  // The reply lane never reads sent mail: the send run beside it is still
  // recording its own sends. CHECK_ONLY already holds every send that the
  // outbound result could guard.
  if (REPLY_LANE) return { ok: true, written: 0, inspected: 0, skipped: 'reply_lane', senders: [] };
  if (!sender) {
    const results = [];
    for (const mailbox of observableSenders(GMAIL_SENDERS)) {
      results.push({ senderInboxId: mailbox.id, ...(await runHumanOutboundPass(leads, activitiesForCycle, mailbox, { candidateOnly })) });
    }
    return { ok: results.every(item => item.ok), written: results.reduce((n, item) => n + (item.written || 0), 0), senders: results };
  }
  if (!GMAIL_HUMAN_OUTBOUND_SCAN || shouldSkipOptionalGmail(sender.id, 'human_outbound')) {
    const skipped = !GMAIL_HUMAN_OUTBOUND_SCAN ? 'observer_owns_sent' : 'mailbox_backoff';
    console.log(`[HumanOutbound:${sender.id}] skipped Gmail scan (${skipped}) — incremental observer owns sent-mail detection`);
    return { ok: true, written: 0, inspected: 0, skipped };
  }
  const mailbox = gmailForSender(sender, { feature: 'human_outbound' });
  // Include proven historical conversations after exclusive reassignment.
  leads = mailboxLeadScope(leads, sender, activitiesForCycle || []);
  const leadsByEmail = new Map();
  for (const lead of leads) {
    const email = String(lead.email || '').trim().toLowerCase();
    if (email && !leadsByEmail.has(email)) leadsByEmail.set(email, lead);
  }
  const byId = new Map(leads.map(lead => [lead.id, lead]));
  const existingActivitiesByLead = new Map();
  const leadIdByThread = new Map();
  for (const row of activitiesForCycle || []) {
    const key = String(row.sourceLeadId || '').trim() || String(row.leadId || '').replace(/^CE-/, '').trim();
    if (!key) continue;
    const bucket = existingActivitiesByLead.get(key) || [];
    bucket.push(row);
    existingActivitiesByLead.set(key, bucket);
    try {
      const metadata = JSON.parse(row.metadata || '{}');
      const rowSender = String(metadata.senderInboxId || 'primary');
      if (rowSender !== sender.id) continue;
      const threadId = metadata.gmailThreadId;
      if (threadId && byId.has(key) && !leadIdByThread.has(threadId)) leadIdByThread.set(threadId, byId.get(key));
    } catch (_) { /* malformed metadata is health's problem, not this pass's */ }
  }

  const headerOf = (payload, name) =>
    ((payload && payload.headers) || []).find(h => h.name.toLowerCase() === name)?.value || '';
  const addressesOf = value => String(value || '').split(',')
    .map(part => { const m = /<([^>]+)>/.exec(part); return (m ? m[1] : part).trim().toLowerCase(); })
    .filter(Boolean);

  try {
    const recipientScope = [...leadsByEmail.keys()].map(email => `to:${email}`).join(' ');
    const listed = await mailbox.users.messages.list({
      userId: 'me',
      q: candidateOnly
        ? `in:sent newer_than:${HUMAN_OUTBOUND_LOOKBACK_DAYS}d {${recipientScope}}`
        : `in:sent newer_than:${HUMAN_OUTBOUND_LOOKBACK_DAYS}d`,
      maxResults: 200,
    });
    const messages = [];
    for (const stub of (listed.data.messages || [])) {
      const full = await mailbox.users.messages.get({
        userId: 'me', id: stub.id, format: 'metadata',
        metadataHeaders: ['To', 'Cc', 'Subject', 'Date'],
      });
      messages.push({
        id: full.data.id, threadId: full.data.threadId,
        to: [...addressesOf(headerOf(full.data.payload, 'to')), ...addressesOf(headerOf(full.data.payload, 'cc'))],
        subject: headerOf(full.data.payload, 'subject'),
        sentAt: new Date(Number(full.data.internalDate)).toISOString(),
      });
    }

    // Thread inbound evidence, resolved ONLY for messages that matched a lead.
    // Asked of Gmail rather than inferred from stored replies, so a lead with
    // no reconciled reply activity is still handled correctly.
    const threadsWithInbound = new Set();
    const candidateThreads = new Set();
    for (const message of messages) {
      const match = matchOutbound(message, { leadsByEmail, leadIdByThread });
      if (match.leadId && message.threadId) candidateThreads.add(message.threadId);
    }
    for (const threadId of candidateThreads) {
      try {
        const thread = await mailbox.users.threads.get({
          userId: 'me', id: threadId, format: 'metadata', metadataHeaders: ['From'],
        });
        const hasInbound = (thread.data.messages || []).some(m => {
          const from = addressesOf(headerOf(m.payload, 'from'))[0] || '';
          return from && !OUR_ADDRESS_PATTERN.test(from);
        });
        if (hasInbound) threadsWithInbound.add(threadId);
      } catch (_) { /* an unreadable thread simply yields no inbound evidence */ }
    }

    const report = planHumanOutboundIngestion(messages, {
      leadsByEmail, leadIdByThread, existingActivitiesByLead, threadsWithInbound,
    });
    const toWrite = report.plans.filter(plan => plan.outcome === 'proposed');
    for (const plan of toWrite) {
      plan.activity.metadata = { ...plan.activity.metadata, provider: 'gmail', senderInboxId: sender.id };
      await recordColdCallActivityStrict({
        ...plan.activity, metadata: JSON.stringify(plan.activity.metadata),
      });
      // Visible to ownership in THIS cycle, without a re-read.
      const bucket = existingActivitiesByLead.get(plan.leadId) || [];
      bucket.push({ ...plan.activity, metadata: JSON.stringify(plan.activity.metadata) });
      existingActivitiesByLead.set(plan.leadId, bucket);
      (activitiesForCycle || []).push({ ...plan.activity, metadata: JSON.stringify(plan.activity.metadata) });
    }
    console.log(`[HumanOutbound:${sender.id}] ${messages.length} sent message(s) in ${HUMAN_OUTBOUND_LOOKBACK_DAYS}d · `
      + `${toWrite.length} new human response(s) recorded · ${JSON.stringify(report.byOutcome)}`);
    return { ok: true, written: toWrite.length, inspected: messages.length };
  } catch (error) {
    console.error(`[HumanOutbound] observation FAILED (${error.message}) — automated sends fail closed this cycle`);
    return { ok: false, written: 0, error: error.message };
  }
}

function coldSendGate(lead, context = null) {
  // Without context the gate still runs, but it can only see lead-level state.
  // That was the original shape and it is not good enough: the audit could say
  // "blocked, this lead is in the pipeline" while the sender had no board to
  // look at. A pass that failed to read the board fails CLOSED rather than
  // quietly reverting to the weaker check.
  if (context && !context.boardAvailable) {
    return { ownership: null, verdict: { allowed: false,
      reason: 'pipeline context unavailable this pass — failing closed' } };
  }
  if (context && !context.outboundObservationOk) {
    return { ownership: null, verdict: { allowed: false,
      reason: 'manual outbound observation failed this pass — mailbox may be stale, failing closed' } };
  }
  if (context?.observationBySender) {
    // ONE definition of "which mailbox owns this lead". The send path resolves
    // it from delivered-message evidence (pinnedSenderId) and only then from
    // the queue assignment; this gate used to read the lead column alone. A
    // legacy row whose sender lives in its activities therefore had no mailbox
    // to look up, scored 'unavailable', and was refused as though Gmail were
    // stale while the observer was healthy the whole time. A sender conflict
    // resolves to nothing and fails closed, exactly as the send path does.
    let senderId = '';
    try {
      senderId = pinnedSenderId(lead, context.activitiesByLead?.get(String(lead.id || '')) || [])
        || String(lead.senderInboxId || '').trim();
    } catch (_) { senderId = ''; }
    const ready = Boolean(senderId && context.observationBySender.get(senderId) === true);
    const stored = context.observersBySender?.get(senderId) || {};
    const followUp = observerFollowUpVerdict({
      lead,
      senderResolved: Boolean(senderId),
      requireHealthyFirstTouch: Boolean(GMAIL_SENDERS.find(sender => sender.id === senderId)?.delegatedFromClientId),
      observer: {
        health: ready ? 'healthy' : (stored.health || 'unavailable'),
        checkpointAgeMinutes: ready ? (stored.checkpointAgeMinutes ?? 0) : (stored.checkpointAgeMinutes ?? null),
      },
      maxAgeMinutes: GMAIL_OBSERVER_FOLLOWUP_MAX_AGE_MINUTES,
    });
    if (!followUp.allowed) {
      if (followUp.blockedFollowUp) recordFollowUpBlocked(senderId || 'unresolved', lead.id, followUp.code);
      return { ownership: null, verdict: { allowed: false, reason: followUp.reason } };
    }
  }
  const leadId = String(lead.id || '');
  const boardLead = context
    ? (context.boardByLead.get(leadId)
      || context.boardByEmail.get(String(lead.email || '').trim().toLowerCase())
      || null)
    : null;
  const activities = context ? (context.activitiesByLead.get(leadId) || []) : [];
  const callState = boardLead
    ? deriveCallLifecycle(boardLead, { activities, now: new Date() })
    : null;
  const ownership = deriveAutomationOwnership(lead, {
    boardLead, activities, callState,
    // When we last answered the prospect: a manual reply observed moments ago
    // in this cycle, an automated warm reply, a recorded conversation or a
    // meeting. The same definition the CRM displays.
    humanTouchAt: latestResponseAt(activities),
    suppressionReason,
    sendingEnabled: SENDING_ENABLED,
    sequencesEnabled: STAGE_SEQUENCES_ENABLED,
    coldCadenceDue: true,   // the selector already proved cadence timing
  });
  return { ownership, verdict: mayColdSend(ownership) };
}

// Renders a staffing follow-up, or throws so the caller defers rather than
// falling back to ordinary cold copy.
// activities: this run's canonical rows. Step 2 carries the landing link, and
// its plan is pinned by the action's earlier attempts; deliverOrdinaryColdStep
// re-derives the same plan and compares the rendered body before any send.
function staffingFollowUpBody(lead, step, activities = []) {
  const landingPlan = staffingColdStepLandingPlan({ lead, step, activities });
  if (landingPlan?.status === LANDING_PLAN_STATUS.BLOCKED) throw new Error(`landing link blocked: ${landingPlan.reason}`);
  // The first touch after an OOO return opens with one line of context; the
  // same pure decision is re-derived in deliverOrdinaryColdStep.
  const oooResume = oooResumeCopy(lead, activities, { step });
  if (oooResume.refusal) throw new Error(oooResume.refusal);
  // `activities` lets Campaign 3 pin its copy version from the ledger.
  const resumeContext = { ...(oooResume.contextLine ? { oooResumeContext: true } : {}), activities };
  const email = renderStaffingEmail(lead, step, landingPlan?.tracked ? { landingPageUrl: landingPlan.url, ...resumeContext } : resumeContext);
  const bad = validateStaffingEmail(email, step);
  if (bad) throw new Error(bad);
  return email.body;
}

function coldFollowUpBlockReason(lead) {
  const archived = outreachBlockForLead(lead);
  if (archived) return archived.reason;
  // A managed client's explicit follow-up hold (e.g. a Jole thread whose next
  // touch would repeat a claim its evidence audit found false).
  const clientHold = isClientTemplateId(lead.emailTemplateId) ? clientFollowUpHold(lead) : '';
  if (clientHold) return clientHold;
  // A managed-client lead with a ledger meeting has left the cold sequence.
  const meetingHold = clientMeetingHoldReason(lead, CLIENT_MEETING_HOLDS);
  if (meetingHold) return meetingHold;
  const family = familyForLead(lead);
  if (family === CAMPAIGN_FAMILY.UNROUTED) return 'unknown or ambiguous niche';
  if (isManagedFamily(family) !== isClientTemplateId(lead.emailTemplateId)) return 'client template and campaign family disagree';
  if (family === CAMPAIGN_FAMILY.STAFFING && !isStaffingTemplateId(lead.emailTemplateId)) {
    return 'staffing lead missing staffing template';
  }
  if (family !== CAMPAIGN_FAMILY.STAFFING && isStaffingTemplateId(lead.emailTemplateId)) {
    return 'staffing template on a non-staffing lead';
  }
  if (!authoritativeProvider({
    lead, campaignProviders: CAMPAIGN_PROVIDERS, mappings: liveSmartleadMappings(lead),
  }).gmailAllowed) return 'provider is not Gmail';
  return '';
}

function selectQueued(leads) {
  // A managed client prepared for launch but not yet authorized to send has
  // queued leads by design; they are held as a group, one line per run, not
  // one warning per lead per window.
  const clientHeld = new Map();
  const personalizationHeld = new Map();
  const meetingHeld = new Map();
  const pausedCampaignHeld = new Map();
  const selected = leads.filter(l => {
    if (l.stage !== QUEUE_STAGE) return false;   // you queued it
    if (!isValidEmail(l.email)) return false;    // sendable address
    // Only never-touched leads may enter step 1. The previous check
    // (!== 'emailed') let terminal leads ('done', 'replied') re-enter the
    // sequence via a stage change alone — a bounced or unsubscribed lead
    // could be re-mailed with one dropdown click. Re-sending now requires
    // explicitly clearing emailStatus as well as re-queueing the stage.
    if (l.emailStatus !== '') return false;
    const routing = routedLeadReady(l);
    if (!routing.ok) {
      const client = tenantOf(l);
      if (routing.code === 'client_sending_disabled' && client && client !== DEFAULT_CLIENT_ID) {
        clientHeld.set(client, (clientHeld.get(client) || 0) + 1);
        return false;
      }
      const paused = PAUSED_QUEUE_GATES[routing.code];
      if (paused && !paused.queueBlock(l)) {
        pausedCampaignHeld.set(paused.label, { count: ((pausedCampaignHeld.get(paused.label) || {}).count || 0) + 1, reason: routing.reason });
        return false;
      }
      console.warn(`🧭 [routing] skipping queued lead ${l.email} (${l.company || l.id}) — ${routing.reason}`);
      return false;
    }
    // A managed client's lead whose personalization is held or unclassified
    // never starts its sequence. Skipped before any render, so no draft is
    // written for it on every run.
    if (isClientTemplateId(l.emailTemplateId) && clientSelectionHold(l)) {
      const client = tenantOf(l);
      personalizationHeld.set(client, (personalizationHeld.get(client) || 0) + 1);
      return false;
    }
    if (clientMeetingHoldReason(l, CLIENT_MEETING_HOLDS)) {
      const client = tenantOf(l);
      meetingHeld.set(client, (meetingHeld.get(client) || 0) + 1);
      return false;
    }
    // Global suppression list (durable, survives row deletion / re-import) —
    // first-line exclusion; suppressionReason() is the last-line guard at send.
    if (SUPPRESSED_EMAILS.has(normEmail(l.email))) {
      console.warn(`⊘ [suppressed] skipping queued lead ${l.email} (${l.company || l.id}) — on global suppression list`);
      return false;
    }
    // Junk check (same classifier as the import choke point): isValidEmail
    // accepts phone-bleed addresses like -687-1887x@gmail.com and third-party
    // tracking domains — legacy rows imported before the choke point existed
    // must not reach the send path.
    const verdict = classifyLeadEmail(l.email);
    if (verdict !== 'CLEAN') {
      console.warn(`🚮 [junk] skipping queued lead ${l.email} (${l.company || l.id}) — classified ${verdict}`);
      return false;
    }
    return true;
  });
  for (const [client, count] of clientHeld) {
    console.log(`[client-hold] ${count} queued ${client} lead(s) held: client sending is not authorized (CLIENT_SENDING_AUTHORIZED)`);
  }
  for (const [client, count] of personalizationHeld) {
    console.log(`[client-hold] ${count} queued ${client} lead(s) held: personalization is on hold or not classified`);
  }
  for (const [client, count] of meetingHeld) {
    console.log(`[client-hold] ${count} queued ${client} lead(s) held: a meeting is booked, or the meeting ledger is unreadable`);
  }
  for (const [label, { count, reason }] of pausedCampaignHeld) {
    console.log(`[campaign-hold] ${count} queued ${label} lead(s) held: queueing only, sending paused (${reason})`);
  }
  return selected;
}

function routedLeadCanUseCurrentSender(lead) {
  const routing = routedLeadReady(lead);
  return routing.ok;
}

// Phase 3: find leads that are due for a follow-up step.
// currentStep 1 → send step 2, currentStep 2 → send step 3. WHEN is decided
// only by isFollowUpDue (integrations/sequence-timing.js): Touch 2 at Touch 1
// + 3 days, Touch 3 at MAX(Touch 1 + 7 days, Touch 2 + 3 days).
function selectFollowUps(leads, activities = [], { now = Date.now(), quiet = false } = {}) {
  const meetingHeld = new Map();
  const due = leads.filter(l => {
    if (l.emailStatus !== 'emailed') return false;
    // A managed-client lead who booked a meeting gets no further cold touch.
    if (clientMeetingHoldReason(l, CLIENT_MEETING_HOLDS)) {
      const client = tenantOf(l);
      meetingHeld.set(client, (meetingHeld.get(client) || 0) + 1);
      return false;
    }
    // A lead with a recorded, never-delivered demo pair (retired voice demo)
    // stays out of ordinary cold cadence, as it always has.
    if (hasUndeliveredDemoPair(l, activities)) return false;
    // A lead that has left cold stages is no longer ordinary cold cadence,
    // whatever emailStatus still says. This filter used to read emailStatus and
    // never the stage, so Sparkle Dental Spa — ColdEmail stage "Promoted",
    // emailStatus "emailed", step 1, no MANUAL HOLD — stayed queued for an
    // automated cold follow-up while the CRM treated it as a live opportunity.
    // The hold remains a second, independent safety tag; this no longer depends
    // on anyone having remembered to add it.
    if (NON_COLD_STAGES.includes(String(l.stage || '').trim().toLowerCase())) return false;
    if (RETIRED_EMAIL_TEMPLATE_IDS.has(String(l.emailTemplateId || ''))) return false;
    const ownership = authoritativeProvider({
      lead: l, campaignProviders: CAMPAIGN_PROVIDERS, mappings: liveSmartleadMappings(l),
    });
    if (!ownership.gmailAllowed) return false;
    if (!isValidEmail(l.email)) return false;
    if (!routedLeadCanUseCurrentSender(l)) return false;
    // Steps outside 1..FOLLOW_UP_STEP_COUNT, an unparseable lastEmailedAt and
    // a next step the ledger already shows delivered are all "not due".
    return isFollowUpDue(l, now, { activities });
  });
  if (!quiet) for (const [client, count] of meetingHeld) {
    console.log(`[client-hold] ${count} ${client} follow-up(s) held: a meeting is booked, or the meeting ledger is unreadable`);
  }
  return oldestDueFirst(due, activities);
}

function countTodaySends(allLeads) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
  return allLeads.filter(l => {
    if (!l.lastEmailedAt) return false;
    const sentDay = new Date(l.lastEmailedAt).toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
    return sentDay === today;
  }).length;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── MAIN ──────────────────────────────────────────────────────────────────────

// Re-engagement Staffing Campaign journey (integrations/reengagement-staffing-send.js
// has the rules, reengagement-staffing-pass.js the attempt order). Not armed by
// default: REENGAGEMENT_STAFFING_LIVE, _INBOXES and _DAILY_SENDS are all unset,
// so it returns before reading anything. Its own final-gate purpose; never the
// V1 row's queue, step or sender.
async function runReengagementStaffingJourney(allLeads, {
  observationBySender = new Map(), activitiesForCycle = null, sendsBySender = null,
  quotaState = { globalCount: 0 }, windowQuota = null,
} = {}) {
  const config = reengagementStaffingSendConfig(process.env);
  if (!config.armed) { console.log(`[ReengagementStaffing] not armed (${config.reason}) — nothing considered.`); return 0; }
  if (CHECK_ONLY) { console.log('[ReengagementStaffing] check-only — send-capable pass skipped.'); return 0; }
  if (DRY_RUN) { console.log('[ReengagementStaffing] dry run — skipped.'); return 0; }
  if (!SENDING_ENABLED) { console.log('[ReengagementStaffing] sending disabled — skipped.'); return 0; }
  const activities = activitiesForCycle || await withAuth(readColdCallActivities);
  const dayKey = businessDayKey(new Date());
  const senderCounts = sendsBySender || senderCountsToday(activities, dayKey);
  for (const [senderId, count] of senderCountsToday(activities, dayKey)) {
    senderCounts.set(senderId, Math.max(senderCounts.get(senderId) || 0, count));
  }
  let todaySent = Math.max(Number(quotaState.globalCount || 0), countTodaySends(allLeads), successfulSendCountToday(activities, dayKey));
  quotaState.globalCount = todaySent;
  const scalelabCap = Number(SENDER_CAPACITY.clientLimits?.[DEFAULT_CLIENT_ID]?.daily) || 0;
  const summary = await runReengagementStaffingPass({
    leads: leadsInEmailScope(allLeads, DEFAULT_CLIENT_ID), activities, suppressedEmails: SUPPRESSED_EMAILS, dayKey, config,
    senders: GMAIL_SENDERS, scalelabDailyCap: scalelabCap,
    insuranceAllowance: insuranceShareFromEnv(process.env, scalelabCap).allowance,
    deps: {
      senderAvailable: sender => {
        if (!senderMayStillSend(sender)) return { ok: false, reason: 'not delivery eligible' };
        if (observationBySender.get(sender.id) !== true) return { ok: false, reason: 'Gmail observation is not healthy for this inbox' };
        if ((senderCounts.get(sender.id) || 0) >= Number(sender.dailyLimit)) return { ok: false, reason: 'inbox daily limit reached' };
        const windowGate = windowQuota ? sendingWindowVerdict(windowQuota, sender.id) : { allowed: true };
        if (!windowGate.allowed) return { ok: false, reason: windowGate.reason };
        if (activeSendQuota && !activeSendQuota.canStart(sender.id)) return { ok: false, reason: 'this run\'s quota for the inbox is used' };
        return { ok: true };
      },
      senderSentToday: senderId => senderCounts.get(senderId) || 0,
      globalRoom: () => todaySent < DAILY_SEND_LIMIT,
      verifyThread: ({ sender, threadId, recipientEmail }) => verifyThreadOwnership({
        gmail: gmailForSender(sender), threadId, senderEmail: sender.email, recipientEmail }),
      appendFooter: body => appendStaffingComplianceFooter(body, staffingSenderIdentity(), { includeWebsite: false }),
      deliveryGate: async ({ lead, sender }) => {
        const classification = await recipientProviderClassifier.classify(lead.email);
        const verdict = coldDeliveryVerdict({ sender, classification });
        return verdict.allowed ? { allowed: true } : { allowed: false, code: verdict.code, reason: verdict.reason };
      },
      finalGate: ({ lead, sender, step }) => guardProviderSend(lead, { ...freshSendSafetyDeps(),
        classifyRecipient: email => recipientProviderClassifier.peek(email) },
      { purpose: RS_JOURNEY_PURPOSE, step, senderInboxId: sender.id, coldSender: sender }),
      assertGmailProvider: lead => assertGmailProviderAllowed({
        lead, campaignProviders: CAMPAIGN_PROVIDERS, mappings: liveSmartleadMappings(lead),
        activities: activities.filter(row => String(row.sourceLeadId || '') === String(lead.id) || String(row.leadId || '') === `CE-${lead.id}`),
      }),
      recordActivity: row => recordColdCallActivityStrict(row),
      messageIdFor: (eventId, senderEmail) => sequenceRfcMessageId(eventId, senderEmail),
      ownership: (lead, sender) => actionOwnership(lead, sender, { senders: GMAIL_SENDERS }),
      send: args => sendEmail(args),
      isDefinitePreDeliveryFailure,
      onDelivered: sender => {
        if (windowQuota) consumeSendingWindowSuccess(windowQuota, sender.id);
        todaySent += 1;
        quotaState.globalCount = todaySent;
        senderCounts.set(sender.id, (senderCounts.get(sender.id) || 0) + 1);
      },
      confirmReservation: actionId => confirmOutboundReservation(actionId),
      log: line => console.log(line),
    },
  });
  return summary.sent;
}

// ── STAGE-SPECIFIC FOLLOW-UP PASS ───────────────────────────────────────────
// The recovery journeys. This is a SELECTOR, not a new sending engine: it works
// out which lead is due which step, then goes through the same sendEmail, the
// same daily cap, the same kill switch and the same suppression as everything
// else.
//
// It never touches the cold sequence: emailStep, lastEmailedAt and emailStatus
// are neither read nor written here, and [MANUAL HOLD] is never removed — the
// cold selectors stay blocked exactly as before. See stage-sequences.js.
async function runStageSequencePass(allLeads, {
  observationBySender = new Map(), activitiesForCycle = null, boardLeadsForCycle = null, sendsBySender = null,
  quotaState = { globalCount: 0 }, windowQuota = null,
} = {}) {
  // The gate comes first, before any read. With the flag off this pass cannot
  // select a lead, let alone send to one.
  if (!STAGE_SEQUENCES_ENABLED) {
    console.log('[StageSeq] disabled (STAGE_SEQUENCES_ENABLED is not "true") — no stage follow-ups considered.');
    return 0;
  }
  // CHECK_ONLY is a process-level invariant, not merely a caller convention.
  // Even an accidental direct invocation of this pass cannot reach Gmail send.
  if (CHECK_ONLY) { console.log('[StageSeq] check-only — send-capable pass skipped.'); return 0; }
  if (DRY_RUN) { console.log('[StageSeq] dry run — skipped.'); return 0; }

  const boardLeads = boardLeadsForCycle || await withAuth(readBoardLeads);
  if (!Array.isArray(boardLeads)) {
    console.error('[StageSeq] Pipeline snapshot unavailable — failing closed.');
    return 0;
  }
  // Observation handlers update these arrays in memory as they persist facts,
  // so the shared cycle snapshot remains current without another Sheets read.
  const activities = activitiesForCycle || await withAuth(readColdCallActivities);
  const byKey = new Map();
  for (const row of activities) {
    for (const key of [row.leadId, normEmail(row.email)]) {
      if (!key) continue;
      byKey.set(key, [...(byKey.get(key) || []), row]);
    }
  }
  const twinByEmail = new Map();
  // Stage sequences run off ScaleLab's Pipeline board: only ScaleLab-scope
  // leads may be a board card's email twin.
  for (const lead of leadsInEmailScope(allLeads, DEFAULT_CLIENT_ID)) {
    const key = normEmail(lead.email);
    if (key && !twinByEmail.has(key)) twinByEmail.set(key, lead);
  }

  let sent = 0;
  const senderDayKey = new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
  const senderCounts = sendsBySender || senderCountsToday(activities, senderDayKey);
  const freshSenderCounts = senderCountsToday(activities, senderDayKey);
  for (const [senderId, count] of freshSenderCounts) {
    senderCounts.set(senderId, Math.max(senderCounts.get(senderId) || 0, count));
  }
  // ColdEmail's one-row timestamps remain a conservative compatibility floor;
  // activity events count every successful initial, ordinary follow-up, booking
  // link and Pipeline step. The larger total prevents either ledger lagging.
  let todaySent = Math.max(Number(quotaState.globalCount || 0),
    countTodaySends(allLeads), successfulSendCountToday(activities, senderDayKey));
  quotaState.globalCount = todaySent;

  const persistSequenceStep = async ({ eventId, boardLead, twin, verdict, step, built,
    sender, result, recovered = false, occurredAt = new Date().toISOString() }) => {
    const data = result?.data || result || {};
    const sequenceAttribution = stageSequenceAttribution({
      acquisition: acquisitionAttribution(mineFor(boardLead, activities)),
      sequenceId: verdict.sequenceId, step,
    });
    await recordColdCallActivityStrict({
      eventId, leadId: boardLead.id, sourceLeadId: twin ? twin.id : '',
      email: boardLead.email, company: boardLead.company || '',
      eventType: SEQUENCE_EVENTS.STEP_SENT, occurredAt,
      subject: built.subject, content: built.body,
      metadata: JSON.stringify({
        sequenceId: verdict.sequenceId, step, maxSteps: verdict.maxSteps,
        sequenceVersion: verdict.sequenceId.split('_').pop(),
        providerMessageId: data.id || data.providerMessageId || '', provider: 'gmail',
        senderInboxId: sender.id, gmailThreadId: data.threadId || built.threadId || '',
        rfcMessageId: data.rfcMessageId || built.messageId || '',
        repliedInThread: built.replyToThread, recoveredAfterCheckpointFailure: recovered,
        ...sequenceAttribution,
      }),
    });
  };

  function mineFor(boardLead, sourceActivities) {
    const email = normEmail(boardLead.email);
    return sourceActivities.filter(row => String(row.leadId || '') === String(boardLead.id)
      || (email && normEmail(row.email) === email));
  }

  // ── WHAT THIS PASS CONSIDERS ─────────────────────────────────────────────
  // Board leads exactly as before, then — strictly afterwards — the generic
  // re-engagement candidates. The ordering IS the priority rule from the spec:
  // discretionary re-engagement may only spend quota that real intent left over,
  // so a constrained day starves generic sends rather than recovery journeys.
  //
  // A generic candidate is a ColdEmail row with NO Pipeline row: it stands in
  // for its own board lead under the canonical CE-<id> identity the timeline
  // already uses for these prospects. Leads that DO have a Pipeline row keep
  // their stage journeys and are never generically re-engaged.
  const genericCfg = genericConfig();
  const boardEmails = new Set(boardLeads.map(item => normEmail(item.email)).filter(Boolean));
  const targets = boardLeads.map(lead => ({
    lead, twin: twinByEmail.get(normEmail(lead.email)) || null, generic: false, enroll: null,
  }));

  if (genericCfg.enabled) {
    let considered = 0; let eligibleNow = 0;
    for (const candidate of allLeads) {
      const candidateEmail = normEmail(candidate.email);
      if (!candidateEmail || boardEmails.has(candidateEmail)) continue;
      const mine = byKey.get(candidateEmail) || [];
      const state = deriveSequenceState(mine);
      const alreadyEnrolled = String(state.sequenceId || '') === GENERIC_SEQUENCE_ID
        && state.status === 'active';
      if (alreadyEnrolled) {
        targets.push({
          lead: { id: `CE-${candidate.id}`, email: candidate.email, company: candidate.company || '', stage: '' },
          twin: candidate, generic: true, enroll: null,
        });
        continue;
      }
      if (state.status && state.status !== 'none') continue;   // another journey owns it
      considered++;
      // The rollout cutoff lives inside this call, so the historical backlog can
      // never auto-enrol here however long it has been quiet.
      const decision = genericEligibility({
        twin: candidate, boardLead: null, activities: mine, sequenceState: state,
        suppressedEmails: SUPPRESSED_EMAILS, config: genericCfg,
        senderProof: provenSequenceSenderId(candidate, mine),
      });
      if (!decision.eligible) continue;
      eligibleNow++;
      targets.push({
        lead: { id: `CE-${candidate.id}`, email: candidate.email, company: candidate.company || '', stage: '' },
        twin: candidate, generic: true, enroll: decision,
      });
    }
    console.log(`[StageSeq] generic re-engagement: ${considered} unenrolled candidate(s) examined, ${eligibleNow} auto-enrollable this pass.`);
  }

  async function attemptStageTarget(target) {
    const boardLead = target.lead;
    const email = normEmail(boardLead.email);
    const mine = [...(byKey.get(boardLead.id) || []), ...(email ? byKey.get(email) || [] : [])];
    const twin = target.generic ? target.twin : (twinByEmail.get(email) || null);
    if (staffingSendBlockReason(twin || boardLead)) return;
    if (outreachBlockForLead(boardLead) || (twin && outreachBlockForLead(twin))) return;
    if (!authoritativeProvider({
      lead: twin || boardLead, campaignProviders: CAMPAIGN_PROVIDERS,
      mappings: liveSmartleadMappings(twin || boardLead), activities: mine,
    }).gmailAllowed) return;
    const callState = deriveCallLifecycle(boardLead, { activities: mine });
    const hotState = deriveHotState(boardLead, { activities: mine });
    let verdict = evaluateStageSequence({
      boardLead, twin: twin || {}, activities: mine,
      callState, hotState,
      suppressedEmails: SUPPRESSED_EMAILS,
      featureEnabled: true,     // reaching here already proved the flag is on
    });

    const senderProof = provenSequenceSenderId(twin || {}, mine);
    const proofThread = senderProof.ok
      ? resolveSequenceThread(mine, { senderInboxId: senderProof.senderInboxId }) : null;
    // The stage-journey enrolment path requires a proven conversation thread and
    // must keep doing so. The generic journey has none by design, so it brings
    // its own decision — already computed above — rather than weakening that
    // requirement for every other journey.
    const enrollment = target.generic
      ? (target.enroll
        ? { enroll: true, sequenceId: GENERIC_SEQUENCE_ID,
            // occurredAt is the truthful "now"; the event ID is anchored to the
            // final cold email so re-running can never enrol the same lead twice.
            enrolledAt: new Date().toISOString(),
            anchorAt: target.enroll.finalColdEmailAt,
            authorization: 'generic_reengagement_quiet_period',
            senderInboxId: target.enroll.senderInboxId, gmailThreadId: '' }
        : { enroll: false })
      : automaticEnrollmentDecision({
        boardLead, twin: twin || {}, activities: mine, verdict, senderProof,
        thread: proofThread, callState, hotState,
      });
    if (enrollment.enroll) {
      const enrollmentId = target.generic
        ? genericEnrollmentEventId(boardLead.id, enrollment.anchorAt)
        : automaticEnrollmentEventId(boardLead.id, enrollment.sequenceId, enrollment.enrolledAt);
      if (!activities.some(row => row.eventId === enrollmentId)) {
        const row = {
          eventId: enrollmentId, leadId: boardLead.id, sourceLeadId: twin ? twin.id : '',
          email: boardLead.email, company: boardLead.company || '', eventType: SEQUENCE_EVENTS.ENROLLED,
          occurredAt: enrollment.enrolledAt, subject: '', content: '',
          metadata: JSON.stringify({
            sequenceId: enrollment.sequenceId, enrollmentMode: 'automatic',
            authorization: enrollment.authorization, senderInboxId: enrollment.senderInboxId,
            gmailThreadId: enrollment.gmailThreadId,
          }),
        };
        try {
          await recordColdCallActivityStrict(row);
          activities.push(row); mine.push(row);
        } catch (error) {
          console.error(`[StageSeq] auto-enrollment checkpoint failed for ${boardLead.email}: ${error.message}`);
          return;
        }
      }
      verdict = evaluateStageSequence({
        boardLead, twin: twin || {}, activities: mine, callState, hotState,
        suppressedEmails: SUPPRESSED_EMAILS, featureEnabled: true,
      });
    }

    if (verdict.status === 'active' && verdict.stopReason) {
      const stopId = `seq-stop:${boardLead.id}:${verdict.sequenceId}:${String(verdict.stopReason).replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
      if (!activities.some(row => row.eventId === stopId)) {
        try {
          await recordColdCallActivityStrict({
            eventId: stopId, leadId: boardLead.id, sourceLeadId: twin ? twin.id : '', email: boardLead.email,
            company: boardLead.company || '', eventType: SEQUENCE_EVENTS.STOPPED,
            occurredAt: new Date().toISOString(), subject: '', content: '',
            metadata: JSON.stringify({ sequenceId: verdict.sequenceId, reason: verdict.stopReason }),
          });
        } catch (error) { console.error(`[StageSeq] stop checkpoint failed for ${boardLead.email}: ${error.message}`); }
      }
      return;
    }
    if (!verdict.eligible) return;
    if (activeSendQuota && senderProof.ok && !activeSendQuota.canStart(senderProof.senderInboxId)) return;

    const step = (verdict.step || 0) + 1;
    const eventId = sequenceStepEventId(boardLead.id, verdict.sequenceId, step);
    // Idempotent by construction: the id is derived from lead + sequence + step,
    // so a repeated run that already recorded this step selects nothing.
    if (activities.some(row => row.eventId === eventId)) return;
    if (!isValidEmail(boardLead.email)) return;

    const sender = senderProof.ok
      ? GMAIL_SENDERS.find(item => item.id === senderProof.senderInboxId) : null;

    // Reply into the real conversation when the timeline proves one exists.
    // Without a verifiable thread the copy falls back to a standalone subject
    // rather than faking "Re:" on a message that is not part of that thread.
    // Generic re-engagement resolves its thread from its OWN journey only:
    // Step 1 opens a new conversation, Step 2 pins to the thread Step 1 created.
    // The ambiguous historical thread is never consulted at either step.
    const genericThread = target.generic
      ? genericJourneyThread(mine, { step, senderInboxId: sender ? sender.id : '' }) : null;
    if (target.generic && !genericThread.ok) {
      console.warn(`[StageSeq] ${boardLead.email} blocked: ${genericThread.reason}`);
      return;
    }
    const freshThreadAllowed = Boolean(target.generic && genericThread.mode === 'fresh');
    const thread = target.generic
      ? genericThread.thread
      : (sender ? resolveSequenceThread(mine, { senderInboxId: sender.id }) : null);
    const verifiedThread = sender && thread ? await verifyThreadOwnership({
      gmail: gmailForSender(sender), threadId: thread.threadId,
      senderEmail: sender.email, recipientEmail: boardLead.email,
    }) : { ok: false, reason: freshThreadAllowed ? 'opening a new conversation' : 'sender-pinned thread is not proven' };
    const sendGate = stageSendGate({
      checkOnly: CHECK_ONLY, sendingEnabled: SENDING_ENABLED, senderProof, sender, thread,
      threadVerified: verifiedThread.ok, observationOk: sender ? observationBySender.get(sender.id) === true : false,
      senderCount: sender ? (senderCounts.get(sender.id) || 0) : 0,
      globalCount: todaySent, globalLimit: DAILY_SEND_LIMIT,
      freshThreadAllowed,
    });
    if (!sendGate.allowed) {
      console.warn(`[StageSeq] ${boardLead.email} blocked: ${sendGate.reason}`);
      return;
    }
    const windowGate = windowQuota ? sendingWindowVerdict(windowQuota, sender.id) : { allowed: true };
    if (!windowGate.allowed) {
      console.warn(`[StageSeq] ${boardLead.email} blocked: ${windowGate.reason}`);
      return;
    }
    if (!verifiedThread.ok && !freshThreadAllowed) { console.warn(`[StageSeq] ${boardLead.email} blocked: ${verifiedThread.reason}`); return; }
    const built = buildSequenceEmail(verdict.sequenceId, step, boardLead, { thread: verifiedThread });
    if (built.error) { console.warn(`[StageSeq] ${built.error}`); return; }
    built.messageId = sequenceRfcMessageId(eventId, sender.email);

    // Gmail is the durable delivery ledger. A deterministic RFC Message-ID lets
    // a restart recover a provider success whose Sheets checkpoint failed.
    try {
      const recovered = await findSuccessfulSequenceSend({
        gmail: gmailForSender(sender), rfcMessageId: built.messageId,
      });
      if (recovered) {
        const recoveredDay = new Date(recovered.occurredAt || Date.now())
          .toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
        if (recoveredDay === senderDayKey) {
          if (windowQuota) consumeSendingWindowSuccess(windowQuota, sender.id);
          todaySent++;
          quotaState.globalCount = todaySent;
          senderCounts.set(sender.id, (senderCounts.get(sender.id) || 0) + 1);
        }
        await persistSequenceStep({ eventId, boardLead, twin, verdict, step, built,
          sender, result: recovered, recovered: true, occurredAt: recovered.occurredAt || new Date().toISOString() });
        console.warn(`[StageSeq] recovered prior successful send for ${boardLead.email}; no duplicate sent`);
        return;
      }
    } catch (error) {
      console.warn(`[StageSeq] ${boardLead.email} blocked: idempotency probe failed (${error.message})`);
      return;
    }

    const metadataOf = row => { try { return JSON.parse(row.metadata || '{}'); } catch (_) { return {}; } };
    const reservations = mine.filter(row => row.eventType === SEQUENCE_EVENTS.SEND_RESERVED
      && metadataOf(row).stepEventId === eventId);
    const failedReservations = new Set(mine.filter(row => row.eventType === SEQUENCE_EVENTS.SEND_FAILED)
      .map(row => metadataOf(row).reservationEventId).filter(Boolean));
    const unresolved = reservations.find(row => !failedReservations.has(row.eventId));
    if (unresolved) {
      console.warn(`[StageSeq] ${boardLead.email} blocked: a durable delivery reservation exists and Gmail has not confirmed it yet`);
      return;
    }

    // Same deliverability gate as ordinary cold, BEFORE any reservation is
    // written so a provider/sender hold never leaves an unresolved reservation.
    const recipientProvider = await recipientProviderClassifier.classify(boardLead.email);
    const coldVerdict = coldDeliveryVerdict({ sender, classification: recipientProvider });
    if (!coldVerdict.allowed) {
      console.log(JSON.stringify({ event: 'sequence_send_blocked_by_provider_gate', leadId: boardLead.id, step,
        senderInboxId: sender.id, domain: recipientProvider.domain, provider: recipientProvider.provider,
        classification: recipientProvider.reason, cache: recipientProvider.cache, layer: coldVerdict.layer,
        holdReason: coldVerdict.code }));
      console.warn(`[StageSeq] ${boardLead.email} blocked: ${coldVerdict.code}: ${coldVerdict.reason}`);
      return;
    }

    const safetyLead = twin || {
      id: String(boardLead.id || '').replace(/^CE-/, ''),
      email: boardLead.email,
      notes: (twin && twin.notes) || boardLead.notes,
      stage: (twin && twin.stage) || boardLead.stage,
      emailStatus: (twin && twin.emailStatus) || boardLead.emailStatus,
      leadNiche: twin && twin.leadNiche, tradeType: twin && twin.tradeType,
      emailTemplateId: twin && twin.emailTemplateId, campaign: twin && twin.campaign,
    };
    const gate = await guardProviderSend(safetyLead, { ...freshSendSafetyDeps(),
      classifyRecipient: email => recipientProviderClassifier.peek(email) },
    { purpose: 'sequence', senderInboxId: sender.id, coldSender: sender });
    if (!gate.allowed) {
      console.warn(`[StageSeq] ${boardLead.email} blocked: ${gate.reason || gate.code}`);
      return;
    }
    try {
      assertGmailProviderAllowed({
        lead: safetyLead, campaignProviders: CAMPAIGN_PROVIDERS,
        mappings: liveSmartleadMappings(safetyLead), activities: mine,
      });
    } catch (error) {
      console.warn(`[StageSeq] ${boardLead.email} blocked: ${error.message}`);
      return;
    }

    const reservationEventId = `${eventId}:attempt:${reservations.length + 1}`;
    const reservation = {
      eventId: reservationEventId, leadId: boardLead.id, sourceLeadId: twin ? twin.id : '',
      email: boardLead.email, company: boardLead.company || '',
      eventType: SEQUENCE_EVENTS.SEND_RESERVED, occurredAt: new Date().toISOString(),
      subject: built.subject, content: '',
      metadata: JSON.stringify({
        sequenceId: verdict.sequenceId, step, stepEventId: eventId,
        senderInboxId: sender.id, gmailThreadId: built.threadId,
        rfcMessageId: built.messageId,
      }),
    };
    try {
      await recordColdCallActivityStrict(reservation);
      activities.push(reservation); mine.push(reservation);
    } catch (error) {
      console.warn(`[StageSeq] ${boardLead.email} blocked: delivery reservation could not be persisted (${error.message})`);
      return;
    }

    const sendAction = {
      actionId: stageSequenceActionId(boardLead.id, verdict.sequenceId, step),
      leadId: twin ? twin.id : String(boardLead.id || '').replace(/^CE-/, ''),
      actionType: 'gmail_sequence_step',
      provider: 'gmail',
      ownership: actionOwnership(safetyLead, sender, { senders: GMAIL_SENDERS }),
    };
    let result;
    try {
      result = await sendEmail({
        lead: twin || boardLead, to: boardLead.email.trim(), subject: built.subject, body: built.body,
        sender, messageId: built.messageId, sendAction,
        ...(built.replyToThread ? {
          threadId: built.threadId,
          inReplyTo: built.inReplyTo || undefined,
          references: built.references || undefined,
        } : {}),
      });
    } catch (error) {
      if (error.code === 'durable_checkpoint_failed') {
        console.error(JSON.stringify({
          event: 'PROVIDER_SUCCESS_BUT_DURABLE_SEND_STATE_COULD_NOT_BE_CHECKPOINTED',
          action_id: sendAction.actionId, lead_id: boardLead.id, provider: 'gmail',
        }));
        result = error.providerResult;
      } else {
        // A provider failure consumes no quota. Only a definite pre-delivery 4xx
        // is automatically retryable; ambiguous transport/5xx failures keep the
        // reservation blocked until Gmail proves whether delivery occurred.
        console.error(`[StageSeq] send failed for ${boardLead.email}: ${error.message}`);
        const providerRejectedBeforeDelivery = isDefinitePreDeliveryFailure(error);
        if (!providerRejectedBeforeDelivery) {
          console.error('[StageSeq] delivery outcome is ambiguous; durable reservation remains blocked until Gmail confirms the Message-ID');
          return;
        }
        const failure = {
          eventId: `${reservationEventId}:failed`, leadId: boardLead.id,
          sourceLeadId: twin ? twin.id : '', email: boardLead.email,
          company: boardLead.company || '', eventType: SEQUENCE_EVENTS.SEND_FAILED,
          occurredAt: new Date().toISOString(), subject: built.subject, content: '',
          metadata: JSON.stringify({
            sequenceId: verdict.sequenceId, step, stepEventId: eventId,
            reservationEventId, senderInboxId: sender.id, error: String(error.message || '').slice(0, 300),
          }),
        };
        try { await recordColdCallActivityStrict(failure); activities.push(failure); mine.push(failure); }
        catch (checkpointError) {
          console.error(`[StageSeq] provider failure checkpoint also failed; reservation remains fail-closed: ${checkpointError.message}`);
        }
        return;
      }
    }

    // Successful provider delivery consumes both ceilings immediately, before
    // any fallible checkpoint write.
    if (windowQuota) consumeSendingWindowSuccess(windowQuota, sender.id);
    todaySent++;
    quotaState.globalCount = todaySent;
    senderCounts.set(sender.id, (senderCounts.get(sender.id) || 0) + 1);
    sent++;
    try {
      await persistSequenceStep({ eventId, boardLead, twin, verdict, step, built, sender, result });
      await confirmOutboundReservation(sendAction.actionId).catch(error => {
        console.error(JSON.stringify({
          event: 'reservation_confirm_failed', action_id: sendAction.actionId, lead_id: boardLead.id,
          provider: 'gmail', status: 'sent_unconfirmed', code: error.code || 'confirm_failed',
        }));
      });
      console.log(`  [StageSeq] ${verdict.sequenceId} step ${step} -> ${boardLead.email}`);
    } catch (error) {
      console.error(`‼️ [StageSeq] Gmail delivered ${eventId}, but checkpoint failed: ${error.message}`);
      console.error('‼️ [StageSeq] the deterministic Message-ID will recover this delivery on the next run; it will not resend.');
    }
  }
  const stageTargetsBySender = new Map(GMAIL_SENDERS.filter(sender => sender.sendEligible)
    .map(sender => [sender.id, []]));
  const unownedStageTargets = [];
  for (const target of targets) {
    const email = normEmail(target.lead.email);
    const mine = [...(byKey.get(target.lead.id) || []), ...(email ? byKey.get(email) || [] : [])];
    const twin = target.generic ? target.twin : (twinByEmail.get(email) || null);
    const proof = provenSequenceSenderId(twin || {}, mine);
    const senderId = proof.ok ? proof.senderInboxId : '';
    if (stageTargetsBySender.has(senderId)) stageTargetsBySender.get(senderId).push(target);
    else unownedStageTargets.push(target);
  }
  const stageOutcomes = await runSenderLanes(
    GMAIL_SENDERS.filter(sender => stageTargetsBySender.has(sender.id)),
    async sender => {
      activeSendQuota?.laneStarted(sender.id);
      try { for (const target of stageTargetsBySender.get(sender.id)) await attemptStageTarget(target); }
      finally { activeSendQuota?.laneFinished(sender.id); }
    }, { parallel: Boolean(activeSendQuota) && concurrentSenderLanesEnabled() });
  const stageFailures = stageOutcomes.filter(item => item.status === 'rejected');
  for (const failure of stageFailures) console.error(`[StageSeq] sender lane failed: ${failure.reason?.message || failure.reason}`);
  for (const target of unownedStageTargets) await attemptStageTarget(target);
  if (stageFailures.length) throw new AggregateError(stageFailures.map(item => item.reason), 'stage sender lane failed');
  console.log(`[StageSeq] ${sent} stage follow-up(s) sent.`);
  return sent;
}

// A controlled inbox-placement test (integrations/placement-test.js). Only the
// operator route starts this. It reads no prospect, shares every send gate
// except the client's window: it refuses to run inside that window, so it never
// competes with a scheduled send for a lane.
async function runPlacementTestPass() {
  if (DRY_RUN || CHECK_ONLY) throw new Error('a placement test is a live run');
  if (!validPlacementLabel(PLACEMENT_TEST_LABEL)) throw new Error('placement test label is invalid');
  assertSendAuthorized();
  if (!sendLockEnabled()) throw new Error('durable action reservation is required for a placement test');
  await assertSendLockReady();
  const blocked = clientSendBlock(PLACEMENT_TEST_CLIENT);
  if (blocked) throw new Error(`client send authority: ${blocked.reason}`);
  if (clientSendWindowVerdict(PLACEMENT_TEST_CLIENT).allowed) throw new Error('refused: the client send window is open');
  await withAuth(ensureAgentHeaders);
  const snapshot = await withAuth(loadAgentSnapshot);
  const activities = await readColdCallActivities(snapshot.activityRows);
  const senders = placementSenders(GMAIL_SENDERS, { mayStillSend: senderMayStillSend });
  const dayKey = new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
  const sentTodayBySender = senderCountsToday(activities, dayKey);
  const sentTodayGlobal = successfulSendCountToday(activities, dayKey);
  // Every send of this client carries one of these inboxes, so no corpus read is needed.
  const sentTodayByClient = new Map([[PLACEMENT_TEST_CLIENT, senders.reduce((sum, sender) => sum + (sentTodayBySender.get(sender.id) || 0), 0)]]);
  const plan = buildSendRunPlan({ senders, capacity: SENDER_CAPACITY, sentTodayBySender, sentTodayByClient, sentTodayGlobal,
    perInboxRunCap: PLACEMENT_TEST_RECIPIENTS.length });
  activeSendQuotaStore = createPgSendQuotaStore({ connectionString: process.env.SEND_LOCK_DATABASE_URL });
  const quota = createSendQuotaCoordinator({ store: activeSendQuotaStore, runId: crypto.randomUUID(), dayKey, plan,
    scheduledTickAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 25 * 60000).toISOString(),
    baselines: { global: sentTodayGlobal, clients: sentTodayByClient, senders: sentTodayBySender } });
  await quota.start();
  activeSendQuota = quota;
  const mailingAddress = process.env[getManagedClient(PLACEMENT_TEST_CLIENT).copyEnv?.mailingAddress] || '';
  const results = await runPlacementTest({ label: PLACEMENT_TEST_LABEL, senders, quota, reserve: withOutboundReservation,
    deliver: (sender, message) => gmailProviderSend(sender, message),
    messageFor: ({ label, sender, recipient }) => placementMessage({ label, sender, recipient, senderName: fromNameForSender(sender), mailingAddress }),
    between: () => new Promise(resolve => setTimeout(resolve, 20000)),
    record: async ({ actionId, sender, recipient, message, label, gmailMessageId, gmailThreadId }) => {
      await recordColdCallActivityStrict({ eventId: actionId, leadId: '', sourceLeadId: '', email: recipient.email, company: '',
        eventType: PLACEMENT_TEST_EVENT, subject: message.subject, content: '', metadata: JSON.stringify({ provider: 'gmail', clientId: sender.clientId,
          senderInboxId: sender.id, recipientId: recipient.id, recipientProvider: recipient.provider, label, gmailMessageId, gmailThreadId, autoSendAllowed: false }) });
      await confirmOutboundReservation(actionId).catch(error => console.warn(`[placement-test] reservation confirm: ${error.message}`));
    } });
  console.log(JSON.stringify({ event: 'placement_test_finished', label: PLACEMENT_TEST_LABEL, results }));
}

async function runInner() {
  if (!SPREADSHEET_ID) throw new Error('SPREADSHEET_ID missing from .env');
  if (!DRY_RUN && !CHECK_ONLY && !FROM_EMAIL) throw new Error('FROM_EMAIL missing from .env (required to send)');
  // Process-level invariant, like CHECK_ONLY: a lane is a live check-only pass.
  if (REPLY_LANE && (!CHECK_ONLY || DRY_RUN)) throw new Error('REPLY_LANE requires a live CHECK_ONLY pass');

  const modeLabel = REPLY_LANE ? 'REPLY LANE (incoming replies beside a send run, no sends)'
                  : CHECK_ONLY ? 'CHECK-ONLY (reply/bounce detection, no sends)'
                  : DRY_RUN     ? 'DRY RUN (nothing sent)'
                  :               '🔴 LIVE — sending real emails';

  console.log('────────────────────────────────────────');
  console.log(`ScaleLab Outreach Agent — Phase 1–4`);
  console.log(`Mode:       ${modeLabel}`);
  console.log(`Sending:    ${SENDING_ENABLED ? 'ENABLED' : '⛔ DISABLED (kill switch — set SENDING_ENABLED=true to send)'}`);
  console.log(`Daily cap:  ${DAILY_CAP}`);
  console.log(`Queue stage:"${QUEUE_STAGE}"  →  on send: "${SENT_STAGE}"`);
  console.log(`Opener API: ${ANTHROPIC_API_KEY ? 'Haiku (claude-haiku-4-5) — Tier-2 (site) when website present, Tier-1 otherwise' : 'not set — using generic fallback'}`);
  console.log('────────────────────────────────────────');

  if (!DRY_RUN) await withAuth(ensureAgentHeaders);

  // Load every authoritative tab in one quota-counted request. A missing
  // safety tab fails the run closed; production migrations create these tabs.
  const snapshot = await withAuth(loadAgentSnapshot);
  loadGmailObservationState(snapshot.gmailObservationState);
  suppressionSheetReady = true;
  intentSheetReady = true;
  coldCallActivityReady = true;
  snapshot.activities = await readColdCallActivities(snapshot.activityRows);
  snapshot.boardLeads = await readBoardLeads(snapshot.board);
  await loadSuppressionList(snapshot.suppression);
  await loadOutreachProviderState(snapshot.campaigns, snapshot.providerMappings);

  const all = await readLeads(snapshot.coldEmail);   // null in primary -> Supabase
  const allLeadsForDailyCap = [...all];

  // Stage 3 shadow mirror. In dual mode, with Sheets authoritative, `all` is the
  // A:X read this cycle just made: every row is COMPLETE, it is a truthful
  // snapshot of one known instant rather than a blend of fresh and stale
  // columns, it costs no extra Sheets quota, and because it re-states every lead
  // each cycle it self-heals a write site that forgot to mirror.
  //
  // In primary mode `all` came from Supabase at the start of the cycle. Writing
  // it back would revert everything committed since — a MANUAL HOLD included —
  // without moving `revision`, so compare-and-set could not see it. The wrapper
  // refuses outside dual mode with Sheets authoritative (snapshotMirrorAllowed).
  //
  // Deliberately before the TARGET_LEAD_ID splice below, so a targeted run still
  // mirrors the whole tab rather than shrinking the mirror to one lead.
  //
  // Fire-and-forget: nothing here may delay or fail a send.
  mirrorCycleSnapshotInBackground(all);

  // Stage 3D dual-read measurement on the AUTOMATION corpus — the one that
  // decides sends, sequencing, routing and ownership. `all` came from A:X, so
  // every field is comparable here, unlike the dashboard's A:O + Q:X snapshot.
  //
  // Measurement only: `all` is what every decision below uses, and the probe's
  // result never reaches a decision — it is printed and then discarded. It runs
  // after the mirror so it compares against a mirror this cycle has already
  // refreshed, which is what a read cutover would actually be relying on.
  //
  // AWAITED, unlike the mirror above, for one reason: this is a short-lived
  // subprocess. A fire-and-forget probe would routinely be killed by process
  // exit before its request returned, and the safety-critical comparison would
  // simply never be measured. The probe carries a hard 8s deadline so awaiting
  // it cannot stall a send, and the whole thing is skipped outside dual mode.
  //
  // Printed rather than stored because the server that serves the parity
  // endpoint is a DIFFERENT PROCESS; it parses this line back out of our stdout.
  if (outreachStateMode() === 'dual') {
    try {
      const parity = await probeOutreachParity(all, { label: 'agent-automation' });
      if (parity) console.log(formatProbeLine('agent-automation', parity));
    } catch (error) {
      console.warn(`[stage3-dual] agent probe skipped: ${(error && error.message) || 'unknown'}`);
    }
  }
  if (TARGET_LEAD_ID) {
    const target = all.find(lead => lead.id === TARGET_LEAD_ID);
    if (!target) throw new Error(`TARGET_LEAD_ID ${TARGET_LEAD_ID} was not found`);
    all.splice(0, all.length, target);
    console.log(`[target] Controlled run restricted to lead ${TARGET_LEAD_ID}`);
  }

  let todaySent      = countTodaySends(allLeadsForDailyCap);
  console.log(`[cap] ${todaySent}/${DAILY_SEND_LIMIT} emails sent today (Pacific time)`);
  console.log(JSON.stringify(describeColdDeliveryPolicy(GMAIL_SENDERS)));
  let dailyRemaining = Math.max(0, DAILY_SEND_LIMIT - todaySent);

  // Observe manual Gmail replies before ANY pass that could auto-respond.
  // The same activity snapshot is later used to derive ownership for recovery,
  // intent and cold execution, so one provider observation protects them all.
  const ownershipBoard = snapshot.boardLeads;
  const ownershipActivities = snapshot.activities;
  const outbound = await withAuth(() => runHumanOutboundPass(all, ownershipActivities));
  const senderDayKey = new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TIMEZONE });
  const sendsBySender = senderCountsToday(ownershipActivities, senderDayKey);
  const emailByLeadId = new Map(all.map(lead => [lead.id, lead.email]));
  activeFranchiseThrottle = createFranchiseDomainThrottle({
    sendsToday: franchiseDomainSendsToday(ownershipActivities, senderDayKey, id => emailByLeadId.get(id) || ''),
  });
  todaySent = Math.max(todaySent, successfulSendCountToday(ownershipActivities, senderDayKey));
  dailyRemaining = Math.max(0, DAILY_SEND_LIMIT - todaySent);
  const quotaState = { globalCount: todaySent };
  const windowQuota = createSendingWindowQuota({
    senderIds: GMAIL_SENDERS.filter(sender => sender.sendEligible).map(sender => sender.id),
    perSenderLimit: PER_INBOX_RUN_CAP,
    globalLimit: DAILY_CAP,
    perSenderLimits: SENDER_PER_RUN_LIMITS,
  });
  activeQuotaState = quotaState;
  activeWindowQuota = windowQuota;
  activeSenderCounts = sendsBySender;
  // Client-level capacity: GLOBAL → CLIENT here, then the campaign, sender and
  // window limits the send path already enforces. Same global numbers as
  // above, so this layer can only narrow what a client may send.
  // Each client is capped at its own allocation (gmail-sender-capacity.js), so
  // one client can never spend another's share of the combined ceiling.
  const sentTodayByClient = clientSendCountsToday(ownershipActivities, {
    dayKey: senderDayKey, leadsById: new Map(all.map(lead => [lead.id, lead])),
  });
  const clientCapacity = createClientCapacityState({
    globalDailyLimit: DAILY_SEND_LIMIT, globalWindowLimit: DAILY_CAP,
    configs: new Map(Object.entries(SENDER_CAPACITY.clientLimits || {})
      .map(([id, limit]) => [id, { dailyCap: limit.daily, windowCap: limit.perRun }])),
    sentTodayByClient,
  });
  console.log(`[client-cap] ${JSON.stringify(clientCapacitySnapshot(clientCapacity))}`);

  if (!DRY_RUN && !CHECK_ONLY && SENDING_ENABLED) {
    if (!sendLockEnabled()) throw new Error('durable action reservation is required for a send-capable run');
    await assertSendLockReady();
    // Publish budgets only for inboxes whose client window and runtime state
    // permit sending at this tick. The final gate repeats those checks before
    // every provider dispatch as a window or sender state can change mid-run.
    const eligibleSenders = GMAIL_SENDERS.filter(sender => sender.sendEligible
      && senderMayStillSend(sender)
      && clientSendWindowVerdict(sender.clientId || DEFAULT_CLIENT_ID,
        { scheduledClientScope: SCHEDULED_CLIENT_SCOPE }).allowed);
    const runPlan = buildSendRunPlan({ senders: eligibleSenders, capacity: SENDER_CAPACITY,
      sentTodayBySender: sendsBySender, sentTodayByClient,
      sentTodayGlobal: todaySent, perInboxRunCap: PER_INBOX_RUN_CAP });
    const scheduledTickAt = process.env.SEND_SCHEDULED_TICK_AT || new Date().toISOString();
    const deadlineAt = process.env.SEND_RUN_DEADLINE_AT
      || new Date(Date.parse(scheduledTickAt) + 25 * 60000).toISOString();
    if (!Number.isFinite(Date.parse(deadlineAt))) throw new Error('send run deadline is invalid');
    activeSendQuotaStore = createPgSendQuotaStore({ connectionString: process.env.SEND_LOCK_DATABASE_URL });
    const quota = createSendQuotaCoordinator({ store: activeSendQuotaStore,
      runId: process.env.SEND_RUN_ID || crypto.randomUUID(), dayKey: senderDayKey,
      plan: runPlan, scheduledTickAt, deadlineAt,
      baselines: { global: todaySent, clients: sentTodayByClient, senders: sendsBySender } });
    try { await quota.start(); activeSendQuota = quota;
      activeSenderPacer = createSenderPacer({ minDelayMs: MIN_DELAY, maxDelayMs: MAX_DELAY }); }
    catch (error) { await activeSendQuotaStore.close(); activeSendQuotaStore = null; throw error; }
  }

  // Reply lane (integrations/reply-lane.js): incoming replies in the named
  // inboxes only, and it stops here. The watchdog, late-reply and bounce
  // passes and the mailbox cursor belong to the regular check after the run.
  if (REPLY_LANE) {
    const lane = await runReplyCheckPass(all, todaySent, outbound.ok, ownershipActivities, replyLaneSenderIds(),
      { advanceCheckpoint: false, inboundOnly: true });
    console.log(`[check-only] Reply lane complete — incoming replies checked in ${lane.observedStateBySender.size} inbox(es); no sends, cursor unchanged.`);
    return;
  }

  // Reply-check pass — unconditional; runs even when cap is reached.
  // Mutates emailStatus on replied leads so selectFollowUps excludes them below.
  const replyObservation = await runReplyCheckPass(all, todaySent, outbound.ok, ownershipActivities);
  // The observer's persisted ledger is the input: no second Gmail scan. An
  // older human message with no response/review gets one stable urgent alert.
  if (!DRY_RUN) {
    try {
      // Re-read the ledger after this pass persisted decisions and human-review
      // markers. The earlier ownership snapshot would falsely alert for a reply
      // that this same pass just resolved.
      const replyLedger = await withAuth(() => readColdCallActivities());
      // An archived lead, a classification a person corrected and a suppressed
      // lead (notes tag or Suppression list) are dispositions (reply-watchdog.js).
      const watch = { leads: all, activities: replyLedger, suppressedEmails: SUPPRESSED_EMAILS };
      const orphans = orphanedHumanReplies(watch);
      for (const orphan of orphans) {
        if (!orphan.alreadyAlerted) await withAuth(() => recordMailboxActivity(watchdogAlertEvent(orphan)));
      }
      // An earlier alert whose reply now has a disposition is marked resolved, once.
      const resolved = resolvedWatchdogAlerts(watch);
      if (resolved.length) {
        await withAuth(() => recordMailboxActivities(resolved.map(item => watchdogResolutionEvent(item))));
        console.log(`[ReplyWatchdog] ${resolved.length} earlier alert(s) marked resolved`);
      }
      if (orphans.length) console.error(`[ReplyWatchdog] URGENT: ${orphans.length} human reply(s) lack a disposition`);
    } catch (error) {
      console.error(`[ReplyWatchdog] operational check failed: ${error.message}`);
    }
  }

  // Terminal replies are hosted by the same process only during the existing
  // scheduler's once-daily flag. Active polling above keeps its old cadence.
  await runLateReplyCheckPass(all, ownershipActivities);

  // Bounce-check pass — marks bounced leads Done before follow-up selection.
  // Reads the observer's committed ledger: this pass's rows were appended to it.
  await runBounceCheckPass(all, ownershipActivities);

  // A mailbox cursor represents all message effects, including durable bounce
  // suppression. It is the last observation write, never an early receipt.
  await commitMailboxObservationCheckpoints(replyObservation);
  // Tells the server this run has finished observing and will not write a
  // mailbox cursor again, so a reply lane may now run beside it.
  if (!DRY_RUN && !CHECK_ONLY) console.log(SEND_PHASE_MARKER);
  console.log(`[GmailUsage] ${JSON.stringify(gmailUsageSnapshot({
    mailboxes: GMAIL_SENDERS.filter(sender => sender.sendEligible).map(sender => sender.id),
  }))}`);

  // CHECK_ONLY is observation-only. Return before constructing any execution
  // context or invoking any send-capable stage/intent/cold path.
  if (CHECK_ONLY) {
    console.log('\n[check-only] Detection complete — skipping all sends.');
    return;
  }

  const observationBySender = new Map();
  for (const sender of GMAIL_SENDERS) {
    const outboundSender = (outbound.senders || []).find(item => item.senderInboxId === sender.id);
    observationBySender.set(sender.id,
      Boolean(outboundSender?.ok) && !replyObservation.failedSenderIds.has(sender.id));
  }

  // ── OBSERVE, PERSIST, THEN DECIDE ────────────────────────────────────────
  // Inbound and bounce evidence above has finished writing. Now the mailbox is
  // read for MANUAL replies a person sent from their inbox and those become
  // canonical activity before EITHER recovery sequences or ordinary cold
  // sends are evaluated. A message answered five minutes ago must be visible
  // to every automated execution path in this same cycle.
  //
  // FAIL-CLOSED FRESHNESS. A failed observation means the mailbox may have
  // moved without us. That is a reason to refuse automated SENDS, not a reason
  // to halt the whole agent: reply checks, bounce handling and the dashboard
  // have already run and are unaffected.
  const ownershipContext = buildOwnershipContext({
    boardLeads: ownershipBoard, activities: ownershipActivities,
    outboundObservationOk: outbound.ok, observationBySender, observersBySender: new Map(
      GMAIL_SENDERS.map(sender => {
        const details = gmailObservationDetailsBySender.get(sender.id) || {};
        const ageMs = Date.parse(details.lastSuccessfulObservationAt || '');
        const ageMinutes = Number.isFinite(ageMs) ? Math.max(0, (Date.now() - ageMs) / 60000) : (observationBySender.get(sender.id) ? 0 : null);
        return [sender.id, {
          health: observationBySender.get(sender.id) ? 'healthy' : (getMailboxBackoff(sender.id) ? 'backoff' : 'unavailable'),
          checkpointAgeMinutes: ageMinutes === null ? null : Math.round(ageMinutes),
        }];
      }),
    ),
  });

  // Stage-specific recovery journeys. Gated OFF by default and entirely
  // separate from the cold sequence: it selects on CRM state, never on
  // emailStep, and it cannot resume a held cold sequence. The pass re-reads
  // canonical activities, including any human_response_sent event persisted
  // moments ago, and refuses all execution if mailbox observation failed.
  if (!SCHEDULED_CLIENT_SCOPE) {
    await runStageSequencePass(all, {
      observationBySender, activitiesForCycle: ownershipActivities,
      boardLeadsForCycle: ownershipBoard, sendsBySender, quotaState, windowQuota,
    });
    // Re-engagement Staffing journey: inert until armed (all switches off by default).
    await runReengagementStaffingJourney(all, {
      observationBySender, activitiesForCycle: ownershipActivities, sendsBySender, quotaState, windowQuota,
    });
  }
  todaySent = quotaState.globalCount;
  dailyRemaining = Math.max(0, DAILY_SEND_LIMIT - todaySent);

  // Managed-client meetings, read once for this run's selection and send gates.
  // A failed read holds that client's cold sends for the run, nothing else.
  CLIENT_MEETING_HOLDS = await loadClientMeetingHolds({ store: getLedgerStore() });
  for (const line of describeClientMeetingHolds(CLIENT_MEETING_HOLDS)) console.log(JSON.stringify(line));

  // Phase 1 — new sends (stage === QUEUE_STAGE, never emailed)
  const queued = selectQueued(all);

  // Phase 3 — follow-ups (replied leads already excluded by runReplyCheckPass)
  const followUps = selectFollowUps(all, ownershipActivities);
  for (const pool of [queued, followUps]) {
    for (let i = pool.length - 1; i >= 0; i--) {
      if (!clientSendWindowVerdict(tenantOf(pool[i]), { scheduledClientScope: SCHEDULED_CLIENT_SCOPE }).allowed) pool.splice(i, 1);
    }
  }

  // Temporary recipient-provider admission (cold-delivery-policy.js): only
  // positively Google-hosted recipients enter this run's cold batches. Held
  // leads are untouched — no stage, step, history or suppression change — and
  // become eligible again when the policy is turned off. The pre-send gate in
  // deliverOrdinaryColdStep re-checks every candidate regardless.
  const providerAdmission = await admitByRecipientProvider([...queued, ...followUps], recipientProviderClassifier);
  for (const pool of [queued, followUps]) {
    for (let i = pool.length - 1; i >= 0; i--) if (!providerAdmission.allowed.has(pool[i].id)) pool.splice(i, 1);
  }
  if (providerAdmission.held.length) {
    const byReason = {};
    for (const item of providerAdmission.held) byReason[item.holdReason] = (byReason[item.holdReason] || 0) + 1;
    console.log(JSON.stringify({ event: 'recipient_provider_admission', policy: recipientProviderPolicy(),
      admitted: providerAdmission.allowed.size, held: providerAdmission.held.length, byReason,
      classifier: recipientProviderClassifier.stats() }));
  }

  const effectiveCap = Math.min(sendingWindowSnapshot(windowQuota).globalRemaining, dailyRemaining);
  const windowSummary = [...sendingWindowRemainingBySender(windowQuota)]
    .map(([senderId, remaining]) => `${senderId}:${remaining}`).join(', ');
  console.log(`${all.length} leads · ${queued.length} queued · ${followUps.length} follow-ups due · ${effectiveCap} window successes remaining (${windowSummary}; ${dailyRemaining} remaining today)\n`);

  if (dailyRemaining === 0) {
    console.log('[cap] Daily send limit reached — skipping sends this run');
    return;
  }

  // Holiday send calendar (send-calendar.js): a blackout day sends nothing, all
  // clients and campaigns; follow-ups falling due stay due for the next
  // business day. During the Email 1 freeze only follow-ups go out.
  const sendCalendar = sendCalendarDay(senderDayKey);
  if (sendCalendar.blackout) {
    console.log(`[send-calendar] day=${senderDayKey} SKIPPED: blackout (${sendCalendar.blackout}) — no prospecting sends; ${followUps.length} follow-up(s) and ${queued.length} queued Email 1(s) wait for the next business day`);
    return;
  }

  // Fairness is measured in successful provider sends, never candidates. A
  // normal five-send batch first scans oldest-due follow-ups until four have
  // actually succeeded, then gives initials their reserved position. Refused
  // candidates consume no allocation, and either pool may refill unused space.
  // Several campaigns share `primary`. Queued order is sheet order, so
  // without this the niche sitting earlier in the sheet consumed the whole
  // five-success bucket and the other was deferred with "assigned sender
  // scheduled-window limit reached". Reorder each sender's slice to the 3:2
  // staffing/other reservation, spilling unused reserved capacity immediately.
  // Ordering only: eligibility was decided by selectQueued above, every
  // attempt-time guard below still runs, and slots are still consumed on
  // provider success rather than on attempt.
  if (sendCalendar.email1Freeze) {
    console.log(`[send-calendar] day=${senderDayKey} EMAIL 1 FREEZE (${sendCalendar.email1Freeze}): ${queued.length} queued Email 1(s) held; follow-ups only`);
    queued.splice(0, queued.length);
  }
  const newBatch    = fairShareQueuedOrder(queued,
    senderId => sendingWindowRemainingBySender(windowQuota).get(senderId) || 0);
  const followBatch = followUps;
  const totalCandidates = newBatch.length + followBatch.length;
  // Campaign 3 / Campaign 4 split for today: sends so far, follow-ups due by the
  // end of the Vancouver day, eligible queued Email 1s, per campaign.
  {
    const scalelabCap = Number(SENDER_CAPACITY.clientLimits?.[DEFAULT_CLIENT_ID]?.daily) || 0;
    const leadsById = new Map(all.map(lead => [String(lead.id), lead]));
    // Insurance Campaign 1 first: its allowance comes only from cap above the
    // 170 Campaign 3 and Campaign 4 keep, so with share 0 (today) or a cap of
    // 170 the split below is computed over the whole cap, exactly as before.
    const insuranceShare = insuranceShareFromEnv(process.env, scalelabCap);
    const insuranceSent = insuranceSendsToday(ownershipActivities, senderDayKey,
      id => leadsById.has(id) && isInsuranceMarked(leadsById.get(id)));
    activeInsuranceShare = createInsuranceShareThrottle({ share: insuranceShare, sent: insuranceSent });
    console.log(insuranceShareLogLine(insuranceShare, senderDayKey, { sent: insuranceSent, paused: !insuranceC1Live() }));
    // Re-engagement Staffing next, from the cap above the 170 and the insurance
    // allowance: 0 while its journey is not armed (today), so unchanged.
    const reengagement = reengagementShare(reengagementStaffingSendConfig(process.env), scalelabCap, insuranceShare.allowance);
    const split = campaignSplitFromEnv(process.env, capAfterReengagement(capForCampaignSplit(scalelabCap, insuranceShare), reengagement));
    const sent = campaignSendsToday(ownershipActivities, senderDayKey,
      id => (leadsById.has(id) ? campaignSplitBucket(leadsById.get(id)) : 'unknown'));
    const endOfDay = addVancouverDays(vancouverDayStart(senderDayKey), 1) - 1;
    const dueByCadence = selectFollowUps(all, ownershipActivities, { now: endOfDay, quiet: true });
    // A follow-up cold automation does not own this run (a person owns the
    // reply, an out-of-office awaits its resume date) is refused by the final
    // ownership gate on every attempt, so it holds no slot (owner, 2026-12-08:
    // three OOO-review leads held 3 a day). Same gate, same context; only its
    // observer-health branch is skipped, so a stale mailbox (transient) keeps
    // its slot and nothing is recorded. A gate that fails closed for want of
    // context gives no ownership verdict, and the follow-up keeps its slot.
    const plannedGateContext = { ...ownershipContext, observationBySender: null };
    const notColdOwned = dueByCadence.filter(lead => {
      const gate = coldSendGate(lead, plannedGateContext);
      return Boolean(gate.ownership) && !gate.verdict.allowed;
    });
    const dueToday = notColdOwned.length ? dueByCadence.filter(lead => !notColdOwned.includes(lead)) : dueByCadence;
    if (notColdOwned.length) {
      console.log(`[campaign-split] ${notColdOwned.length} follow-up(s) due today hold no slot: cold automation does not own them (${notColdOwned.map(lead => lead.id).join(', ')})`);
    }
    const count = (list, bucket) => list.filter(lead => campaignSplitBucket(lead) === bucket).length;
    // Per inbox (owner, 2026-12-07): a follow-up goes only from the inbox that
    // sent Touch 1, so each inbox's due follow-ups hold at most the room it has
    // left today. A follow-up whose inbox is not proven holds a slot in full.
    const inboxRoom = Object.fromEntries(GMAIL_SENDERS.map(sender => [sender.id,
      sender.sendEligible ? Math.max(0, Number(sender.dailyLimit) - (sendsBySender.get(sender.id) || 0)) : 0]));
    const followUpsDueByInbox = {};
    for (const lead of dueToday) {
      const bucket = campaignSplitBucket(lead);
      if (bucket !== 'c3' && bucket !== 'c4') continue;
      let senderId = '';
      try { senderId = pinnedSenderId(lead, ownershipActivities); } catch (_) { senderId = ''; }
      if (!senderId) continue;
      followUpsDueByInbox[senderId] = followUpsDueByInbox[senderId] || { c3: 0, c4: 0 };
      followUpsDueByInbox[senderId][bucket] += 1;
    }
    const plan = planDailySplit(split, {
      c3: { sent: sent.c3, email1Sent: sent.email1.c3, followUpsDue: count(dueToday, 'c3'), queuedEmail1: count(newBatch, 'c3') },
      c4: { sent: sent.c4, email1Sent: sent.email1.c4, followUpsDue: count(dueToday, 'c4'), queuedEmail1: count(newBatch, 'c4') },
    }, { room: inboxRoom, followUpsDue: followUpsDueByInbox });
    activeCampaignSplit = createCampaignSplitThrottle({ plan, bucketOf: campaignSplitBucket });
    console.log(splitLogLine(plan, senderDayKey));
  }

  if (totalCandidates === 0) {
    console.log(`Nothing to send. Queue a lead (stage="${QUEUE_STAGE}") or wait for follow-up timers.`);
    return;
  }

  let sent = 0;
  let followUpSent = 0;
  const followBatchesBySender = new Map(GMAIL_SENDERS.map(sender => [sender.id, []]));
  const unownedFollowUps = [];
  for (const lead of followBatch) {
    try {
      const senderId = pinnedSenderId(lead, ownershipActivities);
      if (senderId && followBatchesBySender.has(senderId)) followBatchesBySender.get(senderId).push(lead);
      else unownedFollowUps.push(lead);
    } catch (_) {
      unownedFollowUps.push(lead);
    }
  }
  const followUpIndexBySender = new Map(GMAIL_SENDERS.map(sender => [sender.id, 0]));
  const followUpSentBySender = new Map(GMAIL_SENDERS.map(sender => [sender.id, 0]));

  function providerSuccessCounter(sender, lead) {
    let counted = false;
    return () => {
      if (counted) return;
      recordClientSend(clientCapacity, tenantOf(lead));
      consumeSendingWindowSuccess(windowQuota, sender.id);
      sendsBySender.set(sender.id, (sendsBySender.get(sender.id) || 0) + 1);
      quotaState.globalCount = Number(quotaState.globalCount || 0) + 1;
      counted = true;
    };
  }

  // ── Follow-ups (steps 2 & 3) ──────────────────────────────────────────────
  async function attemptFollowUp(lead) {
    const suppressed = suppressionReason(lead);
    if (suppressed) {
      console.error(`🚫 [SUPPRESSED] refusing follow-up send → ${lead.email} (${cleanCompanyName(lead.company) || lead.id}) — notes contain ${suppressed}`);
      return false;
    }
    const gate = coldSendGate(lead, ownershipContext);
    if (!gate.verdict.allowed) {
      console.error(`🚫 [OWNERSHIP] refusing follow-up send → ${lead.email} — ${gate.verdict.reason}`);
      return false;
    }

    const currentStep = parseInt(lead.emailStep, 10);
    const nextStepNum = currentStep + 1;
    const blocked = coldFollowUpBlockReason(lead);
    if (blocked) {
      console.warn(`⏸️  follow-up deferred → ${lead.email} (${blocked})`);
      return false;
    }
    // Staffing follow-ups use their own locked copy; the cadence, sender,
    // thread and every safety gate below remain the shared ones.
    // A lead without staffing or managed-client copy is deferred: the retired
    // offers' follow-up copy was removed.
    let body;
    let clientCopyVersion = '';
    let clientPersonalization = null;
    let clientCopyAudit = null;
    if (isClientTemplateId(lead.emailTemplateId)) {
      // A managed client's follow-up: its own copy, or a deferral — never the
      // staffing follow-up sequence. The ledger pins the version of an attempted
      // step and the claims its thread began with.
      try {
        const email = renderClientLeadEmail(lead, nextStepNum, { activities: ownershipActivities });
        const bad = validateClientLeadEmail(lead, email, nextStepNum);
        if (bad) throw new Error(bad);
        body = email.body;
        clientCopyVersion = email.copyVersion;
        clientPersonalization = email.personalization || null;
        clientCopyAudit = { threadCopyVersion: email.threadCopyVersion, copyVersionReason: email.copyVersionReason };
      } catch (error) {
        console.warn(`⏸️  follow-up deferred → ${lead.email} (${error.message})`);
        return false;
      }
    } else if (isStaffingTemplateId(lead.emailTemplateId)) {
      try { body = staffingFollowUpBody(lead, nextStepNum, ownershipActivities); }
      catch (error) {
        console.warn(`⏸️  follow-up deferred → ${lead.email} (${error.message})`);
        return false;
      }
    } else {
      console.warn(`⏸️  follow-up deferred → ${lead.email} (no follow-up copy exists for this lead)`);
      return false;
    }
    const preview = body.split('\n')[2] || '';
    // Client capacity before any sender is considered: a client at its cap (or
    // with sending disabled) never borrows another client's capacity.
    const clientCap = clientCapacityVerdict(clientCapacity, tenantOf(lead));
    if (!clientCap.allowed) { console.warn(`⏸️  deferred → ${lead.email} (client capacity: ${clientCap.reason})`); return false; }
    let senderChoice;
    try { senderChoice = chooseSender({
      lead, activities: ownershipActivities, senders: GMAIL_SENDERS, sendsToday: sendsBySender,
      windowRemainingBySender: sendingWindowRemainingBySender(windowQuota), step: nextStepNum,
    }); }
    catch (error) { console.warn(`⏸️  follow-up deferred → ${lead.email} (${error.message})`); return false; }
    if (!senderChoice.sender) { console.warn(`⏸️  follow-up deferred → ${lead.email} (${senderChoice.reason})`); return false; }
    const selectedSender = senderChoice.sender;
    let thread;
    try {
      thread = await resolveColdFollowUpThread({ gmail: gmailForSender(selectedSender), lead, activities: ownershipActivities, expectedSenderId: selectedSender.id });
    } catch (error) {
      console.warn(`⏸️  follow-up deferred → ${lead.email} (Gmail thread verification failed: ${error.message})`);
      return false;
    }
    if (!thread) {
      console.warn(`⏸️  follow-up deferred → ${lead.email} (canonical Gmail thread could not be proven)`);
      return false;
    }
    const subject = thread.subject;

    if (DRY_RUN) {
      const fupPitchTier = lead.tier === 'busy' ? 'busy' : 'medium';
      const rawCo = lead.company || '';
      const cleanCo = cleanCompanyName(rawCo);
      console.log(`— WOULD SEND (step ${nextStepNum}) →  ${lead.email}  (${rawCo || lead.first || lead.id})`);
      if (rawCo && rawCo !== cleanCo) console.log(`   Company: "${rawCo}" → "${cleanCo}"`);
      console.log(`   Pitch:   ${fupPitchTier}`);
      console.log(`   Subject: ${subject}`);
      console.log(`   Preview: ${preview}`);
      console.log(`   Link:    ${buildProposalLink(lead)}\n`);
      return false;
    }

    if (!SENDING_ENABLED) {
      console.log(`⛔ [kill-switch] would send (step ${nextStepNum}) → ${lead.email}  (${cleanCompanyName(lead.company) || lead.id})`);
      console.log(`   Subject: ${subject}`);
      return false;
    }

    try {
      const attribution = withClientCopyVersion(coldSendAttribution(lead, nextStepNum), clientCopyVersion, clientPersonalization, clientCopyAudit);
      const delivery = await deliverOrdinaryColdStep({
        lead, step: nextStepNum, sender: selectedSender, subject, body, attribution,
        activitiesForCycle: ownershipActivities, thread,
        onProviderSuccess: providerSuccessCounter(selectedSender, lead),
      });
      if (!delivery.delivered) {
        console.warn(`⏸️  follow-up deferred → ${lead.email} (${delivery.reason})`);
        return false;
      }
      sent++;
      followUpSent++;
      followUpSentBySender.set(selectedSender.id, (followUpSentBySender.get(selectedSender.id) || 0) + 1);
      console.log(`${delivery.recovered ? '♻️ Recovered' : '✅ Sent'} (step ${nextStepNum}) → ${lead.email}  (${sent}/${effectiveCap})`);
      return true;
    } catch (e) {
      console.error(`❌ Failed (step ${nextStepNum}) → ${lead.email}: ${e.message}`);
      return false;
    }
  }

  async function fillSenderFollowUps(senderId, successTarget = Infinity) {
    const batch = followBatchesBySender.get(senderId) || [];
    let index = followUpIndexBySender.get(senderId) || 0;
    while (index < batch.length && sent < effectiveCap
      && senderMayStillSend(GMAIL_SENDERS.find(sender => sender.id === senderId))
      && (!activeSendQuota || activeSendQuota.canStart(senderId))
      && (sendingWindowRemainingBySender(windowQuota).get(senderId) || 0) > 0
      && (followUpSentBySender.get(senderId) || 0) < successTarget) {
      await attemptFollowUp(batch[index++]);
    }
    followUpIndexBySender.set(senderId, index);
  }

  // Apply the established 4-follow-up/1-initial policy independently to each
  // sender's remaining five-success bucket. Stage and intent sends may already
  // have consumed part of a bucket, so fairness uses what remains right now.
  if (FOLLOW_UP_DRAIN_MODE) console.log('[follow-up drain] FOLLOW_UP_DRAIN_MODE on — follow-ups may use each sender\'s whole window; initials fill only what is left');

  // ── New sends (step 1) ────────────────────────────────────────────────────
  async function attemptNewLead(lead, selectedSender) {
    if (sent >= effectiveCap || sendingWindowSnapshot(windowQuota).globalRemaining <= 0) return;
    const suppressed = suppressionReason(lead);
    if (suppressed) {
      console.error(`🚫 [SUPPRESSED] refusing step-1 send → ${lead.email} (${cleanCompanyName(lead.company) || lead.id}) — notes contain ${suppressed}`);
      return;
    }
    const gate = coldSendGate(lead, ownershipContext);
    if (!gate.verdict.allowed) {
      console.error(`🚫 [OWNERSHIP] refusing step-1 send → ${lead.email} — ${gate.verdict.reason}`);
      return;
    }

    // Client capacity before any sender is considered: a client at its cap (or
    // with sending disabled) never borrows another client's capacity.
    const clientCap = clientCapacityVerdict(clientCapacity, tenantOf(lead));
    if (!clientCap.allowed) { console.warn(`⏸️  deferred → ${lead.email} (client capacity: ${clientCap.reason})`); return; }
    if (resolveLeadFamily(lead).family === CAMPAIGN_FAMILY.UNROUTED) {
      console.warn(`🧭 [routing] skipping step-1 send → ${lead.email} — unknown or ambiguous niche`);
      return;
    }
    const campaignProvider = providerForLead(lead);
    if (campaignProvider.provider === 'smartlead') {
      if (DRY_RUN) { console.log(`— WOULD ADD TO SMARTLEAD → ${lead.email} (campaign ${campaignProvider.externalCampaignId || 'missing mapping'})`); return; }
      try {
        const result = await withAuth(() => enqueueSmartleadLead(lead, campaignProvider));
        console.log(result.testMode ? `🧪 Smartlead test mode — no upload → ${lead.email}` : `✅ Added to Smartlead campaign → ${lead.email}`);
      } catch (e) { console.error(`❌ Smartlead enqueue failed → ${lead.email}: ${e.message}`); }
      return;
    }
    // Building step 1 can THROW rather than emit a half-merged email (see
    // guaranteeFor). That must become a draft for review, not an unhandled
    // error or a "send failed" log line — the lead is fine, the data isn't.
    let built;
    try {
      if (isManagedFamily(familyForLead(lead))) {
        // A managed client's lead sends its client's copy or nothing: never
        // ScaleLab's staffing copy. The opener was researched and
        // stored at import; the renderer only merges it, and throws (draft
        // for review) when it is missing, unreviewed or stale.
        if (!isClientTemplateId(lead.emailTemplateId)) throw new Error('managed client lead has no client template');
        const email = renderClientLeadEmail(lead, 1, { activities: ownershipActivities });
        built = { subject: email.subject, body: email.body, link: '', opener: 'stored client personalization', openerTier: 'LOCKED', pitchTier: familyForLead(lead), copyVersion: email.copyVersion, clientPersonalization: email.personalization || null, clientCopyAudit: { threadCopyVersion: email.threadCopyVersion, copyVersionReason: email.copyVersionReason } };
      } else if (isStaffingTemplateId(lead.emailTemplateId)) {
        if (familyForLead(lead) !== CAMPAIGN_FAMILY.STAFFING) {
          throw new Error('staffing template cannot send for a non-staffing family');
        }
        // The opening was researched, audited and approved offline; the agent
        // only merges it. renderStaffingEmail throws when it is missing.
        const email = renderStaffingEmail(lead, 1, { activities: ownershipActivities });
        const bad = validateStaffingEmail(email, 1);
        if (bad) throw new Error(bad);
        built = { ...email, link: '', opener: 'approved staffing opening', openerTier: 'LOCKED', pitchTier: 'industrial_staffing' };
      } else {
        // Only staffing and managed-client copy exists. The retired offers'
        // cold copy was removed, so any other lead becomes a draft for review.
        throw new Error(familyForLead(lead) === CAMPAIGN_FAMILY.STAFFING
          ? 'staffing lead has no staffing template'
          : 'no email copy exists for this lead (only staffing and managed-client copy can send)');
      }
    } catch (e) {
      console.error(`✎ [draft] could not build step 1 → ${lead.email} — ${e.message}`);
      await withAuth(() => queueDraft(lead, {
        mode: 'draft', body: '', confidence: 0,
        reason: `cold email could not be built: ${e.message}`,
      }));
      return;
    }
    const {
      subject, body, link, opener, openerTier, pitchTier,
      cta, personalizationBlocks, demoIncluded, requiredBlocks,
      personalizationClaims, verifiedFactIds, demoCta, approvedGuarantee,
      personalizationMetadata, subjectMetadata,
    } = built;

    // Validate the exact assembled body in every mode. Dry runs preview this
    // same normalized value; live runs fail closed and preserve the lead.
    const invalid = isClientTemplateId(lead.emailTemplateId)
      ? validateClientLeadEmail(lead, { subject, body, copyVersion: built.copyVersion, ...(built.clientPersonalization ? { personalization: built.clientPersonalization } : {}) }, 1, { activities: ownershipActivities })
      : isStaffingTemplateId(lead.emailTemplateId)
      ? validateStaffingEmail({ subject, body, campaignId: staffingCampaignFor(lead)?.id }, 1)
      : validateColdEmail(lead, subject, body, link, {
        cta, personalizationBlocks, demoIncluded, requiredBlocks,
        personalizationClaims, verifiedFactIds, demoCta, approvedGuarantee,
        subjectMetadata,
      });
    if (invalid) {
      console.error(`✎ [draft] not sending step 1 → ${lead.email} — ${invalid}`);
      if (!DRY_RUN) {
        await withAuth(() => queueDraft(lead, {
          mode: 'draft', body, confidence: 0,
          reason: `cold email failed validation: ${invalid}`,
        }));
        // Park the lead OUT of queued selection once its draft exists. The copy
        // is deterministically invalid for this data, so re-deciding it every
        // 30 minutes only re-spends an opener call and appends a duplicate
        // draft row, while the window's remaining capacity goes to nobody. The
        // lead is not deleted and not suppressed: stage stays "Queued", the
        // ReplyDrafts row holds the exact failure, and clearing emailStatus —
        // the documented re-queue path — puts it straight back in the pool.
        await withAuth(() => markColdStepDrafted(lead, invalid));
      }
      return;
    }
    const validatedPersonalizationMetadata = personalizationMetadata
      ? { ...personalizationMetadata, validationStatus: 'valid' }
      : null;

    if (DRY_RUN) {
      const rawCo  = lead.company || '';
      const cleanCo = cleanCompanyName(rawCo);
      console.log(`— WOULD SEND (step 1) →  ${lead.email}  (${rawCo || lead.first || lead.id})`);
      if (rawCo && rawCo !== cleanCo) console.log(`   Company: "${rawCo}" → "${cleanCo}"`);
      console.log(`   Pitch:   ${pitchTier}`);
      const subjectLabel = subjectMetadata
        ? `level ${subjectMetadata.level}, ${subjectMetadata.angleId}`
        : 'locked template subject';
      console.log(`   Subject: ${subject}  [${subjectLabel}]`);
      console.log(`   Opener:  ${opener}  [${openerTier}]`);
      console.log(`   Link:    ${link}`);
      if (validatedPersonalizationMetadata) console.log(`   Personalization: ${JSON.stringify(validatedPersonalizationMetadata)}`);
      console.log('   ── FINAL SUBJECT ──');
      console.log(subject);
      console.log('   ── FINAL BODY ──');
      console.log(body);
      console.log('   ── END FINAL EMAIL ──\n');
      return;
    }

    if (!SENDING_ENABLED) {
      console.log(`⛔ [kill-switch] would send (step 1) → ${lead.email}  (${cleanCompanyName(lead.company) || lead.id})`);
      console.log(`   Subject: ${subject}`);
      return;
    }

    try {
      const attribution = withClientCopyVersion(coldSendAttribution(lead, 1, { personalizationMetadata: validatedPersonalizationMetadata }), built.copyVersion, built.clientPersonalization, built.clientCopyAudit);
      const delivery = await deliverOrdinaryColdStep({
        lead, step: 1, sender: selectedSender, subject, body, attribution,
        personalizationMetadata: validatedPersonalizationMetadata,
        activitiesForCycle: ownershipActivities,
        onProviderSuccess: providerSuccessCounter(selectedSender, lead),
      });
      if (!delivery.delivered) {
        console.warn(`⏸️  step-1 deferred → ${lead.email} (${delivery.reason})`);
        return;
      }
      sent++;
      console.log(`${delivery.recovered ? '♻️ Recovered' : '✅ Sent'} (step 1) → ${lead.email}  (${sent}/${effectiveCap})`);
    } catch (e) {
      console.error(`❌ Failed (step 1) → ${lead.email}: ${e.message}`);
    }

  }

  const newBatchBySender = new Map(GMAIL_SENDERS.map(sender => [sender.id, []]));
  // Franchise leads are spread through each lane, not sent as one block (owner 2026-11-25).
  // Campaign 4 Email 1s are placed in proportion to the Email 1 room each
  // campaign has left today (ordering only), so Campaign 3's larger queue
  // cannot take every slot before them.
  for (const lead of interleaveFranchiseLeads(interleaveCampaign4Leads(newBatch, campaign4Email1Fraction(activeCampaignSplit.plan), isCampaign4Marked))) {
    let choice;
    try { choice = chooseSender({ lead, activities: ownershipActivities,
      senders: GMAIL_SENDERS, sendsToday: sendsBySender,
      windowRemainingBySender: sendingWindowRemainingBySender(windowQuota), step: 1 }); }
    catch (error) { console.warn(`⏸️  sender routing refused → ${lead.email} (${error.message})`); continue; }
    if (!choice.sender || !newBatchBySender.has(choice.sender.id)) {
      console.warn(`⏸️  sender routing deferred → ${lead.email} (${choice.reason || 'sender unavailable'})`);
      continue;
    }
    newBatchBySender.get(choice.sender.id).push(lead);
  }
  // Insurance Campaign 1: within each sender's lane its catch-all addresses go
  // last among its own leads. Ordering only: every other lead keeps its exact
  // position, and a lane with no insurance lead is left as it is.
  for (const [senderId, lane] of newBatchBySender) newBatchBySender.set(senderId, insuranceCatchAllsLast(lane));

  async function runSenderLane(sender) {
    activeSendQuota?.laneStarted(sender.id);
    try {
      const senderRemaining = sendingWindowRemainingBySender(windowQuota).get(sender.id) || 0;
      await fillSenderFollowUps(sender.id,
        followUpSuccessTarget(senderRemaining, { drain: FOLLOW_UP_DRAIN_MODE }));
      for (const lead of newBatchBySender.get(sender.id) || []) {
        if (sent >= effectiveCap || !senderMayStillSend(sender)
          || (activeSendQuota && !activeSendQuota.canStart(sender.id))) break;
        await attemptNewLead(lead, sender);
      }
      // Refill unused initial capacity with due follow-ups in the same lane.
      await fillSenderFollowUps(sender.id);
    } finally { activeSendQuota?.laneFinished(sender.id); }
  }
  const eligibleLanes = GMAIL_SENDERS.filter(item => item.sendEligible
    && (!activeSendQuota || activeSendQuota.canStart(item.id)));
  const outcomes = await runClientOverlappedSenderLanes(eligibleLanes, runSenderLane,
    { parallel: Boolean(activeSendQuota) && concurrentSenderLanesEnabled() });
  const failures = outcomes.filter(outcome => outcome.status === 'rejected');
  for (const outcome of failures) console.error(`[sender-lane] worker failed: ${outcome.reason?.message || outcome.reason}`);
  if (failures.length) throw new AggregateError(failures.map(item => item.reason), 'sender lane failed');
  // Ownership-conflicted or legacy-unowned follow-ups still fail closed and
  // are inspected only after every valid sender bucket has had its fair refill.
  for (const lead of unownedFollowUps) {
    if (sent >= effectiveCap || sendingWindowSnapshot(windowQuota).globalRemaining <= 0) break;
    const suppressed = suppressionReason(lead);
    if (suppressed) {
      console.error(`🚫 [SUPPRESSED] refusing follow-up send → ${lead.email} (${cleanCompanyName(lead.company) || lead.id}) — notes contain ${suppressed}`);
      continue;
    }
    const gate = coldSendGate(lead, ownershipContext);
    if (!gate.verdict.allowed) {
      console.error(`🚫 [OWNERSHIP] refusing follow-up send → ${lead.email} — ${gate.verdict.reason}`);
      continue;
    }

    const currentStep = parseInt(lead.emailStep, 10);
    const nextStepNum = currentStep + 1;
    const blocked = coldFollowUpBlockReason(lead);
    if (blocked) {
      console.warn(`⏸️  follow-up deferred → ${lead.email} (${blocked})`);
      continue;
    }
    // Staffing follow-ups use their own locked copy; the cadence, sender,
    // thread and every safety gate below remain the shared ones.
    // A lead without staffing or managed-client copy is deferred: the retired
    // offers' follow-up copy was removed.
    let body;
    if (isStaffingTemplateId(lead.emailTemplateId)) {
      try { body = staffingFollowUpBody(lead, nextStepNum, ownershipActivities); }
      catch (error) {
        console.warn(`⏸️  follow-up deferred → ${lead.email} (${error.message})`);
        continue;
      }
    } else {
      console.warn(`⏸️  follow-up deferred → ${lead.email} (no follow-up copy exists for this lead)`);
      continue;
    }
    const preview     = body.split('\n')[2] || '';
    // Client capacity before any sender is considered: a client at its cap (or
    // with sending disabled) never borrows another client's capacity.
    const clientCap = clientCapacityVerdict(clientCapacity, tenantOf(lead));
    if (!clientCap.allowed) { console.warn(`⏸️  deferred → ${lead.email} (client capacity: ${clientCap.reason})`); continue; }
    let senderChoice;
    try { senderChoice = chooseSender({
      lead, activities: ownershipActivities, senders: GMAIL_SENDERS, sendsToday: sendsBySender,
      windowRemainingBySender: sendingWindowRemainingBySender(windowQuota), step: nextStepNum,
    }); }
    catch (error) { console.warn(`⏸️  follow-up deferred → ${lead.email} (${error.message})`); continue; }
    if (!senderChoice.sender) { console.warn(`⏸️  follow-up deferred → ${lead.email} (${senderChoice.reason})`); continue; }
    const selectedSender = senderChoice.sender;
    let thread;
    try {
      thread = await resolveColdFollowUpThread({ gmail: gmailForSender(selectedSender), lead, activities: ownershipActivities, expectedSenderId: selectedSender.id });
    } catch (error) {
      console.warn(`⏸️  follow-up deferred → ${lead.email} (Gmail thread verification failed: ${error.message})`);
      continue;
    }
    if (!thread) {
      console.warn(`⏸️  follow-up deferred → ${lead.email} (canonical Gmail thread could not be proven)`);
      continue;
    }
    const subject = thread.subject;

    if (DRY_RUN) {
      const fupPitchTier = lead.tier === 'busy' ? 'busy' : 'medium';
      const rawCo  = lead.company || '';
      const cleanCo = cleanCompanyName(rawCo);
      console.log(`— WOULD SEND (step ${nextStepNum}) →  ${lead.email}  (${rawCo || lead.first || lead.id})`);
      if (rawCo && rawCo !== cleanCo) console.log(`   Company: "${rawCo}" → "${cleanCo}"`);
      console.log(`   Pitch:   ${fupPitchTier}`);
      console.log(`   Subject: ${subject}`);
      console.log(`   Preview: ${preview}`);
      console.log(`   Link:    ${buildProposalLink(lead)}\n`);
      continue;
    }

    if (!SENDING_ENABLED) {
      console.log(`⛔ [kill-switch] would send (step ${nextStepNum}) → ${lead.email}  (${cleanCompanyName(lead.company) || lead.id})`);
      console.log(`   Subject: ${subject}`);
      continue;
    }

    try {
      const attribution = coldSendAttribution(lead, nextStepNum);
      const delivery = await deliverOrdinaryColdStep({
        lead, step: nextStepNum, sender: selectedSender, subject, body, attribution,
        activitiesForCycle: ownershipActivities, thread,
        onProviderSuccess: providerSuccessCounter(selectedSender, lead),
      });
      if (!delivery.delivered) {
        console.warn(`⏸️  follow-up deferred → ${lead.email} (${delivery.reason})`);
        continue;
      }
      sent++;
      console.log(`${delivery.recovered ? '♻️ Recovered' : '✅ Sent'} (step ${nextStepNum}) → ${lead.email}  (${sent}/${effectiveCap})`);
    } catch (e) {
      console.error(`❌ Failed (step ${nextStepNum}) → ${lead.email}: ${e.message}`);
    }

  }

  console.log(`\nDone. ${DRY_RUN ? `Evaluated ${totalCandidates} bounded candidate(s).` : `Sent ${sent}/${effectiveCap}; ${totalCandidates} bounded candidate(s) available.`}`);
}

async function run() {
  let terminationReason = 'complete';
  try { if (PLACEMENT_TEST_LABEL) await runPlacementTestPass();
  else await runInner(); }
  catch (error) { terminationReason = 'fatal'; throw error; }
  finally {
    if (activeSendQuota) {
      try { await activeSendQuota.finish(terminationReason); }
      finally { await activeSendQuotaStore?.close(); }
    }
  }
}

run().catch(e => {
  console.error('\n[FATAL]', e.message);
  process.exit(1);
}).finally(() => { if (process.connected) process.disconnect(); });
