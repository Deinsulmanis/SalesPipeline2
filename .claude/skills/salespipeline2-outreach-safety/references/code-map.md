# Code map — outreach safety

Where each guarantee lives. Paths are relative to the repo root. Verify a symbol
with `grep` before relying on it; this map describes structure, not line numbers.

## Processes

| Process | Entry | Role |
|---|---|---|
| Web server | `server.js` | Dashboard API, cron scheduler, Calendar sync, landing collector, egress meter. Spawns the agent. |
| Outreach agent | `outreach-agent.js` | One pass per spawn: send window (:00/:30), check-only (:15/:45: replies, bounces, observers), intent-only (backstop). Reads the canonical corpus once at run start (`readLeads(snapshot.coldEmail)` in `run()`). |

Only one agent pass runs at a time (`launchAutomationAfterCalendar` reserves the
slot synchronously). `/api/agent/status` shows `running`.

## Send path (in order)

| Step | Where |
|---|---|
| Selection / cadence | `outreach-agent.js` (`selectQueued`, follow-up selection), `integrations/outreach-queue.js` |
| Ownership verdict | `integrations/automation-ownership.js` → `deriveAutomationOwnership` (OWNER / BLOCKED_BY) |
| Suppression verdict | `integrations/pipeline-state.js` → `sendSuppressionReason`, `SEND_SUPPRESSION_TAGS`, `manualHoldReleased` (`[RESUME: <ISO>]`) |
| Process authorization | `integrations/send-authorization.js` (`SENDING_ENABLED` + `SEND_AUTHORIZED_ENV` must match the runtime) |
| Final fresh gate | `integrations/send-safety-revalidate.js` → `guardProviderSend` → `revalidateFreshSendSafety` → `evaluateFreshSendSafety` (codes: `revalidation_unavailable`, `identity_changed`, `manual_hold`, `unsubscribed`, `not_interested`, `bounced`, `suppressed`, `terminal_state`, `staffing_launch_paused`) |
| Fresh single-lead read | `integrations/fresh-send-state.js` → `createFreshSendStateLoader` / `freshLeadFromSnapshot` (Supabase `getOutreachLeadById` in primary+supabase mode; Sheets rows otherwise). Wired in `outreach-agent.js` `freshSendSafetyDeps()` and the warm-reply final gate. |
| Reservation | `integrations/send-lock.js`, `send-reservation-rules.js` (STATUS, takeover rules), `send-reservation-store.js` (table `outbound_send_reservations`), `outbound-action-id.js` (deterministic ids) |
| Uncertain-send handling | `integrations/send-reconciliation.js` (operator actions; never a resend), `provider-delivery-error.js` |
| Threading / sender ownership | `integrations/gmail-threading.js`, `provider-ownership.js`, `gmail-followup-safety.js`, `gmail-sender-routing.js` |
| Caps / windows | `integrations/gmail-sender-capacity.js`, `sending-window-quota.js`, `gmail-inbox-registry.js` (+ runtime overlay sheet). The boot log's cap summary is computed before the overlay loads — trust the per-window `remaining` line and `[cap] N/<ceiling>`. |

## Archive and retired offers

| Concern | Where |
|---|---|
| Archive marker, retired offers, dental recognition, archive/restore plans | `integrations/lead-archive.js` (`outreachBlockForLead` is the one question every send path asks) |
| Enforcement | `routedLeadReady` / `validateRoute` (campaign-routing), `deriveAutomationOwnership` post-filter + rule 1b, `evaluateFreshSendSafety` (codes `archived`, `offer_retired`), `sequenceAllowedForLead`, `promotionSuppressionReason`, `pendingIntentWork`, sender-balance workload |
| Sticky state | `[ARCHIVED` is in `SAFETY_NOTE_MARKERS` / `SEND_SUPPRESSION_TAGS`; `applyCanonicalChange` keeps an archived lead's stage (`archivedStageKept`); only restore passes `releaseMarkers: [ARCHIVE_MARKER_PREFIX]` |
| Offer retirement migration | `integrations/offer-retirement.js`; `GET`/`POST /api/ops/offer-retirement/:offerId` (dry run, bounded CAS batches) |
| Archive UI / API | `GET /api/archive`, `POST /api/archive/leads/:id[/restore]`, `POST /api/archive/cards/:id/restore`; `rejectArchived` guards mutation routes |

## Email verification outcomes

| Concern | Where |
|---|---|
| Hold, send-last and result record from a verifier's result | `integrations/email-verification-outcomes.js` (`planEmailVerificationOutcomes`, `applyEmailVerificationOutcomes`); `POST /api/email-verification/outcomes` (dry run by default, canonical-only, one CAS per lead through `applyLeadChanges`). Writes `notes` only: `[MANUAL HOLD]` for a hold, plus one `[EMAIL VERIFY: <provider> <date> <result>[ catch-all| not catch-all][; send last|; excluded]]` tag. An invalid result can only be held; a hold a past `[RESUME:` would release is refused. Never touches `campaign_notes` (sealed profiles, `review_status`), stage, status, step or sender |
| Send rank from the tag | `readEmailVerification`, `emailVerificationRank` (0 valid not catch-all, 1 valid catch-all, 2 send last, 3 excluded). Read only by the Re-engagement Staffing journey (Email 1 order and its 14-day freshness rule) |
| Docs | `docs/email-verification-outcomes.md` |

## Insurance Campaign 1 (ScaleLab, paused, no copy)

| Concern | Where |
|---|---|
| Identity, pause switch, send gate, queue guard, write guard, render | `integrations/insurance-campaign.js` (`insuranceSendBlock`, `insuranceQueueRefusal`, `insuranceCampaignNotesRefusal`); not a staffing campaign, so it has its own gate |
| Enforcement | `queueSelectedLeads` (first check), `applyCanonicalChange` in `outreach-state.js` (no move to Queued), `routedLeadReady` (before the legacy bypass) / `validateRoute`, `evaluateFreshSendSafety` (code `insurance_campaign_1_held`) |
| Copy, merge rules and validator | `integrations/insurance-campaign-1-copy.js`: `SLOTS` (v1 for `renewal_list_tx`, `renewal_list_or`, `hiring_growth`; the rest `null`), `mergeValue` (how a stored value is printed), `withoutNameTail` (an agency name prints without its partner, division or tagline tail), `insuranceCopyRenderProblem` (can this lead's values fill this copy; a one-state hook needs a lead in that state). A lead that cannot render cannot be assigned or sent |
| Sealed profile, import, copy assignment | `insurance-campaign-1-profile.js`, `-import.js`, `-assign.js`; `POST /api/insurance/campaign-1/leads/{import,assign}`, `GET /api/insurance/campaign-1/status` |
| 3-email sequence with per-lead values (2026-12-08) | `integrations/insurance-campaign-1-sequence.js` (copy, opener rules, `cleanFirstName`, `sequenceVarsProblem`, `sequenceCopyProblem`, `renderInsuranceSequence`), `-sequence-assign.js`; `POST /api/insurance/campaign-1/sequence/assign` (REVIEW_READY only) |
| Daily share (own bucket; 170 protected for Campaigns 3 and 4) | `integrations/insurance-campaign-1-share.js`; `[insurance-share]` log line per send run |
| Design, assignment and turn-on steps | `docs/insurance-campaign-1.md` |

## Re-engagement Staffing Campaign (ScaleLab, moved V1 rows, not armed)

| Concern | Where |
|---|---|
| Identity, sealed profile, hold on every other path, write guards | `integrations/reengagement-staffing-campaign.js` (`reengagementStaffingSendBlock` by purpose, `reengagementStaffingHold`, `reengagementStaffingApprovalTransition`, `reengagementStaffingCampaignNotesRefusal`), `-profile.js` (`approved_at` / `approved_by` only on `SEND_READY`), `-move.js` |
| Journey rules (pure) | `integrations/reengagement-staffing-send.js`: env `REENGAGEMENT_STAFFING_{LIVE,INBOXES,DAILY_SENDS,START_DATE}` (all off by default), readiness (SEND_READY, GetLeads record not invalid or excluded, Email 1 verification at most 14 days old, start date), cadence (Email 2 +3 business days, Email 3 +4, Email 1's thread and inbox), send calendar, stop rules, daily share (`min(share, cap − 170 − insurance allowance)`), ids `seq:CE-<id>:reengagement_staffing_v1:<n>` |
| Journey run | `integrations/reengagement-staffing-pass.js` (`runReengagementStaffingPass`: final gate, ENROLLED, `sequence_send_reserved` `…:attempt:<k>`, provider, `sequence_step_sent`; uncertain = reservation unresolved, never resent); wired in `outreach-agent.js` `runReengagementStaffingJourney` (after the stage journeys; `sendEmail` action type `gmail_reengagement_step` → gate purpose `reengagement_staffing`); own split bucket `rs` |
| Final gate | `evaluateFreshSendSafety` purpose `reengagement_staffing` (codes `reengagement_staffing_held`, `reengagement_purpose_refused` for any other lead); `warm` → `reengagement_staffing_reply_by_person`; `human_reply` allowed |
| Owner approval | `integrations/reengagement-staffing-approval.js`; `POST /api/reengagement-staffing/leads/approve` (approve / revoke, md5 of ids, dry run by default, canonical-only, CAS on `campaign_notes`); `GET /api/reengagement-staffing/status` (`journey`, `byVerification`) |
| Replies | `integrations/reengagement-staffing-replies.js` ("more info" / "yes" → INTERESTED, "no" → NOT_INTERESTED, bare answers only; every automated response → HUMAN_REVIEW); overlay in `reply-decision.js` `interpretInboundReply`, policy in `handlePositiveAutomation`, draft-only in `handleQuestion` |
| Docs | `docs/reengagement-staffing-campaign.md` |

## Canonical state

| Concern | Where |
|---|---|
| Reads / writes of `outreach_leads` | `integrations/outreach-state.js` — `readOutreachCorpus` (full corpus; run-start only), `getOutreachLeadById`, `getOutreachLeadByEmail`, `applyLeadChange` (CAS on `revision` + Sheets mirror) |
| Mirror-fallback policy | `outreach-state.js` → `sheetsFallbackAllowed(purpose, env)` |
| Sticky markers | `outreach-state.js` → `SAFETY_NOTE_MARKERS`, `RELEASABLE_NOTE_MARKERS`, `preserveSafetyMarkers`, `mergeNotesPatch` (`releaseMarkers`, `optOutCorrection`) |
| Activity ledger | Sheets `ColdCallActivity` mirrored to Supabase (`supabase-mirror.js`); events carry stable ids (`stableActivityId`) |
| Pipeline board | Sheets `Leads` (card id `CE-<leadId>`); new rows only via `integrations/leads-sheet-append.js` → `appendLeadsRow` (appendCells, never `values.append`, which can land in the wrong column block) |
| Suppression list | Sheets `Suppression` (loaded by the snapshot; `[Suppression] loaded N` in logs) |

## Replies

| Concern | Where |
|---|---|
| Prospect-owned text | `integrations/mailbox-observation-events.js` → `ownReplyText` (plain → HTML cut at quote → snippet); `humanReplyText` (our own outbound: text/plain only) |
| Quote stripping | `integrations/reply-reconciliation.js` → `stripQuotedReply` (HTML-aware; line and mid-line attribution markers; scrubs our own outbound copy) |
| MIME helpers | `integrations/gmail-mailbox-observer.js` → `firstPlainText`, `firstHtmlText` |
| Classification | `integrations/reply-classifier.js`, `canonical-reply.js`, `reply-decision.js` |
| Explicit opt-out (deterministic, before any model) | `canonical-reply.js` → `explicitOptOutSignal`: a phrase anywhere (`UNSUBSCRIBE_MARKERS`), a misspelled "unsubscribe" (`isUnsubscribeTypo`), or a bare "stop" / "remove" that is the whole message plus a signature (`bareOptOutCommand`). `reply-classifier.js` flattens text, so it reads the bare command from the unflattened copy. An automatic reply is not opted out by wording on the ScaleLab route |
| Stored-reply opt-out scan (read only) | `integrations/opt-out-scan.js`; `GET /api/ops/opt-out-scan`. A lead it reports is suppressed by a person: `PATCH /api/coldemail/:id/stage` `{ "stage": "Unsubscribed" }` (allowed on an archived lead; not idempotent, one call) |
| Reply watchdog | `integrations/reply-watchdog.js` → `orphanedHumanReplies`; dispositions (`DISPOSITION`): human or automated response, human review, archived lead, corrected classification, suppressed lead (a `[MANUAL HOLD]` alone is not one). `resolvedWatchdogAlerts` marks an earlier alert resolved once (`watchdog_alert_resolved`). Run by the agent after the reply check and by `/api/crm/health` (`reply.orphaned_human_inbound`) |
| Replay of stored verdicts | `integrations/inbound-reply-guard.js` → `recordedTerminalReply`; `late-reply.js` |
| Human overrides | `integrations/reply-overrides.js`; `POST /api/leads/:id/reply-override` (+ `/reverse`) |
| False opt-out correction | `integrations/false-opt-out-correction.js` → `applyFalseOptOutCorrection`; `POST /api/coldemail/:id/false-opt-out-correction` |

## Observers

| Concern | Where |
|---|---|
| Gmail history observation | `integrations/gmail-mailbox-observer.js` → `observeMailbox`, `listChangedIds` (cursor adopted only after all pages; bounded pages; identity check; quota backoff) |
| Health | `integrations/gmail-observer-health.js`; surfaced by `GET /api/integrations/gmail-inboxes` (also shows caps; costs one server corpus read) |
| Sent-mail detection | `integrations/human-outbound.js` (observer owns it; the legacy scan logs `skipped … observer_owns_sent`) |

## Calendar

| Concern | Where |
|---|---|
| Sync | `integrations/google-calendar.js` → `runGoogleCalendarSync` (zero events ⇒ no CRM load; any failed plan item throws ⇒ checkpoint not advanced) |
| Launch gate | `server.js` → `observeCalendarBeforeAutomation`, `launchAutomationAfterCalendar` (`[Calendar safety] … blocked` in logs) |
| Booking → promotion | `server.js` `applyCalendarPlanItem`; `integrations/promotion-policy.js` (`promotionSuppressionReason` blocks automatic promotion of suppressed leads) |

## LinkedIn channel (HeyReach, ScaleLab only)

Off unless `HEYREACH_ENABLED` is exactly `true`. Never sends email. Details: `docs/heyreach-linkedin.md`.

| Concern | Where |
|---|---|
| Public webhook (`POST /api/webhooks/heyreach`; shared secret or signature, 401 without it, 503 while off) | `integrations/heyreach-routes.js`, `heyreach-events.js` → `verifyWebhookAuth` |
| One row per event, compare-and-set claims, orphans | `integrations/heyreach-store.js` (tables `heyreach_events`, `heyreach_leads`), `heyreach-events.js` → `eventKey` |
| Reply path: hold first (read back), classify own words, opt-out tag + Suppression list, timeline, task, alert | `integrations/heyreach-webhook.js` → `runSteps`, `createLeadActions` (`holdLead`, `markOptOut`), `dispatchLinkedInAlerts` |
| Prospect's own words only | `heyreach-events.js` → `ownReplyText` (only `is_reply` messages after our last one) |
| Lead reads and writes | `server.js` block "HEYREACH": `readCanonicalLead` / `readCanonicalOutreachRecipient` (refused unless Supabase is canonical), `applyLeadChange`; strict Suppression read and read-back |
| Outreach queue and ledger (compare-and-set claims; quota spent before a lead is sent) | `integrations/linkedin-outreach-store.js` (tables `linkedin_outreach`, `linkedin_ledger`) |
| Caps (weekly, daily, week 1, per-arm shares, weekdays, `SEND_BLACKOUT_DAYS`; a bad value blocks every push) | `integrations/linkedin-config.js` → `pushQuota`, `armAllocation` |
| Who is pushed and when; email-side stop reasons; InMail rule | `integrations/linkedin-outreach.js` → `emailStop`, `pushVerdict`, `nextEmailDay`, `planDailyPush`, `inmailPlan` |
| Load, capped daily push (dry run by default; apply needs the dry run's digest), sweep | `integrations/linkedin-runner.js`, `integrations/linkedin-routes.js`, `scripts/heyreach-push-linkedin-list.js` |
| Email to LinkedIn: suppress, stop in HeyReach, owner SMS when the stop cannot be done | `linkedin-runner.js` → `runSweep`, `alertManualStops`; lead state from `readCanonicalLeadStates` (`outreach-state.js`, refused unless Supabase is canonical) |
| LinkedIn to email: tracking runs after the hold, never before | `heyreach-webhook.js` → `runSteps` (`track` is the last step) |
| Test mode (one named profile, test campaign only; its webhook events never touch a lead) | `linkedin-runner.js` → `testAdd`, `testStop`, `testEvents`; `heyreach-webhook.js` → `runSteps` (test-campaign branch before `matchLead`) |
| API client (kill switch, rate limit, retries) | `integrations/heyreach-client.js` |
| Timeline types (`linkedin_*`, source LinkedIn; not email reply types) | `integrations/activity-timeline.js` |

## Managed clients

| Concern | Where |
|---|---|
| Client registry / config | `integrations/clients/registry.js`, `client-configs.js` (Jole: `onboarding_pending`, not active, sending disabled, caps 0, no platform access) |
| Ownership (lead/sender/campaign/template) | `integrations/clients/ownership.js` → `checkClientConsistency`; enforced in `validateRoute`, `routedLeadReady`, `allowedForLead`, `evaluateFreshSendSafety`, `withOutboundReservation`, observers, reply loop |
| Client send switch | `integrations/clients/send-policy.js`: `lifecycleStatus`/`active` (else `client_inactive`) → `sending.enabled` + `CLIENT_SENDING_AUTHORIZED` (else `client_sending_disabled`); also enforced at `withGmailProviderSend` |
| Suppression scopes | `integrations/clients/suppression.js` (global → client), `ledger-store.js` `client_suppressions` |
| Managed replies / clarifications / meetings | `reply-policy.js`, `reply-pipeline.js`, `ledger.js` |
| Explicit owner | `outreach_leads.client_id` / ColdEmail column Y (`clientId`); inference only for blank legacy rows |
| Tenant-scoped email | `integrations/clients/email-scope.js` (`leadsInEmailScope`, `leadsForCalendarMatching`, `OUTREACH_EMAIL_UNIQUENESS`) |
| Client capacity | `integrations/clients/capacity.js`; `[client-cap]` log line per send pass |
| Design, migration order + launch checklist | `docs/multi-client-architecture.md` |

## Read-only production endpoints (Basic auth)

`/api/agent/status`, `/api/send-lock/health`, `/api/send-lock/reservations`,
`/api/integrations/gmail-inboxes`, `/api/landing/collector-health`,
`/api/landing/funnel` (`status.trackingEnabled`), `/api/leads`,
`/api/integrations/google-calendar/dry-run`, `/api/crm/health`,
`/api/linkedin/heyreach/status`, `/api/linkedin/overview`, `/api/linkedin/summary`.

## Logs worth grepping (Railway)

`[egress-meter] last hour: corpusReads server=X agent=Y` · `[outreach-read] automation corpus from Supabase: N` ·
`[GmailObserver:<inbox>] history_incremental_ok` · `[Calendar sync] complete` ·
`[Calendar safety] … blocked` · `[cap] N/<ceiling>` · `[FATAL]` · `402`.
