# Security QuickEnrich grow run: 2026-12-04

Goal: grow the QuickEnrich security pool toward 1,000 send-ready, including the 212 from the 2026-12-03 sweep.
This page holds counts only. Names, emails and per-firm files stay in `runs-private/security-qe-grow-2026-12-04/` (gitignored).

**Bottom line:** the free steps add **1,061 new PASS firms**, but only **652** of them have a decision-maker with an email on file. At a 94% find rate and 60–90% VALID, that gives **368–552 new send-ready, or 580–764 with the 212**.

Pulling the full company-finder pool would add about **100–150** more, for about **3,000 credits**. That still ends at **680–914**, so **1,000 is not reached from these sources even at 90% VALID**. The Step 4 checkpoint also missed its tolerance: 5.5 credits per new PASS firm against 4.0 projected (+37%, limit 25%). No further company-finder rows were pulled.

## Credit ledger (this run)

| Item | Credits / cost |
|---|---|
| QuickEnrich company finder (paid) | **100** (1 probe + 99 checkpoint rows), against a run cap of 400 |
| QuickEnrich contact finder (free) | 0: every call checked `credits_used = 0`, and the scripts stop if it is not 0 |
| QuickEnrich email reveals | 0 (none this run) |
| GetLeads | 0 |
| Jev (ICP gate) | $0.375 in total: re-gate $0.067, Step 3 $0.299, Step 4 $0.010 |
| Supabase | read-only production domain check |

No import, queue, send, cap change or deploy. Apollo was not used. No Jole data was touched.

## Step 1: exact re-dedupe of the 2026-12-04 PASS list (free)

Prior keys (655): the 603 gated sweep domains and their redirect hosts, the 212 contact_ready domains, and the buyers' email domains (free-mail domains excluded).

| | A guard phrases | B Guards & Patrol industry | C Security & Investigations industry | Total |
|---|---|---|---|---|
| **New PASS** | **242** | **56** | **232** | **530** |

- Of the 651 PASS, **121 were already in the sweep**. Last run's GetLeads proxy check missed them.
- Of the 50 paid reveals from last run, 4 were at sweep firms. **43 new emails are already found**, from 46 reveals at new firms.

## Step 2: re-check of HOLDs (free)

These are the new (not-in-sweep) HOLDs from 2026-12-04. Each group got new evidence:
- **Unreadable sites:** re-crawled with a longer browser wait (network idle up to 15 s, then 6 s).
- **Guard work / commercial not shown:** re-gated on the homepage plus a services page and an about page.
- **Ownership flags:** news check.

| Group | New firms | PASS | REJECT | Still HOLD |
|---|---|---|---|---|
| Unreadable (272 in total, 249 new) | 249 | 0 | 4 | 245 |
| Guard work / commercial not shown (515 in total, 494 new) | 494 | 19 | 67 | 408 |
| Ownership flag (42 in total, 33 new) | 33 | 26 | 3 | 4 |
| **Total** | **776** | **45** | **74** | **657** |

- **New PASS: 45** (A 16, B 6, C 23). All 45 have a contact with an email.
- Unreadable: 229 of the 249 still return under 600 characters with the longer wait. They are dead, parked or bot-blocked; no bot-check evasion was used.
- Not shown: Jev still cannot see contract guard work in most of these, even with the services and about pages.
- Ownership news check: 4 platforms or franchises were found and rejected or kept on HOLD. Two firms were tightened by hand: 1 is not US and 1 is not a single firm.

## Step 3: widened contact-finder pull (free)

- **Pull settings:** US; staff band "< 5" excluded; titles Owner, CEO, President, Founder, General Manager, Managing Partner, Principal, Managing Director (titles containing "Vice" excluded).
- **No-email contacts:** no `has_email` filter was applied, and each contact keeps its flag.
- **New query D:** bio phrases "security services company", "patrol services", "fire watch", "loss prevention officers", "uniformed security".
- **Slicing:** the free plan serves only 5 pages × 100 rows per query, so every query was sliced by size band, region and title until no slice was cut off (138 slices).

| | A | B | C | D | Total |
|---|---|---|---|---|---|
| Unique firms pulled (a firm can match several queries) | 1,145 | 383 | 5,119 | 345 | 6,155 |
| New after full dedupe (counted by primary source A > D > B > C) | 604 | 137 | 2,190 | 60 | **2,991** |
| PASS | 296 | 43 | 133 | 14 | **486** |
| PASS with an email contact from the pull | 16 | 0 | 19 | 5 | 40 |
| PASS without one, but with a decision-maker email found by a free domain lookup | 10 | 4 | 21 | 2 | 37 |
| PASS with no decision-maker email on file | | | | | 409 |

- **Dedupe drops (3,164):**
  - already in a 2026-12-04 QuickEnrich list: 3,062
  - in the sweep (603 / 212): 87
  - platform: 12
  - gov / mil / edu: 2
  - production (`outreach_leads` / `linkedin_outreach`): 1
- **Gate results for the 2,991:**
  - 486 PASS
  - 1,541 HOLD (1,512 unverified, 25 possible platform, 4 possible franchise)
  - 964 REJECT (365 alarm / integrator only, 291 not security, 251 PI only, 40 out of size, 11 PE platform, 6 other)
- **Free domain lookup:** contact finder filtered by company domain, 0 credits. The filter was checked first on a known domain.
  - 445 of the 446 no-email PASS firms have contacts in QuickEnrich.
  - Only 89 have any contact with an email, and 37 of those are decision-makers.
- **Takeaway:** dropping the `has_email` filter found many more firms, but most of them have no email on file at QuickEnrich.

## Step 4: company-finder checkpoint (paid, 100 credits)

- **Pool:** home page text includes "security guard services", "security guards", "security officers", "armed guards", "unarmed guards" or "mobile patrol"; country US. Total: **2,936** (confirmed by the probe).
- **Sampling:** the free plan cannot page past row 500 of a query and refuses the cursor. The pool was split into 270 cells (27 regions × 10 size bands). Cells were taken in seeded random order and pulled whole until 99 rows were reached.

| | Count |
|---|---|
| Rows pulled (credits) | 99 |
| Already seen (in a QuickEnrich list from this run or the test) | 35 |
| In the sweep (603 / 212) | 4 |
| In production | 0 |
| **New after full dedupe** | **60** |
| **PASS** | **18** |
| HOLD / REJECT | 18 / 24 (19 of the rejects are not security: insurance, law, schools, an energy firm) |
| PASS with a decision-maker email on file (free domain lookup) | 6 |

- **Projected new PASS if all 2,936 are pulled:** 2,936 × 18 / 99 = **534**.
- **Range: 267–667.** The sample is clustered: 66 of the 99 rows came from one cell (TX, 20–99 staff), which ran at 15 PASS / 66 rows; the other cells ran at 3 / 33.
- **Against the dry-run projection:** projected about 25 new PASS per 100 credits (4.0 credits per new PASS); measured 18 per 99 (**5.5 credits per new PASS, +37%**). That is outside the 25% tolerance, so the step stopped.
- Only 6 of the 18 PASS firms (33%) have a decision-maker email on file. So the full pool would give about 178 emailable PASS firms.
- **Cost per send-ready on this route:** about 3,004 credits for 100–150 send-ready, or 20–30 credits each.

## Step 5: totals

| Source | New PASS firms | With a decision-maker email on file | Reveals still to run |
|---|---|---|---|
| Step 1: 2026-12-04 list, re-deduped | 530 | 530 | 484 (46 already revealed, 43 found) |
| Step 2: HOLD re-check | 45 | 45 | 45 |
| Step 3: widened contact-finder pull | 486 | 77 | 77 |
| **Free steps total** (no overlap between steps) | **1,061** | **652** | **606** |
| Step 4: full company-finder pool (projected; 18 already in the sample) | 534 (267–667) | about 178 | about 178 |

**Send-ready projection.** Assumptions:
- Find rate 94%, measured on 50 reveals last run. This is assumed for the domain-lookup contacts too, which has not been measured.
- VALID 60–90% until verification is back.

| Scenario | Emails found | New send-ready (60–90%) | With the 212 |
|---|---|---|---|
| Free steps only | 613 (43 found + 570 expected) | 368–552 | **580–764** |
| Plus the full company-finder pool | +167 | +100–150 | **680–914** |

**QuickEnrich credits needed to reach 1,000 including the 212.**
- **Free steps:** 606 reveals, charged only when an email is found, so about **570 credits** (about $2.70). This gives 580–764.
- **Full company-finder pool:** 2,837 more rows plus about 167 reveals, so about **3,004 credits** (about $14). This gives 680–914.
- **Total spend:** about **3,574 credits more** (about $17 at the Starter rate). The balance can cover it.
- **Shortfall:** this still leaves **86–320 short of 1,000**. The company-finder route costs 20–30 credits per send-ready. A further source, or the HOLDs, would be needed to reach 1,000.

**Upside not counted:**
- **2,198 firms still on HOLD:** 1,541 from Step 3 and 657 from Step 2.
- **52 Step 3 PASS firms** whose only emailed contact is not a decision-maker (for example an operations or office manager): about 29–44 send-ready if the owner accepts that buyer tier.

## Waiting for owner approval

- Email reveals: none run. 606 are ready for the free-step firms, at about 570 credits.
- The rest of the company-finder pool: 2,837 rows. The checkpoint missed its tolerance, so this is not recommended at that cost.

## Scripts (`docs/scalelab-sourcing/tools/security/`)

| Script | What it does |
|---|---|
| `qe_prior.py` | Exact prior keys from the sweep (603 + redirects, 212 + buyer email domains); Step 1 report |
| `qe_pull.py --profile grow` | Widened contact-finder pull (titles, no `has_email` filter, query D) |
| `qe_grow_dedupe.py` | Dedupe against the QuickEnrich lists, the sweep, gov/mil/edu, platforms, franchises and production; writes the gate input |
| `sec_deep.js` | HOLD re-crawl: longer wait, plus one services page and one about page |
| `qe_regate_build.py` | Builds the Step 2 re-gate set from the new crawl and the news check |
| `qe_cf_sample.py` | Company-finder cluster sample with a hard credit cap (refuses to pull twice) |
| `qe_domain_contacts.py` | Free domain lookup for emailable contacts at PASS firms (stops if any credit is charged) |
| `qe_grow_stats.py` | Recomputes every count in this report from the run directories |

---

## Update (same day): reveals and verification (owner approved: QuickEnrich cap 3,600; GetLeads validation about $0.30)

**Result: 507 send-ready** (the 212 sweep leads plus **295 new GetLeads VALID**), plus **200 more VALID on catch-all domains**, kept in a separate file for the owner to decide. With those, the total is 707. The strict gap to 1,000 is 493 (293 if catch-all is accepted).

**Buyer pick** (`qe_reveal_targets.py`, free; contact finder by company domain, `has_email = true`). The sweep's owner rules: one buyer per firm, highest tier, no randomization.

| | Firms | Buyer found | No qualifying contact with an email |
|---|---|---|---|
| Step 1 (not yet revealed) | 484 | 480 | 4 |
| Step 2 | 45 | 45 | 0 |
| Step 3 | 486 | 58 | 428 |
| Step 4 sample | 18 | 5 | 13 |
| **Total** | **1,033** | **588** (tier 1: 566, tier 2: 3, tier 3: 19) | **445** |

**Reveals** (`qe_reveal_bulk.py`):
- Checkpoint: the first 100, a seeded random sample, found 100 of 100 against a 94% projection, so the run continued.
- All 588 attempted, 584 found, **584 credits**.
- QuickEnrich credits this run: 100 company finder + 584 reveals = **684** (cap 3,600).

**Verification** (GetLeads bulk email validation, wallet):
- 625 unique new emails: the 584 plus 43 found on 2026-12-04, less 2 duplicates.
- Cost: **$0.3065** for 613 billed; the 12 temporary errors were not billed.

| GetLeads result | Emails |
|---|---|
| valid, not catch-all | 308 |
| valid, catch-all domain | 205 |
| ambiguous | 99 |
| temporary error (re-submitted, $0.006, still queued at report time) | 12 |
| invalid | 1 |

**Contact QC** (`qe_send_ready_build.py`), from 627 found to the final split:

| Outcome | Rows |
|---|---|
| **Send-ready (VALID, not catch-all, domain checks passed)** | **295** |
| VALID on a catch-all domain (`catchall_valid.csv`) | 200 |
| Held: ambiguous | 99 |
| Held: email domain is not the firm's domain, with no free proof (8 share the firm's name stem) | 17 |
| Held: temporary error | 12 |
| Held: duplicate email | 2 |
| Held: free-mail address not shown on the firm's site | 1 |
| Held: invalid | 1 |

New send-ready by source:
- 2026-12-04 test reveals: 17
- Step 1: 226
- Step 2: 21
- Step 3: 29
- Step 4 sample: 2

By tier: tier 1: 284, tier 2: 2, tier 3: 9. Seven are free-mail addresses; the exact address is shown on each firm's own site.

**Other checks:**
- **Production:** read-only Supabase check of the new emails and email domains (hash prefixes sent, full hashes compared locally). 0 exact email matches; the only domain hits were 3 free-mail domains.
- **Measured VALID rate:** 295 / 627 = **47% strict**, or 79% with catch-all. The 60–90% assumption in the projection above was too high on the strict standard.

**Files** (private, `runs-private/security-qe-grow-2026-12-04/`):
- `send_ready_combined.csv` (507)
- `catchall_valid.csv` (200)
- `held.csv` (132, with reasons)
- `reveal/` (targets, results, validation)

No import, queue, send, cap change or deploy.
