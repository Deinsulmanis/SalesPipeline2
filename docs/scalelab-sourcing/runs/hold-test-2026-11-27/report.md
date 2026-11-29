# HOLD reply test cohort (2026-11-27): counts only

The cohort is built to compare reply rates between HOLD agencies and PASS agencies.
- **Rules:** the same branch, workflow and rules as the PASS runs.
- **Exclusions:** catch-all addresses are left out, so the comparison stays clean.
- **No import, queue or send.**

## Pool

**Source:** HOLD agencies from every industrial run (latest decision per domain).

**Filters:**
- HOLD reason "industrial line not established" or "placement model unclear";
- readable site, US;
- no other blocking reason: employer-facing staffing not established, US operations not corroborated, excluded
  verticals only, identity, chain;
- not healthcare-, IT- or office-only;
- no chain or franchise;
- never contacted: production, the V4 master, pending reveals and second-buyer pools.

| Stage | Agencies |
|---|---|
| **Pool** | **753** |
| of which the site mentions warehouse, light industrial, production, manufacturing or general labor | 561 |
| People found in the free Apollo search | 651 |
| **Tier 1/2 buyer visible (`buyer_pick.py` rule)** | **473** (405 with an email flag) |

The pool is smaller than the ~550 asked for, so all 473 were used.

| HOLD reason (pool) | Agencies |
|---|---|
| Industrial line not established | 410 |
| Placement model unclear | 196 |
| Both | 147 |

## Sources

**GetLeads first (one decision-makers link, max 2 per domain).**
- 200 domains were uploaded, so the worst case was exactly the 400-credit cap. That covered the 68 agencies with no
  Apollo email first, then the strongest industrial sites, spread across states.
- The batch returned 132 contacts at 80 domains (132 credits).
- After the buyer rule and contact QC: 49 usable. They are VERIFY_PENDING in `to_verify.csv`, for the owner to verify.

**Apollo reveals (ids only) only at agencies GetLeads did not cover.**
- 250 revealed (the cap), out of 364 candidates.
- After contact QC: 221 pass, of which 65 are catch-all and excluded from this test.
- **156 verified, non-catch-all.**

## Cohort (`hold_test_contacts.csv`, `cohort=hold_test`, with the HOLD reason)

| Source | Contacts | Status |
|---|---|---|
| Apollo | 156 | Verified (Apollo), not catch-all |
| GetLeads | 49 | VERIFY_PENDING: only VALID will count after the owner's upload |
| **Total** | **205** (52 states/regions) | |

**By HOLD reason:**

| HOLD reason | Contacts |
|---|---|
| Industrial line not established | 118 |
| Placement model unclear | 54 |
| Both | 33 |

**Not in the cohort:**

| Reason | Agencies |
|---|---|
| No usable buyer | 173 |
| Apollo catch-all | 65 |
| Email domain unproven | 14 |
| Person mismatch | 8 |
| Proofpoint gateway + catch-all | 5 |
| Not a buyer | 2 |
| No email | 1 |

**The 400 target is not reachable within the caps.** The pool has 473 agencies with a visible buyer. GetLeads at max 2
per domain can only cover about 200 domains inside 400 credits, and Apollo is capped at 250 reveals. Reaching 400
would need roughly 200 more Apollo reveals, plus a larger HOLD pool, for example one that relaxes the "US operations
not corroborated" or "employer-facing" exclusions.

## Spend

| Tool | This run | Balance change | Cap |
|---|---|---|---|
| GetLeads plan | 132 (batch) | 5,101 → 4,952 (149) | 400 |
| Apollo reveals | 250 (25 calls; reported credits_consumed) | 1,590 → 2,040 (450) | 250 |
| Jev | $0 | n/a | $0.10 |

**About the balance changes:**
- **Apollo:** the balance moved by 200 more than this run's calls report. Apollo's balance had also moved by 145
  between the Campaign 2 run and this one. Another session appears to be using the same Apollo account.
- **GetLeads:** the extra 17 likewise came from outside this run.

## Waiting on the owner

Verify the 49 GetLeads addresses (`runs-private/hold-test-2026-11-27/run/to_verify.csv`). After that, only VALID
addresses stay in the cohort.

## Top-up: extra Apollo reveals (owner approved 150 max, 2026-11-27)

**Revealed:** 126 people, under the 150 cap.
- 114 first picks that were never revealed.
- 12 alternate buyers at agencies whose first reveal failed QC.
- Catch-all domains were skipped.

**Spend:** the balance moved 2,040 → 2,166, which is exactly 126. It matches the calls; nothing outside this run was
spent this time.

**After QC:** 73 more verified, non-catch-all Apollo contacts.

| Source | Contacts |
|---|---|
| Apollo (verified, not catch-all) | 229 |
| GetLeads (VERIFY_PENDING; only VALID counts) | 49 |
| **Cohort total** | **278** (54 states/regions) |

**By HOLD reason:**

| HOLD reason | Contacts |
|---|---|
| Industrial line not established | 160 |
| Placement model unclear | 68 |
| Both | 50 |

**Not in the cohort:**

| Reason | Agencies |
|---|---|
| Apollo catch-all | 96 |
| No usable buyer | 59 |
| Email domain unproven | 19 |
| Proofpoint gateway + catch-all | 10 |
| Person mismatch | 7 |
| Not a buyer | 3 |
| No email | 1 |

**Apollo reveal spend for the test:** 376 (250 + 126). 344 credits remain this cycle.

## Top-up: GetLeads decision-maker lookups (owner approved, 250-credit cap, 2026-11-27)

**Lookups:** 301 untried domains, by domain with up to 2 contacts each and a stop at 248 credits.
- 22 had an Apollo buyer that failed; 279 had no Apollo buyer.
- All 301 were looked up for **200 credits**. The balance moved 4,952 → 4,752, which matches.
- 200 contacts returned; 168 domains returned none.

**After QC:**
- **41 new usable contacts**, VERIFY_PENDING for the owner to verify.
- Rejected: 15 stale organisation, 5 person mismatch, 2 role mailbox.

| Source | Contacts |
|---|---|
| Apollo (verified, not catch-all) | 229 |
| GetLeads (VERIFY_PENDING; only VALID counts) | 90 |
| **Cohort total** | **319** (56 states/regions) |

**By HOLD reason:**

| HOLD reason | Contacts |
|---|---|
| Industrial line not established | 179 |
| Placement model unclear | 82 |
| Both | 58 |

**GetLeads spend for the test:** 332 (132 batch + 200 lookups).

**Verification files:**
- `to_verify.csv`: all 90 addresses;
- `to_verify_new.csv`: the 41 added in this round.

## Top-up 3: GetLeads only, no Apollo (owner caps: GetLeads 500, Jev $0.10; 2026-11-27)

**Pool:** 2,938 HOLD agencies, any HOLD reason, readable or not (1,602 readable), all not yet in hold_test.
- **Excluded:** healthcare-, IT- and office-only (excluded-vertical HOLDs with no industrial wording, or sites
  dominated by those words), chains and franchises, non-US domains, and anyone ever contacted.
- **One domain dropped as malformed.**

**Free count** (buyer titles owner / co-owner / founder / president / CEO / managing partner / VP sales or BD / COO,
email required):
- About 6,100 matching contacts across the pool, any email status. Title matching is broad ("president" also matches
  vice presidents), so that total is high.
- Per-domain counts were not run: they would have needed about 2,900 single-domain calls. The export below charges
  nothing for domains with no match.

**Export:**
- Run on the strongest 750 domains (readable, most industrial wording first), with the same filters plus
  `email_status = VALID`: **1,613 matching** contacts.
- One export at `max_per_company` 2, capped at 300 rows: **300 rows at 220 agencies, all VALID, 300 credits**
  (balance 4,752 → 4,452).

**Buyer rule + contact QC, one contact per agency:**
- **178 verified.** By the owner's rule, VALID export rows count as verified.
- Rejected: 44 stale organisation (the person now works elsewhere), 11 person mismatch, 4 role mailbox.

**Stop rule reached:** 229 Apollo + 178 GetLeads export = **407 VALID**, which is at least 400. The decision-makers
batch link was therefore not created.

| Source | Contacts | Status |
|---|---|---|
| Apollo reveals | 229 | VALID (Apollo verified, not catch-all) |
| GetLeads export | 178 | VALID (owner rule) |
| GetLeads decision makers (batch + lookups) | 90 | VERIFY_PENDING (owner verifies) |
| **Cohort** | **497 agencies** | **407 VALID** + 90 pending |

**By HOLD reason (cohort):**

| HOLD reason | Contacts |
|---|---|
| Industrial line not established | 224 |
| Placement model unclear | 87 |
| Both of the above | 58 |
| Employer-facing staffing not established | 47 |
| Possibly executive search | 24 |
| Hands-on placement not shown | 19 |
| US operations not corroborated | 18 |
| Other | 20 |

**GetLeads spend for this top-up:** 300 of the 500 cap. After it, the balance moved a further 4,452 → 4,276; those 176
credits were not used by this run.

**GetLeads spend for the whole test:** 632 (132 batch + 200 lookups + 300 export). **Jev:** $0.

## Wave 2 top-up toward 1,000 (owner caps: Apollo 219, GetLeads 700, Jev $0.10; 2026-11-29)

Same branch, workflow and rules. Apollo reveals first, until the balance reached 0; GetLeads only after that.
**Nothing was imported, queued or sent.** The wave-2 Campaign 4 payload is built but not imported.

### Pool: 598 agencies

The pool starts from top-up 3's filtered HOLD pool (2,938). Every agency already in hold_test or ever contacted is out.

| Removed | Agencies |
|---|---|
| Gate did not rate it a staffing agency (includes unreadable sites with no rating, and runs that stored no rating) | 1,697 |
| Gate rated it excluded verticals only (healthcare, IT, office) | 247 |
| Already in hold_test | 178 |
| Gate reason "employer-facing staffing not established" / "not primarily staffing" | 105 |
| "Possibly executive search" | 101 |
| Manual gate note: IT-primary | 12 |

- **Chains and franchises:** already excluded in the starting pool.
- **Contact checks:** none of the 598 domains is in production (5,496+ leads), the V4 master, or any pending verification file.
- **Ranking:** substantive industrial line first, then industrial wording.

### Apollo phase

| Step | Result |
|---|---|
| Free people search | 598 of 598 domains, 60 batches, no errors |
| Tier 1/2 buyer visible with an email flag (`buyer_pick.py`) | 301 (249 Tier 1, 52 Tier 2). 8 reviewed name aliases were added |
| Revealed | 219 (ids only), in industrial-wording order, none revealed before; all 219 matched, in request order |

- **Apollo balance:** 219 → 0, exactly 219 credits.
- **82 picked buyers were not revealed** (the credits ran out). Their agencies went to the GetLeads phase.

| Contact QC (Apollo) | Contacts |
|---|---|
| **Verified, not catch-all (cohort)** | **131** |
| Verified catch-all (listed separately, not in the cohort) | 52 |
| Email domain unproven | 22 |
| Person mismatch | 11 |
| Proofpoint + catch-all | 3 |

### GetLeads phase (agencies Apollo did not put in the cohort)

| Step | Result |
|---|---|
| Domains | 460 (467, minus 7 whose rows top-up 3 had already exported) |
| Free count (top-up 3 buyer titles, VALID email only) | 365 matching |
| Export, max 2 per company, buyer-title and VALID filters, no personal-email or phone columns | 249 rows at 177 agencies |

- **GetLeads balance:** 3,604 → 3,355, exactly 249 credits.
- **About the starting balance:** GetLeads stood at 4,452 when top-up 3 finished, so about 848 were spent outside this work in between.

| Buyer rule + contact QC (GetLeads), one per agency | Contacts |
|---|---|
| **Verified (VALID export rows; owner rule)** | **122** |
| Stale organisation | 22 |
| Person mismatch | 14 |
| Role mailbox | 1 |

### Removed after QC (3)

- A contact whose email is on a shared franchise domain.
- A first name with an accented character the copy rules reject.
- One agency that may be the same company as a current Campaign 3 lead (a near-identical name on a different domain). Campaign 3 and Campaign 4 are kept separate, so it is out.

### Email 1 (Campaign 4 rules)

**How it was assigned:**
- Campaign 3's selector runs on the stored first-party evidence, as of 2026-11-29.
- Evidence used: site excerpts and every stored job-posting file.
- No specialty lines qualified.
- The one posting set is older than the ad-freshness window, so no COPY_B.

**Fallback review:**
- 67 companies had a regex-matched specialization (the gate also confirms a substantive industrial line).
- Each was reviewed by hand. **13 are proven** on the company's own site; the other 53 move to COPY_G (search firms, IT/professional firms, gig apps, generalists).
- The 67th belongs to the removed franchise-domain row.

| Source | C3 COPY_C fallback | COPY_G | Total |
|---|---|---|---|
| Apollo | 11 | 118 | 129 |
| GetLeads | 2 | 119 | 121 |
| **Wave 2** | **13** | **237** | **250** |

**By HOLD reason:**

| HOLD reason | Contacts |
|---|---|
| Hands-on industrial placement not clearly shown | 81 |
| Industrial line not established | 63 |
| US operations not corroborated | 34 |
| Both (industrial line + placement model) | 30 |
| Placement model unclear | 18 |
| Other HOLD reasons | 24 |

### Spend and totals

| Tool | Used | Cap |
|---|---|---|
| Apollo reveals | 219 (balance 219 → 0) | 219 |
| GetLeads plan credits | 249 (3,604 → 3,355) | 700 |
| Jev | $0 | $0.10 |

**HOLD test total:** 334 (Campaign 4, queued) + 250 (wave 2) = **584**.

**1,000 is not reachable.** Under these rules the pool is exhausted:
- Apollo covered the 219 strongest agencies.
- GetLeads returned every buyer-title VALID contact it has at the remaining 460 domains (365 matching rows at 177 agencies).
- 451 GetLeads credits of the cap are unused.

**Files** (git-ignored):

| File | Contents |
|---|---|
| `runs-private/hold-test-2026-11-27/wave2/wave2_contacts.csv` | 253 contacts, before the 3 removals |
| `wave2/campaign4_wave2_payload.json` | 250 records, `owner_approved_send_ready: false` |
| `wave2/apollo_catch_all_not_in_cohort.csv` | 52 catch-all contacts |
| `wave2/campaign4_wave2_removed_rows.csv` | The 3 removed rows |
| `wave2/campaign4_wave2_example_renders.txt` | Example renders |

No addresses need owner verification this wave: Apollo-verified and VALID-export only.

## Wave-2 import plan, catch-all cohort and PASS control (2026-11-29)

Prepared only. **Nothing imported, queued or sent; no cap changed.** Counts only.

### 1. Campaign 3 leads held at import for "no variant"

Scope: the 14 Campaign 3 preview files, 838 distinct leads (latest record per address).

- **HOLD: 70.**
  - 69 are held because no copy variant could be assigned ("no variant has verified evidence and complete variables").
  - 1 is held for contact status NEEDS_EVIDENCE.

| Hold reason (the 69) | Leads |
|---|---|
| No specialty line, and specialization not verified | 40 |
| Specialization not verified | 24 |
| Variable problem (first name not plain 2, first name an initial 1, unsafe company character 2) | 5 |

- **Contacts:**
  - 68 are Tier 1/2 (61 Tier 1, 7 Tier 2); 1 is not a buyer.
  - All 69 have a verified or VALID email; 13 of them are catch-all.
  - **56 are Tier 1/2 with a verified, non-catch-all email.**
- **Production dedupe** (read-only):

| Status | Leads |
|---|---|
| Already emailed (4 C3, 1 V1, 2 C2) | 7 |
| Archived, never emailed (earlier C2/V1 import rows) | 34 |
| No production row | 28 |

The Campaign 4 import refuses any company that has a ScaleLab row, archived included. So the 34 archived leads cannot enter Campaign 4 without an owner decision and a code change. They are not in any payload.

**Control payload, cohort `pass_control_copyg`.** Built from the 28; COPY_G is forced by withholding specialty evidence.

| Part | Leads |
|---|---|
| Clean (verified, non-catch-all), `pass-control-copyg-2026-11-29` | 18 |
| Catch-all, `pass-control-copyg-catchall-2026-11-29`, queued last | 7 |
| Dropped: variable problem (the import refuses them) | 2 |
| Dropped: not a Tier 1/2 buyer | 1 |

### 2. Catch-all cohort, `hold_test_catchall`

The cohort holds all 52 Apollo catch-all agencies, one contact per agency, `hold-test-catchall-2026-11-29`.

- **25 of the 52 domains already had a GetLeads VALID contact in the wave-2 payload,** 12 of them the very same address. Catch-all is a domain property, so those 25 wave-2 rows moved into this cohort. Wave 2 goes from 250 to 225.
- **27 rows are the Apollo catch-all contacts.**
- **Variants:** 6 COPY_C fallback (manual review 2026-11-29: the company's own site proves the focus) and 46 COPY_G.
  - 8 more specializations were withheld as unproven.

### 3. Import plan

| Order | Cohort | Payload | Records | Variants |
|---|---|---|---|---|
| (done) | hold_test wave 1 | `campaign4_import_payload.json` | 334, queued | |
| 1 | hold_test wave 2 | `wave2/campaign4_wave2_payload.json` | 225 | COPY_G 213, COPY_C fallback 12 |
| 1 | pass_control_copyg | `wave2/campaign4_control_clean_payload.json` | 18 | COPY_G 18 |
| 2 (last) | hold_test_catchall | `wave2/campaign4_catchall_payload.json` | 52 | COPY_G 46, COPY_C fallback 6 |
| 2 (last) | pass_control_copyg (catch-all) | `wave2/campaign4_control_catchall_payload.json` | 7 | COPY_G 7 |
| | **New** | | **302** | |

- **Checks:**
  - every payload passes the offline import evaluation with 0 refusals;
  - the cross-payload check and the 334 already queued show 0 duplicate addresses or companies;
  - live production (5,830 leads) has 0 address and 0 company-domain matches.
- **Cohort tag:** the import does not store row fields such as `cohort`, so each cohort has its own `sourcing_run_id`. That ID is sealed in the profile.
- **Campaign 4 total** after import: 636 (334 + 302).

**Projected dates** (weekdays only; ScaleLab cap 170; split 100/70 with rollover; follow-ups first). The projection assumes every send slot is used, with no replies, bounces or blocks.

- **Campaign 3 on Monday:** about 473 follow-ups are due, mostly an Email 2 backlog from 11-24 to 11-27. Campaign 3's 100/day clears that by about 12-10.
- **Effect on Campaign 4:** it gets no rollover until then and stays at 70/day, follow-ups first.

| Cohort | Email 1 | Email 2 | Email 3 |
|---|---|---|---|
| Wave 1 (334, queued) | 11-30 → 12-15 | 12-03 → 12-18 | 12-07 → 12-23 |
| Wave 2 + control (243) | 12-15 → 12-23 | 12-18 → 12-28 | 12-23 → 12-31 |
| Catch-all last (59) | 12-23 → 12-24 | 12-28 | 12-31 |
| Campaign 3 queued Email 1s (219) | 12-11 → 12-16 | 12-14 → 12-22 | 12-18 → 12-25 |

- The cron has no holiday calendar, so Dec 24, 25 and 31 count as send days.

## Deploy, import and queue (2026-11-29, owner go-ahead)

### Code: deployed `041e6d8` (production branch `fix/send-throughput-20261020`, pinned)

- **Send priority (all ScaleLab campaigns):**
  - every follow-up due today from any ScaleLab campaign is sent before any new Email 1;
  - the cap (170) minus today's follow-ups is the Email 1 budget, split 100/70 (the configured ratio) with rollover
    both ways.
- **Holiday calendar (all clients and campaigns), configurable with `SEND_BLACKOUT_DAYS` and `SEND_EMAIL1_FREEZE`:**
  - **No sends:** Dec 24, Dec 25, Dec 31, Jan 1, Thanksgiving and the Friday after, Memorial Day, July 4, Labor Day.
  - **No new Email 1s:** Dec 22 to Jan 2. Follow-ups continue on business days; one that falls due on a blackout day
    goes out on the next business day.
  - **Logging:** skipped days log `[send-calendar] … SKIPPED`, and freeze days log `[send-calendar] … EMAIL 1 FREEZE`.
  - Enforced in the agent run and in the final gate. A bad config entry holds every prospecting send (fail closed).
- **Tests:** full suite 3,748: 3,737 pass, 4 fail (the known date/timezone tests, the same on base).
- **Renders:** Campaign 3 is byte-identical (68 renders, digest `7c912b63`). Campaign 4 renders are identical for all
  four payloads.
- **Deploy (runbook §6):**
  - outside the send window; no pass running; live SHA equal to the base (`6f6b2a3`); fast-forward push;
  - boot clean, with the cron line and caps unchanged (ScaleLab 170);
  - send lock ok, with 0 unresolved reservations;
  - Calendar sync complete;
  - check-only pass exit 0, with a single corpus read (5,830 leads);
  - Gmail observers unchanged (the `access_not_configured` set was already failing).

### Imported and queued (Campaign 4, send-ready)

| Order | Cohort | sourcing_run_id | Imported | Refused | Variants |
|---|---|---|---|---|---|
| 1 | hold_test wave 2 | hold-test-2026-11-29-wave2 | 225 | 0 | COPY_G 213, COPY_C 12 |
| 1 | pass_control_copyg | pass-control-copyg-2026-11-29 | 18 | 0 | COPY_G 18 |
| 2 (last) | hold_test_catchall | hold-test-catchall-2026-11-29 | 52 | 0 | COPY_G 46, COPY_C 6 |
| 2 (last) | pass_control_copyg (catch-all) | pass-control-copyg-catchall-2026-11-29 | 7 | 0 | COPY_G 7 |
| | **Total new** | | **302** | **0** | |

- **Process:** dry runs first (302 accepted, 0 refused), then the live imports and two queue calls: 243, then 59
  queued, 0 refused.
- **Production now:** 636 Campaign 4 leads, all Queued and SEND_READY.
- **Not imported:** the 34 archived Campaign 3 leads are skipped (owner decision).

### Updated projection

Assumes weekdays, cap 170, the new priority and the calendar, every slot used, and no replies or bounces.

**Campaign 3 backlog:** 473 follow-ups are due Monday 11-30 and go at 170/day.
- The existing backlog is clear on **Mon 12-07**, after 6 send days (11-30 to 12-07).
- Before this change the projection was about 12-10/12-11.

| Cohort | Email 1 | Email 2 | Email 3 |
|---|---|---|---|
| Campaign 3 existing (follow-ups) | | 11-30 → 12-02 | 11-30 → 12-07 |
| Campaign 3 queued Email 1s (219) | 12-07 → 12-09 | 12-10 → 12-14 | 12-15 → 12-17 |
| Campaign 4 wave 1 (334) | 12-07 → 12-18 | 12-10 → 12-21 | 12-15 → 12-28 |
| Campaign 4 wave 2 + PASS control (243) | 12-18 → 01-05 | 12-21 → 01-08 | 12-28 → 01-12 |
| Campaign 4 catch-alls, last (59) | 01-05 | 01-08 | 01-12 |

- **11-30 to 12-04:** no Email 1 from either campaign (follow-ups fill the cap).
- **Holiday period:** no sends on 12-24, 12-25, 12-31 and 01-01. No Email 1 from 12-22 to 01-02; Email 1s resume Mon
  01-04.
