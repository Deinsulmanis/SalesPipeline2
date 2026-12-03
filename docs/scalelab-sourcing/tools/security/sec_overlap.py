"""Security pilot overlaps (free, after sec_sample.py has written pool_membership.json):
  - demand check: demand_companies.json (open sales / BD roles mentioning guard work) that are in the pool, and how many
    of those are in production or in the pilot sample;
  - Maps overlap: maps_overlap_domains.json (Maps "Security guard service" rows bought in the pool step) that are in the pool.
A domain is "checked" when its IND count (and KWX count when IND = 0) is in pool_membership.json.

Usage: python3 -I sec_overlap.py <run>
Prints counts (no names).
"""
import json
import os
import sys


def main():
    run = sys.argv[1]
    mem = json.load(open(os.path.join(run, "pool_membership.json")))
    prod = set(json.load(open(os.path.join(run, "prod_domains.json"))))
    sample = {c["domain"] for c in json.load(open(os.path.join(run, "companies.json")))}

    def status(d):
        m = mem.get(d)
        if not m or "IND" not in m or (m["IND"] == 0 and "KWX" not in m):
            return None
        return m["IND"] > 0 or m.get("KWX", 0) > 0

    out = {}
    demand = [e["domain"] for e in json.load(open(os.path.join(run, "demand_companies.json")))]
    chk = [d for d in demand if status(d) is not None]
    memb = [d for d in chk if status(d)]
    out["demand"] = {"domains": len(demand), "checked": len(chk), "in_pool": len(memb),
                     "in_pool_rate": round(len(memb) / max(1, len(chk)), 3),
                     "in_pool_and_production": len(set(memb) & prod), "in_pool_and_sample": len(set(memb) & sample),
                     "in_production_any": len(set(demand) & prod)}
    p = os.path.join(run, "maps_overlap_domains.json")
    if os.path.exists(p):
        maps = json.load(open(p))
        if isinstance(maps, dict):
            maps = maps.get("domains", [])
        chk = [d for d in maps if status(d) is not None]
        memb = [d for d in chk if status(d)]
        out["maps"] = {"domains": len(maps), "checked": len(chk), "in_pool": len(memb), "in_production": len(set(maps) & prod)}
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
