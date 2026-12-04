# Contract security: QuickEnrich test pool (2026-12-04)

Counts only. Names and emails live in `runs-private/security-qe-test-2026-12-04/` (gitignored, not committed).
QuickEnrich + free crawl + Jev. GetLeads credits: 0 (only free counts). No Apollo, no Jole data. No import, queue, send,
cap change or deploy. Supabase read-only.

## Headline

| | Result |
|---|---|
| Firms pulled (free QuickEnrich contact finder, one owner-level contact per firm) | **3,056** |
| After dedupe | **3,035** |
| PASS (sec_gate.py, current rules) | **651** (A 290, B 56, C 305) |
| PASS not likely in the 2026-12-03 sweep (estimate) | **~403** |
| Checkpoint reveals | 50 attempted, **47 found** (94%), 47 credits, **1.0 credit / email** ($0.004-0.0048) |
| `to_verify.csv` | 47 emails, waiting for owner verification |
| Projected new send-ready from this pool | **227-341** (VALID 60-90%) |
| 1,000 send-ready incl. the 212 | **Not reachable from this pool**: ~439-553 total, short by ~447-561 |
| Jev | $0.43 of $1.00 (2,694 requests, `jev-1.14.0`) |
| QuickEnrich credits | 47 used, 253 left |

## Read first: what was missing and what changed

- **The two docs the brief named were not found.** `claude/session-handoff-2026-12-03.md` and
  `claude/segment-demand-workflow.md` are not in any branch, commit, the container or Drive. This run followed the
  security ICP draft, the 2026-12-03 sweep report and `tools/security/`.
- **The sweep's private lists were not available.** These are the 603 gated domains and the 212 contact_ready list
  (`runs-private/security-sweep-2026-12-03/`). The container was fresh, and the lists are not in git or Drive.
  - Step 2 could not drop them exactly.
  - Owner decision (2026-12-04): approximate it with a free GetLeads count before each reveal. If GetLeads lists a
    VALID, current, US-HQ tier_1 contact at the domain, the firm is treated as LIKELY_PRIOR and skipped. The sweep
    listed exactly those firms.
  - 32 of 82 checked PASS firms were skipped this way, and that rate is applied to the projection. Some firms the
    sweep never reached will also have been skipped, so the overlap estimate is conservative (it may be high).
- **The QuickEnrich free plan returns at most 5 pages (500 rows) per query, with no cursor.** Each query was split
  until every slice fit: by size band, then state (26 lookup states, plus the rest of the US as an exclude slice), then
  title term. No slice was truncated.
- **Size rule:** firms in the QuickEnrich bands 1000-4999, 5000-9999 and >10000 were REJECT `OUT_OF_SIZE` (55), per the
  ICP's 1,000-staff ceiling. The 5-19 band was kept, but it straddles the ICP's 10-staff floor. 191 passes are in it.
- **Ownership news checks were not run.** 37 POSSIBLE_PLATFORM and 5 POSSIBLE_FRANCHISE holds stay on HOLD.
- `runs-private/` was added to `.gitignore`. It was not ignored before, and the repo is public.

## Step 1: free pull

QuickEnrich contact finder (0 credits): US company HQ, `has_email=true`, title includes Owner / CEO / President /
Founder and excludes "Vice", employees not "< 5".

| Query | Filter | Rows pulled | Unique firms |
|---|---|---|---|
| A | `bio_li` (company LinkedIn About): security guard, security officers, guard services, mobile patrol, security patrol, armed security, unarmed security | 606 | 512 |
| B | `industry_linkedin` = Security Guards and Patrol Services | 188 | 170 |
| C | `industry_linkedin` = Security and Investigations | 3,363 | 2,649 |
| **Union** | one contact per company domain, Owner > CEO > President > Founder | | **3,056** |

- Source overlap: C only 2,419, A only 237, A+C 230, B only 125, A+B 45. B and C are separate industries, so they never
  overlap.
- Contact chosen per firm: Owner 1,065, President 925, CEO 804, Founder 262.

Size-band mix (unique firms, QuickEnrich bands):

| 5-19 | 20-99 | 100-249 | 250-499 | 500-999 | 1000-4999 | 5000-9999 | >10000 |
|---|---|---|---|---|---|---|---|
| 1,247 | 1,025 | 479 | 152 | 86 | 44 | 13 | 10 |

## Step 2: dedupe (free)

| Drop | Firms |
|---|---|
| Platform list in `sec_config.py` (name or domain): Securitas 4, Admiral 2, Allied, Andy Frain, Brosnan, GardaWorld, Marsden, Inter-Con, Titan, Covenant, Walden 1 each | 15 |
| In `outreach_leads` / `linkedin_outreach` (read-only, website + email domains) | 3 |
| Franchise (Signal 88) | 2 |
| .gov / .mil / .edu | 1 |
| 603 sweep domains / 212 contact_ready | not applied: lists unavailable (see above) |
| **Kept** | **3,035** |

Kept by query tag: A 504, B 168, C 2,633. By primary source (A, else B, else C), which the rest of the report uses:
A 504, B 124, C 2,407.

## Step 3: gate

Free crawl (`fetch_sites.py`, then `pw_fetch.js` for 552 thin or blocked sites), then `sec_gate.py` (one Jev request
per readable site).

| Primary source | Gated | PASS | HOLD | REJECT | Pass rate |
|---|---|---|---|---|---|
| A (guard keywords, any industry) | 504 | 290 | 121 | 93 | **58%** |
| B (Security Guards and Patrol Services) | 124 | 56 | 33 | 35 | 45% |
| C (Security and Investigations) | 2,407 | 305 | 784 | 1,318 | 13% |
| **All** | **3,035** | **651** | 938 | 1,446 | 21% |

By query tag (a firm counts under every query that found it): A 290 / 504, B 92 / 168 (55%), C 456 / 2,633 (17%).

Reasons:

| Reason | A | B | C | All |
|---|---|---|---|---|
| REJECT alarm / integrator only | 15 | 26 | 661 | 702 |
| REJECT PI only | 2 | 0 | 387 | 389 |
| REJECT not security | 56 | 6 | 204 | 266 |
| REJECT out of size (over 1,000) | 15 | 0 | 40 | 55 |
| REJECT PE / platform (site text) | 4 | 2 | 17 | 23 |
| REJECT exec protection / event / residential only | 1 | 1 | 9 | 11 |
| HOLD guard / patrol or commercial core not shown | 60 | 16 | 410 | 486 |
| HOLD site not readable | 33 | 7 | 232 | 272 |
| HOLD identity conflict | 13 | 5 | 120 | 138 |
| HOLD possible platform / franchise (news check pending) | 15 | 5 | 22 | 42 |

PASS size mix: 5-19 191, 20-99 198, 100-249 152, 250-499 71, 500-999 39.

## Step 4: checkpoint (50 reveals)

- **Sample:** seeded random (seed 20261204). PASS firms were split by each source's PASS share: A 22, B 4, C 24.
  A firm flagged LIKELY_PRIOR was replaced by the next seeded firm.
- **Reveal:** QuickEnrich `GET /api/employees/search`, using the LinkedIn URL when there was one (27 of 50), else
  name + company domain. QuickEnrich charges only when it finds an email.

| | A | B | C | All |
|---|---|---|---|---|
| Attempted | 22 | 4 | 24 | **50** |
| Emails found | 20 | 4 | 23 | **47** (94%) |
| Credits | 20 | 4 | 23 | **47** |

- **Cost:** 1.0 credit per email found. That is $0.004 at QuickEnrich's list rate, or $0.0048 on the $29 / 6,000-credit
  Starter plan.
- **Email domains:** 41 of 47 are on the firm's own domain. The other 6 are on other business domains, none on free
  mailboxes; they need the usual domain proof before use.
- **For verification:** all 47 emails are in `runs-private/security-qe-test-2026-12-04/to_verify.csv` (single `email`
  column). They were not verified here.

## Step 5: projection

Method:
- New PASS = PASS × (1 − LIKELY_PRIOR rate).
- Send-ready = new PASS × find rate (94%) × VALID rate.
- The VALID rate is assumed to be 60-90% until verification comes back.

| Source | PASS | LIKELY_PRIOR (sample) | New PASS est. | Emails if all revealed | Send-ready (60%) | Send-ready (90%) |
|---|---|---|---|---|---|---|
| A | 290 | 35% (12 / 34) | 188 | 176 | 106 | 159 |
| B | 56 | 20% (1 / 5) | 45 | 42 | 25 | 38 |
| C | 305 | 44% (19 / 43) | 170 | 160 | 96 | 144 |
| **All** | **651** | | **~403** | **~379** | **227** | **341** |

These totals include the 47 already revealed.

**Reaching 1,000 send-ready including the 212 (788 new needed):**

| VALID rate | Send-ready from this whole pool | Credits to reveal the whole pool | Credits for 788 if the pool were big enough | Dollars for 788 (list / Starter) |
|---|---|---|---|---|
| 60% | 227 | ~379 (≈332 more) | 1,313 (≈1,397 reveal attempts) | $5.25 / $6.30 |
| 90% | 341 | ~379 (≈332 more) | 876 (≈931 reveal attempts) | $3.50 / $4.20 |

- **Credits are not the limit, the pool is.** Revealing every remaining new PASS costs ~332 more credits (~$1.33-1.60).
  That is more than the 253 left on this QuickEnrich account, so it needs at least the Starter plan ($29 / month,
  6,000 credits).
- It yields ~180-294 more send-ready, for a total of ~439-553 with the 212. That leaves a gap of ~447-561 to 1,000.
- B is small; A gives the best pass rate. C is large but mostly alarm, PI and other non-guard firms.

## Options for the gap (not done)

1. **Recover HOLDs** (free crawl + Jev).
   - 486 "not shown" and 138 identity conflicts: a deeper crawl (`pw_deep.js`) or a manual look.
   - 272 unreadable sites: a longer browser wait.
   - 42 ownership news checks.
   - At the sweep's recovery rates this could add tens of passes, not hundreds.
2. **Widen the QuickEnrich pull** (free).
   - Add General Manager / Managing Partner / Principal titles.
   - Drop `has_email=true`: the reveal may still find an email.
   - Add more guard phrases to `bio_li` (e.g. "patrol services", "security services company", "fire watch").
3. **Get the exact 603 / 212 lists back.** That replaces the estimated overlap with an exact dedupe, which may raise
   the new-PASS count if the proxy check over-flagged firms.

## Files

- **Private** (`runs-private/security-qe-test-2026-12-04/`):
  - `firms.json`, `firms_deduped.json`, `companies.json`, `icp_decisions.json`;
  - `reveal/sample.json`, `reveal/sample_meta.json`, `reveal/results.json`;
  - `to_verify.csv`, `prod_hits.json`, `dedupe_drops.json`, `pull_slices.json`;
  - `jev_usage.jsonl`, plus the crawl caches.
- **Scripts** (committed, `tools/security/`):
  - `qe_pull.py`: free contact-finder pull, slicing under the free-plan cap;
  - `qe_dedupe.py`: production / platform / franchise / gov dedupe;
  - `qe_reveal.py`: seeded proportional sample, free GetLeads prior-sweep check, hard cap 50 reveals,
    `to_verify.csv`;
  - `qe_stats.py`: these counts and the projection.
- **Unchanged:** `sec_gate.py` and `sec_config.py`.
