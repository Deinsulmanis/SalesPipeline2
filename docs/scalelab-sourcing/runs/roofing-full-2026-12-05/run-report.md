# Commercial roofing: full run to a send-ready list (2026-12-05)

Follows the pilot ([`../roofing-pilot-2026-12-04/run-report.md`](../roofing-pilot-2026-12-04/run-report.md)). Counts and percentages only: no firm names, person names or emails. The list itself is private (`runs-private/roofing-full-2026-12-05/send_ready.csv`, gitignored).

**Owner authorization (2026-12-05):**
- Accept half-commercial (MIXED) firms, tagged.
- Jev cap $1.50.
- Verify the 48 checkpoint emails.
- Produce a full send-ready CSV.
- QuickEnrich cap 3,000 credits.

Not authorized and not done: no import, queueing, sending, cap change or deploy. Supabase was read only.

## Headline

| Metric | Result |
|---|---|
| Firms gated (all pools, every firm, no sampling) | 7,084 rows / 7,054 unique sites |
| PASS firms (unique domains) | **2,648**: COMMERCIAL_CORE 1,053 · MIXED_COMMERCIAL_RESIDENTIAL 1,595 |
| Owner emails found | 2,544 of 2,648 PASS firms (96.1%); 2,496 new reveals + 48 from the pilot |
| **Send-ready contacts (final)** | **1,268**: COMMERCIAL_CORE 600 · MIXED 668 |
| Send-ready by email status | valid 749 (priority 1) · catch-all 519 (priority 2, queue last) |
| Archived (band 5-19, no QuickEnrich revenue figure) | 841: COMMERCIAL_CORE 237 · MIXED 604; valid 418 · catch-all 423. Send-quality, kept apart for now |
| Held (not in the send list, with reason) | 539 |
| Pilot projection vs actual | PASS+MIXED projected 2,531, actual 2,648 (+4.6%); contact-ready projected ~1,450-2,180, actual 2,109 (1,268 send-ready after the 841 archive) |

## Spend (caps from the owner, all hard stops)

| Tool | Cap | Used | Check |
|---|---|---|---|
| QuickEnrich | 3,000 credits | **2,496** (2,598 reveal attempts; 1 credit per email found, not-found free) | balance 24,521 → 22,025 over this run. Note: the balance was 25,105 after the pilot, so **584 credits were used on the account by something else** between the two runs |
| Jev | $1.50 | **$1.114** (6,160 requests, jev-1.14.0, ≈$0.00018 each at the price in `v4config.py`) | usage ledger |
| GetLeads email verification | (approved) | **$1.285** from the GetLeads wallet (2,570 checks at $0.0005: 48 + 2,396 + 126) | wallet $10.42 → $9.22 reported |
| GetLeads plan credits | 0 | 0 | |
| Adyntel | none this run | 0 (pilot results reused for the 63 pilot PASS firms) | |

Cost per send-ready contact: 1.18 QuickEnrich credits + $0.0005 Jev + $0.0006 verification.

Paid-step checkpoints:
- **Jev:** 50 requests cost $0.0094, 4% over projection.
- **QuickEnrich:** a 50-reveal checkpoint on MIXED firms found 44 emails for 44 credits, exactly on the 1.0 credit per email projection.
- **Stop rule:** the 25% over-projection rule never triggered.

## Gate results (whole pools)

| Pool | Firms | PASS | Pass % | CORE | MIXED | Pilot estimate (PASS+MIXED) |
|---|---|---|---|---|---|---|
| P1 bio terms | 2,312 | 1,392 | **60.2%** | 615 | 777 | 54.2% |
| P2 industry | 844 | 197 | **23.3%** | 59 | 138 | 21.2% |
| P3x construction + "roofing" | 3,928 | 1,071 | **27.3%** | 382 | 689 | 28.0% |

Non-pass reasons (all pools):

| Reason | Firms |
|---|---|
| RESIDENTIAL_LED | 1,680 |
| UNVERIFIED (thin or blocked site) | 1,640 |
| NOT_ROOFING | 575 |
| MIXED_FOCUS (mixed but below the 0.7 combined confidence) | 163 |
| IDENTITY_CONFLICT | 119 |
| SUPPLIER_MANUFACTURER | 112 |
| POSSIBLE_PLATFORM / POSSIBLE_FRANCHISE (ownership unclear, held) | 43 |
| CONSULTANT_INSPECTOR | 39 |
| PE_PLATFORM | 29 |
| STORM_INSURANCE_ONLY | 12 |
| OUT_OF_SIZE (1,000+ staff) | 11 |
| FRANCHISE | 1 |

Crawl and review:
- **Crawl:** plain fetch of 7,054 sites, then 1,426 thin sites re-rendered in a headless browser (about 63% became readable).
- **Ownership review:** 176 ownership holds reviewed by hand against first-party text. 129 were false hits (manufacturer badges, web-design footers, own family name, past sale to an individual) and were cleared. 4 were confirmed roll-ups. The rest stay held.
- **Platform list:** Stonegrove Roofing Partners and ReRoof Partners added.

## Email results

| Step | Count |
|---|---|
| PASS firms | 2,648 |
| Reveal not found | 104 |
| Emails found | 2,544 (on company domain 2,301) |
| Verified (GetLeads) | all unique addresses; temp-error / greylisted addresses retried once |
| Valid (not catch-all) | 1,167 (749 in the send list, 418 archived) |
| Catch-all (valid or ambiguous on a catch-all domain) | 942 (519 in the send list, flagged, queue last; 423 archived) |

Held, by reason:

| Reason | Count |
|---|---|
| EMAIL_AMBIGUOUS | 223 |
| OFF_DOMAIN_UNTIED (address on another business domain, not shown on the firm's site) | 110 |
| EMAIL_NOT_FOUND | 104 |
| EMAIL_TEMP_ERROR (after retry) | 36 |
| DUPLICATE_EMAIL (same address at a second firm) | 25 |
| FREE_MAILBOX_UNTIED | 17 |
| EMAIL_INVALID | 11 |
| EMAIL_GREYLISTED (after retry) | 8 |
| TITLE_NOT_BUYER (assistant) | 3 |
| IN_PRODUCTION (domain already in `outreach_leads`) | 1 |
| DISPOSABLE | 1 |

## Send-ready list profile (1,268 rows)

| Field | Breakdown |
|---|---|
| Size band | 5-19: 387 (all with a revenue figure: $1-2.5M 371 · $2.5-5M 8 · $500k-1M 5 · under $500k 3) · 20-99: 639 · 100-249: 215 · 250-499: 21 · 500-999: 6 |
| Buyer title | all owner-level (Owner / President / CEO / Founder / Principal / Partner) |
| Top states | TX 183 · FL 125 · CA 86 · CO 65 · GA 57 · MO 49 · OH 47 (49 with no state) |
| Signals | hiring sales/estimators in the last 90 days (pilot jobs data) Y on 59; Google ads (pilot Adyntel, 30 firms checked) current on 4; multi-location Y on 187 |

CSV columns:
- **Contact:** email, first/last name, title, company, website, domain, city, state, employee_band, revenue_band (QuickEnrich)
- **Tags:** segment, focus_tag, icp_reason_code, source_pool, services, verticals, multi_location
- **Signals:** hiring_sales_or_estimator_90d, google_ads_last_30d, linkedin_url
- **Email:** email_status, send_priority, email_on_company_domain, verified_at
- **Provenance:** jev_model, contact_source, campaign

## Before any send (not done here)

> **Update 2026-12-06:** the 1,268-row list was imported into the Commercial Roofing campaign. The import checked the
> Suppression list, every existing lead and every ScaleLab company domain: 0 refused. All leads are paused in `Import`,
> "Awaiting copy". State and next steps: [`docs/commercial-roofing-handoff.md`](../../../commercial-roofing-handoff.md).

- **Suppression list:** this run did not check the Suppression sheet (Google Sheets). The send gate checks it at admission; check again before import (playbook: re-check suppression, dedupe, contact state at admission).
- **Copy:** the owner writes the roofing copy. COMMERCIAL_CORE and MIXED firms are tagged so they can get different copy.
- **Catch-all addresses:** 519 rows have catch-all status. Queue them last and watch bounces (never treat catch-all as assured delivery).
- **5-19 band (owner decision 2026-12-05):** of the 1,228 send-quality contacts in QuickEnrich band 5-19, the 841 with no QuickEnrich revenue figure are archived in `archive_5_19_no_revenue.csv` (hold reason `SMALL_BAND_NO_REVENUE`); the 387 with a revenue figure stay in the send list. QuickEnrich gives no exact headcount, so how many of the 387 have under 10 staff is unknown. The revenue figures look modeled rather than reported: almost every 5-19 firm with a figure shows exactly $1-2.5M.

## Caveats

- The P3 free-pull truncation from the pilot still applies (up to ~245 firms never pulled).
- Gate decisions come from the firm's own site; 1,640 firms (23%) stay UNVERIFIED because their sites could not be read.
- 39 ownership holds and 4 franchise holds are left for a human (no clear evidence either way).
- Jev cost uses the token price assumed in `v4config.py`.
