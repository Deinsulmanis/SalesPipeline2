"""Fire pilot discovery (free): companies hiring for fire-protection field roles, from GetLeads search_jobs (group_by company)
results read out of transcripts (insurance/transcripts.calls), so nothing is retyped.

Queries (title_keywords, US, status any, posted since 2026-06-01): sprinkler; fire+alarm; fire+inspector; fire+technician;
fire+extinguisher; backflow; fire+protection; suppression.

Drops (name / domain rules, free): no domain; non-US country-code TLDs; staffing / recruiting firms (they are the staffing
campaign's prospects, never this one's); public bodies, schools, fire departments and academies; obvious non-fire giants.
Platforms are NOT dropped here: the size filter and the gate measure them.

Usage: python3 -I fire_jobs_discover.py <run> <transcript|dir> [...]
Writes <run>/jobs_companies.json [{domain, names, slugs, roles, queries}] and prints counts.
"""
import collections
import json
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "insurance"))
from transcripts import calls  # noqa: E402

STAFFING = re.compile(r"(?i)staff|recruit|placement|personnel|talent|jobot|gpac|cybercoders|appleone|actalent|wilson ?hr|employment|"
                      r"search group|executive search|headhunt|manpower|aerotek|kforce|randstad|adecco|kelly services|insight global|hire")
PUBLIC = re.compile(r"(?i)\b(department|county|city of|state of|commonwealth|government|university|college|school|academy|"
                    r"fire (district|dept|rescue)|volunteer fire|authority|hospital|health system|army|navy|air force|federal)\b")
GIANTS = {"tesla.com", "amazon.com", "walmart.com", "ferguson.com", "johnsoncontrols.com", "siemens.com", "cintas.com", "emcorgroup.com",
          "honeywell.com", "carrier.com", "abm.com", "cbre.com", "jll.com", "us.af.mil", "usajobs.gov"}
OK_TLD = re.compile(r"\.(com|net|org|us|biz|co|info|io|pro|llc|services|fire|solutions|systems|company|inc)$")


def main():
    run = sys.argv[1]
    rows = collections.OrderedDict()
    drops = collections.Counter()
    qcount = collections.Counter()
    for inp, res in calls(sys.argv[2:], "search_jobs"):
        if (inp.get("group_by") != "company") or not isinstance(res.get("data"), list):
            continue
        q = "+".join(inp.get("title_keywords") or []) or "?"
        for r in res["data"]:
            qcount[q] += 1
            d = (r.get("company_domain") or "").strip().lower().removeprefix("www.")
            name = (r.get("company_name") or "").strip()
            if not d:
                drops["no_domain"] += 1
                continue
            e = rows.setdefault(d, {"domain": d, "names": [], "slugs": [], "roles": 0, "queries": []})
            if name and name not in e["names"]:
                e["names"].append(name)
            if r.get("company_linkedin_slug") and r["company_linkedin_slug"] not in e["slugs"]:
                e["slugs"].append(r["company_linkedin_slug"])
            e["roles"] = max(e["roles"], int(r.get("role_count") or 0))
            if q not in e["queries"]:
                e["queries"].append(q)
    keep = []
    for d, e in rows.items():
        nm = " ".join(e["names"])
        if not OK_TLD.search(d):
            drops["non_us_tld"] += 1
        elif d in GIANTS:
            drops["giant_non_fire"] += 1
        elif STAFFING.search(nm) or STAFFING.search(d.split(".")[0]):
            drops["staffing_recruiting"] += 1
        elif PUBLIC.search(nm) or d.endswith((".gov", ".edu", ".mil")):
            drops["public_school"] += 1
        else:
            keep.append(e)
    json.dump(keep, open(os.path.join(run, "jobs_companies.json"), "w"), indent=1)
    print(json.dumps({"rows_by_query": qcount, "unique_domains": len(rows), "drops": drops, "kept": len(keep)}, indent=1))


if __name__ == "__main__":
    main()
