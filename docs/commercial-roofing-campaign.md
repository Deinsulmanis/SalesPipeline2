# Commercial Roofing: build notes, import, how to turn it on

Owner brief 2026-12-05. ScaleLab's own outreach to US commercial roofing contractors: commercial-led firms
(`COMMERCIAL_CORE`) and mixed commercial/residential firms (`MIXED_COMMERCIAL_RESIDENTIAL`), tagged per lead. The leads
come from the 2026-12-05 sourcing run (`docs/scalelab-sourcing/runs/roofing-full-2026-12-05/run-report.md`, branch
`claude/roofing-pilot-2026-12-04`). **Imported and paused. No copy exists. Nothing is queued or sent, and no cap was
changed.**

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
| Copy | None. `COMMERCIAL_ROOFING_VARIANTS` is empty, so no profile can claim an assignment | `integrations/commercial-roofing-profile.js` |
| Leads | All in `Import`, "Awaiting copy" | `GET /api/commercial-roofing/status` |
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

## Lead-local send windows (2026-12-08, merged only after review; nothing sends yet)

- Two groups, 50/50: MORNING 06:30-08:30 and EVENING 17:00-19:00 in the lead's own timezone. A lead is eligible
  only when its local weekday AND the Pacific weekday are Mon-Fri, and the run can finish before the window ends;
  nothing at or after 19:00 lead-local on a Friday, nothing on Saturday or Sunday.
- The group, IANA timezone and seed are an optional all-or-none group in the sealed profile (digested when present;
  older seals stay valid). Written by `POST /api/commercial-roofing/leads/windows` (dry run unless `dry_run: false`;
  schema `commercial_roofing_windows_v1`, `seed`, `assigned_by`), uncontacted Import leads only, `campaign_notes`
  only, never SEND_READY. Timezone from state / HQ state / city; no state means America/Chicago (flagged).
  `GET /api/commercial-roofing/status` adds `byWindowGroup` and `byTimezone`.
- Budget: `COMMERCIAL_ROOFING_DAILY_SENDS` (default 0), MORNING ceil(S/2), EVENING floor(S/2), and only cap above
  Campaign 3 / 4's protected 170 and the insurance allowance (0 while ScaleLab's cap is 170).
- The agent takes Commercial Roofing leads out of its pools before provider admission, ordering, routing and the
  Campaign 3 / 4 split, and logs the ones whose window is open (`commercial_roofing_window_candidates`). There is
  still no Commercial Roofing send path.
- Cron `5,35 3-19 * * 1-5` Pacific, `SCHEDULED_CAMPAIGN_SCOPE=commercial_roofing`, 9-minute send deadline. It
  returns before anything while the campaign is paused, and stays out of the ScaleLab run hours and out of the 25
  minutes before any Jole tick, sender refill or the 12:15 late-reply pass.

## Turning it on (later, reviewed changes)

1. Copy: a copy module with the owner's three-email sequence, one variant per rule, a validator, and the variant ids in
   `COMMERCIAL_ROOFING_VARIANTS`.
2. Assignment: a path that assigns a variant per lead by the owner's criteria (the profile fields above), pins the copy
   version and re-seals the profile on an uncontacted Import lead; `commercialRoofingCampaignNotesRefusal` must then
   allow exactly that re-seal.
3. Owner approval: `SEND_READY` per lead.
4. Sending: the agent render path, a daily share that cannot draw on other campaigns' sends, catch-alls last, reply
   handling (alert label, draft, sample-list behaviour), then `COMMERCIAL_ROOFING_LIVE = true`.
