"""Commercial roofing pilot: Adyntel Google-ads check on PASS firms (A6). The lookups are done by ../adyntel_ads.py
(unchanged: hard credit cap, balance check before and after, ledger, credentials from env, never printed).

Usage:
  python3 -I roof_ads.py <run> prep --max 100 --seed 20261204   # seeded PASS sample -> <run>/ads_run/icp_decisions.json
  python3 -I ../adyntel_ads.py <run>/ads_run <cap> --platforms google
  python3 -I roof_ads.py <run> stats                             # % with Google ads, per pool (counts only)
An advertiser counts as "runs Google ads" when the US Google Ads Transparency lookup returns at least one ad; "current"
when an ad was last shown within V4_AD_WINDOW_DAYS (30) of the run date.
"""
import datetime
import json
import os
import random
import re
import sys

RUN, CMD = sys.argv[1], sys.argv[2]
OUT = os.path.join(RUN, "ads_run")


def prep():
    mx = int(sys.argv[sys.argv.index("--max") + 1])
    seed = int(sys.argv[sys.argv.index("--seed") + 1])
    dec = [d for d in json.load(open(os.path.join(RUN, "icp_decisions.json"))) if d["decision"] == "PASS"]
    random.Random(f"{seed}-ads").shuffle(dec)
    dec = sorted(dec[:mx], key=lambda d: d["domain"])
    os.makedirs(OUT, exist_ok=True)
    json.dump([{"domain": d["domain"], "pool": d["pool"], "company_icp": "PASS"} for d in dec],
              open(os.path.join(OUT, "icp_decisions.json"), "w"), indent=1)
    print(json.dumps({"pass_firms_sampled": len(dec), "max_lookups_google_only": len(dec)}))


def last_shown(res):
    dates = []
    for ad in (res or {}).get("ads") or []:
        for k in ("last_shown", "last_shown_date", "end_date", "lastShown", "last_seen"):
            v = ad.get(k) if isinstance(ad, dict) else None
            if isinstance(v, str) and re.match(r"\d{4}-\d{2}-\d{2}", v):
                dates.append(v[:10])
    return max(dates) if dates else None


def stats():
    run_day = datetime.date.fromisoformat(os.environ.get("V4_RUN_DATE") or datetime.date.today().isoformat())
    rows = json.load(open(os.path.join(OUT, "icp_decisions.json")))
    by = {}
    for r in rows:
        f = os.path.join(OUT, "ads", f"{r['domain']}.google.json")
        s = by.setdefault(r["pool"], {"looked_up": 0, "with_ads": 0, "current_30d": 0, "no_result_or_error": 0})
        if not os.path.exists(f):
            continue
        s["looked_up"] += 1
        j = json.load(open(f))
        res = j.get("response") if isinstance(j.get("response"), dict) else {}
        n = len(res.get("ads") or []) or (res.get("total_ad_count") or res.get("total_ads") or 0)
        if j["status"] != 200:
            s["no_result_or_error"] += 1
        if n:
            s["with_ads"] += 1
            ls = last_shown(res)
            if ls and (run_day - datetime.date.fromisoformat(ls)).days <= 30:
                s["current_30d"] += 1
    tot = {k: sum(v[k] for v in by.values()) for k in ("looked_up", "with_ads", "current_30d", "no_result_or_error")}
    out = {"by_pool": by, "total": tot, "pct_with_ads": round(100 * tot["with_ads"] / max(tot["looked_up"], 1), 1),
           "pct_current_30d": round(100 * tot["current_30d"] / max(tot["looked_up"], 1), 1)}
    json.dump(out, open(os.path.join(RUN, "ads_stats.json"), "w"), indent=1)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    {"prep": prep, "stats": stats}[CMD]()
