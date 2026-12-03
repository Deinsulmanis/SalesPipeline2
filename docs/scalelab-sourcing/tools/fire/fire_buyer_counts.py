"""Fire pilot: free buyer / VALID-email coverage per sample company, from helper count_contacts transcripts.

Buyer groups are the ones in fire_pick.py (T1 owner/president/CEO/founder; T2 sales/BD leaders + service sales;
T3 GM / branch manager, which counts only for single-location firms when the gate has run). Without gate results T3 is
reported separately. Counts are LinkedIn-profile counts for the company domain, current role only.

Usage: python3 -I fire_buyer_counts.py <run> <transcript|dir> [...]
Writes <run>/buyer_counts_all.json and prints counts only (all companies, and by code precheck / gate decision if present).
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "insurance"))
from fire_pick import group_of  # noqa: E402
from transcripts import calls  # noqa: E402


def main():
    run = sys.argv[1]
    comps = [c["domain"] for c in json.load(open(os.path.join(run, "companies.json")))]
    counts = {d: {} for d in comps}
    for inp, res in calls(sys.argv[2:], "count_contacts"):
        doms = inp.get("domains") or []
        g = group_of(inp)
        if len(doms) != 1 or doms[0] not in counts or not g:
            continue
        n = res.get("total_matching")
        if n is None:
            continue
        counts[doms[0]][g + ("_valid" if inp.get("email_status") == ["VALID"] else "_any")] = int(n)
    json.dump(counts, open(os.path.join(run, "buyer_counts_all.json"), "w"), indent=1)
    dec_path = os.path.join(run, "icp_decisions.json")
    dec = {d["domain"]: d for d in json.load(open(dec_path))} if os.path.exists(dec_path) else {}
    pre = {r["domain"]: r for r in json.load(open(os.path.join(run, "code_precheck.json")))}

    def summary(doms):
        done = [d for d in doms if len(counts[d]) == 6]
        def has(d, keys):
            return any(counts[d].get(k, 0) > 0 for k in keys)
        def t3ok(d):
            return not (dec.get(d) or {}).get("multi_location", False)
        return {"companies": len(doms), "fully_counted": len(done),
                "any_profile_T1": sum(has(d, ["T1_any"]) for d in done),
                "buyer_T1_T2": sum(has(d, ["T1_any", "T2_any"]) for d in done),
                "buyer_incl_T3": sum(has(d, ["T1_any", "T2_any"]) or (t3ok(d) and has(d, ["T3_any"])) for d in done),
                "valid_T1": sum(has(d, ["T1_valid"]) for d in done),
                "valid_T1_T2": sum(has(d, ["T1_valid", "T2_valid"]) for d in done),
                "valid_incl_T3": sum(has(d, ["T1_valid", "T2_valid"]) or (t3ok(d) and has(d, ["T3_valid"])) for d in done)}
    out = {"all": summary(comps),
           "code_not_platform": summary([d for d in comps if not pre.get(d, {}).get("platform_hits")])}
    if dec:
        out["gate_pass"] = summary([d for d in comps if dec.get(d, {}).get("decision") == "PASS"])
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
