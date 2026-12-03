# Campaign 4 "HOLD Company Test": build notes and deploy handoff

Owner brief 2026-11-27. Built and tested only: **not deployed, nothing imported, queued or sent, no cap changed.**

## What it is

The HOLD reply-test cohort, run as its own campaign, fully separate from Industrial Campaign 3.

- **Identity:**
  - campaign name `HOLD Company Test`;
  - version id `hold_company_test_campaign_4`;
  - template `industrial-staffing-hold-company-test-4`.
- **Sealed profile:** its own schema, `hold_company_test_profile_v1` (`integrations/campaign-4-profile.js`), stored in
  `campaign_notes` with a SHA-256 digest. Campaign 3 code never reads it, and Campaign 4 code never reads a Campaign 3
  profile.
- **Copy:** Campaign 3 copy v2 exactly, plus one Campaign 4-only Email 1 (owner decisions 2026-11-27).
  - **Campaign 3 variants:** COPY_A / D / E / F / B / C, in Campaign 3's precedence, chosen at import, server side, by
    Campaign 3's selector (`selectV4Variant`, copy v2) from each record's evidence, and rendered by Campaign 3's
    renderer. The caller cannot name a variant.
  - **COPY_G** (`integrations/campaign-4-copy.js`): a non-claiming Email 1, used only when the selector finds no
    verified Campaign 3 variant:
    "Is bringing in more employer accounts a focus for {{company}} right now? / We help staffing agencies win qualified
    meetings with employers who need workers, and we only get paid for the meetings we book. / Worth seeing how we'd
    do this for you {{first_name}}?"
    It states nothing about the agency. Campaign 3's variants and selector never include it.
  - **Shared with Campaign 3:** Emails 2 and 3, the locked phrases, the "Deins" sign-off, the footer with
    `Ref: SA-48271`, no dashes, and Campaign 3's validator for every touch.
  - **Copy version:** `v2`, sealed on each lead.
- **Same as Campaign 3:** cadence (day 0 / +3 / +7, weekdays 07:00–11:30 PT), inboxes, global cap, launch gate, final
  gate, reservations and reply handling. Replies and tasks carry the lead's campaign label.

## Safety gates

`campaign4SendBlock` runs:

- at queue time (`outreach-queue.js`);
- in routing (`campaign-routing.js` `routedLeadReady`);
- at the final gate (`staffing-launch-gate.js` `staffingSendBlockReason`, which `guardProviderSend` calls).

A lead is refused unless all of these hold:

- every identifier names Campaign 4;
- the profile verifies, names Campaign 4 and holds this lead's own address;
- `contact_status = VALID`;
- `review_status = SEND_READY`, which only the import sets, and only with `owner_approved_send_ready: true`;
- `STAFFING_C4_LIVE` is true.

Write guard: `campaign_notes` is read-only for Campaign 4 leads, and no path can put a Campaign 4 profile onto an
existing lead.

## Dedupe guard

- **Campaign 4 import** (`POST /api/staffing/campaign-4/leads/import`, a dry run unless `dry_run: false`) refuses:
  - an address already in the database (`email_in_campaign_3`, `email_in_earlier_campaign`, `duplicate_email` or
    `cross_client_duplicate`);
  - a company domain that has any ScaleLab lead (`company_in_campaign_3`, `company_in_earlier_campaign` or
    `company_in_campaign_4`);
  - a franchise domain, a non-VALID contact, a suppressed address, or a duplicate inside the batch.
  - There is no second-buyer exception.
- **Campaign 3 import** already refused a company that has any ScaleLab lead. Its second-buyer path now also refuses
  `second_buyer_company_in_campaign_4`. Campaign 3 conversion refuses a domain that has another ScaleLab lead.
- **Generic paths:** the flat import and lead creation refuse Campaign 4 (`use_campaign_4_import`).

## Daily split of the unchanged cap

`integrations/campaign-4-share.js` controls the split (owner decisions 2026-11-27, priority rule 2026-11-29). ScaleLab's
daily allocation (170) and every sender, window and per-run limit are unchanged.

- **Follow-ups first, across all ScaleLab campaigns:** every follow-up due today (Campaign 3, Campaign 4 and any earlier
  ScaleLab campaign still in sequence) is sent before any new Email 1. Follow-ups use the shared cap.
- **Email 1 budget:** the cap minus today's follow-ups (sent plus still due). It is split in the configured ratio:
  - Campaign 4 = `CAMPAIGN_4_DAILY_SENDS` (default 70) of the cap; Campaign 3 = the rest (100).
  - With no follow-ups due the split is exactly 100 / 70; with 85 follow-ups it is 50 / 35.
  - With more follow-ups due than the cap, no Email 1 goes out that day.
- **Rollover:** a campaign's Email 1 demand is its Email 1s sent today plus its eligible queued Email 1s. Share it cannot
  use goes to the other campaign, both ways.
- **Invalid value:** an invalid `CAMPAIGN_4_DAILY_SENDS` pauses Campaign 4 entirely (fail closed), and Campaign 3 keeps
  the whole cap. Managed clients (Jole) are outside the split.
- **Log line:** every run prints the split used, for example
  `[campaign-split] day=… scalelabCap=170 base c3=100 c4=70 (default) | followUps first: sentToday c3=… c4=… due c3=…
  c4=… | email1 budget=… share c3=… c4=… | email1 sentToday … queued … | rollover toC4=… toC3=… | email1 allowance c3=…
  c4=…`.

## Holiday send calendar

`integrations/send-calendar.js` (owner decision 2026-11-29) applies to all clients and campaigns. Warm replies are never
blocked.

- **Blackout days** (no prospecting send at all): Dec 24, Dec 25, Dec 31, Jan 1, Thanksgiving and the Friday after,
  Memorial Day, July 4, Labor Day.
  - A follow-up that falls due on a blackout day stays due and goes out on the next business day.
  - The run logs `[send-calendar] day=… SKIPPED: blackout (…)`.
- **Email 1 freeze, Dec 22 to Jan 2:** no new Email 1 is sent or enqueued. Follow-ups continue on business days.
  - The run logs `[send-calendar] day=… EMAIL 1 FREEZE (…): N queued Email 1(s) held`.
- **Configuration:** `SEND_BLACKOUT_DAYS` takes MM-DD, YYYY-MM-DD and the rules `thanksgiving`, `thanksgiving-friday`,
  `memorial-day` and `labor-day`. `SEND_EMAIL1_FREEZE` takes MM-DD..MM-DD or YYYY-MM-DD..YYYY-MM-DD ranges. Absent
  variables mean the defaults. An entry that does not parse holds every prospecting send (fail closed).
- **Enforcement:**
  - the agent run (skips the day, or empties the Email 1 batch);
  - the final gate `guardProviderSend`, before the canonical read. It gets the step inside `sendEmail`, and Smartlead
    enqueues count as Email 1s.

## Tests

- `test/campaign-4-hold-test.test.js`: 18 tests, including COPY_G's exact text and Campaign 3 byte-for-byte renders.
- Registry pins in 9 existing tests were widened to name exactly the one new campaign.
- Full suite: 3,742 tests, 3,731 pass, 4 fail. The 4 failures are the known date and timezone tests, and they fail
  identically on the base `efe13ab`.
- Campaign 3 renders are byte-identical on base and branch: 65 renders across every variant, copy version, step and
  out-of-office form, plus 3 V1 renders.

## Deploy handoff (for the deploy session)

1. Deploy follows runbooks §6:
   - re-read the live SHA and the production branch head;
   - stay out of the 07:00–11:30 PT send window, and confirm no pass is running;
   - fast-forward or rebase as needed, and re-run the suite.
2. No Railway variable is required. `CAMPAIGN_4_DAILY_SENDS` is optional: absent means 70 (Campaign 3 gets 100). Set
   it only if the owner picks another split.
3. **After the deploy, check:**
   - boot logs;
   - the `[campaign-split]` line (`scalelabCap=170 base c3=100 c4=70 (default)`; with no Campaign 4 leads yet,
     `allowance c3=170`);
   - that Campaign 3 sends continue;
   - the send lock;
   - the Gmail observers.
4. **Import:** a dry run first, with the payload `runs-private/hold-test-2026-11-27/campaign4_import_payload.json`
   (git-ignored, 334 records). Expect 334 accepted: COPY_G 323, COPY_C fallback 10, COPY_B 1. Expect 0 company
   refusals. 49 rows were removed before the build because the gate did not rate the company a staffing agency
   (`runs-private/hold-test-2026-11-27/campaign4_removed_rows.csv`). The 2026-11-27 read-only check found
   none of its 406 domains in the 5,496 production leads. The suppression list is checked by the endpoint.
5. **Import, queue and send need explicit owner approval.** The payload has `owner_approved_send_ready: false`, so an
   import as built is REVIEW_READY and cannot be queued.
