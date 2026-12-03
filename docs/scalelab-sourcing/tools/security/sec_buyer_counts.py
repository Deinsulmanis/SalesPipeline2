"""Security pilot: free buyer / VALID-email coverage per sample company, from helper count_contacts transcripts.

Buyer groups are the ones in sec_pick.py (T1 owner/president/CEO/founder; T2 VP / director of sales or BD; T3 regional /
branch manager, counted only for multi-location firms; T4 operations manager, counted only for firms in the 11-50 band). Counts are LinkedIn-profile counts for the company domain, current role only.

Usage: python3 -I sec_buyer_counts.py <run> <transcript|dir> [...]
Writes <run>/buyer_counts_all.json and prints counts only (all companies, and by code precheck / gate decision if present).
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "insurance"))
from sec_pick import group_of  # noqa: E402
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
    comp = {c["domain"]: c for c in json.load(open(os.path.join(run, "companies.json")))}

    def summary(doms):
        done = [d for d in doms if len(counts[d]) == 8]
        def has(d, keys):
            return any(counts[d].get(k, 0) > 0 for k in keys)
        def t3ok(d):
            return bool((dec.get(d) or {}).get("multi_location", False))

        def t4ok(d):
            return bool(comp[d].get("band_11_50"))
        return {"companies": len(doms), "fully_counted": len(done),
                "any_profile_T1": sum(has(d, ["T1_any"]) for d in done),
                "buyer_T1_T2": sum(has(d, ["T1_any", "T2_any"]) for d in done),
                "buyer_incl_T3_T4": sum(has(d, ["T1_any", "T2_any"]) or (t3ok(d) and has(d, ["T3_any"])) or (t4ok(d) and has(d, ["T4_any"])) for d in done),
                "valid_T1": sum(has(d, ["T1_valid"]) for d in done),
                "valid_T1_T2": sum(has(d, ["T1_valid", "T2_valid"]) for d in done),
                "valid_incl_T3_T4": sum(has(d, ["T1_valid", "T2_valid"]) or (t3ok(d) and has(d, ["T3_valid"])) or (t4ok(d) and has(d, ["T4_valid"])) for d in done)}
    out = {"all": summary(comps)}
    if dec:
        out["gate_pass"] = summary([d for d in comps if dec.get(d, {}).get("decision") == "PASS"])
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
