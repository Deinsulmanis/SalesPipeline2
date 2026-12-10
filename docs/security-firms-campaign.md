# Security Firms Campaign: build notes, import, how to turn it on

> **2026-12-10: queueing open, sending paused.** Approved (SEND_READY) leads can be queued from the pipeline UI and still cannot send. See [`campaign-queue-open.md`](campaign-queue-open.md) for the approval route, the read-only queue-readiness check and what remains before launch.

**Owner brief:** 2026-12-06. ScaleLab's own outreach to independent US contract security guard and patrol firms with commercial clients.

**Where the leads come from:** the security sourcing runs on branch `claude/security-qe-grow-2026-12-04`, in particular `docs/scalelab-sourcing/runs/security-final-2026-12-05/run-report.md`.

**Which leads:** the 703 that passed the ICP check. The 4 held for unclear ownership are not imported.

Every lead is tagged by buying signal:
- signal bucket;
- ad class;
- in-house sales hiring;
- personalization fields.

The owner assigns copy per signal later.

**State: imported and paused.**
- No copy exists.
- Nothing is queued or sent.
- No cap was changed.

The campaign is built exactly like Commercial Roofing (`docs/commercial-roofing-campaign.md`).

## What it is

**Identity:**

| Field | Value |
|---|---|
| Campaign name | `Security Firms Campaign` |
| Family and version id | `security_firms_campaign_1` |
| Lead type | `security_firms` (label "Security Firms") |
| Template | `security-firms-campaign-1` |
| Owner client | `scalelab` |

**Never read as another campaign:**
- None of its identifiers contains a word that the family keyword rules match on ("staffing", "roof", "dent").
- `campaign-versions.js` `familyFromText` maps exactly these identifiers to the campaign's own family before the keyword rules, comparing whole strings.
- So a Security Firms lead is never a staffing, roofing, dental or insurance lead, and the reverse also holds.
- Pinned by `test/security-firms-campaign.test.js` (SF2).

**Separate from every other campaign:**
- It has its own registry entry, template, sealed profile schema (`security_firms_profile_v1`) and gate.
- No staffing, insurance or roofing gate, render or share sees it.
- LinkedIn outreach never takes it (`linkedin-outreach.js` `excludedCampaign`).

## State today

| Lock | State | Where |
|---|---|---|
| Copy | The owner's 3-email sequence exists (variant `sequence_1`, version v1). The assign route re-seals uncontacted Import leads as REVIEW_READY only | `integrations/security-firms-copy.js`, `POST /api/security-firms/leads/assign` |
| Leads | All at stage `Import`: "Awaiting copy" until assigned, then "Copy assigned, awaiting approval" | `GET /api/security-firms/status` |
| Owner approval | Not given: no lead is SEND_READY | the profile's `review_status` |
| Campaign | Paused: `SECURITY_FIRMS_LIVE = false`; registry status `draft`; template not ready | `integrations/security-firms-campaign.js` |
| Agent send path | Not wired: the agent has no Security Firms render branch and no daily share | `outreach-agent.js` |

Any one of these locks stops every send.

## The hard gate

`securityFirmsSendBlock` refuses a Security Firms lead unless all of these hold:
- its identity is complete;
- its sealed profile verifies and holds its own address;
- copy is assigned.

Today it always refuses ("awaiting copy"), even if the live flag were set. It runs in four places:
- **The queue route**, before anything else (`outreach-queue.js`, HTTP 422 `security_firms_held`).
- **The one lead-write path** (`outreach-state.js` `securityFirmsQueueRefusal`) and **the full-row edit** (`PUT /api/coldemail/:id`). So no route can move the lead to `Queued`.
- **Routing**, ahead of the legacy bypass (`campaign-routing.js` `routedLeadReady` and `validateRoute`).
- **The final gate**, on both the selected row and the fresh row, for every purpose, `human_reply` included (`send-safety-revalidate.js`).

`campaign_notes` holds the sealed profile and is read-only:
- only the import writes it;
- no writer can put a Security Firms profile on another lead.

This is enforced by `securityFirmsCampaignNotesRefusal`, which the shared write guard calls.

## Sealed profile

**Every column of the approved list is kept:**
- **Contact and company:** `email`, `first_name`, `last_name`, `title`, `company_name`, `website`, `domain`, `buyer_tier`.
- **Buying signals:** `signal_tag`, `signal_priority` (`HIGH_PRIORITY` / `STANDARD` / `LOW_SIGNAL`), `score_total`, `segment`, `ad_class`, `client_ads_current`, `inhouse_sales_postings`, `hiring_title`.
- **Ownership check:** `ownership_check`.
- **Personalization fields:** `services`, `verticals`, `signal_hooks`, `ad_example`, `ad_evidence_url`, `hiring_url`.
- **Contact details and provenance:** `linkedin_url`, `email_status`, `lead_source`, `verified_by`, `jev_model`.

**Added by the import:**
- `catch_all`;
- the assignment fields: `copy_status`, `copy_variant`, `copy_version`, `review_status`, `assigned_at`, `assigned_by`.

**Integrity:** the profile carries a SHA-256 digest. Any change fails closed as `security_firms_profile_integrity_failed`.

These are the fields copy rules can use, for example "HIGH_PRIORITY + CLIENT_ACQUISITION → variant A".

## Import

The endpoint is `POST /api/security-firms/leads/import` (dashboard Basic Auth). It is a dry run unless the body sends `"dry_run": false`.

```json
{ "schema": "security_firms_import_v1", "campaign_id": "security_firms_campaign_1",
  "sourcing_run_id": "security-final-2026-12-05", "dry_run": true, "records": [ { "row": { "...": "one list row" } } ] }
```

**Request size:** up to 1,500 records per request.

**Building the bodies:** `scripts/security-firms-payload.js <list.csv> <out_dir> <run_id>` writes them. The bodies hold lead data, so keep them in `runs-private/`.

**Refused records:**
- an address on the global Suppression list;
- an address already in the lead database (any client);
- a company domain that already has any ScaleLab lead: Campaign 3, Campaign 4, Insurance Campaign 1, Commercial Roofing, an earlier campaign, or the Security Firms Campaign itself;
- a second contact for the same firm in one request;
- an email whose status is not `valid` or `catch_all`;
- a missing company, website domain or first name;
- an unknown `signal_priority`.

**Personal mailboxes:**
- Accepted when the record names the firm's own website domain.
- The approved list keeps such an address only when the exact address is published on the firm's own site.
- The firm is deduped by its website domain.

**Repeats:** sending the identical record again is a no-op (`alreadyImported`).

**What it writes:** Import-stage leads only, with the full identity and no sender. It never queues, routes or sends.

`GET /api/security-firms/status` is read-only. It returns counts by:
- stage;
- copy state;
- signal bucket;
- ad class;
- signal tag;
- queued, with a sender, contacted, and sendable (all 0 today).

## Copy (owner brief 2026-12-09)

`integrations/security-firms-copy.js` holds the owner's wording exactly (lowercase is intentional):
- **Email 1** (day 0): subject "quick question".
- **Emails 2 and 3** (days 3 and 7): same thread, no new subject.
- Changing a word means a new version beside v1.

Per-lead values are sealed on the profile as an all-or-none group, digested only when present, so imported seals stay valid:

| Field | Meaning |
|---|---|
| `copy_first_name` | Cleaned first name; blank greets "hey there" |
| `copy_metro` | Lowercase metro, or "your area" |
| `copy_role` | Current sales/BD posting title; opener rule 1 only |
| `copy_licence_state` | New licence's state; opener rule 3 only |
| `copy_opener_rule` | 1-8 or `none` |
| `copy_tier` | T1/T2/T3 from the owner's signal points; never printed. The imported `buyer_tier` and `signal_priority` stay unchanged |

**Opener rules** (first match wins; the federal contract-ending signal is never an opener):

| Rule | Opener line | Fires when |
|---|---|---|
| 1 | "saw the {{role}} posting. sounds like you're pushing for more contracts." | Current sales/BD posting with a real title |
| 2 | "saw you guys are running google ads." | Current client ads confirmed theirs |
| 3 | "saw you just got licensed in {{licence_state}}." | New licence in the last 24 months |
| 4 | "saw you guys are hiring a lot of officers right now." | 5+ guard postings in 90 days |
| 5 | "saw you guys run a few locations." | 2+ branches |
| 6 | "saw you guys cover dispensaries." | Covers cannabis |
| 7 | "saw you guys do construction site security." | Does construction site security |
| 8 | "came across you guys looking at security companies in {{metro}}." | A real metro, no other signal |
| none | No opener line | Nothing above applies |

**Tier points:**

| Signal | Points |
|---|---|
| Sales hiring | +3 |
| Current client ads | +2 |
| Contract ending in 12 months | +2 |
| New licence | +1 |
| Quote form | +1 |
| 2+ branches | +1 |
| 5+ guard postings | +1 |
| Construction site security | +1 |

T1 is 4 or more points, T2 is 2-3, T3 is 0-1.

**Assignment:** `POST /api/security-firms/leads/assign`, schema `security_firms_assign_v1`.
- Dry run by default; Supabase primary and canonical writes only.
- Checks the Suppression list.
- Patches only `campaign_notes`, through `applyLeadChanges` with expected state.
- Refuses `owner_approved_send_ready`.
- `securityFirmsCampaignNotesRefusal` allows exactly this re-seal: an uncontacted Import lead, imported fields unchanged, never SEND_READY.
- Tests SF9-SF14.

**Dry run, 2026-12-09:**
- 702 leads, of which 2 are excluded (an old account and a non-US firm).
- 700 rendered as 2,100 emails, with 0 failures.
- Opener rules: 1=16, 2=62, 3=7, 4=68, 5=111, 6=27, 7=168, 8=143, none=98.
- Tiers: T1 90, T2 234, T3 376.

## Turning it on (later, reviewed changes)

1. **Copy:** done (see Copy above).
2. **Assignment:** done (`POST /api/security-firms/leads/assign`, REVIEW_READY only).
3. **Owner approval:** `SEND_READY` per lead.
4. **Sending**, in this order:
   1. the agent render path;
   2. a daily share that cannot draw on other campaigns' sends;
   3. catch-alls queued last;
   4. reply handling;
   5. then `SECURITY_FIRMS_LIVE = true`.
