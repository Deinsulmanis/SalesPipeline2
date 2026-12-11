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

## Launch notes (record only, nothing built)

- Planned launch Mon 2027-01-05, after the Dec 22 – Jan 2 Email 1 freeze: about 125 Email 1s a day, Jan 5–9. No
  weekend sends.
- HOLD list pass around 2027-02-02 (`scalelab-sourcing/runs/reengagement-pool-2026-12-11/hold-feb.csv`, by lead id; the
  private copy with domains is `runs-private/reengagement-staffing/hold-feb.csv`).

## Launch blockers (not built)

1. GetLeads verification of every lead between Dec 22 and Jan 4 (the verify-within-14-days rule; GetLeads only, no
   Apollo).
2. Reply handling for "more info", "yes" and "no". The staffing reply overlay (`reply-decision.js`
   `isStaffingCampaign`) does not apply to the moved rows, so a late reply to a V1 email now gets the generic
   classification and human review.
3. Which warmed inboxes send this campaign: not the domains burned in Sep–Oct. The rows still carry their V1
   `sender_inbox_id`; the send path must assign the new inboxes, not reuse it.
4. Send-path support for this campaign key: agent render branch, Email 2/3 cadence (3 and 4 business days), daily share
   (~125 Email 1s a day Jan 5–9), and its own send reservation namespace. V1's `gmail-cold:<lead>:step:<n>` ids already
   exist for these lead ids, so reusing them would read as "already sent".
5. The owner's SEND_READY approval path per lead (the profile allows `SEND_READY`; no route sets it yet), then lifting
   the `campaign_not_live` hold.
6. LinkedIn: unchanged; the moved rows keep the V1 LinkedIn exclusion behaviour.
