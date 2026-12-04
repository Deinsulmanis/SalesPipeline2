"""Security QuickEnrich grow run, Step 4: company-finder checkpoint sample. USES QUICKENRICH CREDITS (1 per row).

Usage: python3 -I qe_cf_sample.py <out_dir> --max-credits 99 --seed <int>

Pool: company finder, home_page_text includes "security guard services" / "security guards" / "security officers" /
"armed guards" / "unarmed guards" / "mobile patrol", country US (2,936 companies on 2026-12-04).

Why a cluster sample: the free plan serves only pages 1-5 of any query and no cursor, so rows past the first 500 of a query
cannot be addressed. Rows are ordered by date / id (the cursor carries a 0 score), not by match strength. The pool is
cut into cells (26 lookup states + rest of US) x (10 size bands) = 270 cells. Cells are taken in seeded random order and
each is pulled whole, until the next cell would cross --max-credits. Empty cells cost nothing. If the last cell does not
fit, only the rows that fit are taken (flagged partial).
Writes <out_dir>/cf_rows.json (company records, no person data) and <out_dir>/cf_sample_meta.json. Counts only on stdout.
"""
import json
import os
import random
import sys
import time
import urllib.error
import urllib.request

OUT = sys.argv[1]
args = sys.argv[2:]
MAX = int(args[args.index("--max-credits") + 1])
SEED = int(args[args.index("--seed") + 1])
URL = "https://app.quickenrich.io/api/companies/company-finder"
BASE = {"home_page_text": {"include": ["security guard services", "security guards", "security officers", "armed guards",
                                       "unarmed guards", "mobile patrol"], "exclude": []},
        "country_code": {"include": ["US"], "exclude": []}}
BANDS = ["< 5", "5 - 19", "20 - 99", "100 - 249", "250 - 499", "500 - 999", "1000 - 4999", "5000 - 9999", ">10000", "Not Available"]
REGIONS = ["AZ", "CA", "CO", "CT", "DC", "FL", "GA", "ID", "IL", "MA", "MD", "MI", "MN", "MO", "NC", "NJ", "NV", "NY", "OH",
           "OR", "PA", "TN", "TX", "UT", "VA", "WA"]


def call(body):
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={
        "Authorization": "Bearer " + os.environ["QUICK_ENRICH_API_KEY"], "Content-Type": "application/json",
        "Accept": "application/json"})
    for attempt in range(4):
        try:
            return json.load(urllib.request.urlopen(req, timeout=90))
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                time.sleep(5 * (attempt + 1))
                continue
            raise SystemExit(f"company finder HTTP {e.code}: {e.read()[:200]!r} (fail closed)")
        except (urllib.error.URLError, TimeoutError):
            time.sleep(5 * (attempt + 1))
    raise SystemExit("company finder: repeated failures (fail closed)")


def main():
    os.makedirs(OUT, exist_ok=True)
    if os.path.exists(os.path.join(OUT, "cf_rows.json")):
        raise SystemExit("cf_rows.json exists: refusing to pull again")
    cells = [(r, b) for r in REGIONS + ["rest"] for b in BANDS]
    random.Random(SEED).shuffle(cells)
    rows, spent, log = [], 0, []
    for r, b in cells:
        left = MAX - spent
        if left <= 0:
            break
        body = dict(BASE, number_of_employees={"include": [b], "exclude": []},
                    region_code={"include": [], "exclude": REGIONS} if r == "rest" else {"include": [r], "exclude": []})
        got, total, page = [], None, 1
        while page <= 5:
            per = min(100, left - len(got))
            if per <= 0:
                break
            d = call(dict(body, page=page, per_page=per))
            meta = d.get("meta") or {}
            data = d.get("data") or []
            used = meta.get("credits_used") or 0
            if used > len(data):
                raise SystemExit(f"charged {used} credits for {len(data)} rows: stopping")
            spent += used
            total = meta.get("total") if total is None else total
            got += data
            time.sleep(0.6)
            if len(got) >= (total or 0) or not data:
                break
            page += 1
        partial = total is not None and len(got) < total
        for x in got:
            x["_cell"] = f"{r}|{b}"
        rows += got
        log.append({"cell": f"{r}|{b}", "total": total, "got": len(got), "partial": partial})
        if partial:
            break
    json.dump(rows, open(os.path.join(OUT, "cf_rows.json"), "w"), indent=1)
    meta = {"seed": SEED, "max_credits": MAX, "credits_spent": spent, "rows": len(rows), "cells_visited": len(log),
            "cells_nonempty": sum(1 for x in log if x["total"]), "partial_cells": sum(1 for x in log if x["partial"]), "log": log}
    json.dump(meta, open(os.path.join(OUT, "cf_sample_meta.json"), "w"), indent=1)
    print(json.dumps({k: v for k, v in meta.items() if k != "log"}))


if __name__ == "__main__":
    main()
