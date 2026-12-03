# Contract security data pilot: run report, 2026-12-03

Vertical: US independent contract security companies (guard and/or mobile patrol for commercial clients, 10-1,000
staff), as a possible ScaleLab client. Draft ICP: [`../../segments/security-guard-icp-draft.md`](../../segments/security-guard-icp-draft.md).
Code: `docs/scalelab-sourcing/tools/security/` (adapted from the fire pilot, which reuses fetch_sites / pw_fetch,
the qualify + icp_decide gate pattern, buyer_pick and contact QC).

This report holds counts and public company names only (no people, no emails). Private files (buyer records,
transcripts of reveals, crawls, job-posting lists) are in the git-ignored `runs-private/security-pilot-2026-12-03/`
(and `-control/`). Data came from GetLeads only (no Apollo). Supabase was read only. Nothing was imported or queued,
no campaign was created, nothing was sent, and no email verification job was submitted.

## Headline

| | Result |
|---|---|
| Reachable pool (GetLeads, US HQ, 11-1,000) | **~2,370 domains**: 2,080 "Security and Investigations" pages + 573 guard-keyword pages in other industries (2,653 pages; fire's 1.12 pages per domain assumed). Production overlap ~0 |
| Gate pass rate, pilot sample (100 pool firms found via guard job postings) | **65%** (65 / 100) |
| Gate pass rate, control (12 random pool firms) | **33%** (4 / 12; range roughly 15-60% at this size) |
| Blended pass rate for the whole pool | **~36%** (range 24-51%) |
| Top fail reason | **PE / platform / acquirer: 13%** (3 confirmed REJECT + 9 possible-platform HOLD + 1 acquirer HOLD). Unreadable site: 10%. Alarm-only, PI-only, event-only, residential-only, too big: **0** in the sample (the control shows alarm, PI and public bodies sit in the wider pool) |
| Buyer found / VALID-email buyer (passes, free counts) | **74% / 54%** (48 / 65, 35 / 65); owner with VALID email 37% (24 / 65) |
| Contact-ready after reveal + QC | **27 / 30 revealed (90%)**; 28 with one alias domain proven on the firm's site |
| GetLeads credits per contact-ready lead (reveal step) | **1.1** (30 credits / 27 leads) |
| Projected contact-ready in this pool | **~350 (range 250-500)** |
| 1,000 leads | **No-go from this pool** (see the end). Go for a ~350-lead sweep at ~750 credits |

## Spend

| Tool | Cap | Before | After | Used by this run |
|---|---|---|---|---|
| GetLeads plan credits | 60 | 2,484 | 2,427 | **57**: 15 Maps rows (pool and overlap test) + 12 random pool companies (control sample) + 30 contact reveals. Every paid call is in the transcripts; the balance matches |
| GetLeads jobs budget (free, separate) | – | – | – | ~10,700 posting units (discovery, demand check, metro and national signals; daily total 13,710 less the fire pilot's 3,022) |
| Jev (TypeSafe) | $0.10 | $0 | $0.0168 | **$0.0168** for 100 + 10 judged sites (~$0.00015 per company) |
| Free | – | – | – | ~2,100 GetLeads company counts, ~550 contact counts, 4 pool-wide contact counts, open permit data, web acquisition checks |

## 1. Pool (free counts)

**GetLeads companies** (LinkedIn pages, US headquarters):

| Query | Pages |
|---|---|
| Industry "Security and Investigations", any size, US HQ | 9,790 |
| Same, **11-1,000 (best query)** | **2,080** (11-50: 1,735; 51-200: 265; 201-500: 57; 501-1,000: 23) |
| Same, 1-10 / 1,001+ | 7,250 / 19 |
| Same, 11-1,000, no HQ filter | 10,350 (8,270 foreign or blank HQ, excluded) |
| Guard phrases (security guard(s), security officer(s), guard services, security patrol, mobile patrol) **outside** the industry, 11-1,000, US HQ | **573** (the extension) |
| Brief keywords (incl. armed, patrol), any industry, 11-1,000, US HQ | 1,506 |
| Industry ∩ brief keywords / industry ∩ guard words / industry ∩ alarm-monitoring-cyber-investigation words | 242 / 300 / 396 |
| Guard words (looser) outside the industry | 1,880 (noisy, not used) |

- **Best query:** the industry (2,080) plus the 573 phrase-keyword pages outside it. The extension matters: **74 of
  the 124 pool members found in the sample came from it**, and 43 of the 65 passes.
- **Reachable pool:** ~2,653 pages ≈ **~2,370 domains**. The pool contains many non-targets, as the control sample
  shows: alarm installers, investigators, regulators, and mislabelled firms such as a high school or a marine dealer.
- **Google Maps (GetLeads places):** "Security guard service" 4,492 listings (3,868 with a website); "Security
  service" 3,411 with a website. Rows cost 1 credit and are locations.
- **Maps overlap (15 rows, 15 credits):** 13 checkable domains, **4 in the GetLeads pool**. Two others were the
  platforms Securitas and Allied Universal. Maps is mostly a different, smaller-firm pool, not a duplicate.
- **Pool-wide buyers (free):** **367** current owner / president / CEO contacts with a VALID email in the industry
  pool and **243** in the extension; **49** VP / director of sales or BD with a VALID email in the industry pool.
  Fire had 1,244 VALID owners. This is the binding constraint on yield.

## 2. Demand check (free)

- **Firms hiring sales / BD / AE / setter roles that mention guard work** (GetLeads jobs, open, since 2026-09-01):
  **305 companies**.
  - Only **7 of 285 checked (2.5%)** are in the pool; most are platforms, facility-services groups or large firms.
  - 3 are already in `outreach_leads`.
- **Passes hiring their own sales / BD people since 2026-06-01:** **6 of 65 (9%)** with clear sales roles, all
  small firms:
  - **Allegiance Industries:** three "Business Development Rep (outbound, cold calling)" postings, which is exactly
    the job ScaleLab does.
  - **Extrity Services:** three SDR postings.
  - **GSSC:** a sales account executive.
  - **Titan Protection and Consulting:** channel partner managers.
  - **American Guard Services:** a BD associate.
  - **Zona Facta:** a client sales executive.

  A seventh firm posted a sales-support admin role (not counted).
- **Lead-gen agencies / appointment setters:** one appointment-setter posting mentioning security (SalesRoads, itself
  a lead-gen agency). That suggests agencies already sell into this space. Agency use by the passes themselves can't
  be seen with free data.
- **Read:** demand is visible but thin: about 1 in 10 passes is visibly trying to add outbound capacity.

## 3. Sample and gate

**Sample (free).** The GetLeads jobs data has no company industry or size filter, so the sample was built from job
postings.
- 3,477 security-hiring company rows (officer / guard / patrol / supervisor titles, since 2026-09-01) gave
  **1,479 domains** after dropping non-US, public bodies, staffing firms and giants.
- They were shuffled with seed 20261203. Pool membership was checked per domain (free count, industry then
  extension), in order, until 100 members were found.
- Result: **911 checked, 124 members (13.6%)**. 0 members were in production (12 discovery domains already in
  `outreach_leads` were dropped before sampling).
- The sample is the first 100 members. 37 are in the 11-50 band and 4 are in the 501-1,000 band (flagged).

**Bias and the control.** A pool firm that posts guard jobs is a guard company almost by definition. So the sample
overstates the pass rate for the whole pool, where alarm, PI and junk records also sit. To measure this, **12 random
pool firms** were bought at seeded random offsets (10 from the industry pool, 2 from the extension; 12 credits) and run
through the same crawl and gate. **4 passed (33%).** The 8 failures:
- 1 alarm-only;
- 1 residential alarm firm with only a Facebook page;
- 1 investigations firm;
- 1 state regulator;
- 4 junk or dead records (a high school, a marine dealer, two dead domains).

**Gate:** crawl (fetch_sites + Playwright retry for thin sites), then one Jev request per readable site. The Jev
questions are in the ICP draft. Thresholds are applied in code. Code-list platform and franchise hits are rejected
without Jev. Then a manual acquisition-news check (tighten only) ran on 31 passes with platform p ≥ 0.25,
acquisition wording, multi-location sites or the 501-1,000 band.

| Result (pilot sample, 100) | Count |
|---|---|
| **PASS** (independent US contract guard / patrol, commercial clients) | **65** |
| REJECT `PE_PLATFORM` | 3: Walden Security (code list), Elite Investigations (news check: Regiment Security Partners, PE-backed), Hudson Services (news check: bought by Marsden in 2022) |
| HOLD `POSSIBLE_PLATFORM` (parent phrase, PE p 0.5-0.8, acquires others, possible franchise) | 9 |
| HOLD `ACQUIRER` (news check) | 1: Per Mar Security Services |
| HOLD `UNVERIFIED` | 22: unreadable / dead site 10, commercial not shown or residential-led 5, US presence not shown 4, identity conflict 3 |

**Fail reasons in the brief's categories** (non-pass = 35):

| Reason | Count |
|---|---|
| PE / platform / acquirer (confirmed + possible) | 13 (3 confirmed) |
| Franchise | 1 possible (franchise wording on the site) |
| Residential | 1 residential-led; 4 more where commercial clients were not shown |
| Alarm-only / PI-only / event-only / exec-protection-only | 0 |
| Too big (over 1,000) | 0. Pool is capped at 1,000; 1 pass is in the 501-1,000 band (flagged) |
| Site unreadable or dead | 10 |
| US presence not shown (Jev miss: these are US firms) | 4 |
| Identity conflict (bad job-board name) | 3 |

**Pass profile (65):**
- Services: unarmed 60, armed 45, mobile patrol 40. 30 also do alarm monitoring.
- Verticals: retail / healthcare / office 39, industrial / logistics 34, property / HOA 29, construction 22.
- 27 are multi-location. 43 came from the keyword extension.

### 10 example passes

| Company | Why it passed |
|---|---|
| Ameritex Guard Services | Texas guard firm: armed, unarmed, mobile patrol; industrial and HOA clients |
| Allegiance Industries, Inc. | South Carolina guard and facility services; hiring outbound cold-calling BD reps |
| Axis Protection, LLC | Armed and unarmed officers for industrial, construction and office sites |
| Guardian Security Services, Inc. | Armed, unarmed and patrol for industrial and property clients |
| Securitech Security Services Inc | Unarmed officers and mobile patrol; industrial, HOA and retail clients |
| Code 4 Private Security Inc | Veteran-owned CA / NV guard firm, multi-location |
| Titan Protection and Consulting, Inc. | Kansas City guard firm; news check found no parent (a similarly named PE-owned Titan is a different company) |
| Top Guard Inc. | Norfolk, VA guard firm, founded 1996, owner-run, multi-office |
| American Guard Services, Inc. | Large independent California guard firm. **Flag: GetLeads band 501-1,000** |
| Zona Facta | Armed and unarmed officers for commercial clients; hiring a client sales executive |

### 10 example fails

| Company | Reason |
|---|---|
| Walden Security | REJECT: known platform (Metropolitan Security Services / Walden) |
| Elite Investigations | REJECT: part of Regiment Security Partners (PE-backed); site does not say so (news check) |
| Hudson Services Inc | REJECT: listed in Marsden's 2022 acquisitions; site mentions Marsden's American Security & Investigations |
| Per Mar Security Services | HOLD: buys other guard firms (Neighborhood Patrol 2016, Norred guard operations) |
| PalAmerican Security | HOLD: possible PE ownership (p 0.63) and acquires other firms (p 0.94) |
| Terminal Security Solutions, Inc. | HOLD: "a subsidiary of Worldwide Sourcing Group" |
| Southern Protection Agency | HOLD: "a division of Brown Security & LEO Management" |
| SK Security | HOLD: franchise wording on the site |
| Cambridge Security Services Corp | HOLD: residential-led |
| Coastal Burglar Alarm (control sample) | REJECT: alarm-only, no guard or patrol |

## 4. Buyers and emails

Buyer order per the brief: owner / founder / president / CEO, then VP or director of sales / BD, then regional / branch
manager (multi-location firms only, flagged), then operations manager (11-50 band only, flagged). Free counts per
pass for all four tiers, with and without `email_status = VALID`, current role only.

| | Passes (65) |
|---|---|
| Any buyer, tiers 1-2 | 40 (62%) |
| Any buyer incl. tiers 3-4 | **48 (74%)** |
| VALID-email buyer, tier 1 | 24 (37%) |
| VALID-email buyer, tiers 1-2 | 29 (45%) |
| VALID-email buyer incl. tiers 3-4 | **35 (54%)** |

**Reveals:** one `search_contacts` per pass (limit 1, VALID, top eligible tier), in sample order, for the first 30 of
the 35 passes with a VALID buyer. 30 credits, 30 rows.

| After QC (domain match, MX, GetLeads VALID) | Count |
|---|---|
| Contact-ready (VERIFIED) | **27**: tier 1: 19, tier 2: 3, tier 3: 2 (flagged), tier 4: 3 (flagged) |
| HOLD: email on a different domain than the company site | 3. One alias is shown on the firm's own site (would be 28); two are unproven |
| VERIFY_PENDING (`to_verify.csv`) | 0 (VALID-only reveals) |

- **Credits per contact-ready lead (reveal step): 1.1.**
- **Contact-ready per pass:** 54% × 90% ≈ **49%**, against fire's 62%. Owners have VALID emails less often in this
  vertical (37% vs fire 86% for any VALID buyer).

## 5. Fulfilment check (free / public only), Dallas, Columbus, Phoenix

**(a) Non-security employers hiring in-house security officers / guards / loss prevention / security supervisors, last
30 days** (GetLeads jobs, posting level; security firms, staffing firms and public bodies removed by name; one
senior-living operator whose postings are all tagged with the metro counted once):

| Metro | Postings returned | From security firms | Non-security private employers (distinct names) | Public bodies |
|---|---|---|---|---|
| Dallas | 446 | 349 (78%) | 55 (~46) | 4 |
| Columbus | 311 | 255 (82%) | 33 (~25) | 5 |
| Phoenix | 374 | 219 (59%) | 39 (~31) | 3 |

**Examples** (with one posting each):
- **Dallas:**
  - Marriott International ([posting](https://ejwl.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX/job/26156452))
  - Auberge Collection ([posting](https://www.linkedin.com/jobs/view/4497088850))
  - AIDS Healthcare Foundation ([posting](https://www.linkedin.com/jobs/view/4491075519))
  - Hilton Anatole ([posting](https://www.linkedin.com/jobs/view/4492740716))
  - TJX ([posting](https://www.linkedin.com/jobs/view/4496238091))
- **Columbus:**
  - Crescent Hotels & Resorts ([posting](https://www.linkedin.com/jobs/view/4497062426))
  - Caesars Entertainment, Eldorado Scioto Downs ([posting](https://edmn.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_xx/job/92303))
  - Hobby Lobby ([posting](https://www.linkedin.com/jobs/view/4469447754))
  - Hyatt Regency
  - OhioHealth
- **Phoenix:**
  - Banner Health ([posting](https://www.linkedin.com/jobs/view/4495407742))
  - Valleywise Health ([posting](https://www.linkedin.com/jobs/view/4489752476))
  - Chadwell Supply ([posting](https://www.linkedin.com/jobs/view/4486983892))
  - Iron Mountain
  - HonorHealth

**Precision:** the name filter misses some security firms whose names have no security word. "Loss prevention" also
catches cyber "data loss prevention" roles and retail loss-prevention staff who are rarely outsourced. Expect roughly
70-85% of the listed employers to be real in-house security buyers.

- **Verdict: usable, and national.** The same free query works for any metro, and nationally (part c).
- These employers are the kind of site a guard firm sells to: hotels, hospitals, casinos, logistics, senior living.
  An employer posting in-house officer roles has a live security need and is a natural outsourcing conversation.

**(b) Commercial building permits** (reused from the fire pilot; new commercial structures, a construction-site
security trigger):

| City | New commercial, 90 days | Last 30 days | Warehouse / industrial | Verdict |
|---|---|---|---|---|
| Dallas ([data](https://www.dallasopendata.com/resource/e7gq-4sah.json)) | 141 | 46 | 22 in 90 days, 5 in 30 | **Usable** |
| Columbus ([data](https://services1.arcgis.com/9yy6msODkIBzkUXU/arcgis/rest/services/Building_Permits/FeatureServer/0)) | 39 (29 new structure + 10 advance start) | 10 | 2 | **Usable** (smaller volume) |
| Phoenix ([data](https://mapportal.phoenix.gov/pds/rest/services/ShapePHX/ShapePHXPermitsPoints_DL/MapServer/0)) | 14 (7 commercial / industrial + 7 multifamily) | 1 | 3 | **Partial**: undercounts since the city's 2026-04-27 system move |

City-by-city only: each city has its own portal and fields.

**(c) Other free national signals:**

| Signal | Verdict |
|---|---|
| National in-house security hiring (GetLeads jobs, same filter as part a, no city): 2,787 companies posted officer / guard / LP / supervisor roles in 30 days. After the name filter: **2,047 non-security employers** (507 with 3+ roles), 451 security firms, 251 public bodies, 38 staffing firms. Allowing for missed security firms (e.g. the top "employer", TriCorps, is a guard company), **~1,400-1,800 real employers a month** | **Usable, national, free** |
| New warehouse / DC openings via job postings | **Not usable**: the fire pilot measured 4-9% precision for new-site postings |
| Census building permits survey | **Not usable** for targeting (county volumes, no addresses) |

## 6. Projection

contact-ready = pool × pass × buyer-VALID × QC

| | Low | Mid | High |
|---|---|---|---|
| Pool (domains) | 2,370 | 2,370 | 2,370 |
| Pass: job-board segment (~200 domains) at 65% + rest (~2,170) at the control rate | 24% (rest 20%) | 36% (rest 33%) | 51% (rest 50%) |
| Passes | ~560 | ~850 | ~1,220 |
| × VALID buyer 54% × QC 90% | | | |
| **Contact-ready** | **~270** | **~410** | **~590** |

**Cross-check from the pool-wide buyer counts:**
- There are 610 VALID owner contacts, which is probably ~520 firms.
- At the blended pass rate and 90% QC, that gives ~170-240 owner leads.
- Scaled up for tier 2-4 buyers (22 of 27 contact-ready buyers were owners), that is **~210-300**.

The two methods overlap at **~300-400**. Mid estimate **~350 (range 250-500)**.

**Credits for a full sweep** (1,000 is not reachable here; costs are per contact-ready lead):

| Route | How | Credits | Per lead |
|---|---|---|---|
| A: contact-first | Reveal every VALID owner and sales leader in the pool (~610 + ~80, VALID filter, 1 credit each), then crawl and gate their domains | ~700 + ~50 buffer | **~2.1** (~350 leads) |
| B: company-first | Export pool companies (1 credit each, ~2,370), gate, then reveal passes (~1.1 each) | ~2,800 | ~8 |
| C: job-board only (this pilot's method) | Free discovery and membership checks, reveal passes only | ~1.1 per lead | 1.1, but only reaches ~200 pool firms → **~60 leads** |

**Side by side with the fire pilot:**

| | Fire protection | Contract security |
|---|---|---|
| Reachable pool | ~2,190 domains | ~2,370 domains |
| Gate pass rate | 42% (random pool sample) | 65% job-board sample / 33% control → **~36% blended** |
| PE / platform share | 17% | 13% (3% confirmed + 10% held) |
| Buyer found / VALID buyer | 95% / 86% | **74% / 54%** |
| Contact-ready after reveal + QC | 62% of revealed passes | 90% of VALID reveals ≈ 49% of passes |
| Credits per contact-ready (reveal step) | 1.5 | **1.1** |
| Pool-wide VALID owners | 1,244 | **610** |
| Projected contact-ready | ~400 (350-490) | **~350 (250-500)** |
| Full-sweep cost | ~1,350 credits (Route A), ~3.4 per lead | **~750 credits (Route A), ~2.1 per lead** |
| Fulfilment signal | Permits usable in Dallas and Columbus (city-by-city); job signals not usable | **In-house security hiring usable nationally (free)**; permits usable in Dallas and Columbus |

## 7. Recommended ICP changes

1. **Treat the GetLeads US-HQ filter as US evidence.** The Jev "US presence" question produced 4 false HOLDs (US
   firms whose sites don't say "USA"). Drop it for pool firms.
2. **Extend the platform list:**
   - Regiment Security Partners (Elite Investigations, Helix Security, Allstate Security Services);
   - Marsden / American Security & Investigations (Hudson Services, HUB Enterprises);
   - Titan Security Group (Quad-C) (note the name clash with the independent Titan Protection);
   - SecurAmerica and Allegiance Security Group (now Allied Universal).
3. **Decide on independent acquirers.** Per Mar, PalAmerican, GuardTexas and MagnoSec are held because they buy other
   firms. Family-owned acquirers are growth buyers and arguably good clients. Suggest: PASS after a news check shows
   no PE owner; HOLD only when PE-backed.
4. **Keep the generic-phrase filter** added in this pilot. "A Private Security Services company", "a Twin Cities
   company" and "a Florida-based company" are not parents.
5. **Keep the guard-keyword extension.** It supplied 60% of pool members and 66% of passes.
6. **Sample the pool directly in future runs** (contact-first or company export). Job-board sampling is free but
   biased toward guard firms and reaches less than a tenth of the pool.
7. **Buyer tiers 3-4 earn their place:** they lift VALID-buyer coverage from 45% to 54%. Keep both flags so the owner
   sees them.
8. **Over-500 flag:** 1 pass (American Guard Services). Keep as a flag, not an exclusion.

## Go / no-go

- **1,000 contact-ready leads: no-go from GetLeads in this vertical.** Only ~610 VALID owners exist pool-wide, so the
  ceiling is ~350, at most ~500.
- **Recommended instead:** a full sweep of this pool by Route A. **Budget: 750 GetLeads credits** (~690 reveals + ~60
  buffer) for **~350 contact-ready leads (~2.1 credits each)**. Plus ~$0.15 of Jev for gating ~800 sites, and the
  free news check on platform and acquirer flags.
- **Combining verticals:** this sweep plus the fire sweep (~400 leads, ~1,350 credits) gives ~750 leads for ~2,100
  credits. That is still short of 1,000 without a new source.
- **Why security is worth it despite the smaller yield:**
  - It has the strongest free fulfilment signal tested so far: national, monthly in-house security hiring by hotels,
    hospitals, casinos and logistics sites.
  - It is cheaper per lead than fire.
  - About 1 in 10 passes is already hiring its own outbound sales people.
- **Owner decisions needed before a sweep:** the acquirer rule (change 3), and whether flagged tier-3/4 buyers are
  acceptable.
