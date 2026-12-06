# Firecrawl Alexandria connectivity test + CSLB workers' comp check (2026-12-06)

A test to see whether Claude Code can run Firecrawl Alexandria over REST, and whether California CSLB licence records
give workers' comp expiry dates. Counts and percentages only: the repository is public. The raw responses hold
business names, addresses, phones and policy numbers, so they are kept in `runs-private/` only.

## Verdict

- **Claude Code can run Alexandria** over Firecrawl's REST API, with the key from the environment.
- **CSLB does give workers' comp expiry dates:** 10 of 10 sampled Sacramento C-39 roofing licences returned one.

## Rules for this run

| Rule | Held |
|---|---|
| Firecrawl cap 60 credits; 55 planned (11 calls x 5) | 55 charged |
| GetLeads, QuickEnrich, Adyntel, Jev: 0 | 0 |
| No import, queue, send, cap change or deploy; Supabase untouched | Yes |
| Key never printed; data with people's or business details in `runs-private/` only | Yes |

## Step 1: key present

**Yes.** The key is stored on the cloud environment as `FIRE_CRAWL_API_KEY`, with an underscore. `FIRECRAWL_API_KEY`
is not set. The script reads either name.

## Step 2: network (unauthenticated)

| Host | HEAD | GET |
|---|---|---|
| `https://api.firecrawl.dev` | 200 | 200 |
| `https://treg.to` | 200 | 200 |

This environment's network policy is unrestricted, so neither host was blocked.

## Step 3: endpoint used

`POST https://api.firecrawl.dev/v2/scrape`, with these headers:
- `Authorization: Bearer <key>`
- `Content-Type: application/json`
- `x-request-id: <uuid>`, an idempotency key

The body is:

```json
{"alexandria": {"provider": "cslb-ca-gov", "capability": "licenses/get_license", "options": {"license_number": "..."}}}
```

The result is in `data.alexandria[0].data`, and the charge is in `data.creditsCost`.

Sources:
- https://docs.firecrawl.dev/features/alexandria ("Run a tool", the cURL example).
- https://docs.firecrawl.dev/api-reference/v2-openapi.json (schemas `AlexandriaCall` and `AlexandriaScrapeResponse`).

The capability contracts came from Firecrawl's free Alexandria catalogue. The classification value is `C-39`, and the
board echoed it back as "C-39 Roofing".

Script: [`tools/firecrawl/cslb_wc_test.py`](../../tools/firecrawl/cslb_wc_test.py).

## Step 4a: find contractors by location

`licenses/find_contractors_by_location` with `city = Sacramento` and `classification = C-39`. The board's data was
current as of 12/5/2026 4:25 PM Pacific.

| Item | Value |
|---|---|
| Board's count sentence | 114 licensed contractors |
| Rows returned | **25** |
| Fields per row | license_number, business_name, address, city, zip_code, phone, detail_url |

**Note:** the board's grid returned 25 of the 114. The board gives the rows in random order, and the capability has no
paging option. To cover a whole city, run repeated or ZIP-level searches and dedupe. Rows carry no owner name or
email.

## Step 4b: get_license on 10 licences

The 10 licences were a seeded random sample (seed 20261206) of the 25 from step 4a.

| Field | Filled | % |
|---|---|---|
| Licence status | 10/10 | 100% |
| Classifications | 10/10 | 100% |
| Issue / expiry dates | 10/10 | 100% |
| Bond info (surety, bond number) | 10/10 | 100% |
| Workers' comp carrier | 9/10 | 90% |
| Workers' comp policy number | 10/10 | 100% |
| Workers' comp effective date | 10/10 | 100% |
| **Workers' comp EXPIRATION date** | **10/10** | **100%** |
| Exemption flag ("exempt, no employees") | 0/10 | 0% |

Per record, in the field order above (Y = populated):

| # | Fields |
|---|---|
| 1-8, 10 | Y Y Y Y Y Y Y Y n |
| 9 | Y Y Y Y **n** Y Y Y n |

Notes:
- **Record 9 has no carrier:** the board says "An employee service group holds the workers compensation insurance",
  which means a PEO. The policy number and both dates are still given.
- **No exemption in the sample:** none of the 10 is exempt, so the exemption wording was not seen. The board prints its
  workers' comp sentence verbatim in `workers_comp.text`. An exempt licence should show it there, with no carrier or
  dates, but that is not yet verified.
- **All 10 licences are active.**
- **Workers' comp expiry from 2026-12-06:**
  - within 30 days: 2
  - 31 to 90 days: 2
  - 91 to 180 days: 2
  - over 180 days: 4
- **Other fields returned:** workers' comp class codes, a workers' comp history link, a bond history link and a
  complaint disclosure link where there is one.

## Step 4c: credits

| | Projected | Charged (sum of `creditsCost`) |
|---|---|---|
| find_contractors_by_location | 5 | 5 |
| get_license x10 | 50 | 50 |
| **Total** | **55** | **55** (cap 60) |

**Two HTTP 429 responses were not charged.** They came from Firecrawl's rate limit of 11 requests per minute on this
plan:
- The first 429 hit the 11th call, right after 10 calls inside one minute.
- The second came when that call was retried before the window reset.

Each 429 returned `retry_after_seconds`. Nothing executed and `creditsCost` was empty. The script now waits that
long and retries once. The third attempt succeeded, at 5 credits.

**For bulk runs:** pace calls at 10 or fewer per minute on this plan. At 5 credits per licence, 1,000 licences cost
5,000 credits and take about 100 minutes.

## Private files (not in the repo)

`runs-private/firecrawl-test-2026-12-06/`:
- `cslb_raw.json`: every request and full response, including the two 429s.
- `summary.json`: counts and yes/no per record.
