# Fire protection data pilot: run report, 2026-12-03 (PARTIAL: Jev blocked)

Vertical: US independent fire protection companies doing commercial inspection, testing and maintenance (ITM), as a
possible ScaleLab client. Draft ICP: [`../../segments/fire-protection-icp-draft.md`](../../segments/fire-protection-icp-draft.md).
Code: `docs/scalelab-sourcing/tools/fire/`.

This report holds counts only (no names or emails). Private files are in the git-ignored
`runs-private/fire-pilot-2026-12-03/`. Data came from GetLeads only (no Apollo). Supabase was read only. Nothing was
imported or queued, no campaign was created and nothing was sent.

**Blocker:** the ICP gate needs Jev (TypeSafe). Every Jev request returned **HTTP 402: "Your organization has no available
TypeSafe API credits"**. Following the fail-closed rule, the gate stopped and no other model or manual judgement replaced
it. As a result these are **not measured**: the pass rate, the PASS/fail examples beyond the code rules, buyers for passes
and the reveals. All free inputs for those steps are ready. About **$0.02** of Jev credit (100 sites × ~4k tokens) finishes the gate.

## Spend (measured from balances)

| Tool | Cap | Before | After | Used |
|---|---|---|---|---|
| GetLeads plan credits | 60 | 2,562 | 2,541 | **21**: 1 Maps row (cost test) + 20 Maps rows (overlap test). **0 reveals** (held until the gate runs) |
| GetLeads jobs budget (free, separate from credits) | – | 1,468 used today | 4,490 used today | **3,022 posting units** (discovery + job-signal check) |
| Jev | $0.10 | $0 | $0 | **$0**: 402 billing error, fail closed |
| Free | – | – | – | about 1,300 GetLeads `count_companies` / `count_contacts` calls; Dallas, Columbus and Phoenix open data; county files |

## 1. Pool (free counts)

**GetLeads companies** (LinkedIn pages, US headquarters):

| Query | Pages |
|---|---|
| Industry "Fire Protection", any size, any HQ / US HQ | 4,279 / 672 |
| Industry "Fire Protection", 11-200, US HQ | 127 |
| Description keywords (fire protection, fire sprinkler(s), fire alarm, fire suppression, backflow), US HQ, any size | 6,213 |
| Same keywords, **11-200, US HQ (best query)** | **2,453** |
| Same keywords, 1-10 / 201+ | 3,505 / 140 |
| Keyword pool split by keyword (11-200): fire protection / fire alarm(s) / suppression-extinguisher-kitchen-special hazard / sprinkler(s) / backflow | 1,503 / 736 / 578 / 308 / 149 (overlapping) |
| Keyword pool by industry (11-200): construction and specialty trades / mfg-wholesale-engineering / security / "Fire Protection" / other or blank | 933 / 420 / 93 / 48 / ~960 |

- Best query: description keywords + US HQ + 11-200. Adding the "Fire Protection" industry adds only 79 pages not hit
  by the keywords.
- Headquarters country is often blank: 548 "Fire Protection" pages at 11-200 worldwide, but only 127 with a US HQ.
- **Duplicate pages:** 13 of 106 sampled member domains have 2+ LinkedIn pages (1.12 pages per domain). So 2,453 pages ≈
  **2,190 unique domains, the reachable pool after the size filter.**

**Google Maps (GetLeads places):**
- 3,778 "Fire protection service" listings, 3,511 with a website.
- 5,628 with a website across the five fire service/supplier categories.
- 7,559 for any category containing "fire" (excluding stations, academies and restoration).
- A Maps row costs 1 plan credit, so Maps is a paid source here. Rows are locations, not companies, so branches repeat.

**Overlap (20 random Maps "Fire protection service" rows, 20 credits):**
- Only **3 of 16** checkable domains are in the GetLeads 11-200 US pool, and one of those is a Pye-Barker branch.
- The other 4 rows are not businesses we would check (a firefighters' union, goat grazing, lightning rods, a residential gel product).
- Most Maps fire firms are under 11 staff or not on LinkedIn. Maps is a **different, mostly smaller** pool, not a duplicate.

## 2. Sample (free) and code checks

GetLeads company search and Maps cost 1 credit per row, so a 100-firm random pull would have cost 100 credits against a
60 cap. The sample was built free instead:

1. **Discovery:** GetLeads job search, `group_by` company, US, posted since 2026-06-01. Eight field-role queries:
   sprinkler; fire+alarm; fire+inspector; fire+technician; fire+extinguisher; backflow; fire+protection; suppression.
   They returned 2,960 company rows and 1,489 unique domains.
2. **Name and domain drops:** 221 non-US domains, 68 staffing or recruiting firms, 86 public bodies and schools, 10 giants.
   That left **1,104 domains**.
3. **Seeded shuffle and free pool check:** each domain got its own count against the best query. 660 were checked and
   **106 were members (16.1%)**.
4. **Production dedupe:** Supabase read only. 0 overlap (production has 2 fire-named domains, in another client's data;
   both excluded).
5. **Sample:** the first 100 members.

**Bias:** the sample is drawn from **firms that post jobs**. It over-represents larger and PE-backed firms that hire
continuously, so its platform share is likely higher than in the pool as a whole.

**Crawl:** 92 of 100 readable (plain HTTP, then headless retry on 13 thin sites); 8 unreadable.

**Gate, code rules only (Jev blocked):**

| Result | Count | Detail |
|---|---|---|
| REJECT `PE_PLATFORM` (code: known platform in name, redirect or ownership phrase) | **9** | Veriguard 3, Pye-Barker 1, Guardian Fire Services 1, Summit 1, Pavion 1, Fortis 1, Legence 1 |
| HOLD `POSSIBLE_PLATFORM` (parent phrase, unlisted parent) | 5 | "A ___ Fire Protection Company" 2, "Now part of the ___ family" 1, "part of the ___ family" 1 (a distributor), "a division of ___" 1 |
| HOLD unreadable site | 8 | |
| Awaiting Jev | 78 | residential, install-only, consultant, distributor and ITM checks need the gate |

So at least **9% are platform brands by code**, plus 5% with a parent to check. Most PE brands present themselves on job
boards as "X, a Veriguard company" or "Pye-Barker, formerly X", which the code rule catches before any Jev spend.

## 3. Buyers and emails (free counts; reveals held)

Per-domain GetLeads `count_contacts` (current role) for the fire buyer groups:
- T1 = owner / president / CEO / founder;
- T2 = VP or director of sales or BD, CRO, service sales / service manager;
- T3 = GM / branch manager.

Each group was counted with and without VALID email.

| | All 100 | 91 not rejected as platforms |
|---|---|---|
| Owner / president / CEO profile present | 78 | 73 (80%) |
| Buyer present, T1 or T2 | 90 | 84 (92%) |
| Buyer present, including GM / branch | 93 | 86 (95%) |
| **VALID-email buyer, T1** | 63 | 60 (66%) |
| **VALID-email buyer, T1 or T2** | 82 | **78 (86%)** |

These are **profile counts, not checked titles**. The reveal step (`search_contacts`, VALID only, limit 1 per tier, at most
30 credits) checks each title against the buyer rule. It was held because it must run on PASS companies only.

**Expected credits per contact-ready lead:** about 1.0-1.2. A tiered search that returns nothing costs 0, so credits are
spent only on found contacts. The extra 0-0.2 covers revealed titles that fail the rule or a QC domain mismatch.
Not yet measured.

## 4. Fulfilment check (free/public data only)

Full write-ups:
- `runs-private/fire-pilot-2026-12-03/fulfilment/permits_co_ownership.md`
- `runs-private/fire-pilot-2026-12-03/fulfilment/jobs_signals.md`

**Last 90 days = 2026-09-04 to 2026-12-03.**

| Signal | Dallas | Columbus | Phoenix |
|---|---|---|---|
| **New commercial permits** | **Usable.** Socrata `e7gq-4sah`, daily (latest 12/01/26). Has address, contractor, value and square feet; no owner. 141 "Commercial New Construction" in 90 days (~38 multifamily). The open data doesn't match the city's own monthly report | **Usable.** ArcGIS Building_Permits, nightly (latest 11/30). Has type, use, square feet, value and applicant. 29 commercial new + 57 multifamily new | **Partial.** ArcGIS ShapePHXPermitsPoints_DL, weekly, rolling 2 years. Has owner and address; no value or square feet. 11 commercial/industrial new + 7 multifamily. Undercounts: projects in the old system moved to a new one on 2026-04-27 |
| **Certificate of occupancy / completion** | **Partial.** The open CO set is stale (last 2022). Monthly Excel on dallascityhall.com is ~2 months behind with date-quality issues | **Partial.** No CO data; "final inspection approved" as a proxy (18 commercial new in 90 days) | **Not usable.** No open CO data found |
| **Fire sub-permits (shows a fire contractor already on the job)** | Not usable (none in the data) | **Usable.** 143 fire alarm + 141 suppression commercial permits in 90 days | **Usable.** 636 commercial fire permits in 90 days |
| **Job postings: new or expanding sites** | **Not usable / partial everywhere.** ~4-9% of inspected postings were real new-site signals: Dallas 0, Columbus 1, Phoenix 3 of 47 inspected. Building address rarely given | same | same |
| **Ownership change** | **Partial / unverified.** Dallas CAD bulk downloads; site down on the day; no sale prices in Texas | **Usable.** Franklin County Auditor free sales file: 300 commercial/industrial sales, 2026-09-04 to 11-20 | **Usable.** Maricopa Assessor sales affidavits, monthly: 91 Phoenix commercial/industrial deeds to 10-21 |
| **Property-manager change** | Not usable (no free source) | Not usable | Not usable |

**Copy angle:** "New buildings in your area that don't have an inspection vendor yet" is **only half supported**.
- Permits show **new buildings** well in Dallas and Columbus.
- But where fire sub-permits are published (Columbus, Phoenix), they show a fire contractor already installed the
  system. That contractor often keeps the ITM contract, so "no inspection vendor yet" cannot be claimed per building.
- Safer angles:
  - "Here are the N new commercial buildings permitted in your area in the last 90 days" (a lead list the client can work).
  - "Buildings that changed owner this quarter": a new owner often re-bids vendors. Usable in Columbus and Phoenix.

## 5. Projection (pass rate NOT measured)

Formula: contact-ready = reachable pool × pass rate × buyer rate × VALID-email rate.

Inputs used:
- reachable pool: 2,190;
- buyer rate: 92% (T1/T2, counts);
- VALID-email buyer rate: 86% of non-platform firms. Of firms with a buyer, VALID is 78 / 84 = 93%.

| Pass rate (scenario) | Passes | Contact-ready (×0.86) | GetLeads credits for those leads (~1.1 per lead) |
|---|---|---|---|
| 35% | 767 | ~660 | ~730 |
| 50% | 1,095 | ~940 | ~1,040 |
| 65% | 1,424 | ~1,225 | ~1,350 |

**Hidden discovery cost:** the pool's domains are only free for companies that post jobs. The jobs route reaches about
180 pool members. Getting all ~2,190 needs `export_companies` at 1 credit each, about **2,200 credits**. The total for
1,000 leads is therefore about **3,300-3,600 GetLeads credits** at a 50%+ pass rate.

**Is 1,000 realistic?** Only if the measured pass rate is about 55% or more. Otherwise the 11-200 pool must widen. The
1-10 band adds 3,505 pages, and Maps listings outside LinkedIn (~3,500 with websites) add more, but Maps costs 1 credit
per row and has no person data.

## 6. ICP changes to consider (from the code checks)

1. **Add to the platform list:** Veriguard (3 of 9 platform hits), Legence. Treat any "a ___ company" / "part of the ___
   family" / "a division of ___" phrase as a HOLD.
2. **Exclude non-contractor industries at query time** (test first): MEP / engineering consultants, associations and
   distributors match the keywords. The sample included an engineering multinational, an engineering consultancy, a trade
   association and a waterworks distributor. Try `exclude_industries` = Engineering Services, Civil Engineering,
   Architecture and Planning, Wholesale, Industry Associations, and measure the loss of real contractors.
3. **Decide on security integrators with a fire-alarm line:** the "fire alarm" keyword alone brings 736 pages. The draft
   passes them only when fire is a primary line.
4. **Size band:** many owner-run extinguisher and inspection shops sit in the 1-10 band (3,505 pages). Consider 5-200 by
   LinkedIn profile count if the pass rate is low.
5. **Buyer:** keep "service manager" below "service sales manager". Never "customer service manager" (already in the rule).

## Go / no-go

**No decision yet:** the pass rate is the one missing number, and it decides whether 1,000 fits in this pool.
- **Recommendation:** add Jev credit (~$1 covers this and the next wave), finish the gate on the 100 (~$0.02), and reveal
  at most 30 buyers (≤30 GetLeads credits, 39 of the 60-credit cap remain).
- **Then go** if the pass rate is ≥ 50% and reveals confirm ≥ 80% eligible VALID buyers.
- **Budget:** about **3,500 GetLeads credits** for 1,000 contact-ready leads (2,200 company export + ~1,100 reveals +
  slack), plus about $0.25 of Jev.

## Waiting on the owner

- **Jev credits** at console.typesafe.ai (billing). Then rerun:
  1. `V4_JEV_BUDGET_USD=0.10 python3 -I docs/scalelab-sourcing/tools/fire/fire_gate.py runs-private/fire-pilot-2026-12-03`
  2. `fire_buyer_counts.py`
  3. the tiered reveal (≤30)
  4. `fire_pick.py`
- **`to_verify.csv`:** 0 addresses (no reveals yet).
