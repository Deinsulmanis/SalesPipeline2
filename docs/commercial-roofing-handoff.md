# Commercial Roofing: start here (handoff for the next session)

**As of 2026-12-08 07:45 UTC.** This is ScaleLab's own outreach to US commercial roofing contractors. The leads were
sourced, the campaign was built, deployed and imported, and **the owner's copy is assigned to all 1,268 leads
(`REVIEW_READY`)**. Nothing has been queued or sent, no lead is `SEND_READY`, and no sender is assigned. Next: the
local-time send-window test (designed, awaiting the owner's approval), then `SEND_READY` and a send path.

Counts only in this repository: it is public. Person names and emails are never committed (see "Where the lead data
is").

## Read in this order

1. This file: state, decisions, next step.
2. [`commercial-roofing-campaign.md`](commercial-roofing-campaign.md): the campaign in the app. Covers identity, the
   hard send gate, the sealed profile, the import, the deploy and import record, and the four steps to turn it on.
3. [`scalelab-sourcing/segments/commercial-roofing-icp-draft.md`](scalelab-sourcing/segments/commercial-roofing-icp-draft.md):
   the ICP, the exclusions, the PE roll-up list, the gate rules, the focus tags and the open owner decisions.
4. [`scalelab-sourcing/runs/roofing-full-2026-12-05/run-report.md`](scalelab-sourcing/runs/roofing-full-2026-12-05/run-report.md):
   the full sourcing run. Covers gate results by pool, emails, spend, held reasons and the send-ready list profile.
5. [`scalelab-sourcing/runs/roofing-pilot-2026-12-04/run-report.md`](scalelab-sourcing/runs/roofing-pilot-2026-12-04/run-report.md):
   the pilot. Covers demand research, pool sizing, checkpoints and projections.
6. [`scalelab-sourcing/tools/roofing/README.md`](scalelab-sourcing/tools/roofing/README.md): the sourcing scripts in
   run order, with the cost of each step.

Code:
- `integrations/commercial-roofing-campaign.js`: identity, gate and guards.
- `integrations/commercial-roofing-profile.js`: the sealed profile.
- `integrations/commercial-roofing-import.js`: the import.
- `scripts/commercial-roofing-payload.js`: builds the import payload.
- `test/commercial-roofing-campaign.test.js`: tests CR1–CR8.
- Routes in `server.js`: `POST /api/commercial-roofing/leads/import` and `GET /api/commercial-roofing/status`.

## Where it stands

| Step | State |
|---|---|
| Sourcing | Done 2026-12-05. Gated 7,084 firms. 2,648 PASS. **1,268 send-ready** contacts; 841 archived; 539 held |
| Campaign code | Built paused (`COMMERCIAL_ROOFING_LIVE = false`). Copy and assign route in production since 2026-12-08 07:34 UTC, commit `a70dfef` |
| Import | Done 2026-12-06. 1,268 received, 1,268 written, 0 refused (the import checked the Suppression list, every existing lead and every ScaleLab company domain) |
| Leads now | All 1,268 in stage `Import`, "Copy assigned, awaiting approval"; queued, with sender, contacted and sendable all 0 |
| Copy | The owner's 3-email sequence `v1`, opener rule per lead (see `commercial-roofing-campaign.md`, "Copy") |
| Sending | Not wired: no agent render path or daily share yet; every send gate refuses these leads |

Check the live state at any time (read-only): `GET https://receptionist.scalelabai.ca/api/commercial-roofing/status`.

## The 1,268 imported leads (counts, Supabase 2026-12-06)

| Field | Breakdown |
|---|---|
| focus_tag | COMMERCIAL_CORE 600 · MIXED_COMMERCIAL_RESIDENTIAL 668 |
| employee_band | 5-19: 387 · 20-99: 639 · 100-249: 215 · 250-499: 21 · 500-999: 6 |
| revenue_band | $5-10M 512 · $1-2.5M 451 · $20-50M 201 · $2.5-5M 60 · $50-100M 21 · $500k-1M 7 · $100-500M 6 · <$500k 4 · $10-20M 4 · "Not Available" 2 |
| Email | valid (send_priority 1) 749 · catch-all (send_priority 2, queue last) 519 |
| Hiring sales/estimators, last 90 days | Y on 59 (CORE 31, MIXED 28) |
| Google ads, last 30 days | Y on 4 (all CORE). Only 30 pilot firms were checked with Adyntel |
| multi_location | Y on 187 (CORE 89, MIXED 98) |
| Buyer | One owner-level contact per firm (Owner / President / CEO / Founder / Principal / Partner) |

**For the owner's "buying demand" rules:** the demand signals are thin. Hiring covers 59 leads, and ads cover 4 because
only 30 firms were checked. The fields that cover every lead are focus_tag, employee_band, revenue_band, multi_location,
services, verticals, state and email status. If a rule needs ads or hiring data for every lead, that is new data
collection: Adyntel is 1 lookup per firm, and the GetLeads jobs search is free within fair use. That needs the owner's
cap first.

## Where the lead data is

- **Production (canonical):** Supabase `outreach_leads` where `campaign = 'Commercial Roofing'`. Each row's
  `campaign_notes` is the sealed profile, stored as plain JSON. It holds every column of the approved list:
  - contact: email, first_name, last_name, title, company_name, website, domain, city, state;
  - firm: employee_band, revenue_band, focus_tag, icp_reason_code, source_pool, services, verticals, multi_location;
  - signals: hiring_sales_or_estimator_90d, google_ads_last_30d, linkedin_url;
  - email: email_status, send_priority, email_on_company_domain, verified_at, catch_all;
  - provenance: jev_model, contact_source;
  - copy assignment: copy_status, copy_variant, copy_version, review_status, assigned_at, assigned_by.

  Example read-only query: `select campaign_notes::jsonb->>'focus_tag', count(*) from outreach_leads where campaign =
  'Commercial Roofing' group by 1`. Copy assignment can work from these fields alone; it does not need the CSV.
  **Never edit `campaign_notes` by hand.** It is sealed with a SHA-256 digest, so any edit fails closed
  (`commercial_roofing_profile_integrity_failed`). Only the import writes it today.
- **Private files (not in the repo, not permanent):** `runs-private/roofing-full-2026-12-05-private.tgz` contains
  send_ready.csv (1,268), archive_5_19_no_revenue.csv (841), held.csv (539), the import payloads and responses, plus
  every intermediate file: crawl, Jev verdicts, reveals and verification. The owner keeps the download. A new session
  will not have `runs-private/` unless the owner uploads it again.

## Owner decisions, in order

| Date | Decision |
|---|---|
| 2026-12-03 | Credit spend rules. Do a free dry run before any paid call. Hard caps per tool. A 50-reveal checkpoint, with a stop at 25% over projection. Project only from seeded samples of at least 50 from the exact pool. Never use Apollo. Supabase is read-only. Names and emails only in `runs-private/` |
| 2026-12-04 | Pilot approved and run (demand research plus data pilot) |
| 2026-12-05 | Accept half-commercial firms, tagged `MIXED_COMMERCIAL_RESIDENTIAL`. Jev cap $1.50. Verify the 48 checkpoint emails. QuickEnrich cap 3,000 credits. Produce a full send-ready CSV |
| 2026-12-05 | The owner asked how many contacts are in the 5-19 staff band and what revenue those firms have: **a question, not a filter.** A size filter applied without asking was reverted. **Do not apply filters or changes the owner did not ask for** |
| 2026-12-05 | The 841 contacts in band 5-19 with no revenue figure are archived in their own CSV. The other 1,268 form the final send-ready list. That list includes 14 owner mailboxes on free providers (gmail, yahoo, aol), each verified and published on the firm's own site; the import accepts them because the firm's domain is given |
| 2026-12-05 | Create a campaign titled "Commercial Roofing" in the pipeline. Import all 1,268 send-ready contacts and leave them imported, not ready to send. Deploying the campaign code was approved. Check the Suppression list (the import does) |
| 2026-12-06 | Deployed and imported (record in `commercial-roofing-campaign.md`) |

Still open, from ICP section 7:
- Buyer: owners only, or add sales and estimating leaders for larger firms?
- A second email source: GetLeads-only firms at 1 credit per row, or Maps roofing listings?

## Next steps

Copy (steps 1 and 2 of "Turning it on" in `commercial-roofing-campaign.md`) is done. Remaining:
1. The local-time send windows (MORNING 6:30-8:30 vs EVENING 5:00-7:00 lead-local, 50/50): designed 2026-12-08, waiting
   for the owner's "approved".
2. Re-assigning copy is allowed (same route) until a lead is `SEND_READY`.
3. The owner's `SEND_READY` approval per lead.
4. The send path: agent render, a daily share that cannot draw on other campaigns' sends, catch-alls last and reply
   handling. Only then set `COMMERCIAL_ROOFING_LIVE = true`.

Show the owner the assignment counts per variant, and a few rendered samples (no emails) for review, before anything
can send.

## Rules that apply here

- **No queueing, sending, cap or window changes, or paid credits** without the owner's explicit authorization in the
  current task. Read `.claude/skills/salespipeline2-outreach-safety/` before touching anything that can send, suppress
  or change lead state.
- **Separate campaigns.** This is not Industrial Staffing V4 and not Jole BTX: never share data, suppressions, senders
  or copy. It is also **not the retired roofing-survey offer** (`lead-archive.js` `RETIRED_OFFERS`, retired
  2026-09-30). Keep the Commercial Roofing identifiers exact; test CR2 pins that.
- **Deploying.** Fast-forward push to the Railway watch branch `fix/send-throughput-20261020`, never force, outside a
  send window, following runbook §6 (`CURRENT_PRODUCTION_BASELINE.md`). On 2026-12-06 the push alone did not start a
  deployment. One Railway deployment of that exact commit was started with the Railway agent; Railway's
  `create-deployment` tool would create a new service instead, so do not use it.
- **Supabase is read-only** from sessions. Lead writes go through the app's own paths.
- **Spend so far** (from the full-run report):
  - QuickEnrich: 2,496 credits in the full run, plus the pilot.
  - Jev: $1.114 in the full run, plus the pilot.
  - GetLeads verification: $1.285.
  - Adyntel: pilot only.

## Branches

- The campaign code is in production: `fix/send-throughput-20261020` at `c587e49`.
- `main` (since 2026-12-06) and `claude/gifted-dirac-3kgbal` hold that code plus the sourcing tools, run reports, ICP
  and these docs. The original sourcing branch is `claude/roofing-pilot-2026-12-04`.
- Docs-only commits on `main` are ahead of production. They need no deploy.
