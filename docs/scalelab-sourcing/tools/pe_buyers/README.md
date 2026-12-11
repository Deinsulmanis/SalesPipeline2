# tools/pe_buyers: ScaleLab PE buyers v1 (broad list)

ScaleLab niche: US buyers of private companies (PE funds, independent sponsors, family offices, holdcos/search funds),
≤200 staff, control/majority acquirers. Separate from Industrial Staffing V4, Commercial Roofing and Jole: never mix data,
suppressions, senders or copy.

Run from the repo root with `python3 -I`. **All output goes to `runs-private/pe-buyers-v1/` (gitignored).** Nothing here
writes to Supabase, imports, queues or sends. The repo is public: never commit names, emails, phones, keys or prospect data.

| Order | Script | Cost | Does |
|---|---|---|---|
| 0 | download (see below) | free | SEC monthly adviser roster CSVs, ADV filing data part1/part2 zips, Form D quarterly data sets, EDGAR daily form indexes |
| 1 | `pe_adv.py` | free | Form ADV: US-HQ advisers with PE funds; per-fund size from Schedule D 7.B.1 (bulk data to 2024-12-31) or total GAV / fund count; websites from the roster plus Schedule D 1.I; exclusions: non-US HQ, >200 staff (5A), any PE fund >$1B GAV, fund-of-funds only, wealth manager (5D individual clients >50 and 5G financial planning) |
| 2 | `pe_edgar_d.py` | free | Form D XMLs for filings newer than the latest quarterly data set (8 req/s, generic User-Agent) |
| 3 | `pe_formd.py` | free | Form D "Private Equity Fund" offerings in the last 24 months, US issuers; fund→adviser match (Schedule D fund name, name stem, shared related persons); unmatched funds clustered into sponsors |
| 4 | `pe_qe.py pull` | free (credits_used checked on every page) | QuickEnrich contact finder: bio_li keyword pools (family office, holding company, independent sponsor, search fund, lower middle market, buyout, recapitalization), US, ≤249 staff or n/a, ICP titles |
| 5 | `pe_universe.py pre` | free | Merge sources, carry exclusions, list firms with no domain (`to_resolve.json`) |
| 6 | `pe_qe.py resolve` | free | Domain for firms with none: company_name phrase query; accepted on a Form D person match, else a unique exact core name (same state first) |
| 7 | `pe_universe.py post` | free | Apply resolved domains, dedupe by domain → `universe.json` |
| 8 | `pe_sites.py` | free | Homepage + up to 3 pages per kept domain → `sitecache/` |
| 9 | `pe_classify.py` | free (rules, no model) | Segment, text exclusions (venture/growth-minority/real estate/credit/FoF/wealth/sell-side/operating company), signals, tier. Firms found only by QuickEnrich keyword (no SEC filing) must also show first-person buyer language on their own site (portfolio companies, "we acquire", acquisition criteria, PE / independent sponsor / search fund terms) or they are held out |
| 10 | `pe_jobs.py` | free (GetLeads jobs fair use, 0 plan credits) | Open BD / origination / deal-sourcing postings → hiring_bd |
| 11 | `pe_qe.py contacts` / `signals` | free | ICP-title contacts per kept domain (has_email flags); QuickEnrich hiring_for and "M&A" press flags |
| 12 | `pe_dryrun.py` | free | Seeded ≥50 samples per source and source×segment, projections, pilot plan |
| 13 | `pe_report.py` | free | Counts-only markdown tables for the run report (no names, emails or domains) |
| 14 | `pe_icp_review.py` + `pe_sites_deep.py` (+ `pe_qe.py contacts-all`, `build --all-title`) | free (local evidence; per-firm review by a model with a fixed rubric) | fit / not_fit / unsure and segment per enrichable firm; unsure firms get up to 6 more site pages and a second look; only "fit" firms are ever revealed. `pilot` seeds ≥50 fit firms per source |
| 15 | `pe_reveal.py` | **paid, owner approval only** | Pilot / tier reveals with the first-spend, hard-cap and 1.25x cost-stop guards; plans only without `--execute`. `--stage fill` (after step 18) tries the next buyer-role contacts at fit firms with fewer than 2 contact-ready leads; `--pull-fill-contacts` (free) first pulls every title for those firms, because the contact finder's own title filter misses wordings such as "Founding Partner". QuickEnrich answers `<name>@n/a` (free) when it has no address: that is "not found" |
| 16 | `pe_verify.py` | **paid (GetLeads wallet), owner approval only** | Free quote, then one bulk job; skips addresses already verified; `recheck` for greylisted / temp_error |
| 17 | `pe_alias.py` | free | Email domain ≠ firm domain: same firm only when one site redirects to the other, the firm's own site shows addresses at that domain, the email domain's site links to or names the firm, or one is a subdomain; otherwise another company (portfolio company, new employer). `--recheck` looks again at unconfirmed pairs |
| 18 | `pe_leads.py` | free | Contact-ready rule (fit firm, work email of this person at the firm, buyer-role title per `pe_qe.title_role_ok`, one row per address, VALID or catch-all), max 2 per firm (a firm's linked website and email domains count as one firm), `leads.csv`, `checkpoint.json` with cost per contact-ready lead against the 1.25x ceiling |

Steps 9–11 loop: classify → contacts/signals → classify again.

**Paid steps (owner approval and a cap first):** QuickEnrich reveal `GET /api/employees/search` (1 credit per email
found, 0 when not found; billing is "1 credit = 1 contact with email and/or phone"); GetLeads email verification
($0.0005 per address, wallet). Company finder (`POST /api/companies/company-finder`) costs 1 credit per company returned
and is not used. Never use Apollo.

Downloads (public, free; SEC fair access: ≤10 requests/second, a generic User-Agent is enough):
- `https://www.sec.gov/help/foiadocsinvafoiahtm.html` → latest `iaMMDDYY.zip` and `iaMMDDYY-exempt.zip`
- `https://www.sec.gov/foia-services/frequently-requested-documents/form-adv-data` → `adv-filing-data-20111105-20241231-part1.zip`, `-part2.zip`
  (extract `IA_ADV_Base_A_*`, `ERA_ADV_Base_*`, `*_Schedule_D_7B1_2*`, `*_Schedule_D_1I_*`)
- `https://www.sec.gov/data-research/sec-markets-data/form-d-data-sets` → quarterly `YYYYqN_d.zip`
- `https://www.sec.gov/Archives/edgar/daily-index/YYYY/QTRn/form.YYYYMMDD.idx` for the newest quarter
