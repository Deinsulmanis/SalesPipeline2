# Re-engagement Staffing Campaign: pool, move, copy, launch notes

Owner brief 2026-12-10. Campaign key `reengagement_staffing_campaign_1`, display name "Re-engagement Staffing Campaign",
client `scalelab` (ScaleLab's own outreach, not Jole). It re-mails staffing agencies that the first staffing campaign
(Industrial Staffing Agency, `industrial_staffing_employer_acquisition_v1`, Sep–Oct 2026) mailed and that never answered.

This repository is public: no email, name, company or domain is committed. The pool lists by lead id (eligible,
HOLD, Canada, other exclusions) and the 5 previews are in
[`scalelab-sourcing/runs/reengagement-pool-2026-12-11/`](scalelab-sourcing/runs/reengagement-pool-2026-12-11/README.md).
The full files with contact columns are only in `runs-private/` (session-local, git-ignored).

**State 2026-12-11 07:00 UTC:** the owner chose option A (move the row). **524 leads are in the campaign, copy v1
assigned, all `REVIEW_READY` ("Copy assigned, awaiting approval")**, held from every send path. Nothing was queued or
sent; no cap, window or Railway variable changed. `crm_events` is untouched (0 events written; past events keep
`campaign_version` = V1). Code `8f84d1c`, deployed to production 2026-12-11 06:50 UTC (Railway SUCCESS); full suite
4,116 tests, 4,109 pass, 7 skipped, 0 fail.

**Update 2026-12-11 (owner: "verify the emails, then do #2, don't choose the inboxes yet, do #4 and #5"):** the 524
addresses are verified with GetLeads (below). The send path (the journey `reengagement_staffing_v1`), reply handling and
the owner's SEND_READY approval step are built and tested, full suite 4,152 tests, 4,145 pass, 7 skipped, 0 fail.
**Nothing can send:** no inbox is chosen, the journey is not armed (its variables are unset), no lead is approved, and
the Dec 11 verification is too old for a Jan 5 Email 1.

**Update 2026-12-12 05:24 UTC:** code `65b6288` is live (Railway deployments of `fb0eac3` at 05:10 and `65b6288` at
05:21 UTC; the production branch push did not start a build, so each commit was deployed as a one-off Railway deploy of
that exact commit, outside every send window, agent idle). The verification outcomes are written: 524 of 524 rows,
0 refused (record 392, send last 129, hold 3). Still nothing can send: journey not armed, 0 inboxes, 0 approved,
0 queued. Full suite 4,153 tests, 4,146 pass, 7 skipped, 0 fail.

## Step 1: the eligible pool (read-only, Supabase 2026-12-11)

Source: `outreach_leads` where `coalesce(intended_campaign_version, campaign) = 'industrial_staffing_employer_acquisition_v1'`
(965 leads). `crm_events` joined by `lower(email)`; sends counted as distinct `provider_message_id` of
`initial_email_sent` / `follow_up_sent`.

| Step | Removed | Left |
|---|---:|---:|
| Source leads | | 965 |
| Never received an Email 1 or follow-up | 27 | 938 |
| Bounced (`email_bounced` > `email_bounce_retracted`) | 12 | 926 |
| `unsubscribe_reply` | 7 | 919 |
| Any reply event (`gmail_reply_evaluated`, `reply_decision_recorded`, `needs_human_reply`, `positive_reply`, `call_booked`, `closed_lost`, `sales_outcome_recorded`, `pipeline_promoted`, `stage_changed`) | 16 | 903 |
| `lead_archived` | 61 | 842 |
| Email domain sent to by Campaign 3 or Campaign 4 (HOLD list, ~Feb 2 pass) | 219 | **623** |
| Canadian (CASL, parked) | 97 | **526** |
| Already a lead in another campaign by email | 0 | **526** |
| `pipeline_promoted` in the activity log, not mirrored to `crm_events` (found by the production dry run) | 2 | **524** |

- Independent counts (a lead can match several): bounced 12, unsubscribed 7, replied 23, archived 68 of the sent leads
  (94 archived in all, 26 of them never sent), domain HOLD 238, Canadian 106.
- 42 leads had their Oct 3–6 sender-auth bounces retracted; they stay eligible.
- **HOLD list:** 238 leads on 238 domains (Campaign 3 / Campaign 4 sends from 2026-11-25 to 2026-12-10). 219 of them
  would otherwise be eligible; 19 are excluded anyway (17 archived, 2 replied).
- **Canada (97):** location text names Canada or a province (96), or the email and website end in `.ca` (48 each; 1
  lead has only the `.ca` signal). No phone number is stored on these rows, so area codes could not be checked.
- **Another campaign by email: 0, by construction.** `outreach_leads` has a unique index on `email_normalized` (and on
  `client_id, email_normalized`): an address is one lead row.
- **Cross-check with the app's own flags** (`GET /api/coldemail`, which applies the Suppression list): of the 526, 0
  suppressed, 0 `[MANUAL HOLD]`, 0 bounced, 0 with a reply category, 0 archived; automation stopped on all 526; one
  contact per company domain; no personal mailbox. The 526 were mailed 2026-09-28 to 2026-10-22; by send count 108 got
  only Email 1 or 2 and 418 all three. By the row's stage, the 524 moved are 439 `Done` and 85 `Contacted`.
- **The 2 late exclusions.** The production move reads the app's activity log (the ColdCallActivity sheet), which
  `crm_events` mirrors. Both leads have a `pipeline_promoted` event (2026-09-30 and 2026-10-10) that is in the sheet
  but not in `crm_events` (the mirror holds only 6 `pipeline_promoted` events, the last on 2026-10-02). They are
  excluded as replied, per the brief. Every other exclusion was re-checked against the sheet by the move itself.

## Decision: one row per address, so the row moves (option A, owner 2026-12-11)

`email_normalized` is unique (globally and per client) and the app's rule is "inside one client an address is exactly
one lead" (`integrations/clients/email-scope.js`), so new rows beside the V1 rows were not possible without a schema
change (option B) or a side table that would still need A or B at launch (option C). The owner chose **A: move the row**.

How the move works (`integrations/reengagement-staffing-move.js`, `POST /api/reengagement-staffing/leads/move`):

- Dry run by default. A live run takes the pool's lead ids with their md5, re-checks every lead against the current row
  and the activity log, and writes through `applyLeadChanges` (compare-and-set on the row as read).
- It writes exactly four columns: `campaign`, `intended_campaign_version`, `email_template_id` and `campaign_notes`.
  Lead id, email, stage, send status, step, last-emailed time, sender and notes are unchanged.
- `campaign_notes` holds the sealed profile (`reengagement_staffing_profile_v1`, SHA-256 digest): `source_campaign`,
  `original_lead_id` (the same id), `original_last_touch_date`, `reengagement: true`, a snapshot of the V1 row (campaign,
  template, stage, send status, step, last-emailed time, sender, and the V1 free-text notes verbatim), the merge
  variables, the copy assignment and `review_status`. The profile is read-only after the move.
- No `crm_events` write: V1's send, bounce and reply history keeps `campaign_version` = V1.
- **Held everywhere** (`retiredOfferBlock` returns `campaign_not_live`, the same place V1's completion stop held these
  rows): the final send gate (every purpose), routing, queueing (`stage = Queued` is refused on write), follow-up
  selection, stage sequences, the queue page and both generic import paths. There is no send path for this campaign.

Result, 2026-12-11 06:55–06:58 UTC, four batches (150, 150, 150, 76 ids):

| | Count |
|---|---:|
| Pool ids sent | 526 |
| Moved (written, compare-and-set succeeded) | **524** |
| Refused: `replied` (`pipeline_promoted` in the activity log) | 2 |
| Lead-id md5 of the 524 (`md5` of the sorted ids joined by `,`) | `ad9b10765b44dae809fc7c7829adc898` |

Re-read after the write (app status endpoint and Supabase, independently): 524 rows with the campaign, template and
profile; 524 `REVIEW_READY`, copy `v1`; stage, send status, step, last-emailed time and sender equal to the snapshot on
all 524; 0 queued, 0 sendable; 0 `crm_events` since the deploy; 441 V1 rows remain. A repeat dry run reports 524 already
moved and writes nothing.

## Copy (Step 3, assigned to the 524)

`integrations/reengagement-staffing-copy.js`, version `v1`, the owner's exact wording; tests
`test/reengagement-staffing-copy.test.js` (RS-C1 to RS-C9).

**Copy v1 is locked (owner, 2026-12-11).** RS-C9 pins its exact text (SHA-256 `a154df27…f836`), so any edit fails the
suite. A wording change is a new version (v2) beside it; the 524 leads keep `v1` in their sealed profile.

- Email 1, subject "employer meetings in q1", signed "Deins". Email 2 (3 business days later) and Email 3 (4 business
  days after Email 2) in the same thread, no sign-off, as written.
- `{{first_name}}`: the first word of the stored contact name when it is a clean name; otherwise blank and the greeting
  is "hey there,". `{{metro}}`: the stored city in lowercase ("columbus", "new york"; a trailing "township" dropped),
  "your area" when there is no city. No company merge field.
- Over the 524 moved: all render all three emails; 124 use "your area"; 1 uses "hey there," (a single initial).
  The 5 previews (production render) are listed by lead id in the pool run folder; one has no first name, two no metro.
- Title for the profile: 249 of the 524 carry an exact title in their V1 notes (`buyer=`); the rest have none stored.
- The ScaleLab compliance footer (unchanged, "Ref: SA-48271" last) is appended at render, as for every ScaleLab
  campaign.

## Email verification (GetLeads, 2026-12-11)

All 524 addresses, one GetLeads job (`01M9K4V08441J6WJK9V4RWC2KH`), completed 18:20 UTC: 524 checked, 518 billed
($0.259), 6 `temp_error` not billed. No Apollo. The results file with addresses is only in
`runs-private/reengagement-staffing/verify/results.csv`.

| GetLeads result | Leads | Outcome (roofing / insurance precedent) |
|---|---:|---|
| valid, not catch-all | 259 | record (send rank 0) |
| valid, catch-all | 130 | record (rank 1) |
| valid, catch-all unknown | 3 | record |
| ambiguous (29 not catch-all, 83 unknown, 8 catch-all) | 120 | send last (rank 2) |
| temp_error | 6 | send last |
| greylisted | 3 | send last |
| invalid (2 not catch-all, 1 catch-all) | 3 | hold: `[MANUAL HOLD]`, excluded |

The outcomes are written to the rows' `notes` through `POST /api/email-verification/outcomes` (the campaign is on its
allow list since this change), dry run first. **Written 2026-12-12 05:21–05:24 UTC:** dry run 524 planned, 0 refused;
live 524 written (one compare-and-set each), 0 refused, 0 failed. Supabase check: 524 rows carry exactly one
`[EMAIL VERIFY: getleads 2026-12-11 …]` tag, 129 "send last", 3 `[MANUAL HOLD]` (the 3 invalid), stages unchanged,
0 queued. Only `notes` changed; `campaign_notes`, stage, status, step and sender are untouched. **This verification is too old for a Jan 5 Email 1**: the journey needs
one at most 14 days old, so every lead is verified again between 2026-12-22 and 2027-01-04 (a lead whose record is
older is held, not sent).

## Send path: the journey `reengagement_staffing_v1` (owner request 2026-12-11, "#2"; inboxes not chosen)

`integrations/reengagement-staffing-send.js` (rules, pure), `integrations/reengagement-staffing-pass.js` (one run),
wired in `outreach-agent.js` `runReengagementStaffingJourney` after the stage journeys. Tests
`test/reengagement-staffing-send.test.js` (RSS1–RSS18).

- **The only way these leads are mailed.** The row is never re-queued and V1's sequence is never resumed: cold,
  follow-up, stage-sequence and every other purpose stay held (`campaign_not_live`). The journey sends through the final
  gate with its own purpose `reengagement_staffing`, which any other lead is refused (`reengagement_purpose_refused`).
- **Three emails, copy v1:** Email 1 in a new Gmail thread; Email 2 three business days later and Email 3 four business
  days after Email 2, in Email 1's thread, from Email 1's inbox, subject "Re: employer meetings in q1", after Email 1's
  thread is proven in that inbox. The ScaleLab compliance footer (no website line) ends each email.
- **State lives in activity events only**, tagged `sequenceId: reengagement_staffing_v1`: `sequence_enrolled`,
  `sequence_send_reserved` (`seq:CE-<id>:reengagement_staffing_v1:<n>:attempt:<k>`), `sequence_step_sent`,
  `sequence_send_failed` (definite pre-delivery refusal only), `sequence_stopped`. The step event id is also the send
  lock's action id, a namespace V1 never used. The row's stage, status, step, last send and sender stay as V1 left them.
- **Never resend on uncertainty:** an unresolved reservation holds that lead's step for a person.
- **Stops** on any reply, person, booking or outcome event, a bounce or out-of-office, `emailStatus` replied, a stage
  other than Contacted or Done, or any suppression (opt-out, bounce, archive, `[MANUAL HOLD]`, the Suppression list).
- **Send calendar:** nothing on a blackout day; no Email 1 during the Email 1 freeze (Dec 22 – Jan 2); follow-ups continue.
- **Order:** follow-ups first, then Email 1s by verification (valid, valid catch-all, send last), then lead id.
- **Daily share, its own bucket** (like Insurance Campaign 1): `allowance = min(share, ScaleLab cap − 170 − Insurance
  Campaign 1 allowance)`; Campaign 3 and Campaign 4 keep their protected 170 and their split is computed over what is
  left. Every step counts. With today's ScaleLab cap of 245 the allowance is at most **75 a day**; 125 a day needs new
  inboxes and a cap of at least 295.

**Nothing sends until all of these are set** (Railway variables; all unset today, so the journey logs "not armed"):

| Variable | Meaning | Today |
|---|---|---|
| `REENGAGEMENT_STAFFING_LIVE` | `true` arms the journey | unset |
| `REENGAGEMENT_STAFFING_INBOXES` | comma-separated sender ids; Email 1 uses the one with the fewest sends today | unset (**not chosen**) |
| `REENGAGEMENT_STAFFING_DAILY_SENDS` | whole number, its own share | unset (0) |
| `REENGAGEMENT_STAFFING_START_DATE` | first Email 1 day, `YYYY-MM-DD` | default `2027-01-05` |

and each lead must be `SEND_READY` with a GetLeads record that is not invalid or excluded. An invalid value fails closed.

## Owner approval (owner request 2026-12-11, "#5")

`integrations/reengagement-staffing-approval.js`, `POST /api/reengagement-staffing/leads/approve`; tests
`test/reengagement-staffing-approval.test.js` (RSA1–RSA7).

```json
{ "schema": "reengagement_staffing_approval_v1", "action": "approve", "lead_ids": ["..."],
  "lead_ids_md5": "<md5 of the sorted ids joined by ','>", "approved_by": "owner", "dry_run": true }
```

- `approve`: REVIEW_READY to SEND_READY, adding `approved_at` and `approved_by` to the sealed profile. Each lead is
  re-checked: this campaign's identity and an intact profile, Contacted or Done, not replied, no opt-out, bounce,
  archive, hold or Suppression-list entry, and a GetLeads record that is not invalid or excluded.
- `revoke`: SEND_READY back to REVIEW_READY; the profile returns byte-for-byte to what the move wrote.
- Dry run unless `dry_run` is `false`; canonical-only; one compare-and-set per lead writing `campaign_notes` only. The
  profile write guard accepts only these two changes. Approval sends nothing.
- `GET /api/reengagement-staffing/status` shows the review statuses, the verification tallies and `journey` (armed,
  reason, inboxes chosen, daily share, start date, today's allowance).

**Not run.** All 524 are still `REVIEW_READY`; the owner decides when to approve.

## Replies (owner request 2026-12-11, "#4")

`integrations/reengagement-staffing-replies.js`; tests `test/reengagement-staffing-replies.test.js` (RSR1–RSR6).

- "more info" → INTERESTED, promoted hot; a person replies with how many employers are hiring their roles in the
  lead's metro.
- "yes" → INTERESTED, promoted hot; a person replies to book the call.
- "no" → NOT_INTERESTED: the existing negative close (sticky `[REPLY: Not Interested]`, the journey stops).
- Only the prospect's own words, and only a bare answer (a greeting and a signature allowed). Anything longer, any
  question, any quoted text, or a line after the answer that says no, stop or the like ("yes / no more emails"): the
  generic classification and a person. Only an open label (none, NEEDS_HUMAN, QUESTION, INTERESTED, SEND_INFO) is
  relabelled; an opt-out, a rejection, a wrong person, an already-handled note, an auto-reply or a meeting request keeps
  its own.
- **No automated reply for this campaign.** Every automated response becomes human review (the question auto-answer
  becomes a draft for a person; a lead suppressed in its own right stays blocked, as before); the final gate refuses
  the `warm` purpose (`reengagement_staffing_reply_by_person`). A person's own reply from the reply screen
  (`human_reply`, exact purpose names only) is allowed: the owner can now answer these leads from the reply screen,
  which the campaign hold refused before.
- Detection: the mailbox observer matches inbound mail by sender address and covers every ScaleLab lead on a
  non-delegated inbox; on a delegated inbox it covers leads with a recorded send, which every journey send is.

## Reporting: the first campaign keeps its history (owner, 2026-12-11)

Moving the rows changed their campaign label, and the Campaigns panel groups leads by label, so the first campaign's row
lost the 524 non-repliers (reply rate shown 2.68% instead of 1.05%) and this campaign's row showed 524 "sent" it never
sent. Fixed in reporting only, no data change:

- Each moved row carries `sourceCampaign` (the sealed profile's `original_campaign`, "Industrial Staffing Agency" for
  all 524) and `currentCampaignSent` (this journey has delivered to it) in `/api/coldemail`.
- The Campaigns panel (`WorkspaceShared.campaignStatsEntries`) counts a moved lead on its source campaign's row with
  its earlier sends, and its reply and bounce until this campaign sends to it. This campaign's row counts the lead,
  and its sends, reply, bounce and opens only once the journey has sent. First campaign, recomputed on the live rows:
  873 leads, 1.05% reply rate, 1.38% bounce rate, as before the move.
- Clicking the first campaign lists every lead it mailed, the moved ones included, and the campaign filter's count
  says the same (873): both the unscoped facet in `server.js` and the client view's facet
  (`integrations/clients/outreach-view.js`, which the dashboard reads) count a moved lead on both campaigns.
- Live since 2026-12-12 05:10 UTC (deployment of fb0eac3; the filter-count fix followed in the next deploy).
- Unchanged and already by event: the Analytics funnel (each send and reply carries its own campaign version, and the
  first campaign's events were never rewritten), per-inbox stats, and `crm_events`.

## Launch notes (record only)

- Planned launch 2027-01-05, after the Dec 22 – Jan 2 Email 1 freeze: about 125 Email 1s a day, Jan 5–9, no weekend
  sends. **2027-01-05 is a Tuesday** (Monday is Jan 4), so Jan 5–9 has four send days (Jan 9 is a Saturday).
- HOLD list pass around 2027-02-02 (`scalelab-sourcing/runs/reengagement-pool-2026-12-11/hold-feb.csv`, by lead id; the
  private copy with domains is `runs-private/reengagement-staffing/hold-feb.csv`).

## Launch checklist (what is left)

1. **Choose the inboxes** (warmed, not the domains burned in Sep–Oct) and confirm each is observed (Gmail history
   cursor healthy, bounce detection on) before arming. The journey never uses the rows' V1 `sender_inbox_id`.
2. **Capacity:** 125 a day needs the ScaleLab cap raised to at least 295 (today 245, all of it in use: Campaign 3 175,
   Campaign 4 70). Without a raise the journey gets at most 75 a day, and only by taking it from Campaign 3/4's split
   above their protected 170.
3. **Re-verify all leads between 2026-12-22 and 2027-01-04** with GetLeads (14-day rule), then write the outcomes.
   Re-check the 6 `temp_error` and 3 greylisted addresses.
4. **Owner approval** (dry run, then live) of the leads to send.
5. **Arm:** set the four variables above (outside send windows), then watch `[ReengagementStaffing]` log lines and
   `GET /api/reengagement-staffing/status`.
6. LinkedIn: unchanged; the moved rows keep the V1 LinkedIn exclusion behaviour.
