"""Security pilot sample (free): which job-board companies are in the GetLeads pool, then the first N members in the seeded
shuffle (minus production domains) become the pilot sample.

Pool = union of two per-domain count_companies queries (US headquarters, bands 11-1,000), made by helper agents and read
from their transcripts (insurance/transcripts.calls):
  IND  industries ["Security and Investigations"]
  KWX  company_description PHRASES, exclude_industries ["Security and Investigations"]
Size flags (members only): a per-domain count with company_size ["11 to 50"] (ops-manager buyer rule) and ["501 to 1000"]
(the over-500 flag); US HQ, no other filter. total_matching > 0 = yes.

Usage: python3 -I sec_sample.py <run> <n> <transcript|dir> [...]
Reads <run>/shuffled_domains.json, <run>/jobs_companies.json, <run>/prod_domains.json (read-only Supabase export of
outreach_leads website + email domains; the LinkedIn queue joins to it by lead_id).
Writes <run>/pool_membership.json, <run>/companies.json and prints counts.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "insurance"))
from transcripts import calls  # noqa: E402

IND = ["Security and Investigations"]
BANDS = ["11 to 50", "51 to 200", "201 to 500", "501 to 1000"]
PHRASES = "security guard,security guards,security officers,security officer,guard services,security patrol,mobile patrol"


def main():
    run, n = sys.argv[1], int(sys.argv[2])
    mem = {}
    for inp, res in calls(sys.argv[3:], "count_companies"):
        doms = inp.get("domains") or []
        if len(doms) != 1 or inp.get("headquarters_countries") != ["United States"] or "total_matching" not in res:
            continue
        d, cnt = doms[0].lower(), int(res["total_matching"])
        e = mem.setdefault(d, {})
        if inp.get("company_size") == BANDS and inp.get("industries") == IND and not inp.get("company_description"):
            e["IND"] = cnt
        elif inp.get("company_size") == BANDS and inp.get("company_description") == PHRASES and inp.get("exclude_industries") == IND:
            e["KWX"] = cnt
        elif inp.get("company_size") == ["11 to 50"] and not inp.get("industries") and not inp.get("company_description"):
            e["b11_50"] = cnt
        elif inp.get("company_size") == ["501 to 1000"] and not inp.get("industries") and not inp.get("company_description"):
            e["b501_1000"] = cnt
    order = json.load(open(os.path.join(run, "shuffled_domains.json")))
    jobs = {c["domain"]: c for c in json.load(open(os.path.join(run, "jobs_companies.json")))}
    prod = set(json.load(open(os.path.join(run, "prod_domains.json"))))
    checked = [d for d in order if d in mem and ("IND" in mem[d] and (mem[d]["IND"] > 0 or "KWX" in mem[d]))]
    members = [d for d in checked if mem[d].get("IND", 0) > 0 or mem[d].get("KWX", 0) > 0]
    sample = []
    for d in members:
        if d in prod or len(sample) >= n:
            continue
        j = jobs[d]
        m = mem[d]
        sample.append({"domain": d, "company_name": j["names"][0], "job_names": j["names"], "source": "getleads_jobs:" + ",".join(j["queries"]),
                       "pool_query": "IND" if m.get("IND", 0) > 0 else "KWX", "roles": j["roles"],
                       "band_11_50": (m["b11_50"] > 0) if "b11_50" in m else None,
                       "band_501_1000": (m["b501_1000"] > 0) if "b501_1000" in m else None,
                       "employee_band": "11-1,000 (GetLeads band)", "pre_gate": None})
    json.dump(mem, open(os.path.join(run, "pool_membership.json"), "w"), indent=1)
    json.dump(sample, open(os.path.join(run, "companies.json"), "w"), indent=1)
    print(json.dumps({"checked": len(checked), "members": len(members), "member_rate": round(len(members) / max(1, len(checked)), 3),
                      "members_IND": sum(1 for d in members if mem[d].get("IND", 0) > 0),
                      "members_KWX_only": sum(1 for d in members if not mem[d].get("IND", 0) > 0),
                      "members_in_production": len(prod & set(members)), "sample": len(sample),
                      "sample_band_flags_missing": sum(1 for s in sample if s["band_11_50"] is None or s["band_501_1000"] is None),
                      "sample_11_50": sum(1 for s in sample if s["band_11_50"]), "sample_501_1000": sum(1 for s in sample if s["band_501_1000"])}, indent=1))


if __name__ == "__main__":
    main()
