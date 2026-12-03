# Contract security (guard and patrol) ICP (DRAFT, pilot 2026-12-03)

Status: **draft for owner review**. Written before the pilot; findings and recommended changes are in
`docs/scalelab-sourcing/runs/security-pilot-2026-12-03/run-report.md`. It does not change the staffing, insurance or
fire ICPs or any production rule. It builds in two lessons from the fire pilot: Jev misses platform brands that run
their own site, so a free acquisition-news check runs before buyer spend, and firms that acquire others are held.

## 1. Who the client is

ScaleLab's prospect is a **US independent contract security company** that provides **security officers (guards)
and/or mobile patrol** to **commercial clients**. ScaleLab would book meetings for them with property managers,
facility or operations managers and security decision-makers at commercial sites.

| Criterion | Rule |
|---|---|
| Geography | US headquarters and US service area |
| Size | 10-1,000 staff (GetLeads LinkedIn bands "11 to 50", "51 to 200", "201 to 500", "501 to 1,000"). Guard firms show high headcount for modest revenue. **Flag over 500** (band "501 to 1,000", or the site / GetLeads record says more than 500 officers) |
| Core service | On-site security officers (armed or unarmed) and/or mobile patrol, sold to clients |
| Clients | Commercial: warehouses / industrial, construction sites, property management / HOA / multifamily, retail, healthcare, offices, cannabis, logistics, and similar |
| Ownership | Independent (owner-operated or family-owned), not part of a national or PE-backed platform, not a franchise |

## 2. Exclusions

| Code | Exclude | How it is detected |
|---|---|---|
| `ALARM_INTEGRATOR_ONLY` | Alarm, monitoring, CCTV / access control or systems-integration firms with no guard or patrol service | Jev `business_type` = alarm / integrator (p >= 0.8) and `provides_guard_patrol` < 0.5 |
| `PI_ONLY` | Private investigation only | Jev `business_type` = private investigation (p >= 0.8) |
| `EVENT_ONLY` | Event-only crowd management / event staffing | Jev `event_only` >= 0.8, or `business_type` = event (p >= 0.8) |
| `EXEC_PROTECTION_ONLY` | Executive protection / bodyguard only | Jev `business_type` = executive protection (p >= 0.8) |
| `RESIDENTIAL_ONLY` | Residential-only (private homes, gated-home patrol only) | Jev `commercial_focus` = residential only (p >= 0.8) |
| `FRANCHISE` | Franchise units and franchisors (e.g. Signal 88) | Code: known franchise names; Jev `franchise` >= 0.8 ("independently owned and operated franchise", "franchise opportunities") |
| `PE_PLATFORM` | National or PE-backed platforms and their acquired brands | Code: known-platform list in the name, job-board name, redirect host or next to an ownership phrase ("a ___ company", "part of ___", "member of the ___ family", "now part of ___"); Jev `platform_owned` >= 0.8; **manual acquisition-news check** (tighten only) for passes with platform p >= 0.25, an acquisitions page, or a multi-state footprint. 0.5-0.8, an unlisted parent phrase, or a firm that acquires others = HOLD `POSSIBLE_PLATFORM` |
| `NOT_SECURITY` | Not a contract security provider (training schools, staffing agencies, equipment sellers, consultants, public bodies, in-house security departments) | Jev `business_type` (p >= 0.8) |
| `OUT_OF_SIZE` | Under 10 or over 1,000 staff | GetLeads size band (free per-domain count) before the crawl; site / record text "over 1,000 officers" (manual, tighten only) |
| Dedupe | Domain already in `outreach_leads` (any campaign) or the LinkedIn queue (`linkedin_outreach`, which joins to `outreach_leads` by `lead_id`) | Read-only Supabase domain set (website + email domains) |

**Known platforms (seed list, extend as found):** Allied Universal (incl. G4S US, AlliedBarton, Universal Protection
Service, US Security Associates, SOS Security), Securitas (incl. Pinkerton), GardaWorld, Prosegur (incl. Command Security),
Inter-Con Security, Covenant, Metropolitan Security Services / Walden Security, Brosnan, Admiral Security Services,
Andy Frain Services. **Franchises:** Signal 88. Any brand found on job boards as "a ___ company" is added.

**Recent acquisitions:** site text saying the firm was acquired, joined, merged or "partnered with" an investor is flagged
`recent_acquisition` with the nearest year. Anything acquired in the last 12 months (since 2025-12-03) by a platform is a
REJECT; otherwise HOLD. Firms that **acquire others** ("acquisitions" page, "we recently acquired") are HOLD until ownership
is checked. LinkedIn parent-company data is not available free; job-board company names stand in for it.

**Owner decisions for the sweep (2026-12-03):**
- **Acquirers and parent phrases:** an acquisition / ownership news check decides them (`<run>/acquirer_review.json`).
  No PE, platform or investor owner found = PASS with `acquirer_independent=true`; PE or platform owner found = REJECT
  `PE_PLATFORM`; unclear = HOLD. Done so far: Per Mar, GuardTexas, MagnoSec independent; PalAmerican (Paladin Security
  Group) and First Coast Security (ICTS Europe) platform-owned.
- **Platform list extended** with the pilot's findings: Regiment Security Partners (Elite Investigations, Helix,
  Allstate Security Services), Marsden / American Security & Investigations (Hudson Services, HUB Enterprises), Titan
  Security Group (Quad-C; not Titan Protection & Consulting), SecurAmerica and Allegiance Security Group (Allied Universal).

## 3. Gate (adapted from qualify.py + icp_decide.py)

Code: `docs/scalelab-sourcing/tools/security/sec_gate.py` (one Jev request per readable site, shared run budget
`V4_JEV_BUDGET_USD`, fail closed). Questions:

- `identity_match`: the site belongs to the named company.
- `business_type` (choice): contract guard / patrol provider; alarm / monitoring / integrator; private investigation; event /
  crowd management; executive protection; security training school; staffing agency; not security; insufficient.
- `provides_guard_patrol`: provides security officers or mobile patrol to client sites.
- `commercial_focus` (choice): commercial core / residential-led / residential only / insufficient.
- `event_only`, `franchise`, `platform_owned`, `recent_acquisition`, `acquires_others`, `multi_location`.
- Service lines: `svc_armed`, `svc_unarmed`, `svc_mobile_patrol`, `svc_alarm_monitoring`.
- Verticals (for copy and the meeting definition): `v_industrial_logistics`, `v_construction`, `v_property_hoa`,
  `v_retail_healthcare_office` (incl. cannabis).

PASS = identity >= 0.7, contract guard / patrol business (p >= 0.7) or `provides_guard_patrol` >= 0.7 with a security
business type, commercial core (p >= 0.7), `platform_owned` < 0.5, `franchise` < 0.5, `acquires_others` < 0.5,
no code platform / franchise hit, no manual-review tightening. Everything else is HOLD with reasons, or a REJECT code.
The US-presence question was dropped for the sweep: pool firms come from the GetLeads US-HQ filter, and the question
wrongly held 4 US firms in the pilot.

## 4. Buyer (one per company, no randomization)

Sweep tiers (owner decision 2026-12-03; `tools/security/sec_sweep_build.py`, `buyer_tier` column):

- `tier_1`: owner / co-owner / CEO / president / founder / general manager of the whole firm.
- `tier_2`: regional VP / regional, branch, area or district manager, **only at a multi-branch firm**.
- `tier_3`: operations manager / director of operations, **only when the firm has no tier_1 or tier_2 with a VALID email**.

One buyer per firm, highest tier available, GetLeads VALID only. (The pilot order also had a sales-leader tier and limited
ops managers to firms under ~50 staff; both were replaced by the tiers above.)

Never: account managers who supervise posts, site supervisors, officers, HR / recruiting, scheduling, finance, IT,
training staff.

## 5. Qualified meeting (draft)

A meeting with a **property manager, facility or operations manager, or security decision-maker at a commercial site**
that has a **current or upcoming need for guard or patrol services** (new site, contract renewal, incident, construction
start, vendor dissatisfaction).

## 6. Data rules

- **GetLeads only, never Apollo.** Company counts, job postings and contact counts are free; contact records cost credits.
- GetLeads rows with `email_status = VALID` count as verified. GetLeads-sourced non-VALID or guessed emails are
  `VERIFY_PENDING` into `runs-private/<run>/to_verify.csv` (single `email` column). Claude Code never submits verification jobs.
- Private data (names, emails) stays in `runs-private/`. Supabase is read-only (dedupe only).
- No imports, campaigns or sends from this pilot.
