"""Security pilot demand check (free): companies with OPEN sales / business-development / account-executive / appointment-
setter postings whose descriptions mention security guard / officer work, from GetLeads search_jobs (group_by company)
transcripts (insurance/transcripts.calls).

Searches (US, status open, posted since 2026-09-01):
  A job_functions Sales & BD + desc security,guard      B job_functions Sales & BD + desc security,officers
  C job_functions Sales & BD + desc patrol,security     D title business,development + desc security,guard
  E title account,executive + desc security,guard       F title sales + desc security,guard,services
  G title appointment,setter + desc security            H title lead,generation + desc security,guard

Usage: python3 -I sec_demand.py <run> <transcript|dir> [...]
Writes <run>/demand_companies.json [{domain, names, searches, open_roles}] and prints counts. Pool membership of these
domains is checked by the same per-domain count calls as the sample (sec_sample.py membership file).
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "insurance"))
from transcripts import calls  # noqa: E402


def label(inp):
    f = tuple(inp.get("job_functions") or [])
    t = tuple(inp.get("title_keywords") or [])
    dk = tuple(inp.get("description_keywords") or [])
    table = {(("Sales & Business Development",), (), ("security", "guard")): "A", (("Sales & Business Development",), (), ("security", "officers")): "B",
             (("Sales & Business Development",), (), ("patrol", "security")): "C", ((), ("business", "development"), ("security", "guard")): "D",
             ((), ("account", "executive"), ("security", "guard")): "E", ((), ("sales",), ("security", "guard", "services")): "F",
             ((), ("appointment", "setter"), ("security",)): "G", ((), ("lead", "generation"), ("security", "guard")): "H"}
    return table.get((f, t, dk))


def main():
    run = sys.argv[1]
    rows = {}
    per = {}
    for inp, res in calls(sys.argv[2:], "search_jobs"):
        lab = label(inp)
        if not lab or inp.get("group_by") != "company" or not isinstance(res.get("data"), list):
            continue
        for r in res["data"]:
            per[lab] = per.get(lab, 0) + 1
            d = (r.get("company_domain") or "").strip().lower().removeprefix("www.")
            if not d:
                continue
            e = rows.setdefault(d, {"domain": d, "names": [], "searches": [], "open_roles": 0})
            if r.get("company_name") and r["company_name"] not in e["names"]:
                e["names"].append(r["company_name"])
            if lab not in e["searches"]:
                e["searches"].append(lab)
            e["open_roles"] = max(e["open_roles"], int(r.get("open_role_count") or r.get("role_count") or 0))
    json.dump(list(rows.values()), open(os.path.join(run, "demand_companies.json"), "w"), indent=1)
    print(json.dumps({"rows_by_search": dict(sorted(per.items())), "unique_domains": len(rows),
                      "setter_or_leadgen_titles_G_H": sum(1 for e in rows.values() if set(e["searches"]) & {"G", "H"})}, indent=1))


if __name__ == "__main__":
    main()
