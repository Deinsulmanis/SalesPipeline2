# Tier score study: GetLeads company signals (2026-12-01)

Read-only study. **No code, lead, queue or cap was changed.** Counts only; company and contact data stay in the
git-ignored folder `runs-private/tier-signals-2026-12-01/`.

## What was asked

Pull GetLeads company signals for the LinkedIn re-engagement list and the insurance tiering, propose an updated tier
score, and report how the top 300 changes against the current ranking.

## What GetLeads can give, and at what cost

| Signal | Field | Free? | Finding |
|---|---|---|---|
| Headcount growth, 12 months | `linkedin_employee_growth_rate` | Counts free; per-company value 1 credit | Usable. The main new signal. |
| LinkedIn headcount | `linkedin_employee_count_exact` | Counts free; value 1 credit | Usable as a quality check on growth. |
| LinkedIn followers | `company_linkedin_followers` | Counts free; value 1 credit | Weak. Median 64 among the fastest growers. |
| Hiring badge | `is_hiring` (person level) | Free count | Not usable: 0 hits in a 100-agency sample; about 16,000 badges in the whole database. |
| Open job postings | `enrich_company_jobs` | Free per company (separate jobs budget) | Usable for insurance. Not a growth signal for staffing agencies. |

- A free count returns a total only, never which companies match. Per-company growth costs 1 credit per company.
- Counts are company records. 9 of 133 agencies had two records, so record counts run about 7% above agency counts.

**Spend:** GetLeads 142 plan credits (3,355 → 3,213), inside the 150 cap. Job postings: free budget. Apollo 0, Jev 0.

## Insurance Campaign 1 (1,001 leads, all unsent)

**Today's tiering barely separates the list.**

- Tier 1 buyer: 944. Tier 2: 57.
- Workers' comp or industrial-lines evidence: 923 (workers' comp focus 873).
- Tier 1 + evidence + not catch-all: **787**. This group decides the top 300.
- Current order: catch-alls last, then tier, cohort (Oregon, Texas, cohort B), then domain A to Z.
- Current top 300: 37 Oregon and 263 Texas, all Tier 1, alphabetical. None of cohort B's 439 leads is in it.

**Signals in the 787:**

| Signal | Agencies | In today's top 300 |
|---|---|---|
| Headcount growth above 0 (free count, records) | 307 | 83 |
| Growth 10% or more (records) | 220 | 67 |
| Growth 20% or more (records) | 142 | 46 |
| Growth 20% or more, identified (agencies) | 133 | 45 |
| Open job postings now | 45 | 13 |
| Growth 20%+ or hiring now (identified) | 167 | 56 |

- The 133 fastest growers are small: median LinkedIn headcount 6; 41 have fewer than 5 people, where one hire reads
  as +25% or more. 92 have 5 or more.
- Of the 45 hiring now, 35 have sales roles on file. 22 posted in November.

**How the top 300 changes:**

| Ranking | Stay | Replaced |
|---|---|---|
| Signals identified today (growth 20%+ or hiring) | 187 | 113 (38%) |
| Full rule, any positive growth (needs about 165 more credits) | about 85 to 95 | about 205 to 215 (about 70%) |

- The 113 entrants sit at ranks 347 to 792 today (median 590). 88 are cohort B and 25 are Texas.
- Under the full rule the top 300 would be almost exactly the agencies with growth or hiring (about 290 to 320).

## LinkedIn re-engagement list

**The list does not exist yet.** No session or branch has built `runs-private/linkedin-reengage-<date>/linkedin_list.csv`,
so there is no current ranking to compare against.

The natural pool today is 968 past staffing leads (first staffing campaign and Campaign 2): emailed, sequence finished or
stalled, no reply, bounce, hold or opt-out, and no newer contact at the company. Campaign 3's no-reply leads are
still mid-sequence.

| What the list needs | On file |
|---|---|
| LinkedIn profile URL | 0 of 968 |
| Buyer tier (job title) | 280 (Tier 1: 242); 688 unknown |
| Industrial evidence (gate PASS) | 453; HOLD 351, REJECT 30, not gated 134 |
| Tier 1 + industrial evidence | 103 known |

**Signals on the 453 companies with industrial evidence (free):**

- Growth above 0: 291 records (64%). Too common to rank on.
- Growth 10% or more: 161 (36%). Growth 20% or more: 87 (19%).
- Open job postings now: 191 (42%), up to 822 per agency. These are client job orders, not company growth.

## Proposed tier score (0 to 100), one formula for both lists

| Part | Points | Insurance | Staffing / LinkedIn |
|---|---|---|---|
| Buyer | 40 / 25 / 10 | Tier 1 / 2 / 3 | Tier 1 / 2 / 3 |
| Evidence | 30 | Workers' comp focus or contractors, manufacturing, trucking lines | Gate PASS with a named industrial line |
| Momentum | 20 | Growth above 0, or an open job posting | Growth 10% or more, or the existing own-sales-hiring signal |
| Strong momentum | +10 | Growth 10%+ with headcount 5+, or growth and hiring together | Same |

- Catch-alls stay last (deliverability rule, unchanged).
- Ties: growth rate, then the current order. Followers and the hiring badge are not scored.
- Top score 100 = Tier 1 buyer + evidence + strong momentum.

## Not done (needs a decision)

- **Finish insurance growth:** about 165 credits to identify the remaining positive-growth agencies in the 787.
- **Build the LinkedIn list:** look up titles and LinkedIn URLs for the 968, then apply the score.
- **Code:** none changed. The small change would be one shared scoring tool in `docs/scalelab-sourcing/tools/`.
