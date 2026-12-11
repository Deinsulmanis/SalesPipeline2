# Re-engagement Staffing Campaign: pool, copy, open decision, launch notes

Owner brief 2026-12-10. Campaign key `reengagement_staffing_campaign_1`, display name "Re-engagement Staffing Campaign",
client `scalelab` (ScaleLab's own outreach, not Jole). It re-mails staffing agencies that the first staffing campaign
(Industrial Staffing Agency, `industrial_staffing_employer_acquisition_v1`, Sep–Oct 2026) mailed and that never answered.

This repository is public: no email, name, company or domain is committed. The pool lists by lead id (eligible,
HOLD, Canada, other exclusions) and the 5 previews are in
[`scalelab-sourcing/runs/reengagement-pool-2026-12-11/`](scalelab-sourcing/runs/reengagement-pool-2026-12-11/README.md).
The full files with contact columns are only in `runs-private/` (session-local, git-ignored).

**State 2026-12-11 00:15 UTC:** pool reproduced read-only, copy module built and tested. **Nothing is written to
production.** No lead was imported, moved, assigned, queued or sent; no cap, window or Railway variable changed; nothing
was deployed. The import is blocked on an owner decision (below).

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
  contact per company domain; no personal mailbox. The 526 were mailed 2026-09-28 to 2026-10-22; 108 stopped after
  Email 1 or 2 (V1 stage `Contacted`), 418 finished all three (`Done`).

## The open decision: one row per address

The brief asks for the leads as **new** records in the new campaign while the V1 rows stay untouched. The database does
not allow that: `email_normalized` is generated from `email` and is unique (globally and per client), and the app's
email-scope rule (`integrations/clients/email-scope.js`) is "inside one client an address is exactly one lead, so no
client can mail a person twice through two rows". Every import path refuses an address that is already a lead, including
Campaign 4's (its 636 leads were all new addresses from earlier sourcing runs, never existing rows).

Options for the owner:

| | What happens | Cost and risk |
|---|---|---|
| **A. Move the row** | Each of the 526 V1 rows takes the new campaign's identity and a sealed re-engagement profile (`source_campaign`, `original_lead_id` = the same id, `original_last_touch_date`, `reengagement: true`, plus a snapshot of the V1 row's stage, step, status and sender). Same pattern as the Campaign 3 conversion (`staffing-campaign-3-convert.js`) | Changes the 526 V1 rows (against the brief as written). `crm_events` history is untouched: every past event keeps `campaign_version` = V1, so V1's send, bounce and reply record is unchanged; only "current leads per campaign" counts move. Replies, opt-outs and bounces keep working because there is still one row per address |
| B. Second row per address | New rows as the brief says | A production schema change dropping both unique indexes, and a change to the one-lead-per-address rule that reply routing, opt-out and bounce handling and the final gate rely on. A reply from such an address would match two rows and fail safe (not route). Not recommended |
| C. Roster outside `outreach_leads` | A separate table holds the 526 with their copy until launch; V1 rows untouched | A new table (migration), not visible in the pipeline UI, and at launch the send path, reply routing and gates still work on `outreach_leads` rows, so A or B is still needed then |

## Copy (Step 3, built, not assigned)

`integrations/reengagement-staffing-copy.js`, version `v1`, the owner's exact wording; tests
`test/reengagement-staffing-copy.test.js` (RS-C1 to RS-C8).

- Email 1, subject "employer meetings in q1", signed "Deins". Email 2 (3 business days later) and Email 3 (4 business
  days after Email 2) in the same thread, no sign-off, as written.
- `{{first_name}}`: the first word of the stored contact name when it is a clean name; otherwise blank and the greeting
  is "hey there,". `{{metro}}`: the stored city in lowercase ("columbus", "new york"; a trailing "township" dropped),
  "your area" when there is no city. No company merge field.
- Over the 526: all render all three emails; 125 use "your area" (108 with no location, 17 with a state or country
  only); 1 uses "hey there," (a single initial).
- Title for the profile: 249 leads carry an exact title in their V1 notes (`buyer=`), 147 a tier band only, 130 none.
- The ScaleLab compliance footer (unchanged, "Ref: SA-48271" last) is appended at render, as for every ScaleLab
  campaign.

## Launch notes (record only, nothing built)

- Planned launch Mon 2027-01-05, after the Dec 22 – Jan 2 Email 1 freeze: about 125 Email 1s a day, Jan 5–9. No
  weekend sends.
- HOLD list pass around 2027-02-02 (`scalelab-sourcing/runs/reengagement-pool-2026-12-11/hold-feb.csv`, by lead id; the
  private copy with domains is `runs-private/reengagement-staffing/hold-feb.csv`).

## Launch blockers (not built)

1. The owner's decision above, then the campaign module, sealed profile, import (or move) path and copy assignment
   (REVIEW_READY), deployed outside the send windows.
2. GetLeads verification of every lead between Dec 22 and Jan 4 (the verify-within-14-days rule; GetLeads only).
3. Reply handling for "more info", "yes" and "no".
4. Which warmed inboxes send this campaign: not the domains burned in Sep–Oct.
5. Send-path support for this campaign key: agent render branch, follow-up cadence, daily share. If the rows are moved
   (option A), the send reservation ids (`gmail-cold:<lead>:step:<n>`) already exist for V1's steps on the same lead
   id, so the new sequence needs its own reservation namespace.
6. Owner SEND_READY approval per lead.
