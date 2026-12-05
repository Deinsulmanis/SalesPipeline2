# Commercial roofing: ICP draft (pilot, 2026-12-04)

Status: **DRAFT**, made for the roofing data pilot. Owner decision 2026-12-05: half-commercial (MIXED) firms are **accepted and tagged** (section 4a). Other open points are in section 7.
This is a separate segment from Industrial Staffing V4. It must not share data, suppressions, senders or copy with V4 or with Jole BTX.

## 1. Who the client is

A **US-based, independent commercial roofing contractor**: a firm that installs, replaces, repairs or maintains low-slope or commercial roofs on buildings it does not own.

| Field | Rule |
|---|---|
| Country | United States, headquarters and operations |
| Size | About 10-1,000 staff. The source bands are 5-19 / 20-99 / 100-249 / 250-499 / 500-999. Bands of 1,000+ are pre-rejected (OUT_OF_SIZE). The 5-19 band straddles the 10-staff floor and cannot be split with the free data, so **it is excluded from the send list** (owner note 2026-12-05); in practice the floor is the 20-99 band |
| Business type | Roofing contractor, the firm that does the work (not a supplier, manufacturer, consultant, inspector or general contractor) |
| Focus | **Commercial core** (the site leads with commercial, industrial or institutional roofing: single-ply TPO/EPDM/PVC, modified bitumen, BUR, metal, coatings, service agreements) **or MIXED** (commercial is a real line next to residential; accepted 2026-12-05 and tagged) |
| Ownership | Independent: owner-operated, family-owned or employee-owned. Not owned by a PE roll-up platform, not a franchise unit |
| Buyer | Owner > CEO > President > Founder (playbook order, no randomization), one per firm |

## 2. Exclusions (hard)

| Code | Excluded |
|---|---|
| RESIDENTIAL_LED | Residential re-roofs lead the site; commercial is a side line |
| STORM_INSURANCE_ONLY | Storm chasers and insurance-claim specialists with no ongoing commercial service |
| SUPPLIER_MANUFACTURER | Roofing distributors, supply stores, membrane or coating makers |
| CONSULTANT_INSPECTOR | Roof consultants, inspectors, engineers and estimating services |
| NOT_ROOFING | GCs, remodelers and other trades where roofing is not the core |
| FRANCHISE | Franchise units (for example Mighty Dog Roofing, Roof Maxx dealers, Storm Guard) |
| PE_PLATFORM | Owned by a PE-backed roll-up or national platform (list in section 3) |
| OUT_OF_SIZE | 1,000+ staff |
| PRODUCTION | Domain already in production `outreach_leads` (website or email domain) |
| GOV_MIL_EDU | .gov / .mil / .edu domains |

## 3. Platform and roll-up list (checked against news, 2026)

Firms owned by or branded as part of these platforms are excluded. Matching runs on the website text through an ownership phrase ("a Tecta America company", "part of the ... family", "acquired by ..."). A bare mention such as "replaced a CentiMark roof" is not ownership. The list is in `tools/roofing/roof_config.py` (`PLATFORMS`, `PLATFORM_DOMAINS`).

CentiMark (incl. QuestMark), Flynn Group, Baker Roofing (domain match only), Tecta America (Altas Partners), Nations Roof (AEA Investors), Eskola Roofing (Eagle Merchant Partners), Roofing Services Solutions, Latite Roofing, Skybound, Roofed Right America (Great Range Capital), Champion Contractors, Core Roofing Systems, North American Roofing (Silver Oak), covR, Vertex, Skyline Roofing Partners, Omnia, Infinity Home Services, Best Choice Roofing (Brightstar), Ridgeline, Peak Roofing Partners (Exuma), Aligned Exteriors, Leaf Home / Erie Home (Gridiron), Valor, Stronghouse, EM Exteriors, Canopy Services.

Sources: CT Acquisitions 2026 roofing PE roll-up tracker (https://www.ctacquisitions.com/roofing-pe-rollup-tracker-2026/), Roofing Contractor PE and M&A coverage, ownership notes in the Roofing Contractor Top 100. **Refresh the list before each run.** Roll-ups announce deals every month.

## 4. Gate (Jev, per firm, from the firm's own website)

Questions (all scored as probability p 0-1):

- `identity_match`: the site is the firm in the record
- `business_type`: commercial_roofing_contractor / residential_roofer / supplier_or_manufacturer / consultant_or_inspector / not_roofing / insufficient
- `commercial_focus`: commercial_core / mixed / residential_led / residential_only / insufficient
- `storm_insurance_only`
- Services: single-ply, metal, coatings, repair and service agreements, storm/insurance
- Verticals: warehouse/industrial, retail, office, multifamily/HOA, healthcare/education
- `franchise`, `platform_owned`, `acquires_others`, `multi_location`

| Decision | Rule |
|---|---|
| **PASS** (VERIFIED_COMMERCIAL_ROOFER) | identity ≥0.7 AND type = commercial_roofing_contractor p≥0.7 AND focus = commercial_core p≥0.7 AND platform <0.5 AND franchise <0.5 |
| **REJECT** | one exclusion in section 2 at p≥0.8 |
| **HOLD** | UNVERIFIED (thin or unclear site), MIXED_FOCUS, IDENTITY_CONFLICT, POSSIBLE_PLATFORM, POSSIBLE_FRANCHISE, NOT_JUDGED |

### 4a. Focus tag (owner decision 2026-12-05)

Every PASS carries `focus_tag`, so copy and reporting can treat the two groups separately:

| focus_tag | reason_code | Rule |
|---|---|---|
| `COMMERCIAL_CORE` | VERIFIED_COMMERCIAL_ROOFER | commercial_focus = commercial_core, p ≥ 0.7 |
| `MIXED_COMMERCIAL_RESIDENTIAL` | VERIFIED_MIXED_ROOFER | the only open point is focus: commercial_focus is commercial_core or mixed and p(core) + p(mixed) ≥ 0.7 (`roof_gate.py --accept-mixed`) |

All other PASS rules (identity, commercial roofing contractor, not platform, not franchise) are the same for both tags. Residential-led firms are still rejected.

An ownership hold is cleared only by a recorded human review (`ownership_review.json`, runs-private).

## 5. Sources and pools (as measured in the pilot)

| Pool | Definition |
|---|---|
| P1 | QuickEnrich contact finder: company bio contains a commercial-roofing term (commercial roofing, industrial roofing, flat roof, low-slope, TPO, EPDM, PVC roofing, modified bitumen, roof coatings, commercial roof repair) |
| P2 | QuickEnrich industry "Building Structure and Exterior Contractors" |
| P3x | QuickEnrich industry Construction / Specialty Trade Contractors + bio "roofing/roofer", minus P1 and P2 domains |

Measure every pool on its own. Do not blend pass rates.

## 6. Signals (score inputs, not gates)

- Hiring estimators, sales or BD staff (GetLeads jobs, free)
- Google ads live in the last 30 days (Adyntel)
- Storm exposure: hail/wind reports in the firm's metro (NOAA SPC)
- Multi-location or service-agreement programs

## 7. Open owner decisions

1. ~~MIXED_FOCUS~~: **decided 2026-12-05: accepted, tagged `MIXED_COMMERCIAL_RESIDENTIAL`.**
2. ~~Size floor~~: **decided 2026-12-05: sub-10 firms are out. Because the 5-19 band cannot be split, the whole band is excluded; filter it out before the reveal step in future runs.**
3. **Buyer**: Owner/CEO/President/Founder only, or add VP Sales / Commercial Sales Manager / Estimating Manager for larger firms?
4. **Second email source**: allow GetLeads-only firms (623, 1 credit per row) or Maps "Roofing contractor" listings?
