"""Security sweep: counts for the run report (no names, emails or phones).

Usage: python3 -I sec_sweep_stats.py <run> <pilot_regate_run>
Reads <run>/icp_decisions.json, <pilot_regate_run>/icp_decisions.json, <run>/companies.json, <run>/credit_ledger.json,
<run>/contact_ready.csv, <run>/to_verify.csv, <run>/reveal_plan.json (optional: passes not revealed for budget).
Prints JSON counts only.
"""
import collections
import csv
import json
import os
import sys


def main():
    run, pilot = sys.argv[1], sys.argv[2]
    sweep = json.load(open(os.path.join(run, "icp_decisions.json")))
    pil = json.load(open(os.path.join(pilot, "icp_decisions.json")))
    comps = {c["domain"]: c for c in json.load(open(os.path.join(run, "companies.json")))}
    ledger = json.load(open(os.path.join(run, "credit_ledger.json")))
    ready = list(csv.DictReader(open(os.path.join(run, "contact_ready.csv"), newline="")))
    verify = max(0, sum(1 for _ in open(os.path.join(run, "to_verify.csv"))) - 1)
    plan = json.load(open(os.path.join(run, "reveal_plan.json"))) if os.path.exists(os.path.join(run, "reveal_plan.json")) else {}

    def block(rows, key=None):
        rows = [r for r in rows if key is None or key(r)]
        dec = collections.Counter(r["decision"] for r in rows)
        codes = collections.Counter(f"{r['decision']}:{r['reason_code']}" for r in rows if r["decision"] != "PASS")
        return {"gated": len(rows), "decisions": dict(dec), "pass_rate": round(dec.get("PASS", 0) / max(1, len(rows)), 3),
                "fail_reasons": dict(codes.most_common())}

    out = {
        "sweep_all": block(sweep),
        "sweep_IND": block(sweep, lambda r: comps.get(r["domain"], {}).get("pool_query") == "IND"),
        "sweep_KWX": block(sweep, lambda r: comps.get(r["domain"], {}).get("pool_query") == "KWX"),
        "pilot_regate": block(pil),
        "acquirer_independent_passes": sum(1 for r in sweep + pil if r["decision"] == "PASS" and r.get("acquirer_independent")),
        "credits": {"total": sum(x["credits"] for x in ledger), "by_step": {x["step"]: x["credits"] for x in ledger},
                    "listing": sum(x["credits"] for x in ledger if x["step"].startswith("list_")),
                    "reveals": sum(x["credits"] for x in ledger if x["step"].startswith("reveal_"))},
        "contact_ready": len(ready),
        "contact_ready_by_tier": dict(collections.Counter(r["buyer_tier"] for r in ready)),
        "contact_ready_by_segment": dict(collections.Counter(r["segment"] for r in ready)),
        "contact_ready_by_pool": dict(collections.Counter(r["pool_query"] or "pilot" for r in ready)),
        "contact_ready_acquirer_independent": sum(1 for r in ready if r["acquirer_independent"] == "True"),
        "contact_ready_multi_location": sum(1 for r in ready if r["multi_location"] == "True"),
        "to_verify": verify,
        "passes_not_revealed_budget": len(plan.get("not_revealed", [])),
    }
    out["credits_per_contact_ready"] = round(out["credits"]["total"] / max(1, len(ready)), 2)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
