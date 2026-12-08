# Commercial Roofing: build notes, import, how to turn it on

Owner brief 2026-12-05. ScaleLab's own outreach to US commercial roofing contractors: commercial-led firms
(`COMMERCIAL_CORE`) and mixed commercial/residential firms (`MIXED_COMMERCIAL_RESIDENTIAL`), tagged per lead. The leads
come from the 2026-12-05 sourcing run (`docs/scalelab-sourcing/runs/roofing-full-2026-12-05/run-report.md`, branch
`claude/roofing-pilot-2026-12-04`). **Imported, copy assigned (REVIEW_READY), paused. Nothing is queued or sent, no
lead is SEND_READY, and no cap was changed.**

## Deploy and import record (counts only)

- **Deployed 2026-12-06 00:05 UTC** (Saturday 16:05 Pacific, outside every send window; no agent pass running).
  Commit `c587e49`, fast-forwarded onto `1bb6eaa` on `fix/send-throughput-20261020`. The push did not start a
  deployment on its own; one Railway deployment of that exact commit was started (`3427ee41`, SUCCESS). Boot clean:
  every cron scheduled, send lock enabled, staffing-shadow authority all false, Calendar sync complete. No Railway
  variable, sender, cap or window was changed.
- **Imported 2026-12-06 ~00:07 UTC**, sourcing run `commercial-roofing-full-2026-12-05`, the owner-approved
  send-ready list. Dry run first, then one real request:

  | | Count |
  |---|---|
  | Received | 1,268 |
  | Accepted and written | 1,268 |
  | Refused (suppression, already in the database, company already has a ScaleLab lead, duplicate, unverified) | 0 |
  | `COMMERCIAL_CORE` / `MIXED_COMMERCIAL_RESIDENTIAL` | 600 / 668 |
  | Size band 5-19 / 20-99 / 100-249 / 250-499 / 500-999 | 387 / 639 / 215 / 21 / 6 |
  | Catch-all addresses | 519 |

- **Checked after import:** `GET /api/commercial-roofing/status` shows 1,268 leads, all `Import` and "Awaiting copy";
  queued, with sender, contacted and sendable all 0. Supabase `outreach_leads` (read-only SQL): 1,268 rows with
  campaign `Commercial Roofing`, lead type `commercial_roofing`, template `commercial-roofing-campaign-1`, version
  `commercial_roofing_campaign_1`, client `scalelab`, stage `Import`, no sender, none contacted, 1,268 sealed profiles,
  1,268 distinct addresses. Table total 7,133 → 8,401.

- **Copy deployed 2026-12-08 07:34 UTC** (Monday 23:34 Pacific, outside every send window; no agent pass running).
  Commit `a70dfef`, fast-forwarded onto `6927362` on `fix/send-throughput-20261020`. The push did not start a
  deployment; one Railway deployment of that exact commit was started (`2bbb673b`, SUCCESS). Boot clean: every cron
  scheduled, send lock enabled, staffing-shadow authority all false, Calendar sync complete. No Railway variable,
  sender, cap or window was changed.
- **Copy assigned 2026-12-08 ~07:35-07:41 UTC** through `POST /api/commercial-roofing/leads/assign`, dry run first
  (1,268 planned, 0 refused, including the Suppression list), then one real request:

  | Opener rule | 1 hiring role | 2 ads | 3 FL condo | 4 Denver cool roof | 5 storm | 6 mixed | 7 metro | none |
  |---|---|---|---|---|---|---|---|---|
  | Leads | 52 | 4 | 37 | 40 | 0 | 599 | 457 | 79 |

  Metro: 1,124 real, 144 "your area". First name: 4 fall back to "there". All 1,268 `REVIEW_READY`, copy version
  `v1`. The client's curl timed out at 300 s while the server finished; the write was confirmed in Supabase (1,268
  assigned, none missing) and was not re-sent.
- **Checked after the assignment:** status shows 1,268 "Copy assigned, awaiting approval", `REVIEW_READY` 1,268;
  queued, with sender, contacted and sendable all 0. 20 random leads re-read from Supabase: seal verifies, stage
  `Import`, no step, no sender, the three rendered emails match the dry run exactly, and the send gate holds each at
  "awaiting the owner's SEND_READY approval".

## Copy (owner brief 2026-12-08)

- `integrations/commercial-roofing-copy.js`: the owner's exact three-email sequence (`v1`), subject
  `commercial work in {{metro}}`, seven opener lines. Variables live in the sealed profile as an all-or-none group
  (`copy_first_name`, `copy_metro`, `copy_role`, `copy_opener_rule`, `copy_condo_keyword`), digested only when present,
  so imported seals stay valid. Rule `none` drops the opener line and its blank line; a blank first name greets
  "there". Validators refuse any value that could leave a placeholder, a blank greeting or a subject over 45 characters.
- Opener rules, first match wins: 1 a hiring post (cleaned job title; residential titles skipped), 2 ads, 3 a Florida
  website mentioning condo/HOA work, 4 a Denver-metro city, 5 a named 2026 storm (no data, so never), 6 the mixed tag,
  7 a real metro.
- Owner decisions applied: metro overrides (north port → sarasota, cape coral → fort myers, palm bay → melbourne,
  washington → dc, Broward cities → fort lauderdale, Palm Beach cities → west palm beach, kiryas joel → poughkeepsie,
  crestview → destin, deltona → daytona beach, riverside → the inland empire); letter-pair nicknames (TJ, J.J.) kept;
  the standard staffing compliance footer (no website line) appended at render
  (`integrations/commercial-roofing-render.js`).
- `POST /api/commercial-roofing/leads/assign` (dry run by default; Supabase primary only; Suppression list checked;
  `applyLeadChanges` with expected state). It can only set `REVIEW_READY`, never `SEND_READY`, and the campaign guard
  allows the re-seal only on an uncontacted `Import` lead with its imported fields unchanged. Payloads and renders are
  private (`runs-private/roofing-copy-assign-2026-12-08/`).

## What it is

- **Identity:** campaign name `Commercial Roofing`; family and version id `commercial_roofing_campaign_1`; lead type
  `commercial_roofing`; template `commercial-roofing-campaign-1`. Owner client: `scalelab`.
- **Not the retired Roofing offer.** The roofing-survey offer was retired on 2026-09-30 (`lead-archive.js`
  `RETIRED_OFFERS`) and every send gate still refuses its leads. None of Commercial Roofing's identifiers is one that
  offer matches: the lead type is not a `ROOFING_NICHES` value, the template is not `roofing-survey-v1`, and the version
  id does not start with `roofing_`. Because every Commercial Roofing lead carries all three, the retired offer's legacy
  text rule (the word "roofing" in a campaign name) never applies to it. `campaign-versions.js` `familyFromText` maps
  exactly this campaign's identifiers (compared whole) to its own family before the keyword rules; any other "roofing"
  text keeps its old family. Pinned by `test/commercial-roofing-campaign.test.js` (CR2).
- **Separate from every other campaign:** its own registry entry, template, sealed profile schema
  (`commercial_roofing_profile_v1`) and gate. No staffing or insurance gate, render or share sees it. LinkedIn outreach
  never takes it (`linkedin-outreach.js` `excludedCampaign`).

## State today

| Lock | State | Where |
|---|---|---|
| Copy | Assigned: variant `sequence_1`, version `v1`, per-lead variables sealed | `integrations/commercial-roofing-copy.js` |
| Leads | All in `Import`, "Copy assigned, awaiting approval" (`REVIEW_READY`) | `GET /api/commercial-roofing/status` |
| Owner approval | Not given: no lead is SEND_READY | the profile's `review_status` |
| Campaign | Paused: `COMMERCIAL_ROOFING_LIVE = false`; registry status `draft`; template not ready | `integrations/commercial-roofing-campaign.js` |
| Agent send path | Not wired: the agent has no Commercial Roofing render branch or daily share | `outreach-agent.js` |

Any one of these stops every send.

## The hard gate

`commercialRoofingSendBlock` refuses a Commercial Roofing lead unless its identity is complete, its sealed profile
verifies and holds its own address, and copy is assigned. Today it always refuses ("awaiting copy"), even if the live
flag were set. It runs:

- in the queue route before anything else (`outreach-queue.js`, HTTP 422 `commercial_roofing_held`);
- in the one lead-write path (`outreach-state.js` `commercialRoofingQueueRefusal`) and the full-row edit
  (`PUT /api/coldemail/:id`), so no route can move the lead to `Queued`;
- in routing, ahead of the legacy bypass (`campaign-routing.js` `routedLeadReady`, `validateRoute`);
- at the final gate, on the selected row and on the fresh row, for every purpose (`send-safety-revalidate.js`).

`campaign_notes` (the sealed profile) is read-only: only the import writes it, and no writer can put a Commercial
Roofing profile on another lead (`commercialRoofingCampaignNotesRefusal`, called from the shared write guard).

## Sealed profile

Every column of the approved list is kept: contact, company, website and domain, city and state, `employee_band`,
`revenue_band`, `focus_tag`, `icp_reason_code`, `source_pool`, `services`, `verticals`, `multi_location`,
`hiring_sales_or_estimator_90d`, `google_ads_last_30d`, `linkedin_url`, `email_status`, `send_priority`,
`email_on_company_domain`, `verified_at`, `jev_model`, `contact_source`, plus `catch_all` and the assignment fields
(`copy_status`, `copy_variant`, `copy_version`, `review_status`, `assigned_at`, `assigned_by`). SHA-256 digest; any
change fails closed as `commercial_roofing_profile_integrity_failed`. These are the fields copy rules can use.

## Import

`POST /api/commercial-roofing/leads/import` (dashboard Basic Auth). A dry run unless the body sends `"dry_run": false`.

```json
{ "schema": "commercial_roofing_import_v1", "campaign_id": "commercial_roofing_campaign_1",
  "sourcing_run_id": "commercial-roofing-full-2026-12-05", "dry_run": true, "records": [ { "row": { "...": "one CSV row" } } ] }
```

- Up to 1,500 records per request. `scripts/commercial-roofing-payload.js <send_ready.csv> <out_dir> <run_id>` writes the
  bodies (lead data: keep them in `runs-private/`).
- Refused: an address on the global Suppression list; an address already in the lead database (any client); a company
  domain that already has any ScaleLab lead (Campaign 3, Campaign 4, Insurance Campaign 1, a retired roofing-offer lead,
  an earlier campaign, or Commercial Roofing itself); a second contact for the same firm in one request; an email that
  is not `valid` or `catch_all`; a missing company, website domain or first name; an unknown `focus_tag`.
- A personal mailbox is accepted when the record names the firm's own website domain: the list keeps such an address
  only when it was verified and published on the firm's own site (owner decision 2026-12-05). The firm is deduped by
  its website domain.
- The identical record again is a no-op (`alreadyImported`).
- Writes Import-stage leads only, with the full identity and no sender. Never queues, routes or sends.

`GET /api/commercial-roofing/status` is read-only: counts by stage, copy state, focus tag and size band; queued, with
sender, contacted and sendable (all 0 today).

## Turning it on (later, reviewed changes)

1. Copy: done 2026-12-08 (above).
2. Assignment: done 2026-12-08 (above).
3. Owner approval: `SEND_READY` per lead.
4. Sending: the agent render path, a daily share that cannot draw on other campaigns' sends, catch-alls last, reply
   handling (alert label, draft, sample-list behaviour), then `COMMERCIAL_ROOFING_LIVE = true`.
