"""Commercial roofing pilot: seeded random gate samples per pool (B4 input). Free.

Usage: python3 -I roof_sample.py <run> --n 80 --seed 20261204 [--n-pool P1=120,P3x=200] [--prod-sql]

--n-pool raises N for single pools. random.sample with the same seed keeps the first picks, so a larger N extends the
sample (checked: the script stops if the earlier companies.json is not a prefix of the new one).

Pools are sampled separately, never blended:
  P1   firms_P1_deduped.json (commercial-roofing phrases in the LinkedIn About)
  P2   firms_P2_deduped.json (industry "Building Structure and Exterior Contractors")
  P3x  firms_P3_deduped.json minus every P1 / P2 domain (the incremental part of the scale pool)
Firms in QuickEnrich bands 1000-4999 / 5000-9999 / >10000 stay in the sample and get pre_gate REJECT/OUT_OF_SIZE
(the ICP ceiling is 1,000 staff), so the measured pass rate applies to the whole pool.
--prod-sql prints a read-only SQL query that returns which sampled domains are already in outreach_leads (paste the
result into <run>/prod_hits.json, then rerun roof_dedupe.py and this script: drops are replaced by the next seeded firm).
Writes <run>/companies.json (gate input) and <run>/sample_meta.json.
"""
import json
import os
import random
import sys

RUN = sys.argv[1]
args = sys.argv[2:]
N = int(args[args.index("--n") + 1])
SEED = int(args[args.index("--seed") + 1])
NPOOL = dict((kv.split("=")[0], int(kv.split("=")[1])) for kv in args[args.index("--n-pool") + 1].split(",")) if "--n-pool" in args else {}
BIG = {"1000 - 4999", "5000 - 9999", ">10000"}


def load(p):
    return json.load(open(os.path.join(RUN, f"firms_{p}_deduped.json")))


def main():
    p1, p2, p3 = load("P1"), load("P2"), load("P3")
    seen = {f["domain"] for f in p1} | {f["domain"] for f in p2}
    pools = {"P1": p1, "P2": p2, "P3x": [f for f in p3 if f["domain"] not in seen]}
    out, meta = [], {"seed": SEED, "n": {k: NPOOL.get(k, N) for k in pools}, "pool_sizes": {k: len(v) for k, v in pools.items()}}
    prev_path = os.path.join(RUN, "companies.json")
    prev = json.load(open(prev_path)) if os.path.exists(prev_path) else []
    for k, v in pools.items():
        rng = random.Random(f"{SEED}-{k}")
        pick = rng.sample(sorted(v, key=lambda f: f["domain"]), min(NPOOL.get(k, N), len(v)))
        old = [c["domain"] for c in prev if c["pool"] == k]
        if [f["domain"] for f in pick[:len(old)]] != old[:len(pick)]:
            raise SystemExit(f"{k}: the new sample does not extend the earlier one (seed / pool changed): stopping")
        for f in pick:
            out.append({"domain": f["domain"], "company_name": f["company_name"], "pool": k, "employee_band": f["employee_count"],
                        "industry": f.get("industry"), "region_code": f.get("region_code"), "email_domain": f["contact"].get("email_domain"),
                        "pre_gate": "REJECT/OUT_OF_SIZE" if f["employee_count"] in BIG else None,
                        "pre_reason": f"QuickEnrich band {f['employee_count']} is over the 1,000-staff ceiling" if f["employee_count"] in BIG else None})
    json.dump(out, open(os.path.join(RUN, "companies.json"), "w"), indent=1)
    json.dump(meta, open(os.path.join(RUN, "sample_meta.json"), "w"), indent=1)
    print(json.dumps(meta))
    if "--prod-sql" in args:
        new = [c for c in out if c["domain"] not in {x["domain"] for x in prev}] or out
        doms = sorted({c["domain"] for c in new} | {(c["email_domain"] or "").lower() for c in new} - {""})
        arr = ",".join("'" + d.replace("'", "") + "'" for d in doms)
        print("with x as (select lower(regexp_replace(regexp_replace(coalesce(website,''),'^https?://(www\\.)?',''),'[/?:].*$','')) w, "
              "lower(split_part(coalesce(email_normalized,email,''),'@',2)) e from outreach_leads) "
              f"select string_agg(distinct d, ',') hits from unnest(array[{arr}]) d where exists (select 1 from x where x.w = d or x.e = d)")


if __name__ == "__main__":
    main()
