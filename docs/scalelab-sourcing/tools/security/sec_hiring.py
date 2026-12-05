"""Security final pass: own-company sales / BD hiring postings (GetLeads jobs enrich). Free (jobs fair-use allowance).

Usage: python3 -I sec_hiring.py <run> --since YYYY-MM-DD [--batch 50]
For every lead domain in <run>/leads.json asks POST /api/v1/jobs/enrich (job_functions ["Sales & Business
Development"], posted_since --since, country US, up to 10 recent postings per company) and saves the answer to
<run>/jobs/batch_<n>.json. Checked on 2026-12-05 with a real call: postings are charged to the jobs fair-use allowance
(200,000 per day), not to plan credits (1,717 before and after). Stops (fail closed) if the plan credit balance drops.
Whether a posting is an in-house role for winning commercial clients is decided later by Jev (sec_score.py).
Prints counts only.
"""
import json
import os
import sys
import time
import urllib.request

RUN, args = sys.argv[1], sys.argv[2:]
SINCE = args[args.index("--since") + 1]
BATCH = int(args[args.index("--batch") + 1]) if "--batch" in args else 50


def gl(path, body=None):
    req = urllib.request.Request("https://app.getleads.io/api/v1/" + path, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", "Authorization": "Bearer proxy-injected"})
    for attempt in range(4):
        try:
            d = json.load(urllib.request.urlopen(req, timeout=120))
            d.pop("product_update", None)
            return d
        except (urllib.error.URLError, TimeoutError):
            time.sleep(5 * (attempt + 1))
    raise SystemExit(f"GetLeads {path}: repeated failures (fail closed)")


def main():
    out = os.path.join(RUN, "jobs")
    os.makedirs(out, exist_ok=True)
    doms = [x["lead"]["domain"] for x in json.load(open(os.path.join(RUN, "leads.json")))]
    c0 = gl("usage/fair-use")["credits_remaining"]
    matched = charged = 0
    for i in range(0, len(doms), BATCH):
        p = os.path.join(out, f"batch_{i // BATCH:03d}.json")
        if os.path.exists(p):
            continue
        r = gl("jobs/enrich", {"companies": doms[i:i + BATCH], "job_functions": ["Sales & Business Development"],
                               "posted_since": SINCE, "country": "US", "status": "any", "include_postings": True,
                               "roles_per_company": 10})
        json.dump(r, open(p, "w"))
        matched += r.get("matched_companies") or 0
        charged += r.get("records_charged") or 0
        c = gl("usage/fair-use")["credits_remaining"]
        if c < c0:
            raise SystemExit(f"plan credits dropped {c0} -> {c}: stopping (fail closed)")
        time.sleep(0.5)
    print(json.dumps({"domains": len(doms), "since": SINCE, "matched_companies_this_run": matched,
                      "postings_charged_to_jobs_allowance": charged, "plan_credits_before": c0,
                      "plan_credits_after": gl("usage/fair-use")["credits_remaining"]}))


if __name__ == "__main__":
    main()
