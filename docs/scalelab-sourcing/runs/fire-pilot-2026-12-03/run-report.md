# Fire protection data pilot: run report, 2026-12-03

Vertical: US independent fire protection companies doing commercial inspection, testing and maintenance (ITM), as a
possible ScaleLab client. Draft ICP: [`../../segments/fire-protection-icp-draft.md`](../../segments/fire-protection-icp-draft.md).
Code: `docs/scalelab-sourcing/tools/fire/`.

This report holds counts and public company names only (no people, no emails). Private files (buyer records, transcripts
of reveals, crawls) are in the git-ignored `runs-private/fire-pilot-2026-12-03/`. Data came from GetLeads only (no
Apollo). Supabase was read only. Nothing was imported or queued, no campaign was created, nothing was sent, and no email
verification job was submitted.

## Headline

| | Result |
|---|---|
| Reachable pool (GetLeads, US HQ, 11-200, fire keywords) | **~2,190 unique domains** (2,453 LinkedIn pages) |
| Gate pass rate (100 random pool firms) | **42%** (42 / 100; 42 / 92 readable sites) |
| Top fail reason | **PE / platform ownership: 17%** (17 / 100). Residential-only: **0** |
| Buyer found / VALID-email buyer (passes, free counts) | **95% / 86%** (40 / 42, 36 / 42) |
| Contact-ready after reveal + QC (passes revealed) | **62%** (18 / 29) |
| GetLeads credits per contact-ready lead (reveal step) | **1.5** (27 credits / 18 leads) |
| Projected contact-ready in this pool | **~400 (range 350-490)** |
| 1,000 leads | **No-go in this pool** (see the end) |

## Spend

| Tool | Cap | Before | After | Used by this run |
|---|---|---|---|---|
| GetLeads plan credits | 60 | 2,562 | 2,484 | **48**: 21 Maps rows (cost + overlap tests) + 27 contact reveals. Balance fell 78; the other **30 credits were not spent by this run**: every GetLeads call this run made is in its transcripts, and none was paid between the 2,541 and 2,511 readings (most likely another session on the same account). Worth checking |
| GetLeads jobs budget (free, separate) | – | – | – | 3,022 posting units (discovery + job-signal check) |
| Jev (TypeSafe) | $0.10 | $0 | $0.0138 | **$0.0138** for 83 judged sites (~$0.00017 per company). The first attempt hit HTTP 402 and failed closed; the owner added credits |
| Free | – | – | – | ~1,300 GetLeads count calls, 3 pool-wide contact counts, open data, web acquisition checks |

## 1. Pool (free counts)

**GetLeads companies** (LinkedIn pages, US headquarters):

| Query | Pages |
|---|---|
| Industry "Fire Protection", any size, any HQ / US HQ | 4,279 / 672 |
| Industry "Fire Protection", 11-200, US HQ | 127 |
| Description keywords (fire protection, fire sprinkler(s), fire alarm, fire suppression, backflow), US HQ, any size | 6,213 |
| Same keywords, **11-200, US HQ (best query)** | **2,453** |
| Same keywords, 1-10 / 201+ | 3,505 / 140 |
| Keyword pool by keyword (11-200): fire protection / fire alarm(s) / suppression-extinguisher-kitchen-special hazard / sprinkler(s) / backflow | 1,503 / 736 / 578 / 308 / 149 (overlapping) |
| Keyword pool by industry (11-200): construction and specialty trades / mfg-wholesale-engineering / security / "Fire Protection" / other or blank | 933 / 420 / 93 / 48 / ~960 |

- **Best query:** description keywords + US HQ + 11-200. Adding the "Fire Protection" industry adds only 79 pages.
- **Duplicates:** 1.12 LinkedIn pages per domain, so 2,453 pages ≈ **2,190 unique domains, the reachable pool after the size filter.**
- **Google Maps (GetLeads places):** 3,778 "Fire protection service" listings (3,511 with a website); 5,628 with a website
  across five fire categories. Rows cost 1 credit each and are locations, not companies.
- **Overlap (20 random Maps rows, 20 credits):** only **3 of 16** checkable domains are in the GetLeads pool (one is a
  Pye-Barker branch). Maps is a different, mostly smaller pool (under 11 staff or not on LinkedIn), not a duplicate.

**Pool-wide buyer counts (free, whole 11-200 keyword pool):** 1,244 current owner / president / CEO contacts with a
VALID email, and 517 VP / director of sales or BD and service-sales contacts with a VALID email.

## 2. Sample and gate

**Sample (free):**
1. GetLeads job search (8 field-role queries, US, since 2026-06-01): 1,489 domains.
2. After dropping non-US, staffing, public-body and giant domains: 1,104.
3. A seeded shuffle, then a per-domain pool check: 660 checked, 106 members (16.1%).
4. Production dedupe (Supabase read only): 0 overlap.
5. The first 100 members became the sample.

**Bias:** the sample comes from firms that post jobs. They are larger and more often PE-backed than the pool average, and
they have better contact coverage (see §5).

**Gate:** code platform rules → crawl (92 readable) → Jev (identity, business type, ITM, install-only, commercial focus,
service lines, US presence, platform, recent acquisition, multi-location) → code thresholds → manual review. Manual review
can only tighten a decision: for each pass with a platform signal, a free check of acquisition news.

| Decision | Count | Detail |
|---|---|---|
| **PASS** `VERIFIED_FIRE_ITM` | **42** | |
| REJECT `PE_PLATFORM` | **17** | 9 by the code platform list (Veriguard 3, Pye-Barker, Guardian Fire Services, Summit, Pavion, Fortis, Legence); 2 by Jev (an ownership phrase on the site); **6 by manual news check** of passes or holds that Jev scored independent |
| REJECT `DESIGN_CONSULTANT` | 9 | fire engineering / code consultants |
| REJECT `NOT_FIRE` | 4 | a borough, an engineering multinational, a big tech firm, a staffing-type group |
| REJECT `MANUFACTURER_DISTRIBUTOR` | 1 | waterworks distributor |
| REJECT `OUT_OF_SIZE` | 1 | "over 300 employees" in the GetLeads record (band said 51-200) |
| REJECT `RESIDENTIAL_ONLY` / `INSTALL_ONLY` | **0 / 0** | none in a job-posting sample |
| HOLD `UNVERIFIED` | 23 | 8 unreadable sites; 5 ITM not shown; 4 fire not core (security integrator / MEP); 3 identity conflict; 2 US presence not shown; 1 commercial focus unclear |
| HOLD `POSSIBLE_PLATFORM` | 3 | an unlisted parent phrase ("a division of ___", "A ___ Fire Protection Company"), or Jev platform p=0.63 |

**PE / platform:** at least **17%** of the sample. **Jev missed 6 of them:** each runs its own brand site with no
ownership wording. The news check caught them:

| Firm | Owner found in news |
|---|---|
| Century Fire Protection | FirstService |
| Summit Fire Protection | the Summit Companies brand (BlackRock LTPC) |
| Commercial Fire Protection | National Fire & Safety / Highview Capital |
| National Fire & Safety | Highview Capital |
| Total Fire Protection | MRE Capital growth investment, Feb 2026 |
| Cornet | "A Century Fire Protection Company" |

**Recent acquisitions (last 12 months, flagged):**
- Victory Fire Protection joined TFP (Sept 2026).
- TFP took growth capital (Feb 2026).
- Two passes are **acquirers**, not targets: Sting Alarm (bought AZ Alarm) and Ryan Fireprotection (a "newly acquired"
  location). No PE owner was found for either, so they stay PASS with a flag.

**Residential:** 0 rejects, and no firm scored residential-led. The job-posting source favours commercial service firms.
A Maps-sourced sample would likely show more residential shops.

### 10 example passes

| Company | One-line reason |
|---|---|
| Fire Fighter Sales & Service Co. (PA) | Pittsburgh commercial/industrial alarm, extinguisher and kitchen-system ITM; independent |
| Veterans Fire Protection (VA) | sprinkler, alarm, extinguisher and backflow inspections for commercial clients |
| Olympic West Fire Protection (AZ) | sprinkler install plus service, annual inspection and backflow testing |
| Judd Fire Protection (MD) | designs, installs, services and inspects fire sprinkler systems in the Mid-Atlantic |
| Sprinklermatic (FL) | Florida sprinkler contractor with inspection and backflow service, five offices |
| Fire Engineering Company (UT) | sprinkler, suppression and detection, design through inspection |
| Gene Ptacek & Son Fire Equipment (OH) | family-owned since 1975; extinguisher, alarm, sprinkler and kitchen ITM |
| Bayside Fire (MD) | full-service fire protection contractor (MD, VA, DE, DC) with ITM |
| Desert Fire Co. (AZ) | sprinkler, alarm, extinguisher and kitchen-system service |
| Midwest Alarm Services (IA) | commercial fire alarm ITM (a NOTIFIER distributor); fire is a primary line |

### 10 example fails

| Company | One-line reason |
|---|---|
| Phoenix Fire Protection | REJECT PE: Pye-Barker brand (named on the site) |
| Guardian Fire Protection Services | REJECT PE: "a Veriguard company" |
| Century Fire Protection | REJECT PE: owned by FirstService since 2016; active acquirer |
| Summit Fire Protection | REJECT PE: Summit Companies brand (BlackRock LTPC majority) |
| Commercial Fire Protection | REJECT PE: acquired by National Fire & Safety (Highview Capital) 2022 |
| Victory Fire Protection | REJECT PE + recent: "Now part of the TFP family" (Sept 2026) |
| Total Fire Protection (TFP) | REJECT PE + recent: roll-up with family-office growth capital (Feb 2026), 9 locations |
| Jensen Hughes | REJECT design / engineering consultant |
| Core & Main | REJECT distributor (waterworks / fire supply) |
| Patriot Fire Protection (WA) | REJECT size: "four locations and over 300 employees" |

## 3. Buyers and emails

**Free counts on the 42 passes** (current role; title groups as in `fire_pick.py`; GM / branch manager only at
single-location firms):

| | Passes (42) |
|---|---|
| Owner / president / CEO profile | 32 (76%) |
| Any eligible buyer profile | **40 (95%)** |
| Owner / president / CEO with a VALID email | 23 (55%) |
| **Any eligible buyer with a VALID email** | **36 (86%)** |

**Reveals** (paid: `search_contacts`, VALID only, limit 1, buyer tier chosen from the free counts; 30 calls):
- 29 passes, plus 1 firm rejected afterwards for size.
- 27 records returned, 27 credits. 3 searches returned no row (0 credits) even though the counts were above 0.

| Outcome (29 pass firms) | Count |
|---|---|
| **Contact-ready: eligible title, GetLeads VALID, email on the company domain** | **18 (62%)** |
| of which owner / president / CEO | 13 |
| of which VP sales / director BD / CRO | 3 |
| of which service manager | 2 |
| HOLD: email domain differs from the company domain | 4 (one record belonged to a different, 1-10 person alarm company) |
| HOLD: branch manager (implies more than one location) | 1 |
| Not eligible: a sales rep, an estimator or a consultant (not manager-level) | 3 |
| No record returned | 3 |

- **Credits per contact-ready lead:** 27 / 18 = **1.5**. Strict reading (no plain "service manager"): 27 / 16 = 1.7.
- **`to_verify.csv`:** 0 addresses. Only VALID was requested, so nothing is VERIFY_PENDING.
- **QC limits:** MX could not be checked (`dig` is not installed). VALID status and the domain match were enforced.

## 4. Fulfilment check (free/public data only)

Full write-ups:
- `runs-private/fire-pilot-2026-12-03/fulfilment/permits_co_ownership.md`
- `runs-private/fire-pilot-2026-12-03/fulfilment/jobs_signals.md`

**Last 90 days = 2026-09-04 to 2026-12-03.**

| Signal | Dallas | Columbus | Phoenix |
|---|---|---|---|
| **(a) New commercial permits** | **Usable.** [Socrata `e7gq-4sah`](https://www.dallasopendata.com/resource/e7gq-4sah.json), daily; 141 "Commercial New Construction" in 90 days (~38 multifamily). Address, contractor, value, sq ft; no owner | **Usable.** [ArcGIS Building_Permits](https://services1.arcgis.com/9yy6msODkIBzkUXU/arcgis/rest/services/Building_Permits/FeatureServer/0), nightly; 29 commercial new + 57 multifamily new | **Partial.** [ShapePHXPermitsPoints_DL](https://mapportal.phoenix.gov/pds/rest/services/ShapePHX/ShapePHXPermitsPoints_DL/MapServer/0), weekly; 11 commercial/industrial new + 7 multifamily. Undercounts after the 2026-04-27 system move |
| **(a) Certificate of occupancy** | **Partial.** Open CO set stale (2022); [monthly Excel on dallascityhall.com](https://dallascityhall.com/departments/sustainabledevelopment/Pages/25-26-reports.aspx), ~2 months behind | **Partial.** No CO data; "final inspection approved" proxy (18 in 90 days) | **Not usable.** No open CO data |
| **(a) Fire sub-permits (a fire contractor is already on the job)** | Not usable (not published) | **Usable.** 143 fire alarm + 141 suppression permits | **Usable.** 636 commercial fire permits |
| **(b) GetLeads job postings for facility openings** | **Not usable / partial everywhere.** ~4-9% of inspected postings were real new-site signals: Dallas 0, Columbus 1, Phoenix 3 of 47. Building address rarely given | same | same |
| **(c) Ownership change** | **Partial / unverified.** [Dallas CAD bulk files](https://www.dallascad.org/DataProducts.aspx); no sale prices in Texas | **Usable.** [Franklin County Auditor](https://apps.franklincountyauditor.com/Outside_User_Files/2026/) sales file: 300 commercial/industrial sales | **Usable.** [Maricopa open data](https://data-maricopa.opendata.arcgis.com/datasets/f3484c72a938497286adc4e5de7e9963) sales affidavits: 91 commercial/industrial deeds |
| **(c) Property-manager change** | Not usable (no free source) | Not usable | Not usable |

**Copy angle:**
- "New buildings near you" is supported in Dallas and Columbus.
- "No inspection vendor yet" is **not** supported: published fire sub-permits show an installer who often keeps the ITM
  contract.
- Safer angles:
  - "N new commercial buildings permitted in your area in the last 90 days".
  - "Buildings that changed owner this quarter" (Columbus, Phoenix).

## 5. Projection

**Formula:** contact-ready = pool × pass × VALID buyer × reveal QC.

| Method | Calculation | Contact-ready |
|---|---|---|
| Free counts only (no reveal QC) | 2,190 × 0.42 × 0.86 | ~790 (upper bound; counts are not checked titles) |
| **Sample rates with reveal QC** | 2,190 × 0.42 × 0.86 × 0.62 | **~490** |
| Pool-wide cross-check | see below | **~330-400** |

The pool-wide cross-check:
- The whole pool has only 1,244 owner/CEO contacts with VALID emails.
- At ~1.6 per firm (the measured rate at passes), that is at most ~780 firms (≈36% of the pool), against 55% in the
  sample. The job-posting sample overstates coverage.
- Then 780 × 42% × ~90% QC ≈ 300, plus ~50-100 firms reached only through a sales or service buyer.

**Planning number: ~400 contact-ready leads in this pool (range 350-490).**

**Credits:**

| Route | GetLeads credits | Leads | Per lead |
|---|---|---|---|
| A. Export all 1,244 owner/CEO VALID contacts from the pool filters, gate their companies, then a targeted second-tier reveal for passes | ~1,250 + ~100 | ~400 | **~3.4** (≈2.2 if `export_contacts` can cap one contact per company; not tested) |
| B. Export the 2,453 company pages, gate, reveal 1 buyer per pass | ~2,450 + ~700 | ~490 | ~6.3 |
| Jev for a full-pool gate | ~$0.40 | | |

**Is 1,000 realistic? No, not in this pool.**
- Doubling the pool would need Google Maps: 3,511 listings with websites, ~80% new domains, but 1 credit per row. Most
  are small or not on LinkedIn, so buyer and email coverage is far lower.
- The other route is the 1-10 band (3,505 pages), which is outside the agreed 10-200 ICP.
- Rough cost for 1,000 that way: **7,000-9,000 credits**, against a balance of 2,484.

## 6. Recommended ICP changes

1. **Make the news check part of the gate.** Jev scored 6 of the 17 platform brands as independent. For any pass with Jev
   platform p ≥ 0.25, an acquisitions page, or a multi-state footprint, run a free web check ("<name> acquired / private
   equity") before buyer spend. Add to the seed list:
   - FirstService / Century Fire Protection;
   - Summit Fire Protection (= Summit Companies);
   - National Fire & Safety / Highview Capital, and its brand Commercial Fire Protection (CFP);
   - Total Fire Protection (TFP);
   - RapidFire Safety & Security (Concentric Equity).
2. **Acquirers:** a firm with a "Partnering & Acquisitions" page is often a funded platform. HOLD it until ownership is
   checked.
3. **Size:** besides the LinkedIn band, reject on "over 200/300 employees" in the description, or flag revenue $100M+.
4. **Exclude non-contractors at query time.** Design consultants were 9% of the sample. Test `exclude_industries` (Engineering
   Services, Civil Engineering, Architecture & Planning, Wholesale) and measure how many real contractors are lost.
5. **Security integrators with a fire line:** 11 of 42 passes. The owner should decide whether they belong (they pass
   today when fire ITM is a primary line).
6. **Buyer list:** decide on inspection-sales reps, estimators and consultants (3 records). They sell ITM but are not
   managers. Keep plain "service manager" as the lowest buyer, or drop it (2 of 18).
7. **Residential:** keep the rule. It never triggered in this sample, so no change is needed for LinkedIn-sourced firms.

## Go / no-go

- **No-go for 1,000 contact-ready leads** in the 10-200 GetLeads pool. The measured ceiling is about 400.
- **Go for one ~400-lead wave** after ICP changes 1-4, if the owner wants it, with a budget of **1,500 GetLeads credits** (route A) plus
  **$0.50 Jev**. Stop rule: halt if contact-ready per pass falls below 50% after the first 100 passes.
- **To push past ~400**, run a paid Maps pilot first: 100 rows, 100 credits. Then measure pass rate and buyer coverage
  for Maps-only firms before committing 3,500+ credits.
- **Not done in this pilot** (needs the owner's authorization): any import, queueing, campaign, send, email verification
  job, or further reveals.
