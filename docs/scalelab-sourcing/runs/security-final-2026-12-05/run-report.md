# Security segment: final checks and tagging (2026-12-05)

> **Superseded in part:** the owner approved a second Adyntel pass (cap 550) for the 409 NOT_CHECKED firms. The sections below the update at the end describe the first pass; the **current numbers are in "Update: Adyntel extension"**.

This run covers the 707 contact-ready security leads from the 2026-12-04 grow run: 507 VALID plus 200 VALID_CATCHALL, which the owner accepted. Each lead is a different firm.

The run made these checks:
- an Adyntel ad check, within a 400-credit cap;
- own-company sales and BD hiring;
- an ownership news check;
- a Jev classification of the ads and postings;
- a score using the approved weights (40/25/15/10/10).

Each lead got a tag and personalization fields.

This report holds counts only. Names, emails and the CSVs are in `runs-private/security-final-2026-12-05/`, which is gitignored.

Nothing was imported, queued, sent, deployed or capped differently. Supabase was not touched. No QuickEnrich rows were pulled.

## Spend

| Tool | Cap | Used | Notes |
|---|---|---|---|
| Adyntel | 400 credits | **400** (balance 3,550 → 3,150, read from `credits_check`) | Hard floor of 3,150 in `sec_adyntel_google.py` |
| Personalization agent (Anthropic API) | $20 | **$0** | Not run; see below |
| Jev (TypeSafe) | $1 run cap | **$0.0045** (55 requests) | 20 hiring requests, 35 ad requests |
| GetLeads jobs enrich | — | 0 plan credits (1,717 before and after) | Charged to the jobs fair-use allowance |
| Ownership news check | — | $0 | Four research subagents using web search |

## Adyntel ad check

- **Checkpoint:** 67 firms, Google and Meta, 99 credits.
  - Every Google request was billed, whether or not it returned ads. Only Meta's 204 "no content" answers were free.
  - Google held 21 of the 23 firms that had ads.
  - Measured cost was about 1.5 credits per firm, against 0.4 projected. That is outside the ±25% rule, so the method changed instead of being scaled up:
    - Google only;
    - text extraction (2 credits) only for advertisers seen in the last 30 days;
    - a hard balance floor.
- **Coverage:** Google was looked up for **298 of 707** firms: the 67 checkpoint firms, then VALID firms in seeded random order.
  - 35 current advertisers had their ad text extracted.
  - None of the 200 catch-all firms were reached, because they were last in the order.
  - The other **409 firms are NOT_CHECKED**. Firms that were not checked are never called "no ads".

| Ad class (firms) | Count |
|---|---|
| CLIENT_ACQUISITION | 27 |
| MIXED | 5 |
| GUARD_RECRUITMENT | 3 |
| STALE_ADS_TEXT_NOT_EXTRACTED (ads seen, none current) | 22 |
| NO_ADS_OBSERVED | 241 |
| NOT_CHECKED | 409 |

- **28 firms earned the 40 ad points.** This needs:
  - attribution p ≥ 0.7;
  - at least one current ad that Jev scores ≥ 0.7 for selling security services to organizations.
- **17 firms earned the 10 sustained-ads points.** This needs ≥ 3 client-facing ads, with the earliest starting ≥ 60 days ago.

## Sales and BD hiring

- **Source:** GetLeads jobs enrich, "Sales & Business Development" function, US postings since 2026-09-06 (90 days). All 707 firms were checked.
- **Postings found:** 20 firms.
- **In-house roles:** for **17 firms**, Jev confirmed at least one in-house sales or BD role for winning commercial clients (p ≥ 0.7). These firms get 25 points and the "priority" segment.
- **Not counted:** 3 firms whose postings were guard, account or HR roles.

## Ownership news check

- **Flagged firms:** 135 needed the check: multi-location, platform wording or an acquisition mention, and not already shown to be independent.
- **Results:** 131 INDEPENDENT, **4 UNCLEAR → HOLD**, 0 PE_OR_PLATFORM.
- **Other firms:** 35 firms were already independent from earlier checks, and 537 had no flag.
- **Caveat:** for many small firms, INDEPENDENT means "nothing found", not positive proof of who owns them.

## Scores and tags

**Expansion (15 points) and other growth (10 points) were not checked**, because no source was budgeted. So evidence coverage is PARTIAL, and today's maximum score is 75.

A firm whose ads were not looked up is INSUFFICIENT_EVIDENCE, unless its known points already reach 20. Missing evidence can only add points, so known points are a lower bound.

| Bucket (PASS leads) | VALID | VALID_CATCHALL | Total |
|---|---|---|---|
| HIGH_PRIORITY (≥ 60) | 1 | 0 | 1 |
| STANDARD (20–59) | 40 | 2 | 42 |
| LOW_SIGNAL (< 20) | 264 | 0 | 264 |
| INSUFFICIENT_EVIDENCE | 198 | 198 | 396 |
| **PASS total** | 503 | 200 | **703** |
| HOLD (ownership unclear) | | | 4 |

**Tag format:** `V4|SEC|<PASS/HOLD/REJECT>|<bucket or reason>|<ad class>|COPY_TIER_PENDING`.
- `SEC` keeps these leads apart from the industrial staffing (V4) and Jole BTX campaigns.
- The copy tier stays pending until the owner writes the security copy.

**Buyer tier of PASS leads:** tier_1 673, tier_3 23, tier_2 7.

## Personalization

The repository's personalization agent (`integrations/staffing-personalization.js`) was **not run**, and $0 of the $20 cap was spent. Reasons:
- **It is built for industrial staffing.**
  - Its prompt says "We help industrial staffing agencies…".
  - Its ICP check holds every company that is not confirmed as an industrial staffing agency (`INDUSTRIAL_STAFFING_NOT_CONFIRMED`).
  - So for security firms it would either hold every lead or write off-segment copy.
- **No approved security copy exists to personalize.** The owner writes V4 copy after seeing the leads.
- **It cannot run here.** It needs `ANTHROPIC_API_KEY`, which this environment does not have.

Instead, each lead carries personalization fields built from evidence only:
- `p_services`: guard services with a Jev gate answer ≥ 0.7. **627 leads.**
- `p_verticals`: client verticals with a Jev gate answer ≥ 0.7. **564 leads.**
- `p_signal_hooks`: a current client-facing ad or an in-house sales hire, with dates. **44 leads.**
- Evidence URLs for ads and postings.

## Files

Private files in `runs-private/security-final-2026-12-05/`:
- `tagged-leads-all.csv`: all 707 leads.
- `approved-contacts.csv`: the 703 PASS leads.
- `review-holds.csv`: the 4 held leads.
- `company-qualification.csv`
- `ad-intent-and-signals.csv`
- `ranked-companies.csv`
- `score_summary.json`

Scripts in `docs/scalelab-sourcing/tools/security/`:
- `sec_final_build.py`: the working set.
- `sec_adyntel_google.py`: Google lookups under a balance floor.
- `sec_hiring.py`: GetLeads jobs enrich.
- `sec_score.py`: Jev classification, scoring, tags and review files.

## Next steps (owner)

1. Decide on the 4 ownership HOLDs.
2. Write the security copy. Then the copy tier can be set, followed by an approved import and queue.

## Update: Adyntel extension (owner cap 550 credits)

The owner approved checking the 409 NOT_CHECKED firms, with a cap of 550 credits (balance floor 2,600).

**Checkpoint:** the first 100 credits covered 78 firms, which is 1.28 credits per firm against 1.3 projected. That is within the ±25% rule, so the run continued.

**Full run:** all 409 firms got a Google lookup, and 44 current advertisers had their ad text extracted.
- Spent **497 credits** (100 + 397), within the 550 cap.
- Balance went from 3,150 to **2,653**, read from `credits_check`.
- Adyntel total for this run: 897 credits (400 + 497).

**Jev:** 43 more ad classifications. The run total is now 98 requests, **$0.0071**.

**Coverage:** Google ads are now checked for **707 of 707** firms. No lead is INSUFFICIENT_EVIDENCE any more.

| Ad class (firms) | Count |
|---|---|
| CLIENT_ACQUISITION | 69 |
| MIXED | 6 |
| GUARD_RECRUITMENT | 3 |
| STALE_ADS_TEXT_NOT_EXTRACTED | 47 |
| NO_ADS_OBSERVED | 582 |

**Ad points:**
- 61 firms earned the 40 ad points.
- 41 of them also earned the 10 sustained-ads points.

13 CLIENT_ACQUISITION firms earned no ad points, for one of two reasons:
- attribution p < 0.7: the ads may be another business with a similar name;
- none of their client-facing ads is current.

| Bucket (PASS leads) | VALID | VALID_CATCHALL | Total |
|---|---|---|---|
| HIGH_PRIORITY (≥ 60) | 4 | 1 | 5 |
| STANDARD (20–59) | 52 | 15 | 67 |
| LOW_SIGNAL (< 20) | 447 | 184 | 631 |
| **PASS total** | 503 | 200 | **703** |
| HOLD (ownership unclear) | | | 4 |

**Evidence coverage is still PARTIAL:** expansion (15 points) and other growth (10 points) were not checked.

**Personalization:** 73 leads now carry a signal hook (a current client-facing ad, or an in-house sales hire).
