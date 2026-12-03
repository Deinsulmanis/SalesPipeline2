# Contract security sweep: full pool (2026-12-03)

Counts only. Contacts live in `runs-private/security-sweep-2026-12-03/` (not committed). GetLeads only, no Apollo. No
import, queue, send, cap change or deploy; Supabase read-only (production domain list for dedupe, from the pilot pull).
No Jole data.

## Headline

| | Result |
|---|---|
| Firms gated | **603** (493 newly listed + 110 pilot firms re-gated under the new rules) |
| Passed | **266** (44%) |
| Contact-ready (GetLeads VALID, one buyer per firm) | **212**: tier_1 198, tier_2 4, tier_3 10 |
| Priority segment (firm hires its own sales / BD staff) | **13** |
| `acquirer_independent=true` | 13 contact-ready (18 passes) |
| to_verify.csv | 0 (every revealed email was GetLeads VALID) |
| GetLeads credits | **710 of 750** (balance 1,717) |
| Credits per contact-ready lead | **3.35** (710 / 212); 3.8 per lead new in this sweep (186 new + 26 carried from the pilot) |
| Jev | $0.06 |
| vs pilot projection ~350 (250-500) | **Below the low end.** See "Why below the projection" |

## Deviation from the order of work (read first)

The brief said: gate the whole ~2,370-domain pool with free / cheap checks, then reveal passes only.

- **No free listing of the pool exists in GetLeads.** `count_companies` only counts. Every call that returns domains
  (company export, company search, contact search / export) costs 1 credit per row. Listing all ~2,370 domains would
  cost ~2,400 credits, over the 750 cap. Job-board listing is free but was ruled out (biased).
- **What ran instead, keeping "gate before reveal":**
  1. **List.** Contact export filtered to the pool, VALID current tier_1 titles, one row per firm. It returned
     **company columns and job title only**: no names, emails or LinkedIn. That cost 496 credits and listed 493
     firms (312 industry pool, 181 keyword pool).
  2. **Gate** every listed firm (free crawl + Jev).
  3. **Reveal** names and emails only for firms that passed, tier_1 first. That cost 214 credits.
- **Effect:** the sweep reached only pool firms that have a VALID tier_1 contact in GetLeads (~600 of ~2,370). The other
  ~1,800 were not gated. Passes pay twice: once to list, once to reveal.
- A contact-first export (reveal, then gate) was attempted first and blocked, because it reveals before gating. No
  contact at a failing firm was revealed in this sweep.

## Credits

| Step | Credits |
|---|---|
| List industry pool (company columns only) | 313 |
| List keyword pool (company columns only) | 183 |
| Reveal tier_1 at sweep passes | 192 (incl. 4 duplicate rows from an export row cap) |
| Reveal at pilot passes with no usable pilot buyer (tier_1 10, tier_2 2, tier_3 5) | 17 |
| Tier_2 / tier_3 at passes without tier_1, and re-tries after title tightening | 5 |
| **Total** | **710** (40 unspent) |

## Gate

Rule changes applied (`tools/security/sec_gate.py`, `sec_config.py`, ICP draft updated):
- The US-presence question was dropped.
- Platforms from the pilot were added: Regiment, Marsden / ASI, Titan Security Group, SecurAmerica, Allegiance Security
  Group. The Walden, Elite Investigations and Hudson Services domains were also added.
- Platform names now also match inside domains. Covenant Services Worldwide (covenantsecurity.com) had passed without
  this.
- Acquirer rule: news check, then PASS with `acquirer_independent` or REJECT `PE_PLATFORM`.
- Existing fails kept.

| | Gated | PASS | HOLD | REJECT | Pass rate |
|---|---|---|---|---|---|
| Industry pool ("Security and Investigations") | 312 | 59 | 151 | 102 | 19% |
| Keyword pool (guard keywords, other industries) | 181 | 129 | 30 | 22 | **71%** |
| Pilot firms re-gated | 110 | 78 | 25 | 7 | 71% |
| **All** | **603** | **266** | 206 | 131 | 44% |

Fail and hold reasons (sweep firms, 493):

| Reason | Count |
|---|---|
| HOLD: first-party site not readable (dead, parked or blocked) | 98 |
| HOLD: commercial core or guard / patrol not shown | 51 |
| HOLD: identity conflict (listed domain does not match the site) | 31 |
| REJECT: alarm / integrator only | 59 |
| REJECT: not security (cyber, consulting, other) | 38 |
| REJECT: PI only | 17 |
| REJECT: PE / platform | 7 |
| REJECT: already in production (dedupe) | 2 |
| REJECT / HOLD: franchise | 2 |
| Event-only, residential-only, oversized | 0 |

Pilot re-gate: 78 PASS (was 69 with the US question). The re-gate also produced 5 PE / platform REJECTs, 23 HOLD
unverified and 2 other holds.

**Ownership news checks (owner decision 1):**
- 22 firms checked: the 4 named acquirers, 5 pilot parent / investor flags and 13 sweep holds.
- **Independent, PASS with flag:**
  - Per Mar, GuardTexas and MagnoSec (the acquirers);
  - Southern Protection Agency, Miller and Miller and Nationwide Investigations (pilot flags);
  - 12 sweep holds, either with no PE / platform owner found or with a generic phrase that names no parent.
- **REJECT as platform:**
  - PalAmerican: US arm of Paladin Security Group;
  - First Coast Security: owned by ICTS Europe;
  - Citadel Security USA: owned by Great Range Capital.
- **Still HOLD:** Terminal Security Solutions. Its parent, Worldwide Sourcing Group, has no ownership information.

## Contact-ready by tier

| Tier | Rule | Contact-ready |
|---|---|---|
| tier_1 | owner / CEO / president / founder / GM of the whole firm | **198** |
| tier_2 | regional VP / regional, branch or area manager at a multi-branch firm | 4 |
| tier_3 | operations manager, only when no VALID tier_1 / tier_2 exists | 10 |

- Title rules: "V President", "Deputy CEO", division presidents and branch / site GMs are not tier_1.
- Per Mar's division president was replaced by its CEO.
- **Passes without a contact-ready buyer: 54.**
  - 36 have no eligible VALID buyer in GetLeads.
  - 18 have a VALID tier_1 email on a different domain with no free proof that it is the same firm. These are in
    `email_domain_mismatch.csv` (private), not contact-ready.
- 19 other different-domain emails were accepted on free proof: the email domain is shown on the firm's site, or it
  redirects there.
- **Priority segment (hiring sales / BD):**
  - 13 contact-ready (tier_1 10, tier_2 1, tier_3 2) out of 14 flagged passes: the pilot's 6 plus Per Mar, Weiser,
    Ameriguard, Blue Knight, BOS, Guard Services USA, SS-OA and Phelps.
  - All 266 passes were checked (GetLeads jobs, Sales & BD function, since 2026-06-01).
  - 2 hits were dropped: those postings belong to other companies with the same domain.
- Bands: 11-50 staff 112, 51-200 52, 201-1,000 7, band unknown (pilot rows) 41. Multi-location: 60.

## Why below the projection (~350, range 250-500)

- **The industry pool is mostly not guard firms.** Only 19% of firms with a VALID owner pass. 30% are alarm, PI, cyber
  or consulting firms, and 98 sites are dead or unreadable. The pilot measured 33% on 12 control firms; that sample was
  too small.
- **The keyword pool is the good segment.** It passes 71% and gave 141 of the 212 leads.
- **Listing cost.** Gating before reveal meant paying 1 credit to list each firm, failures included (~300 credits on
  firms that failed). The pilot's ~2.1 credits per lead assumed contact-first reveals.
- **Reach.** Only firms with a VALID tier_1 contact could be listed within the cap. That is ~600 of ~2,370 pool firms,
  matching the pilot's 610 VALID-owner count.

## Next options (not done)

1. **More from the keyword pool** (best yield). Widen the guard keywords, or list keyword-pool firms with only VALID
   tier_2 / tier_3 buyers. Estimate: 1 credit to list + 1 to reveal per pass at ~70% pass, so ~3 credits per lead.
2. **The 18 domain-mismatch buyers:** a manual check of each firm's site or LinkedIn could add up to 18 leads at no
   credit cost.
3. **Re-crawl the 98 unreadable sites** with a longer browser wait. It is free, but most are likely dead.

## Files

- Private: `runs-private/security-sweep-2026-12-03/contact_ready.csv`. Columns: segment, company_name, domain,
  buyer_tier, first_name, last_name, title, email, email_status, linkedin_url, acquirer_independent, hiring_sales,
  multi_location, employee_band, pool_query, source, gate_reason. Sorted priority first, then tier.
- Private: `to_verify.csv` (empty), `email_domain_mismatch.csv`, `icp_decisions.json`, `acquirer_review.json`,
  `credit_ledger.json`, `hiring_sales.json`.
- Scripts (committed):
  - `tools/security/sec_gate.py` (US question dropped, acquirer rule);
  - `sec_config.py` (platform list, host matching);
  - `sec_sweep_build.py` (tiers, VALID-only QC, domain proof, flags, CSV);
  - `sec_sweep_stats.py` (these counts).
