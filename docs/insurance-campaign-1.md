# Insurance Campaign 1: build notes, how to assign copy, how to turn it on

Owner brief 2026-11-29; final copy locked 2026-12-02; the 3-email sequence with per-lead values replaced it on
2026-12-08 (below). ScaleLab's own outreach to independent commercial P&C insurance agencies (ScaleLab's client
prospects). **Paused. Copy is assigned for review only. Nothing is queued or sent, and no cap was changed.**

## The 3-email sequence (owner brief 2026-12-08, variant `sequence_1`)

One sequence for every lead, with per-lead values instead of one copy per hook.

- **Copy:** `integrations/insurance-campaign-1-sequence.js` (`SEQUENCE_COPY`, version `v1`). Subject "workers' comp
  renewals in {{state}}"; Email 1 day 0, Emails 2 and 3 on days 3 and 7 in the same thread. The owner's wording is
  pinned word for word by `test/insurance-campaign-1-sequence.test.js` (S1). Lower case is intentional.
- **Per-lead values** (stored in the sealed profile as `copy_first_name`, `copy_state`, `copy_role`,
  `copy_opener_rule`, `copy_ad_platform`, `copy_mechanism`, `copy_tier`; all or none, inside the digest):
  - first name: cleaned (title case, trailing initial, bracketed nickname and emoji dropped); unusable gives "hey there";
  - state: full name in lower case, or "your state" when the lead has no valid US state (opener rule 7 cannot fire);
  - opener rule, first match wins: 1 hiring a producer (needs a current producer, sales or account posting title),
    2 Google or Facebook ads confirmed active by Adyntel, 3 contractors, 4 trucking, 5 manufacturers, 6 workers' comp
    focus, 7 a valid state, `none` (the opener line and its blank line are left out);
  - mechanism: `tx` for Texas leads (state filings line), `other` for the rest;
  - tier: T1 (score 4 or more), T2 (2 to 3), T3 (0 to 1), from the 2026-12-08 signal check without the +1 for an
    unchecked Meta pixel. T1 is meant for email plus LinkedIn later; no LinkedIn step exists.
- **Assign:** `POST /api/insurance/campaign-1/sequence/assign` (login required; dry run unless `dry_run: false`;
  schema `insurance_campaign_1_sequence_assign_v1`). Records name a lead by email and carry its values. Every assigned
  lead is REVIEW_READY; the route refuses `owner_approved_send_ready`, never touches stage, sender or step, refuses
  suppressed addresses and only changes a never-contacted `Import` lead. A lead on the sequence is refused by the
  per-hook assign route (`sequence_assigned`). `unassign: true` returns a lead to "Awaiting copy".
- **Validation** (render and send gate): no unmerged placeholder, no empty value, no double blank line, Email 1
  subject at most 45 characters, Email 3 identical apart from the greeting, no dash, the compliance footer appended at
  render.
- **Status:** `GET /api/insurance/campaign-1/status` adds `byVariant` and `sequence` (by opener rule, mechanism, tier).
- **2026-12-08 dry run (counts only):** 1,001 leads matched to the signal check. Opener rules 1: 57, 2 (Google):
  36, 2 (Facebook): 3, 3: 307, 4: 69, 5: 5, 6: 454, 7: 70, none: 0. Mechanism tx 515 / other 486. Tiers T1 97 / T2 416
  / T3 488. Texas leads carry no `writes_*` tags, so rules 3 to 5 never fire for them.
- **Deploy record:** commit `d015e26`, fast-forwarded onto `a70dfef` on `fix/send-throughput-20261020` at 12:01 PT on
  2026-12-08 (no agent pass running). The push did not start a deployment. The one Railway deployment of that commit
  (`dc6e5691`, SUCCESS) started at 21:52 PT, **outside the owner's 12:00 to 14:00 window**: the session's deploy request
  was carried out late, after the session's worker restarted. It was outside every send window and between passes.
  Boot clean: every cron scheduled, send lock enabled, staffing-shadow authority all false, Calendar sync complete,
  Node unchanged. No Railway variable, sender, cap or window was changed.
- **Production dry run** 2026-12-08 23:07 PT: 1,001 planned, 0 refused (0 on the Suppression list); opener rule,
  mechanism and tier for each lead identical to the local dry run.
- **Assigned 2026-12-08 23:31 to 23:36 PT** on the owner's approval, in four requests (251, 251, 251, 248), outside
  every send window: 1,001 written, 0 refused, 0 unchanged. Every lead is on `sequence_1` v1, REVIEW_READY, in
  `Import`, with no sender, no step and not contacted; 0 SEND_READY. `GET /api/insurance/campaign-1/status` and
  Supabase agree (opener rules, mechanism and tiers as in the dry run; 0 leads the copy cannot be rendered for).
  A re-read of 20 random leads rendered all three emails identical to the dry run.

The per-hook slots below stay in the code for history; no lead uses them after the 2026-12-08 assignment.

## What it is

- **Identity:** campaign name `Insurance Campaign 1`; family and version id `insurance_campaign_1`; lead type
  `insurance_agency`; template `insurance-campaign-1`. Owner client: `scalelab`.
- **Separate from Industrial Campaign 3 and Campaign 4 "HOLD Company Test":** its own registry entry, template, sealed
  profile schema (`insurance_campaign_1_profile_v1`), copy module, send gate and daily-share bucket. It is not a staffing
  campaign: no staffing gate, render, review status, launch switch or sample-list demand sees it.
- **Mirrors Campaign 4's structure:**
  - cadence day 0 / +3 / +7 and the weekday 07:00 to 11:30 PT window (the shared ScaleLab schedule);
  - the ScaleLab compliance footer with `Ref: SA-48271` as the final line (Gmail filtering and reply routing rely on it);
  - the copy version pinned on each lead;
  - a hold, never a fallback to another campaign's copy.
- **US holiday blackout and Email 1 freeze:** the shared send calendar (`integrations/send-calendar.js`, deployed
  2026-11-29 in `041e6d8`) covers every prospecting send of every campaign, this one included: the agent skips a
  blackout day and the final gate refuses before any read. Insurance Campaign 1 keeps no holiday table of its own.

## State today

| Lock | State | Where |
|---|---|---|
| Copy | Final copy v1 in three slots (`renewal_list_tx`, `renewal_list_or`, `hiring_growth`); three slots still `null` (`renewal_list_trucking`, `renewal_list_ca`, `renewal_list_fl`) | `integrations/insurance-campaign-1-copy.js` `SLOTS` |
| Leads | All in `Import`. Texas, Oregon and hiring leads the copy can be rendered for: variant assigned, **REVIEW_READY** ("Copy assigned, awaiting approval"). Trucking and California leads, and the leads the copy cannot be rendered for: "Awaiting copy" | `GET /api/insurance/campaign-1/status` |
| Owner approval | Not given: no lead is SEND_READY | `owner_approved_send_ready` on the assignment endpoint |
| Campaign | Paused: `INSURANCE_C1_LIVE = false`; registry status `draft`; template not ready | `integrations/insurance-campaign.js` |
| Daily share | 0 (`INSURANCE_CAMPAIGN_1_DAILY_SENDS` unset) | `integrations/insurance-campaign-1-share.js` |
| Agent send path | Not wired: the agent has no insurance render branch | `outreach-agent.js` |

Any one of these stops every send. On top of them, the shared send calendar stops prospecting sends on blackout days.

## Copy module

One slot per hook, named after `final_hook`: `renewal_list_tx`, `renewal_list_or`, `renewal_list_trucking`,
`renewal_list_ca`, `renewal_list_fl`, `hiring_growth`.

A filled slot is `{ current: 'v1', versions: { v1: { subject, emails: { 1, 2, 3 } } } }`. Placeholders: `{{first_name}}`,
`{{agency}}`, `{{city}}`, `{{state}}`.

Validator rules (checked when the module loads, so invalid copy cannot ship, and on every rendered email):

- Email 1 contains "only get paid for the meetings we book" exactly once;
- no en or em dash in any subject or body;
- no price (no currency amount, no figure per meeting / lead / month);
- only the known placeholders, none left unmerged;
- the template carries no footer; the compliance footer is appended at render and `Ref: SA-48271` ends the body once;
- Email 1 has a subject without the Ref; Emails 2 and 3 keep the thread subject.

A new copy version is added beside the old one (`v2` next to `v1`). A lead keeps the version it was assigned. A version
that has sent is never edited or removed.

### The copy today (owner's final wording, 2026-12-02, version v1)

| Hook | Subject | Merges | Leads |
|---|---|---|---|
| `renewal_list_tx` | your take on something I built | `{{first_name}}`, `{{agency}}`, `{{city}}` | 520 |
| `renewal_list_or` | your take on something I built | same text; Email 1 says "Oregon employers" | 42 |
| `hiring_growth` | quick opinion? | `{{first_name}}`, `{{agency}}`, `{{state}}` | 154 |
| `renewal_list_trucking` | (empty: waits on the FMCSA data-source research) | | 268 |
| `renewal_list_ca` | (empty: waits on the CSLB data-source research) | | 17 |
| `renewal_list_fl` | (empty: no leads) | | 0 |

The text is in `SLOTS` and pinned word for word by `test/insurance-campaign-1.test.js` (I20).

### Merge rules (owner decision 2026-12-02)

How a lead's stored value becomes the words in the email. The copy text is not touched and the stored values are not
rewritten; the rules prepare the value at merge time (`mergeValue` in `integrations/insurance-campaign-1-copy.js`).

| Value | Rule | Example |
|---|---|---|
| `first_name` | spacing collapsed; a trailing initial dropped; a name typed all in lower case or all in capitals gets a capital | `William C.` to `William`; `john` to `John`; `RONNY` to `Ronny`; `T.J.` and `Juan Camilo` stay |
| `agency` | spacing collapsed; a name typed all in capitals gets proper case, keeping short letter groups and legal forms; `Llc` / `Pllc` / `Llp` written in capitals | `FORT WORTH INSURANCE AGENCY, INC.` to `Fort Worth Insurance Agency, Inc.`; `ABT INSURANCE SERVICES` to `ABT Insurance Services`; `Willcoxon,  Llc` to `Willcoxon, LLC` |
| `agency`, tail | a partner, division or tagline tail is not printed (below) | `Fixture Group - Insurance & Financial Services` to `Fixture Group` |
| `state` | the two-letter code is printed as the state's name | `OK` to `Oklahoma` ("employers in Oklahoma") |
| `city` | spacing collapsed; nothing else. A value that is not a city name is refused, never repaired | `S. Main St Keller`, `Texas`, `Corpus Corpus Christi` are refused |
| a value ending in a period, before the sentence's own period | one period, not two | "your role at Ashland Insurance, Inc. You'd know" |

A mixed-case name is left as typed. These rules belong to the copy as much as its words do: once a version has sent,
change them only together with a new copy version, so a follow-up never reads differently from the email it follows.

### Agency name display rule (owner decision 2026-12-02)

An agency name that carries a partner, division or tagline tail prints only the part before the tail
(`withoutNameTail`). The legal form (LLC, Inc.) stays. The stored name is never changed, and a name with no recognised
tail prints as stored. The examples are invented.

| Tail | Printed | Not printed |
|---|---|---|
| a trade mark sign (™ ® © ℠) and anything after it | `Fixture One` | `™ Insurance & Financial` |
| "a division of", "Div of", "a subsidiary of", "an affiliate of", "a (proud) member of", "powered by", "backed by" | `Fixture Choice Insurance Agency` | `Div of Fixture World Wide, Inc.` |
| "an X Partner", "a X company" at the end of the name (after a comma, or with the article in lower case) | `Fixture Benefits Group, PLLC Insurance Services` | `an Integra Partner` |
| a hyphen with a space on either side, or a spaced slash, and what follows: a tagline, a person, a place | `Fixture Insurance Group LLC` | `- Houston, TX` |
| words after a legal form and a comma | `Fixture Risk Solutions, Inc.` | `, independent insurance agency` |

Guards, so that a name is never cut in half:

- **one word before a hyphen or slash is not a name:** `Jordan - Fixture & Associates, Inc` and
  `BIG / Fixture Insurance Group` print whole;
- **a legal form closes the name it belongs to:** `Fixture Insurance - Fixture Agency, LLC` prints whole;
- **a hyphen or slash with no space is part of the name:** `TWFG-Fixture`, `Pathfinder/LL&D Fixture Group`;
- **"A" as a word or an initial is not a tail:** `John A Fixture Company`, `A For The Fixture Insurance Agency, Inc.`;
- **"Agency of", "Service of" are names:** `Insurance Agency of Mid-Fixture, Inc`.

Not handled, printed as stored: a bracketed abbreviation (`Insure Fixture Group (IFG)`), a place with no separator
(`Fixture Insurance Agency Belton, TX`), two names joined by an unspaced slash.

The safety checks (unsafe characters, en and em dashes, placeholders) still read the whole stored value, so a tail does
not make an unsafe value printable. The 80-character limit is counted on what the email prints. Capitals are tidied
after the tail is gone.

### A lead the copy cannot be rendered for

`insuranceCopyRenderProblem` answers whether a lead's own values can fill a variant's subject and all three emails:

- **a value cannot be merged:** a blank city (the Texas and Oregon copy names the city in every email), a city field
  that is not a city name, a blank state (the hiring copy), an agency name that prints longer than 80 characters;
- **the hook is not for this lead:** `renewal_list_tx` is only for a lead whose state is Texas, `renewal_list_or` only
  for Oregon. Their copy offers "a short sample of {{city}} employers" from that state's renewal data.

Such a lead renders nothing (there is no fallback wording), is refused by the send gate ("cannot be rendered: ..."),
and **cannot be assigned the variant** (`cannot_render`), so it stays "Awaiting copy" and no later rule or approval
sweeps it in. `GET /api/insurance/campaign-1/status` counts these leads by hook and reason under `cannotRender`.
To use such a lead: change its `final_hook` to a hook whose copy it can render (for example `hiring_growth`, which
needs a state but no city), or write a variant that does not need the missing value.

## The hard gate

`insuranceSendBlock` (`integrations/insurance-campaign.js`) refuses an insurance lead unless all of these hold:

1. every identifier names Insurance Campaign 1;
2. the sealed profile verifies and holds this lead's own address;
3. **a copy variant is assigned, and its slot still holds the pinned copy version**;
4. the owner's `SEND_READY` approval is sealed on the profile;
5. the campaign is live.

It runs:

- in the queue route, before anything else (`outreach-queue.js` `queueSelectedLeads`, HTTP 422 `insurance_campaign_1_held`);
- in the one lead-write path, so no other route can move the lead to `Queued` (`outreach-state.js`, via
  `insuranceQueueRefusal`), and in the full-row edit (`PUT /api/coldemail/:id`);
- in routing, ahead of the legacy bypass for non-staffing rows (`campaign-routing.js` `routedLeadReady`, `validateRoute`);
- at the final gate, on the selected row and on the fresh row, for every purpose (`send-safety-revalidate.js`).

A lead with no assigned variant therefore stays in `Import` and shows **Awaiting copy** in the outreach list.

`campaign_notes` is the sealed profile. The only later change allowed is a copy assignment's re-seal (below); every
other write is refused (`insurance_campaign_1_profile_read_only`), and no insurance profile can be put on another lead.

## Lead fields

Every column of the approved list is on the sealed profile: email, first and last name, title, tier, agency, domain,
city, state, office count, specialties, `wc_focus`, ICP reason, evidence URL, email status, cohort (`A_TX`, `A_OR`, `B`),
source, `writes_trucking`, `writes_contractors`, `writes_manufacturing`, `hook_segment`, plus `catch_all` and
`final_hook`.

- `final_hook` stays editable (assignment endpoint).
- `catch_all` leads are queued last: inside each sender's lane the agent places an insurance catch-all after the other
  insurance leads. No other lead's position changes.

## Import

`POST /api/insurance/campaign-1/leads/import` (login required; a dry run unless `dry_run: false`; at most 500 records a
request). Build the payloads from the approved CSV with:

```bash
node scripts/insurance-campaign-1-payload.js <approved.csv> <out_dir> <sourcing_run_id>
```

Dedupe guard, with no exception:

- an address already in the lead database (any client, any campaign): `email_in_campaign_3`, `email_in_campaign_4`,
  `email_in_insurance_campaign_1`, `email_in_earlier_scalelab_campaign` or `cross_client_duplicate`;
- an agency domain (the record's domain or its email domain) that already has any ScaleLab lead:
  `company_in_campaign_3`, `company_in_campaign_4`, `company_in_insurance_campaign_1` or
  `company_in_earlier_scalelab_campaign`;
- a second record for the same address or agency inside one request: `duplicate_in_batch` (the first is kept);
- on the global Suppression list: `suppressed`;
- also refused: a personal mailbox, a junk address, an unverified contact, an unknown hook or cohort, a missing agency
  or first name.

The identical record sent again is a no-op, so a retried request never writes twice. The flat import and lead creation
refuse insurance leads (`use_insurance_campaign_1_import`).

## Assigning copy later (no re-import)

`POST /api/insurance/campaign-1/leads/assign` (login required; a dry run unless `dry_run: false`). It writes only
`campaign_notes`, one compare-and-set per lead. It never queues, routes or sends.

```json
{
  "schema": "insurance_campaign_1_assign_v1",
  "assigned_by": "Deins",
  "dry_run": true,
  "records": [{ "email": "pat@example-agency.com", "final_hook": "hiring_growth", "copy_variant": "hiring_growth" }],
  "rules": {
    "final_hook_by_hook_segment": { "B_FL": "renewal_list_fl" },
    "final_hook_by_cohort": { "A_OR": "renewal_list_or" },
    "assign_variant_from_final_hook": true,
    "only_final_hooks": ["renewal_list_tx"]
  },
  "owner_approved_send_ready": false
}
```

- `records` name leads one by one; `rules` apply to every Insurance Campaign 1 lead. A record's own value wins.
- `final_hook` can be changed at any time before the lead is contacted, including today.
- A variant can be assigned only when its slot holds copy. A lead whose hook has an empty slot is refused
  (`copy_slot_empty`) unless `only_final_hooks` leaves it out.
- A variant is assigned only to a lead it can be rendered for (above); the rest are refused (`cannot_render`) with the
  reason, and the response counts them in `cannotRenderByReason`.
- `"rules": { "unassign_unrenderable": true }` returns to "Awaiting copy" every assigned lead whose copy can no longer
  be rendered for it. It never assigns. (Used once on 2026-12-02 for the leads assigned before this check existed.)
- Assigning pins the slot's current copy version on the lead. `"copy_variant": ""` unassigns.
- Without `owner_approved_send_ready: true` an assigned lead is REVIEW_READY and cannot be queued.
- Only a never-contacted lead in `Import` can be changed.

`GET /api/insurance/campaign-1/status` (read only) returns counts: leads by stage, copy state, cohort, hook, and how
many are queued, routed, contacted or sendable.

## Daily share

- Insurance Campaign 1 has its own bucket. The agent takes insurance leads out before the Campaign 3 / Campaign 4
  split, so an insurance lead never counts as Campaign 3 ("every other ScaleLab lead") and cannot change Campaign 3's
  or Campaign 4's demand, allowance or rollover.
- `INSURANCE_CAMPAIGN_1_DAILY_SENDS` is the share. Unset means 0. An invalid value means 0.
- The 170 sends Campaign 3 (100) and Campaign 4 (70 plus rollover) share are protected:
  `allowance = min(share, max(0, ScaleLab daily cap - 170))`. With today's cap of 170 the allowance is 0 whatever the
  variable says.
- No rollover in either direction between Insurance Campaign 1 and Campaigns 3 / 4.
- Campaigns 3 and 4 keep their rule exactly (follow-ups of every ScaleLab campaign first, then Email 1s split 100 / 70
  with rollover). Insurance sends, follow-ups included, would count only against the insurance allowance.
- Every send run logs one line:
  `[insurance-share] day=… scalelabCap=170 share=0 (default) allowance=0 | protected c3+c4=170 | sentToday=0 | paused`.

## Replies

Same classifier, router, fast-reply screen and SMS alert as every ScaleLab lead. The reply row and the follow-up task
carry the lead's campaign label, so the dashboard shows **Insurance Campaign 1**.

- **Sample-list requests:** the staffing sample employer list never fires for an insurance lead. The routing step still
  puts the lead on hold and creates the human follow-up task. With `INSURANCE_SAMPLE_LIST_ENABLED=true` the insurance
  PDF sample is built and drafted (next section). With it off, the sample-list pass records one hand-off
  (`insurance_campaign_1_manual_list`) and notifies the owner to build the list by hand.
- **Reply drafts:** an insurance reply gets a placeholder draft (`[FILL: Insurance Campaign 1 reply]`, which blocks
  Send until replaced). The staffing drafting engine and staffing product facts are never used for it.

## Sample list (PDF + Gmail draft)

A clear yes to the Email 2/3 offer ("Want me to send it?") gets a one-page landscape PDF and a Gmail DRAFT reply in the
same thread, from the inbox that received the reply. The owner reviews and sends it from Gmail. Nothing here sends.

**Data by hook** (company level only; no employer staff names, emails or phones; 10 to 15 rows; the area is widened once
if under 8; never padded):

| Hook | Source | Rule |
|---|---|---|
| `renewal_list_tx` | Texas Department of Insurance workers' comp coverage (`data.texas.gov`, dataset `c4xz-httr`) | Policies expiring 60 to 120 days out (business clock); the agency's city, then its county; contractor, manufacturing, trucking and industrial classes first |
| `renewal_list_or` | State of Oregon workers' comp coverage (`data.oregon.gov`, dataset `q9zj-c8r2`) | Same rules; the agency's city, then its county |
| `hiring_growth` | GetLeads `search_jobs` (free jobs quota) + one `search_companies` call (paid) | Employers hiring now in the agency's metro, then its state; each employer's own postings checked live first; the paid growth lookup only covers live-confirmed employers (at most 15 credits per sample) |

Insurance agencies and brokers, staffing agencies, government and companies over 1,000 staff are excluded. The state
data is fetched on demand (SoQL) and its freshness comes from the dataset's own "rows updated" date, cached 6 hours. A
sample under 8 rows is a failure, not a short list.

**PDF** (`pdf-lib`, standard fonts, no browser, no external API): "ScaleLab AI" header, "[Area] employers renewing
soon | hiring and growing", "Prepared for [Agency]", the columns, the source footer ("Source: Texas Department of
Insurance / State of Oregon public workers' comp coverage data, pulled [date]. Not endorsed or supplied by the state.
Confirm policy dates with the employer." or "Postings checked live on [date].") and the signature line.

**Draft body:** "Here you go, [first name]: [N] [area] employers [renewing in the next few months | hiring right now].
Which of these look like the kind of accounts you want more of?" + the standard staffing compliance footer.

**Automatic trigger** (`INSURANCE_SAMPLE_LIST_ENABLED=true`, inside the existing ScaleLab reply cycle, so it also needs
`SCALELAB_REPLY_ROUTING_MODE=apply`): classify (`sample_list_request`) → route (hold + follow-up task) → the fast-reply
queue holds the owner alert up to 10 minutes for the sample → `runSampleListPass` hands the insurance lead to
`draftInsuranceSampleForAction` → build, store, draft, timeline → the alert text becomes "Sample list ready for
[Agency]. Draft in Gmail." (or "Sample request from [Agency]: couldn't build the list, [reason]" with no draft) → the
2-minute fast-reply probe sends one SMS, quiet hours 21:00 to 06:00 Pacific respected. Suppressed, opted-out, stale
(over 72 hours) or already-drafted requests are refused; a claim is never re-run on uncertainty.

**Timing:** the fast-reply probe runs every 2 minutes 06:00 to 21:00 Pacific; a new reply starts a check-only pass,
the build takes 1 to 2 seconds for a renewal list (live state data) and the SMS goes out on the next probe. Expect 2 to
5 minutes from reply to draft and SMS. A reply that lands in the 5 minutes before a send window (:00/:30) waits for
that send run to finish first.

**Dashboard button** (phone fallback): the Insurance Campaign 1 lead's drawer has a "Generate sample" button (full width
on a phone). It builds the same PDF and the same draft (in the lead's latest reply thread from the receiving inbox; else
a new thread from the lead's own inbox; with no inbox, the PDF is built and stored but not drafted), and shows a
"Download the PDF" link plus the lead's recent samples. The button is an owner action and works with the trigger off.
Routes: `POST /api/insurance/campaign-1/leads/:leadId/sample`, `GET /api/insurance/campaign-1/leads/:leadId/samples`,
`GET /api/insurance/campaign-1/samples/:sampleId/pdf` (dashboard auth, checksum-verified, `private, no-store`).

**Record:** every sample is a row in `insurance_sample_lists` (migration
`supabase/migrations/20261203120000_insurance_sample_lists.sql`; RLS on, service role only): rows, freshness, pulled
date, the PDF (base64 + SHA-256), the draft id, credits used. The lead timeline gets an
`insurance_sample_list_generated` event ("Sample list generated") with the date, row count, data freshness and the
sample id (the file reference).

**Code:** `integrations/insurance-sample-sources.js` (data), `insurance-sample-pdf.js` (PDF), `insurance-sample-list.js`
(build, wording), `insurance-sample-list-flow.js` (trigger + button flow), `insurance-sample-draft.js` (the one Gmail
`drafts.create`), `insurance-sample-store.js` (storage), `insurance-sample-route.js` (button + download),
`scalelab-reply-alerts.js` (`setSampleAlert`, the alert hold). Tests: `test/insurance-sample-list.test.js`.

**First test run (2026-12-03, owner inbox only):** San Antonio TX renewal list, 15 rows (city scope), TDI data dated
2026-11-02; Salem OR renewal list, 15 rows (Marion County scope), Oregon data dated 2026-11-03; both built in under
1.5 seconds with 0 credits. A simulated "Yes, send it over." reply ran classification → hold → build → draft → SMS
(Telnyx stubbed) in about 1 second of processing. The hiring sample was not completed: the 30-credit test cap was used
up (20 credits lost to a GetLeads response-shape bug, since fixed and covered by a test; 10 on a capped retry).

## How to turn it on later

Each step is an owner decision. Steps 1, 3 and 6 are reviewed code changes; deploy them outside the send window per
runbooks §6.

1. **Write the copy.** Fill the slots in `integrations/insurance-campaign-1-copy.js` (`SLOTS`). The module refuses to
   load if a slot breaks a rule. *Done 2026-12-02 for `renewal_list_tx`, `renewal_list_or` and `hiring_growth`; the
   trucking and California slots are still to write.*
2. **Insurance reply wording.** Decide the reply facts for insurance leads (today drafts are placeholders).
3. **Wire the agent's send path.** Add the insurance branch at the three places the agent builds copy
   (`outreach-agent.js`: the step-1 build next to `isStaffingTemplateId`, the two follow-up builds, and the body check
   in `deliverOrdinaryColdStep`), calling `renderInsuranceEmail` and `validateInsuranceEmail`. Decide which inboxes may
   send it (staffing-only inboxes refuse a non-staffing lead type) and add `insurance_agency` to the routing lead types
   if it should be selectable in the dashboard.
4. **Assign variants** with the assignment endpoint (dry run first), then again with
   `owner_approved_send_ready: true` once the owner approves. *Assigned 2026-12-02 for the three filled hooks, as
   REVIEW_READY. The owner's approval is still to give.*
5. **Capacity.** Raise ScaleLab's daily cap above 170 (sender capacity: an owner decision), then set
   `INSURANCE_CAMPAIGN_1_DAILY_SENDS`. Campaign 3 keeps 100 and Campaign 4 keeps 70 plus rollover.
6. **Go live.** Set `INSURANCE_C1_LIVE = true` in `integrations/insurance-campaign.js`.
7. **Queue** the approved leads from the outreach screen. Catch-all addresses go last.

To stop it again: set `INSURANCE_C1_LIVE = false` (or the share to 0).

## Tests

`test/insurance-campaign-1.test.js` (26 tests): identity and separation, the copy slots and their validator, the final
copy word for word (I20), its renders (I21), the owner's assignment and that an assigned lead still cannot be queued or
sent (I22), leads the copy cannot be rendered for (I23), the merge rules (I24), assignment only to a lead that renders
and the cleanup rule (I25), the status count (I26), the hard
gate at queue / routing / write path / final gate, each lock on its own, assignment, the write guard, the dedupe guard,
the shared send calendar applying to insurance sends, the share, the sample-list hand-off, reply labels and drafts,
catch-all ordering, and a fingerprint proving Campaign 3 and Campaign 4 renders (35 renders) and split plans are
byte-identical to production `041e6d8`.

One registry pin was widened to name exactly this campaign (`test/jole-v3-copy.test.js`).

`test/insurance-sample-list.test.js` (25 tests) covers the sample list: wording, the renewal window, TX and OR selection
and widening, the hiring flow and its credit bound, the GetLeads response shapes, the PDF (one landscape page, text,
links, long rows), build failures, classification, the trigger (store before draft, in-thread, compliant footer,
timeline, one SMS, idempotent, quiet hours, refusals), the button routes and the download. The drafts pin in
`test/same-touch-recovery.test.js` was narrowed to allow exactly one more `drafts.create` site
(`integrations/insurance-sample-draft.js`).

`test/insurance-campaign-1-sequence.test.js` (12 tests): the sequence wording word for word (S1), every opener rule
and `none`, the fallbacks, mechanism and Email 3, subject length and validator refusals, first-name cleaning, the
all-or-none profile values and tamper check, assignment (REVIEW_READY only, suppression, SEND_READY refused, per-hook
to sequence, unchanged, unassign), identity and stage refusals, the notes guard, the send block and queue refusal, the
per-hook planner refusing sequence leads, and the route pins.
