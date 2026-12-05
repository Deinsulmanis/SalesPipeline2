# tools/roofing: commercial roofing pilot scripts

Run from the repo root with `python3 -I`. All output goes to `runs-private/<run>/` (gitignored). Shared helpers live one level up (`../jevlib.py`, `../v4config.py`, `../fetch_sites.py`, `../pw_fetch.js`, `../adyntel_ads.py`).

| Order | Script | Cost | Does |
|---|---|---|---|
| 1 | `roof_qe_pull.py` | free | QuickEnrich contact finder pulls P1/P2/P3, sliced to stay under the 500-row free cap |
| 2 | `roof_gl_overlap.py` | free | GetLeads company counts by domain chunk (overlap) |
| 3 | `roof_dedupe.py` | free | Drops production, gov/mil/edu, platform and franchise firms |
| 4 | `roof_sample.py` | free | Seeded samples per pool; prints a read-only production SQL check |
| 5 | `roof_fetch.py` | free | Fetches firm websites (plain, then headless for thin sites) |
| 6 | `roof_gate.py` | Jev | ICP gate → icp_decisions.json |
| 7 | `roof_reveal.py` | QuickEnrich, 1/email found | 50-reveal checkpoint with hard cap and 25% cost stop |
| 8 | `roof_ads.py` + `../adyntel_ads.py` | Adyntel, 1/lookup | Google ads check for PASS firms |
| 9 | `roof_jobs.py` | free (jobs fair-use) | Roofing firms hiring sales/estimators |
| 10 | `roof_storm_metros.py` | free | NOAA SPC hail/wind → storm metros |
| 11 | `roof_buyer_counts.py` | free | GetLeads contact counts for facility/property buyers per metro |
| 12 | `roof_stats.py` | free | Per-pool projection with Wilson CIs → stats.json |
| 13 | `roof_reveal_full.py` | QuickEnrich, 1/email found | Full reveal for every PASS firm (core + mixed): ledger/resume, hard `--cap`, `--max` checkpoint, 25% cost stop, fail closed |
| 14 | `roof_verify_ingest.py` | free (verification is paid at upload, $0.0005/address, GetLeads wallet) | Reads finished GetLeads validation jobs into verification.json |
| 15 | `roof_build_csv.py` | free | Send-ready CSV + held CSV (email status, company association, title, production, duplicates); `--qe-raw <dir>` adds revenue_band, `--archive-small-no-revenue` moves 5-19 band rows with no revenue figure to archive_5_19_no_revenue.csv |

Full run (2026-12-05): `roof_sample.py --n 100000` (whole pools) → `roof_fetch.py` + `../pw_fetch.js` → `roof_gate.py --accept-mixed`
(MIXED firms pass with focus_tag MIXED_COMMERCIAL_RESIDENTIAL) → `roof_reveal_full.py` → GetLeads CSV validation →
`roof_verify_ingest.py` → `roof_build_csv.py --prod-sql` (read-only production check) → `roof_build_csv.py --qe-raw <pilot run> --archive-small-no-revenue`.

Platform, franchise and ownership rules: `roof_config.py`. Never run a paid step without a dry run and an explicit cap.
