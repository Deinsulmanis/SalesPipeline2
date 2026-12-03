"""Fire pilot sample (free): which job-board companies are in the GetLeads pool, then the first N members in the seeded
shuffle become the pilot sample.

Pool membership = a per-domain count_companies call (US headquarters, "11 to 50" / "51 to 200", the fire keyword
description query) made by helper agents and read from their transcripts (insurance/transcripts.calls). total_matching > 0
= member (one domain can map to several LinkedIn pages, so the count is not 1).

Usage: python3 -I fire_sample.py <run> <n> <transcript|dir> [...]
Reads <run>/shuffled_domains.json, <run>/jobs_companies.json, optional <run>/prod_matches.json (domains already in
production, from a read-only Supabase query: dropped before sampling).
Writes <run>/pool_membership.json, <run>/companies.json (the sample, gate input) and prints counts.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "insurance"))
from transcripts import calls  # noqa: E402

KW = "fire protection,fire sprinkler,fire sprinklers,fire alarm,fire suppression,backflow"


def main():
    run, n = sys.argv[1], int(sys.argv[2])
    member = {}
    for inp, res in calls(sys.argv[3:], "count_companies"):
        doms = inp.get("domains") or []
        if len(doms) != 1 or inp.get("company_description") != KW or inp.get("company_size") != ["11 to 50", "51 to 200"] \
                or inp.get("headquarters_countries") != ["United States"] or "total_matching" not in res:
            continue
        member[doms[0].lower()] = int(res["total_matching"])
    order = json.load(open(os.path.join(run, "shuffled_domains.json")))
    jobs = {c["domain"]: c for c in json.load(open(os.path.join(run, "jobs_companies.json")))}
    prod = set(json.load(open(os.path.join(run, "prod_matches.json")))) if os.path.exists(os.path.join(run, "prod_matches.json")) else set()
    checked = [d for d in order if d in member]
    members = [d for d in checked if member[d] > 0]
    sample = []
    for d in members:
        if d in prod:
            continue
        if len(sample) < n:
            j = jobs[d]
            sample.append({"domain": d, "company_name": j["names"][0], "job_names": j["names"], "employee_band": "11-200 (GetLeads band)",
                           "source": "getleads_jobs:" + ",".join(j["queries"]), "roles": j["roles"], "pre_gate": None})
    json.dump(member, open(os.path.join(run, "pool_membership.json"), "w"), indent=1)
    json.dump(sample, open(os.path.join(run, "companies.json"), "w"), indent=1)
    multi = sum(1 for d in members if member[d] > 1)
    print(json.dumps({"checked": len(checked), "unchecked_in_order": len(order) - len(checked), "members": len(members),
                      "member_rate": round(len(members) / max(1, len(checked)), 3), "members_with_2plus_pages": multi,
                      "in_production": len(prod & set(members)), "sample": len(sample)}, indent=1))


if __name__ == "__main__":
    main()
