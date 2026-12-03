# Fire protection ICP (DRAFT, pilot 2026-12-03)

Status: **draft for owner review**. Written before the pilot; the pilot's findings and recommended changes are in
`docs/scalelab-sourcing/runs/fire-pilot-2026-12-03/run-report.md`. Nothing here changes the staffing ICP, the
insurance ICP or any production rule.

## 1. Who the client is

ScaleLab's prospect (the client we would sell to) is a **US independent fire protection company** that earns recurring
revenue from **commercial inspection, testing and maintenance (ITM)** of fire and life-safety systems. ScaleLab would book
meetings for them with building owners / property managers who need an inspection vendor.

| Criterion | Rule |
|---|---|
| Geography | US headquarters and US service area |
| Size | 10-200 staff (GetLeads LinkedIn bands "11 to 50" and "51 to 200"; the gate does not re-judge size) |
| Core service | Commercial ITM of at least one of: fire sprinklers, fire alarm / detection, portable extinguishers, kitchen hood or special-hazard (clean agent) suppression, backflow prevention |
| Install-focused firms | PASS only if they also sell service / inspection (an ITM or service department, inspection contracts, "annual inspections") |
| Ownership | Independent: owner-operated or family-owned, not part of a national or PE-backed platform |

## 2. Exclusions

| Code | Exclude | How it is detected |
|---|---|---|
| `RESIDENTIAL_ONLY` | Residential-only firms (home sprinklers, home alarm monitoring) | Jev `commercial_focus = residential_only` (p >= 0.8) |
| `MANUFACTURER_DISTRIBUTOR` | Manufacturers, wholesalers, distributors, equipment suppliers with no field service | Jev `business_type` (p >= 0.8) |
| `DESIGN_CONSULTANT` | Pure fire-protection engineering / design / code consultants, plan reviewers, third-party inspectors for AHJs | Jev `business_type` (p >= 0.8) |
| `INSTALL_ONLY` | Design-build / installation only, no service or inspection | Jev `install_only` >= 0.8 and `offers_itm` < 0.5 |
| `NOT_FIRE` | Not a fire protection business (restoration, fire departments, academies, staffing agencies, general MEP with fire as a minor line) | Jev `business_type` (p >= 0.8) |
| `PE_PLATFORM` | National or PE-backed platforms and their acquired brands | Code: known-platform list on the site / name / jobs name, or an ownership phrase ("a ___ company", "part of ___", "proud member of the ___ family", "portfolio company", "formerly ___"); plus Jev `platform_owned` >= 0.8. 0.5-0.8 or an unlisted parent phrase = HOLD `POSSIBLE_PLATFORM` |
| `OUT_OF_SIZE` | Under 11 or over 200 staff | GetLeads size band (free count by domain), before the crawl |

**Known platforms (seed list, extend as found):** Pye-Barker Fire & Safety, APi Group (incl. APi Life Safety, Chubb in the
US), Summit Fire & Security / Summit Companies, Fire & Life Safety America (FLSA), Cintas Fire Protection, Johnson Controls
(Tyco, SimplexGrinnell), Siemens Smart Infrastructure, Impact Fire Services, Guardian Fire Services (Guardian Fire Holdings),
Bluejack Fire & Life Safety, Altus Fire & Life Safety, Pavion, Veriguard (seen on job boards as "a Veriguard company"),
Sciens Building Solutions, CertaSite, Everon, Convergint, EMCOR, Encore Fire Protection, Fortis Fire & Safety, SSI Fire &
Safety Holdings, Strategic Fire Solutions (unverified PE ties are HOLD, not REJECT).

**Recent acquisitions:** any site text saying the company was acquired, "joined", "is now part of" or "partnered with" a
group is flagged `recent_acquisition` with the year if one is near the phrase. Anything acquired in the last 12 months
(since 2025-12-03) is a REJECT if the acquirer is a platform and a HOLD otherwise. LinkedIn parent-company data is not
available free, so this relies on the website and job-board company names (e.g. "Pye-Barker, formerly ...").

## 3. Gate (adapted from qualify.py + icp_decide.py)

Code: `docs/scalelab-sourcing/tools/fire/fire_gate.py` (one Jev request per readable site, shared run budget
`V4_JEV_BUDGET_USD`, fail closed). Questions:

- `identity_match` (no/unlikely/likely/yes): the site belongs to the named company.
- `business_type` (choice): fire protection contractor / fire equipment sales-and-service / security or electrical integrator
  with a fire-alarm line / manufacturer-distributor / design-engineering consultant / general MEP contractor / not fire / insufficient.
- `offers_itm`: sells inspection, testing, maintenance or service of fire systems.
- `install_only`: only designs and installs new systems.
- `commercial_focus` (choice): commercial core / mixed but residential-led / residential only / insufficient.
- `fire_core`: fire and life safety is a primary line (for integrators and MEP firms).
- Service lines: `svc_sprinkler`, `svc_alarm`, `svc_extinguisher`, `svc_kitchen_special_hazard`, `svc_backflow`.
- `us_presence`, `platform_owned` (national / PE-backed group or its acquired brand), `recent_acquisition`, `multi_location`.

PASS = identity >= 0.7, fire business (or `fire_core` >= 0.7), `offers_itm` >= 0.7, commercial core (p >= 0.7),
US >= 0.7, `platform_owned` < 0.5 and no code platform hit. Everything else is HOLD `UNVERIFIED` with the reasons, or a
REJECT code above. Manual review can only tighten (HOLD), never promote.

## 4. Buyer (one per company, no randomization)

Order (`tools/fire/fire_pick.py`, which imports `buyer_pick.tier` and adds the fire titles):

1. Owner / co-owner / founder / president / CEO (Tier 1; "President & Owner" counts; not former / board / assistant).
2. VP or Director of Sales / Business Development; CRO (Tier 2).
3. Service sales manager / service manager with sales in the title / inspection sales manager (Tier 2b, fire addition).
4. General manager or branch manager, **only for single-location firms** (Tier 3; multi-location firms skip this step).

Never: finance, HR, recruiting, IT, project managers, estimators, designers, technicians, inspectors.

## 5. Data rules

- **GetLeads only, never Apollo.** Company counts, job postings and contact counts are free; contact records cost credits.
- GetLeads export / search rows with `email_status = VALID` count as verified. GetLeads-sourced non-VALID or guessed emails are
  `VERIFY_PENDING` and go to `runs-private/<run>/to_verify.csv` (single `email` column). The owner verifies; Claude Code never
  submits verification jobs.
- Private data (names, emails) stays in `runs-private/`. Supabase is read-only (dedupe only).
- No imports, campaigns or sends from this pilot.
