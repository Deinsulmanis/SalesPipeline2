# Commercial roofing: demand research + data pilot (2026-12-04)

Branch `claude/roofing-pilot-2026-12-04`. Counts and percentages only: no prospect firm names, person names or emails (those are in `runs-private/`, gitignored). Vendor and platform names below are public businesses named as market evidence, not prospects.
ICP used: [`segments/commercial-roofing-icp-draft.md`](../../segments/commercial-roofing-icp-draft.md). Scripts: [`tools/roofing/`](../../tools/roofing/).
Seed for every sample: `20261204`.

## Headline

| Metric | Result |
|---|---|
| Demand score (A1-A5 weighted) | **63 / 100** |
| A6 PASS firms with Google ads (Adyntel) | 22.2% ever (14/63), 12.7% in the last 30 days (8/63) |
| Pool size: P1 QuickEnrich "commercial roofing" bio terms | 2,320 firms (2,312 after dedupe) |
| Pool size: P2 QuickEnrich industry "Building Structure and Exterior Contractors" | 845 (844) |
| Pool size: P3 QuickEnrich Construction/Specialty Trade + "roofing" bio | 5,818 (P3x without P1/P2: 3,928) |
| Pool size: GetLeads companies (US, 11-500 staff, P1 keywords) | 1,015 firms, 749 owner contacts with a VALID email (623 firms not in QuickEnrich pools) |
| Pool size: GetLeads Maps "Roofing contractor" | 79,848 with website; 39,438 with email; 1,181 with "commercial" in the name |
| Pass % per pool (strict ICP, 95% CI) | P1 **32.5%** (24.8-41.3, n=120) · P2 **5.0%** (2.0-12.2, n=80) · P3x **10.0%** (6.6-14.9, n=200) |
| Pass + MIXED_FOCUS hold | P1 54.2% · P2 21.2% · P3x 28.0% |
| Email found % (50-reveal checkpoint) | **96.0%** (48/50); on the company domain 85.4% of found |
| Credits per lead | 1.00 QuickEnrich credit per email found; **1.11-1.67 per contact-ready lead** (at 90%/60% VALID); Jev ≈ $0.001 per PASS firm |
| Projected PASS firms (all pools) | **1,186** (2,531 if MIXED_FOCUS is accepted) |
| Projected contact-ready leads | **684-1,026** (60%-90% VALID after verification) |
| 1,000 reachable? | **Not reliably.** Only at ≥88% VALID under the strict ICP. Yes with MIXED_FOCUS (≈1,450-2,180) |
| Fulfilment buyers, 3 storm metros (FM/maintenance/property titles, keyword segments) | Denver 865 (366 VALID) · Chicago 1,204 (521) · Minneapolis 655 (296). All employers: 4,593 / 6,686 / 3,339 |
| Scorecard total | **3.25 / 5 (65 / 100)** |
| Verdict | **ITERATE** |

## Credits used (this run)

| Tool | Cap | Used | Balance check |
|---|---|---|---|
| GetLeads | 0 credits | **0** (counts, Maps counts, jobs search only) | 1,717 → 1,717 |
| QuickEnrich | 150 credits | **48** (50 reveal attempts, 48 found) | 25,153 → 25,105 |
| Jev | $0.50 | **$0.0665** (367 requests, model jev-1.14.0, ≈$0.00018/request at the $0.042/M-token price in `v4config.py`) | usage log |
| Adyntel | 100 lookups | **64 billed** (63 recorded + 1 charged during an interrupted run with no saved result) | 3,614 → 3,550 |

No imports, queueing, sends, cap changes or deploys. Supabase was read only (SELECT). Apollo not used. No Jole data.

## Cost dry-run per step (projected vs measured)

| Step | Rows × credits/row = total (projected) | Measured | Free check |
|---|---|---|---|
| B1 QuickEnrich contact finder (P1/P2/P3) | ~9,000 rows × 0 = 0 | 0 | `credits_used: 0` on every page; balance unchanged |
| B1 GetLeads company/contact/Maps counts | ~60 calls × 0 = 0 | 0 | balance 1,717 before and after |
| A2 GetLeads jobs search | 6 queries × 0 credits (jobs fair-use) | 0 | fair-use counter only |
| B4 Jev gate | 400 firms × ~$0.0002-0.0004 = $0.08-0.16 | $0.0665 | n/a (paid, under cap) |
| A6 Adyntel | 63 PASS firms × 1 = 63 lookups | 64 | 1 credit charged even with no ads (verified 3,614 → 3,613 on a test) |
| B5 QuickEnrich email reveal | 50 × 0.94 expected found × 1 = 47 credits → ~47 leads, 1.0 credit/lead | 48 credits, 48 emails, **1.0 credit/lead (+0%)** | charged only when found (2 not-found cost 0) |

Stop rule (measured cost per lead >25% over projection) was **not** triggered. Stopped at the checkpoint as instructed: no more reveals.

## Part A: demand

| Signal | Weight | Score | Evidence (short) |
|---|---|---|---|
| A1 Paying to solve it | 30% | 3/5 | 13 vendors sell commercial-roofing outbound or appointments (8 publish a price). Retainers $1.5k-6.5k/mo; one pay-per-appointment vendor at **$1,000 per commercial appointment** (packs of 10). 9 commercial freelance posts, only 1 in the last 90 days, low budgets |
| A2 Hiring for growth (GetLeads jobs, since 2026-09-05) | 25% | 4/5 | 7,297 unique estimator/sales/BD postings. **797 roofing firms hiring** for those roles, 456 (57%) mention commercial. 783 independent (444 commercial). 9 PE platforms hiring. 117 of the independents are in our pools |
| A3 Pain | 20% | 3/5 | 22 items (14 written by roofers), average intensity 2.6/5. Bid lists, incumbents, three-bid price races. Trade surveys rank the economy (50%) and labor (36%) above lead gen |
| A4 Competitors | 15% | 3/5 | 13 vendors, only 1 established (Clutch 4.7, 37-43 reviews). Most are new or small; pay-per-meeting barely served |
| A5 Search | 10% | 2/5 | Autocomplete shows "buy commercial roofing leads", "commercial roofing appointments", "commercial roofing marketing agency". No seller-side volumes; Google Trends blocked (429) |
| **Weighted** | | **63/100** | (3×30 + 4×25 + 3×20 + 3×15 + 2×10) / 5 |
| A6 Ads share (Adyntel, unweighted) | | 22.2% / 12.7% | PASS firms with any Google ads / ads seen in last 30 days. P1 6/39 (2 current), P2 2/4 (1), P3x 6/20 (5) |

A2 detail: 2,082 hiring companies across the 6 queries, 111 staffing/recruiter firms dropped, 2,390 postings at roofing firms. About 52% of postings carry a description, so "mentions commercial" is a floor.

### A1 vendor prices (public)

| Vendor | Model | Price |
|---|---|---|
| Abstrakt Marketing Group | Outbound BDR retainer, 1 roofer per market | from $5,000/mo (bundle $6,500); claims $250-600 per booked appointment |
| Your Lead Masters | Pay per appointment | $1,000 per exclusive commercial appointment, packs of 10 |
| Lead Engine | Weekly, ≥4 shown commercial inspections/week | from $1,000/week |
| Citadel Solutions | Cold email retainer | $1,500/mo founding rate |
| B2B Roofing Sales (per Reddit) | Lead subscription | $1,750/mo for 10 commercial leads |
| RoofProspect.ai | Appointment bidding marketplace (coatings) | from $75/appointment |
| CallScaler | Pay per call | $35-90 per qualified call |
| Quality Contact Solutions | Call center by the hour | $25-49/hr |

Links: https://www.abstraktmg.com/cold-calling-commercial-roofing-leads · https://www.yourleadmasters.com/programs/ · https://clutch.co/profile/lead-engine-sales-marketing-0 · https://citadel-solutions.pages.dev/ · https://roofprospect.ai/get-started-chirho · https://callscaler.com/marketplace/commercial-roofing · https://www.reddit.com/r/RoofingSales/comments/1rj0275/

### Value per client

- 10,000 sq ft TPO re-roof: $65k-115k ($5-12/sq ft installed). https://roofobservations.com/tpo-roofing-cost-guide/
- Vendor funnel data (self-reported): average deal $60,201; 25.9% of opportunities reach a proposal; 16.1% of proposals win → **≈$2.5k expected revenue per held meeting** (≈$38k in one case study).
- At 20-30% gross margin: ≈$500-11k gross profit per meeting. **Supportable price: $250-500 per meeting**; $1,000 only if meeting quality matches the better case.
- Market: North America commercial roofing $15.54B (2026, Mordor), US commercial segment 7.7% CAGR; NRCA Q2-2026 low-slope contract index 63.3 (expansion) vs steep-slope 40.9.

### Pain map (A3)

| Theme | Items | Example links |
|---|---|---|
| Bid lists and three-bid price races | 6 | https://www.reddit.com/r/Roofing/comments/1tk06j6/ · https://www.reddit.com/r/RoofingSales/comments/1rj0275/ · https://go.sandler.com/eam/insights/blog/categories/prospecting-and-qualifying/your-crews-are-elite-your-pipeline-shouldnt-depe/ · https://www.rooferscoffeeshop.com/post/how-do-you-get-commercial-roofing-jobs |
| Incumbents, relationships, referrals that don't scale | 6 | https://www.reddit.com/r/Roofing/comments/1uwpnd6/ · https://www.reddit.com/comments/1rma67c/ · https://roofr.com/masterclass/how-to-get-commercial-roofing-jobs |
| Cold calling is hard / pipeline dried up | 5 | https://www.reddit.com/comments/1impb62/ · https://www.reddit.com/comments/1fz98up/ · https://www.reddit.com/comments/1tzzu42/ |
| Getting and converting commercial leads | 3 | https://www.reddit.com/comments/1ko66q1/ · https://www.reddit.com/comments/1s3lgt2/ |
| Burned by lead vendors | 1 (plus 1 above) | https://www.reddit.com/r/RoofingSales/comments/1sur11j/ |
| Counterpoint: owners spend readily on repairs | 1 | https://www.reddit.com/comments/1vcz6f3/ |

Phrase bank (≤12 words; taken through the PullPush Reddit mirror or a page fetch. **Check each against the live page before using it in copy**):

| # | Phrase | Source |
|---|---|---|
| 1 | "The bidder list thing is brutal" | r/Roofing 1tk06j6 |
| 2 | "breaking in that circle feels impossible sometimes" | r/Roofing 1tk06j6 |
| 3 | "most of them already have a roofer on speed dial" | r/Roofing 1uwpnd6 |
| 4 | "Currently, most of our commercial projects come through referrals." | r/Roofing 1uwpnd6 |
| 5 | "relationships usually start long before the roof needs replacing." | r/Roofing 1uwpnd6 |
| 6 | "First to pick up usually wins." | r/Roofing 1uwpnd6 |
| 7 | "every GC wants to see a track record" | r/Roofing 1rma67c |
| 8 | "we weren't competing against 4 other roofers on every single one" | r/RoofingSales 1rj0275 |
| 9 | "I've now been burned by two different lead gen companies" | r/RoofingSales 1sur11j |
| 10 | "has turned into cold calling" | r/RoofingSales 1impb62 |
| 11 | "I have yet to make a single sale" | r/RoofingSales 1fz98up |
| 12 | "For tenders, it's almost entirely about price." | RCS/IKO 2022 |
| 13 | "growth stalls when every opportunity turns into a three-bid race" | Sandler 2026 (consultant) |
| 14 | "your largest opportunities go out to bid against four strangers" | Sandler 2026 (consultant) |
| 15 | "commercial roofing is a bit of a relational business." | Roofr 2026 |

Headwinds: price-driven bids; 6-18 month cycles tied to capital plans; incumbent lock-in; distrust of lead vendors; crowded agency market (33+ roofing SEO agencies, many small outbound shops); storm seasonality; economy named as top concern by 50% of commercial roofers.

## Part B: data pilot

### B1 Pool sizing

QuickEnrich contact finder (free). Every row is an owner-level contact **with an email on file** (`has_email`), one contact per domain (Owner > CEO > President > Founder). So the email-coverage ceiling equals the pool size.

| Pool | Firms | 5-19 | 20-99 | 100-249 | 250-499 | 500-999 | ≥1000 |
|---|---|---|---|---|---|---|---|
| P1 bio terms | 2,320 | 1,591 (68.6%) | 471 | 195 | 42 | 13 | 8 |
| P2 industry | 845 | 788 (93.3%) | 47 | 8 | 1 | 0 | 0 (1 n/a) |
| P3 industry + "roofing" | 5,818 | 3,644 (62.6%) | 1,601 | 468 | 67 | 19 | 12 |

Overlap: P1∩P2 19, P1∩P3 1,873, P2∩P3 0 → union ≈7,089 firms.

GetLeads (free counts): companies with P1 keywords, US, 11-500 staff = 1,015 (11-50: 868; 51-200: 120; 201-500: 27; adding 1-10 staff would add 2,133). Owner contacts with VALID email at those firms = 749. Overlap with QuickEnrich pools by domain: P1 232, P2 2, P3 367, union 392 → **623 GetLeads-only firms** (would cost 1 credit per row to get domains; not allowed this run). Pool domains present in GetLeads at all: P1 1,311 / P2 175 / P3 3,638.

GetLeads Maps: "Roofing contractor" 98,851 listings, 79,848 with website, 39,438 with email, 6,747 with a named/personal email, 1,181 with "commercial" in the business name. "Roofing supply store" 2,045 (exclusion list).

### B2 Dedupe

| Step | P1 | P2 | P3 |
|---|---|---|---|
| Raw | 2,320 | 845 | 5,818 |
| Dropped: platform / franchise / gov-mil-edu (name/domain) | 8 | 1 | 23 |
| Dropped: in production `outreach_leads` | 0 | 0 | 0 |
| Kept | 2,312 | 844 | 5,795 |
| Sampling pool (P3x = P3 minus P1/P2) | 2,312 | 844 | 3,928 |

Production check: 7,133 production rows, 151 roof-related domains (mostly Canadian), 0 matches in the pools. Exact read-only check of all 400 sampled domains (website and email domain): 0 in production.

### B3 ICP draft

See [`segments/commercial-roofing-icp-draft.md`](../../segments/commercial-roofing-icp-draft.md). Platform list refreshed against 2026 news (27 platforms/roll-ups).

### B4 Jev gate (seeded random samples from each exact pool)

Sites fetched with a plain fetch, then a headless browser for thin sites (399 sites, 88 re-rendered in total).

| Pool | n | PASS | Pass % (95% CI) | MIXED hold | UNVERIFIED hold | RESIDENTIAL_LED | NOT_ROOFING | Other reject/hold |
|---|---|---|---|---|---|---|---|---|
| P1 | 120 | 39 | **32.5%** (24.8-41.3) | 26 (21.7%) | 28 (23.3%) | 15 (12.5%) | 4 | supplier 4, identity 2, consultant 1, PE platform 1 |
| P2 | 80 | 4 | **5.0%** (2.0-12.2) | 13 (16.3%) | 20 (25.0%) | 18 (22.5%) | 20 (25.0%) | storm-only 2, supplier 2, identity 1 |
| P3x | 200 | 20 | **10.0%** (6.6-14.9) | 36 (18.0%) | 64 (32.0%) | 59 (29.5%) | 15 | identity 2, PE 1, possible platform 1, supplier 1, out of size 1 |

Most firms in every pool are in the 5-19 band, where the gate often finds residential-led or thin sites.

### B5 Checkpoint (50 reveals, stopped)

Allocation by projected PASS per pool, seeded: P1 32, P2 2, P3x 16 (PASS firms only).

| Pool | Attempted | Found | Found % | On company domain | Credits |
|---|---|---|---|---|---|
| P1 | 32 | 30 | 93.8% | 24 | 30 |
| P2 | 2 | 2 | 100% | 2 | 2 |
| P3x | 16 | 16 | 100% | 15 | 16 |
| **Total** | **50** | **48** | **96.0%** | **41 (85.4%)** | **48** |

Off-domain: 2 free mailboxes, 5 other business domains. 2 not found (EMPLOYEE_NOT_FOUND, no charge). 24/50 have a LinkedIn URL. **Emails are not verified yet** (48 rows in `runs-private/.../to_verify.csv`).

### B6 Fulfilment: buyers in 3 storm metros (GetLeads free counts)

Storm metros picked from NOAA SPC hail/wind reports, 2026-06-07 to 2026-12-03 (180 daily files, nearest of 50 metros within 60 miles): Denver (84 hail, 61 wind), Chicago (77 hail, 693 wind), Minneapolis (74 hail, 36 wind).

Titles: Facility/Facilities Manager, Director of Facilities, Facilities Director, Maintenance Manager, Building Engineer, Property Manager (excl. assistant/intern/former/student). Segment = keyword in the employer description.

| Metro | Warehouse / logistics | Manufacturing | Property management | Segment sum | All employers |
|---|---|---|---|---|---|
| Denver | 94 (45 VALID) | 93 (46) | 678 (275) | **865 (366)** | 4,593 (1,259) |
| Chicago | 173 (80) | 174 (78) | 857 (363) | **1,204 (521)** | 6,686 (1,975) |
| Minneapolis | 68 (38) | 108 (54) | 479 (204) | **655 (296)** | 3,339 (996) |

Enough buyers to fulfil a roofer client in each metro (hundreds of VALID decision-makers per metro in the core segments, thousands across all employers).

## Part C: projection, scorecard, verdict

### C1 Projection (per pool, never blended)

| Pool | Firms | Pass % | Projected PASS | Emails (found %) | Contact-ready @60% VALID | @90% VALID | QE credits to reveal all PASS |
|---|---|---|---|---|---|---|---|
| P1 | 2,312 | 32.5% | 751 | 704 (93.8%) | 423 | 634 | 704 |
| P2 | 844 | 5.0% | 42 | 42 (100%, n=2) | 25 | 38 | 42 |
| P3x | 3,928 | 10.0% | 393 | 393 (100%, n=16) | 236 | 354 | 393 |
| **Total** | **7,084** | | **1,186** | **1,139** | **684** | **1,026** | **1,139** |

- With MIXED_FOCUS accepted: 2,531 PASS (P1 1,252, P2 179, P3x 1,100).
- Jev to gate all 7,084 firms ≈ $1.28 (needs a cap above this run's $0.50).
- Credits per contact-ready lead: 1.11 (90% VALID) to 1.67 (60% VALID).

**1,000 contact-ready leads: not reliable under the strict ICP** (684-1,026; needs ≥88% VALID). Levers, biggest first:
1. Accept MIXED_FOCUS → ≈2,531 PASS → ≈1,450-2,180 contact-ready.
2. Recover UNVERIFIED holds (23-32% of each pool) with a deeper crawl.
3. Widen titles or drop `has_email` in the free pulls; split the 1 truncated slice.
4. GetLeads-only firms: 623 (1 credit per row for domains).
5. Maps "commercial" listings: 1,181 (1 credit per row; pass rate not measured).

### C2 Scorecard

| Criterion | Score | Weight | Points | Basis |
|---|---|---|---|---|
| Market demand | 4 | 20% | 0.80 | 797 roofers hiring sales/estimators in 90 days; low-slope index 63.3; vendors priced $1.5k-6.5k/mo and $1,000/appt |
| Buyer demand (fulfilment) | 4 | 25% | 1.00 | 296-521 VALID facility/property buyers per storm metro in core segments |
| Value per client | 3 | 15% | 0.45 | ≈$2.5k expected revenue per meeting; supports $250-500/meeting |
| Pool size | 2 | 20% | 0.40 | 1,186 strict PASS firms (below 1,500); 2,531 with MIXED |
| Headwinds (reversed) | 2 | 10% | 0.20 | Price bids, long cycles, incumbents, vendor distrust |
| Stack fit | 4 | 10% | 0.40 | Free pulls + Jev gate + 1 credit/email worked end to end; 96% found |
| **Total** | | | **3.25 / 5 = 65 / 100** | |

### Kill rules

| Rule | Triggered? |
|---|---|
| Pool < 1,500 ICP firms | **Yes, under the strict ICP** (1,186). No if MIXED is accepted (2,531) |
| Value per client cannot support $250+/meeting | No |
| Buyers not reachable in storm metros | No |

### Verdict: **ITERATE**

The three numbers that decide it:
1. **1,186** strict-ICP PASS firms: below the 1,500 line, so not a GO as defined.
2. **2,531** PASS firms if MIXED_FOCUS is accepted: clears the line with room for 1,000+ contact-ready.
3. **≈$2.5k** expected revenue per held meeting: supports $250-500 per meeting; a competitor already sells at $1,000.

Next step for the owner: decide on MIXED_FOCUS and the size floor (ICP draft section 7), then approve a Jev cap of ~$1.50 to gate all pools, and verification of the 48 checkpoint emails. No more reveals until then.

## Caveats

- **P3 truncation**: one P3 slice returned 500 of 745 rows (free plan stops at 5 pages; region codes outside the 26 accepted states return 422). Up to ~245 firms missed; P3 is a floor.
- **Size floor**: the 5-19 band straddles the 10-staff minimum and is 63-93% of each pool. Some PASS firms are under 10 staff.
- **Small reveal samples**: P2 (n=2) and P3x (n=16) found rates are not reliable on their own; P1 (n=32) is the anchor.
- **VALID rate is assumed** (60-90%); the 48 emails are not verified.
- **Jev cost** uses the $0.042/M-token price assumed in `v4config.py`; check against the invoice.
- **Gate is from the firm's own site**; 23-32% of each pool held as UNVERIFIED (thin or JS-only sites).
- **Demand research**: Reddit reached through the PullPush mirror (little after Sep 2026); Upwork/Guru pages blocked (snippets used); Google Trends blocked (429); vendor numbers are self-reported.
- **Jobs**: about 52% of postings have a description, so the commercial share is a floor.
- **Fulfilment counts** use description keywords because the industry field is mostly empty; segment counts can include some non-buyers.
- **Adyntel**: 1 lookup billed with no saved result (interrupted run); counted in the 64.

## Files

Committed (public): this report, the ICP draft, `docs/scalelab-sourcing/tools/roofing/*.py` and the shared helpers copied unchanged from the V4 tooling (`jevlib.py`, `v4config.py`, `fetch_sites.py`, `pw_fetch.js`, `adyntel_ads.py`).

Private (`runs-private/roofing-pilot-2026-12-04/`, gitignored, **download before the workspace ends**): see the list in the chat handoff.
