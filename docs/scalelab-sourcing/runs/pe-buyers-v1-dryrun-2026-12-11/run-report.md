# PE buyers v1 (broad): free dry run, 2026-12-11

ScaleLab niche: US buyers of private companies (PE funds, independent sponsors, family offices, holdcos and search funds).
This is Steps 1 to 3 of the task (firm universe, signal tags, dry run). **Nothing was spent.** No Supabase reads or writes,
no import, no queue, no sends. Counts only: lead data is in `runs-private/pe-buyers-v1/` (gitignored, session-local).
Tools: [`docs/scalelab-sourcing/tools/pe_buyers/`](../../tools/pe_buyers/README.md).

**Waiting on the owner:** approve the pilot and set the hard cap (proposal in section 6).

## 1. Balances before and after (spend check)

| Account | Before | After | Spent |
|---|---|---|---|
| QuickEnrich credits | 22,025 | 22,025 | 0 |
| GetLeads plan credits | 1,714 | 1,714 | 0 |
| GetLeads wallet | $8.681 | $8.681 | $0 |
| GetLeads jobs fair use (monthly counter, cap 600,000) | 40,685 | 44,545 | 3,860 postings (free, included in plan) |

Every QuickEnrich call in this run was checked for `meta.credits_used == 0` and the scripts stop on any charge. None
was charged. The GetLeads verification quote (`quote_email_validation`, two placeholder `example.com` addresses) was free
and confirmed $0.0005 per address.

## 2. QuickEnrich API: what exists and what it costs

From the API docs (app.quickenrich.io/docs) and the pricing page, checked with real calls where marked.

| Endpoint | What it does | Cost | Used here |
|---|---|---|---|
| `POST /api/employees/contact-finder` | People search with filters (title, company name/url, size, region, LinkedIn industry, bio keywords, hiring_for, press type, has_email/has_phone). Returns profile, company fields and has_email/has_phone flags, **not** emails | **Free** (verified: credits_used 0 on every call, balance unchanged). 120/min. This account: 5 pages x 100 = 500 rows per query, no cursor (422 "Free plans are limited to 5 pages") | Yes: keyword pools, domain contacts, domain resolve, hiring_for and M&A press flags |
| `GET /api/employees/search` | Email reveal by LinkedIn URL and/or company + name | 1 credit when an email is found, 0 when not (measured in the roofing run). Billing: "1 credit = 1 contact with email and/or phone" | Step 4 only (drafted in `pe_reveal.py`, not run) |
| `POST /api/companies/company-finder` | **Company search exists** | **1 credit per company returned** (free only on WebApp Unlimited) | No. Replaced by free contact-finder keyword pools, which return company fields with each contact |
| `GET /api/employees/dataset-search` | Domain + title search | With a title: 1 credit per returned employee with an email or phone; without: 1 credit per page | No |
| `POST /api/employees/bulk-find-verify`, `GET .../bulk-verify/{task_id}` | Bulk find + verify | GTM Unlimited plan only; 1 credit per real email | No |
| `GET /api/employees/phone-search` | Phone lookup | 1 credit when found | No (phones are ignored) |
| `GET /api/employees/email-search` | Reverse email lookup | 1 credit when matched | No |
| `GET /api/lookups/*` | Filter value lists | Free, no key | Yes |

Plans on the pricing page: Starter $29/mo (6k credits), Growth $99/mo (200k API credits), GTM Unlimited $399/mo. List
price $0.004 per email; this report prices credits at $0.004. The real cost per credit depends on the account's plan.

## 3. Firm universe (Step 1)

Sources, all free:

- **SEC Form ADV** (monthly adviser roster CSVs, 2026-12-01; ADV filing data to 2024-12-31 for Schedule D 7.B.1 per-fund
  sizes and Schedule D 1.I websites): 4,618 US and non-US advisers report PE funds.
- **SEC Form D** (quarterly data sets 2024Q4 to 2026Q3, plus 11,915 Form D XMLs from EDGAR daily indexes through
  2026-12-04): 18,244 "Private Equity Fund" filings in 24 months, 14,123 funds (12,184 US issuers), grouped into 3,833
  sponsors: 1,022 matched to ADV PE advisers, 324 matched to other advisers, 2,487 Form D-only.
- **QuickEnrich contact finder keyword pools** (free; company finder was not used because it is paid): 4,205 firms from
  bio keywords family office, holding company, independent sponsor, search fund, lower middle market, buyout,
  recapitalization; US; 0 to 249 staff or not available.

Domains for firms with none (2,023): free QuickEnrich company-name lookup, accepted only on a Form D person match or a
unique exact name; 288 resolved. Then deduped by domain and classified by rules on each firm's own website (homepage plus
up to 3 pages; 6,184 domains fetched).

| source (primary) | firms | excluded | kept | kept with domain | kept, no domain |
|---|---|---|---|---|---|
| adv | 4,344 | 2,323 | 2,021 | 1,577 | 444 |
| formd | 2,697 | 1,315 | 1,382 | 164 | 1,218 |
| qe | 3,808 | 3,017 | 791 | 791 | 0 |
| **total** | 10,849 | 6,655 | **4,194** | 2,532 | 1,662 |

Primary source = ADV, else Form D, else QuickEnrich. ADV kept: 1,255 registered, 766 exempt reporting advisers.

Overlap (kept firms, every source each firm appears in):

| sources | kept firms |
|---|---|
| Form D only | 1,373 |
| ADV only | 1,321 |
| QuickEnrich only | 791 |
| ADV + Form D | 449 |
| ADV + QuickEnrich | 168 |
| ADV + Form D + QuickEnrich | 83 |
| Form D + QuickEnrich | 9 |

Exclusion reasons (a firm can have more than one):

| reason | firms | reason | firms |
|---|---|---|---|
| non_us_hq | 1,175 | advisor_not_buyer (sell-side, brokers, sourcing services) | 270 |
| wealth_manager | 938 | no_buyer_evidence (QE only: site read, no buyer language) | 243 |
| operating_company | 700 | venture_only | 194 |
| name_vehicle (feeders, AIVs, series, parallel) | 681 | credit_lender | 171 |
| fund_over_1b | 580 | staff_over_200 | 165 |
| no_site_evidence (QE only: no readable site) | 475 | name_venture | 119 |
| real_estate | 432 | growth_minority_only | 90 |
| fund_of_funds_only | 368 | name_credit | 87 |
| no_acquisition_evidence | 313 | name_spv (SPVs, EB-5) | 76 |
| name_real_estate | 56 | name_fof / fund_of_funds | 24 / 8 |

Fund size band (kept): <$25M 922; $25-100M 979; $100-250M 550; $250-500M 356; $500M-1B 273; unknown 1,114 (all
QuickEnrich-only firms and Form D firms with no amounts).

## 4. Segments, signals and tiers (Step 2)

| source | segment | firms | T1 | T2 | T3 |
|---|---|---|---|---|---|
| adv | pe_fund | 1,816 | 352 | 93 | 1,371 |
| adv | indie_sponsor | 55 | 9 | 6 | 40 |
| adv | family_office | 71 | 15 | 5 | 51 |
| adv | holdco_search | 79 | 20 | 8 | 51 |
| formd | pe_fund | 1,363 | 984 | 4 | 375 |
| formd | indie_sponsor | 3 | 2 | 0 | 1 |
| formd | family_office | 6 | 6 | 0 | 0 |
| formd | holdco_search | 10 | 9 | 0 | 1 |
| qe | pe_fund | 219 | 2 | 21 | 196 |
| qe | indie_sponsor | 93 | 2 | 8 | 83 |
| qe | family_office | 197 | 1 | 6 | 190 |
| qe | holdco_search | 282 | 5 | 14 | 263 |
| **all** | | **4,194** | **1,407** | **165** | **2,622** |

Segment totals: pe_fund 3,398; holdco_search 371; family_office 274; indie_sponsor 151; unclear 0.

| signal | firms | how |
|---|---|---|
| new_fund | 1,380 | Form D filed on or after 2025-12-11 |
| hiring_bd | 34 | GetLeads `search_jobs` (free) BD / origination / deal sourcing postings matched by domain or name: 6; QuickEnrich `hiring_for` flag: 28 |
| recent_platform | 236 | firm's own site: acquisition wording within 160 characters of a date on or after 2025-12-11 |
| axial | 12 | "Axial" / axial.net on the homepage or the 3 fetched pages |
| (QuickEnrich "M&A" press, undated, not used in tiers) | 7 | |

Tier: T1 = new_fund or hiring_bd; T2 = recent_platform or axial; T3 = none.

## 5. Dry run (Step 3)

### Contacts

Free contact finder, ICP titles only (Founder, Managing Partner, Managing Director, Principal, President, CEO, CIO,
Business Development, Origination; no VP, Associate, Analyst, Assistant, Intern), max 2 per firm, preferring people with an
email on file and people named on the firm's Form D.

| source | kept firms | with an ICP-title contact | enrichable (one has an email on file) | contacts to reveal (max 2 per firm) |
|---|---|---|---|---|
| adv | 2,021 | 1,257 | 1,173 | 2,108 |
| formd | 1,382 | 144 | 132 | 229 |
| qe | 791 | 790 | 670 | 980 |
| **all** | 4,194 | 2,191 | **1,975** | **3,317** |

**Contacts already named on Form D:** 7,151 related persons at 1,914 kept firms (names and roles, no emails). 539 of them
are among the contacts picked for reveal. Most of the rest are at Form D-only firms with no domain, so QuickEnrich can't
look them up.

### Per step: rows, cost, projected leads

| step | rows | cost per row | total |
|---|---|---|---|
| SEC ADV + Form D + EDGAR downloads | 4,618 PE advisers; 18,244 Form D filings; 11,915 XMLs | free | $0 |
| QuickEnrich keyword pools, domain lookups, contacts, flags | 4,205 firms; 2,023 name lookups; about 3,500 domains for contacts and flags | free (verified) | $0 |
| GetLeads job search | 3,352 postings | free (jobs fair use) | $0 |
| Website fetch and rules | 6,184 domains | free | $0 |
| **QuickEnrich reveal** (paid) | 3,317 contacts at 1,975 firms (census); 3,590 by sample projection | 1 credit per email found (assume 96% found) | 3,184 to 3,447 credits = $12.74 to $13.79 |
| **GetLeads verify** (paid) | 3,184 to 3,447 addresses | $0.0005 | $1.59 to $1.72 |
| **Total** | | | **$14.33 to $15.51** |

Projected contact-ready leads (VALID plus catch-all, flagged): **3,152 to 3,413**, of which VALID only 1,751 to 1,897.
Projected cost per contact-ready lead: **1.01 credits, $0.0045**. Assumptions until the pilot measures them: 96% of
reveals find an email, 99% of found emails are contact-ready, 55% VALID (roofing run rates).

### Projection from seeded random samples (50 per cell, whole cell when smaller)

| source | segment | pool | sample | enrichable (95% CI) | reveals per firm | proj. credits | proj. contact-ready |
|---|---|---|---|---|---|---|---|
| adv | pe_fund | 1,816 | 50 | 62% (48-74%) | 1.87 | 2,022 | 2,002 |
| adv | holdco_search | 79 | 50 | 80% (67-89%) | 1.80 | 109 | 108 |
| adv | family_office | 71 | 50 | 82% (69-90%) | 1.83 | 102 | 101 |
| adv | indie_sponsor | 55 | 50 | 94% (84-98%) | 1.87 | 93 | 92 |
| formd | pe_fund | 1,363 | 50 | 6% (2-16%) | 1.33 | 105 | 104 |
| formd | holdco_search | 10 | all | 100% | 1.80 | 17 | 17 |
| formd | family_office | 6 | all | 83% | 1.80 | 9 | 9 |
| formd | indie_sponsor | 3 | all | 33% | 2.00 | 2 | 2 |
| qe | holdco_search | 282 | 50 | 88% (76-94%) | 1.43 | 341 | 338 |
| qe | family_office | 197 | 50 | 88% (76-94%) | 1.61 | 269 | 266 |
| qe | pe_fund | 219 | 50 | 84% (72-92%) | 1.52 | 269 | 266 |
| qe | indie_sponsor | 93 | 50 | 88% (76-94%) | 1.39 | 109 | 108 |

By source: adv 64% enrichable (50-76%), 2,173 credits, 2,151 ready; formd 6% (2-16%), 106 credits, 105 ready;
qe 82% (69-90%), 881 credits, 872 ready. The free census of the same pools gives 3,317 contacts to reveal, 8% under the
sample projection (the adv pe_fund sample ran high: 2,107 projected vs 1,791 census).

### By tier (census: kept firms / enrichable firms / contacts to reveal)

| source | T1 | T2 | T3 |
|---|---|---|---|
| adv | 396 / 304 / 562 | 112 / 100 / 186 | 1,513 / 769 / 1,360 |
| formd | 1,001 / 95 / 168 | 4 / 4 / 8 | 377 / 33 / 53 |
| qe | 10 / 10 / 17 | 49 / 44 / 73 | 732 / 616 / 890 |
| **all** | 1,407 / 409 / 747 | 165 / 148 / 267 | 2,622 / 1,418 / 2,303 |

Projected contact-ready by tier (census x 0.96 x 0.99): T1 about 710, T2 about 254, T3 about 2,190.

## 6. Proposed hard cap and staged plan (Step 4, after approval only)

**Proposed hard cap: 4,000 QuickEnrich credits** (the sample projection of 3,447 plus about 15%; about $16 at list) **and
$2.00 of GetLeads verification** (4,000 addresses; the wallet holds $8.68). Smaller option: **1,300 credits** for pilot plus
T1 and T2 only (1,014 contacts to reveal).

First spend is 99 credits: under 100 and under 15% of either cap.

1. **Pilot stage 1:** 33 seeded random firms per source (99 firms, 1 reveal each, at most 99 credits), stratified by
   segment. Verify the found work emails with GetLeads (about $0.05). Free manual ICP-fit review of the 99 firms.
   **Checkpoint:** actual credits per contact-ready lead vs 1.01; continue only if within 25% (at most 1.26).
2. **Pilot stage 2:** the other 17 firms per source (51 more credits), completing at least 50 per source. Checkpoint report
   per source: find rate, personal-email rate, VALID and catch-all rates, ICP-fit rate, revised projection.
3. **Staged enrichment:** T1, then T2, then T3, up to 2 contacts per firm, under the cap. Auto-stop if running credits per
   contact-ready lead exceed 1.25 x the approved projection, or at the cap.
4. GetLeads verify every email: keep VALID; flag catch-all and ambiguous, don't drop them. Phones and personal emails are
   ignored. Output `runs-private/pe-buyers-v1/leads.csv` with the requested columns.

Pilot allocation (seeded, stratified by segment):

| source | enrichable pool | allocation of 50 |
|---|---|---|
| adv | 1,173 | pe_fund 43, holdco_search 3, family_office 2, indie_sponsor 2 |
| formd | 132 | pe_fund 44, holdco_search 4, family_office 2 |
| qe | 670 | holdco_search 17, pe_fund 14, family_office 13, indie_sponsor 6 |

Note on the rules: the first spend is capped at 100 credits, but projections must come from at least 50 firms per source
(150 reveals). Hence the two-stage pilot. The stage 1 checkpoint is on 33 firms per source; no tier spend happens until
stage 2 completes 50 per source.

## 7. What looked off

1. **ICP fit is about 50 to 70%, not 100%.** I hand-checked fresh random samples of enrichable kept firms against their
   homepages:
   - SEC-sourced pool (25 firms): 13 clear fits, 4 borderline (growth equity), 8 misses (credit or hedge managers that
     report a "private equity fund" on ADV, real estate or hotels, a fund of funds, a sponsor whose funds are now over $1B).
   - QuickEnrich pool (25 firms): 17 fits, 4 unclear, 4 misses (operating companies, one real estate firm).

   That is 1.4 to 1.8 credits (about $0.006 to $0.008) per ICP-fit contact-ready lead, not 1.01. Before this check I
   tightened the rules on credit lenders, real estate, SPV and EB-5 vehicles, and keyword-only firms. Without that, the
   QuickEnrich pool was about 1 fit in 5. The pilot's manual fit review will measure this properly.
2. **Fund size is approximate.**
   - The bulk Schedule D data ends 2024-12-31, and 626 kept advisers have no per-fund sizes, so their size is total
     private fund gross assets divided by fund count.
   - Gross asset value is not fund size (committed capital).
   - Some sponsors over $1B slip through.
3. **Staff limit.**
   - ADV staff counts exist only for registered advisers. 766 kept exempt reporting advisers have no staff check.
   - QuickEnrich's "100 - 249" band straddles 200 (49 kept firms).
4. **The Form D-only pool is mostly unreachable.**
   - 1,382 kept, but only 164 have a domain and 132 are enrichable.
   - 1,001 of them are T1 (new fund in 12 months), so T1 looks bigger than what can be enriched: 409 enrichable T1 firms
     in total.
   - Their 7,151 named people have no emails. Reaching them needs a domain from a paid source; that isn't proposed here.
5. **Signals are thin.**
   - hiring_bd covers 34 firms: GetLeads jobs matched only 6, the rest come from QuickEnrich's hiring_for flag.
   - axial: 12 (members rarely say so publicly).
   - recent_platform was about 75% right in an earlier check of 12 firms.
   - QuickEnrich's M&A press flag is undated, so it isn't used in tiers.
6. **Find and VALID rates are borrowed** from the roofing run. PE firms often use mail gateways that answer catch-all, so
   VALID-only may come in under 55%. The pilot measures it, and catch-all stays in the list, flagged.
7. **Coverage dates.** EDGAR Form D is complete through 2026-12-04 only.
8. **Unreadable sites.** 174 kept firms' sites failed to load and 223 were thin. Those SEC firms are kept on their filings
   alone.
9. **No production dedupe yet.** Per the task there were no Supabase reads. A read-only overlap check against existing
   leads would come before any import (not part of this task).
