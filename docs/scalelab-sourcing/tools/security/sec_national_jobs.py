"""Security pilot fulfilment signal (c), free: national count of NON-security employers hiring in-house security officers /
guards / loss prevention / security supervisors (posted since 2026-11-03), from GetLeads search_jobs group_by company
transcripts (all pages). Same employer filters as sec_metro_jobs.py (security providers, staffing removed; public bodies
counted separately). Grouped rows carry no location, so this is a national employer count, not a metro list.

Usage: python3 -I sec_national_jobs.py <run> <transcript|dir> [...]
Writes <run>/fulfilment/national_inhouse_security.json (private) and prints counts and the top employers.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "insurance"))
from sec_metro_jobs import PUBLIC, SECURITY, STAFFING  # noqa: E402
from transcripts import calls  # noqa: E402

KW = {("security", "officer"), ("security", "guard"), ("loss", "prevention"), ("security", "supervisor")}


def main():
    run = sys.argv[1]
    totals, rows = {}, {}
    for inp, res in calls(sys.argv[2:], "search_jobs"):
        kw = tuple(inp.get("title_keywords") or [])
        if (kw not in KW or inp.get("group_by") != "company" or inp.get("city") or inp.get("region")
                or inp.get("posted_since") != "2026-11-03" or not isinstance(res.get("data"), list)):
            continue
        q = "+".join(kw)
        totals[q] = max(totals.get(q, 0), int(res.get("total_results") or 0))
        for r in res["data"]:
            name = (r.get("company_name") or "").strip()
            dom = (r.get("company_domain") or "").lower().removeprefix("www.")
            k = dom or name.lower()
            if not k:
                continue
            e = rows.setdefault(k, {"employer": name, "domain": dom, "roles": 0, "open_roles": 0, "queries": []})
            e["roles"] = max(e["roles"], int(r.get("role_count") or 0))
            e["open_roles"] = max(e["open_roles"], int(r.get("open_role_count") or 0))
            if q not in e["queries"]:
                e["queries"].append(q)
    out = {"security_provider": [], "staffing": [], "public": [], "employer": []}
    for e in rows.values():
        t = e["employer"] + " " + e["domain"]
        cls = ("security_provider" if SECURITY.search(t) else "staffing" if STAFFING.search(t)
               else "public" if PUBLIC.search(e["employer"]) else "employer")
        out[cls].append(e)
    for v in out.values():
        v.sort(key=lambda e: -e["roles"])
    os.makedirs(os.path.join(run, "fulfilment"), exist_ok=True)
    json.dump({"totals": totals, **out}, open(os.path.join(run, "fulfilment", "national_inhouse_security.json"), "w"), indent=1)
    emp = out["employer"]
    print(json.dumps({"total_results_by_query": totals, "unique_companies_fetched": len(rows),
                      **{k: len(v) for k, v in out.items()},
                      "employers_with_3plus_roles": sum(1 for e in emp if e["roles"] >= 3),
                      "top_employers": [(e["employer"], e["roles"]) for e in emp[:20]]}, indent=1))


if __name__ == "__main__":
    main()
