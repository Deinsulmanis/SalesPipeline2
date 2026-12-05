"""Security final pass (2026-12-05): build the working set for the send-ready checks. Free, no network.

Usage: python3 -I sec_final_build.py <out_run> <leads.csv> <evidence_run> [<evidence_run> ...]
  <leads.csv>      the combined contact-ready CSV (sweep 212 + new QuickEnrich VALID / VALID_CATCHALL)
  <evidence_run>   run folders holding icp_decisions.json (or a decisions .json file itself) (the gate records with Jev answers); the first record found
                   for a domain wins, so list the newest runs first
Writes <out_run>/leads.json (one row per lead with its gate record), <out_run>/companies.json and
<out_run>/icp_decisions.json (company_icp = PASS for every lead, for adyntel_ads.py). Prints counts only.
"""
import csv
import json
import os
import sys


def main():
    out, leads_csv, runs = sys.argv[1], sys.argv[2], sys.argv[3:]
    os.makedirs(out, exist_ok=True)
    gate = {}
    for r in runs:
        p = r if r.endswith(".json") else os.path.join(r, "icp_decisions.json")  # a run folder or a decisions file
        if not os.path.exists(p):
            continue
        for d in json.load(open(p)):
            if d.get("decision") == "PASS":
                gate.setdefault(d["domain"], dict(d, evidence_run=os.path.basename(r.rstrip("/")).replace(".json", "")))
    leads, missing = [], []
    for row in csv.DictReader(open(leads_csv)):
        g = gate.get(row["domain"])
        if not g:
            missing.append(row["domain"])
        leads.append({"lead": row, "gate": g})
    if missing:
        raise SystemExit(f"{len(missing)} leads have no PASS gate record in the evidence runs: fail closed")
    json.dump(leads, open(os.path.join(out, "leads.json"), "w"), indent=1)
    json.dump([{"domain": x["lead"]["domain"], "company_name": x["lead"]["company_name"]} for x in leads],
              open(os.path.join(out, "companies.json"), "w"), indent=1)
    json.dump([{"domain": x["lead"]["domain"], "company_name": x["lead"]["company_name"], "company_icp": "PASS"}
               for x in leads], open(os.path.join(out, "icp_decisions.json"), "w"), indent=1)
    by = {}
    for x in leads:
        k = x["gate"]["evidence_run"]
        by[k] = by.get(k, 0) + 1
    print(json.dumps({"leads": len(leads), "unique_domains": len({x['lead']['domain'] for x in leads}),
                      "evidence_from": by,
                      "with_jev_answers": sum(1 for x in leads if (x["gate"].get("jev") or {}).get("svc_armed") is not None)}))


if __name__ == "__main__":
    main()
