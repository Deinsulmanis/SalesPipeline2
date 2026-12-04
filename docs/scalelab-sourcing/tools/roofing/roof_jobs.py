"""Commercial roofing pilot: BD-hiring signal (A2). GetLeads job search: free (jobs fair-use budget, 0 credits).

Usage: python3 -I roof_jobs.py <run>
US postings opened since the run date minus 90 days (status any), for estimator / roofing sales / sales at commercial
roofing / business development /
account manager roles that mention roofing. Recruiters and staffing firms are dropped; a hiring company counts as a
roofing company when its name or domain says roof, or its domain is in the QuickEnrich pools (P1/P2/P3).
Writes <run>/jobs_postings.json (postings, public data) and <run>/jobs_stats.json (counts). Prints counts only.
"""
import collections
import datetime
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from roof_config import platform_hits  # noqa: E402

RUN = sys.argv[1]
URL = "https://app.getleads.io/api/v1/jobs/search"
RUN_DAY = datetime.date.fromisoformat(os.environ.get("V4_RUN_DATE") or datetime.date.today().isoformat())
SINCE = (RUN_DAY - datetime.timedelta(days=90)).isoformat()
QUERIES = {
    "estimator": {"title_keywords": ["estimator"], "description_keywords": ["roofing"]},
    "roofing_estimator": {"title_keywords": ["roofing", "estimator"]},
    "sales_commercial": {"title_keywords": ["sales"], "description_keywords": ["commercial", "roofing"]},
    "roofing_sales": {"title_keywords": ["roofing", "sales"]},
    "business_development": {"title_keywords": ["business", "development"], "description_keywords": ["roofing"]},
    "account_manager": {"title_keywords": ["account", "manager"], "description_keywords": ["roofing"]},
}
STAFFING = re.compile(r"(?i)staffing|recruit|talent|search|jobot|cybercoders|gpac|headhunt|placement|personnel|employment|"
                      r"careers?\b|hiring|workforce|manpower|robert half|kforce|aerotek|w3global|teksky|tiello|tietalent|"
                      r"steven ?douglas|kensington|resources group|consultants|partners group|tecta.*recruit")
BD_ROLE = re.compile(r"(?i)estimat|sales|business development|account (manager|executive)|\bbd\b|business developer|"
                     r"inspector.*sales|outside sales|territory")


def post(body):
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={"Content-Type": "application/json",
                                                                               "Authorization": "Bearer proxy-injected"})
    for attempt in range(4):
        try:
            d = json.load(urllib.request.urlopen(req, timeout=300))
            break
        except (urllib.error.URLError, TimeoutError) as e:
            err = f"{type(e).__name__} {getattr(e, 'code', '')}"
            time.sleep(10 * (attempt + 1))
    else:
        raise SystemExit(f"GetLeads jobs search failed ({err}, offset {body.get('offset')}): fail closed")
    if d.get("credits_used"):
        raise SystemExit("jobs search charged credits: stopping")
    return d


def main():
    pool = set()
    for p in ("P1", "P2", "P3"):
        f = os.path.join(RUN, f"firms_{p}.json")
        if os.path.exists(f):
            pool |= {x["domain"] for x in json.load(open(f))}
    posts, per_q = {}, {}
    for tag, q in QUERIES.items():
        off, got = 0, 0
        while True:
            d = post(dict(q, country="US", posted_since=SINCE, status="any", limit=100, offset=off))
            rows = d.get("data") or []
            for r in rows:
                k = (r.get("company_domain") or r.get("company_name") or "", r.get("title"), r.get("location"), (r.get("posted_at") or "")[:10])
                e = posts.setdefault(k, dict(r, queries=[]))
                e["queries"] = sorted(set(e["queries"]) | {tag})
            got += len(rows)
            off += 100
            if len(rows) < 100 or off >= (d.get("total_results") or 0):
                per_q[tag] = d.get("total_results")
                break
    rows = list(posts.values())
    comp = collections.defaultdict(lambda: {"postings": 0, "commercial": 0, "bd_role": 0, "roofing": False, "staffing": False, "platform": []})
    for r in rows:
        name, dom = r.get("company_name") or "", (r.get("company_domain") or "").lower()
        key = dom or name.lower()
        if not key:
            continue
        c = comp[key]
        c["postings"] += 1
        text = (r.get("title") or "") + " " + (r.get("description") or "")
        c["commercial"] += bool(re.search(r"(?i)\bcommercial\b", text))
        c["bd_role"] += bool(BD_ROLE.search(r.get("title") or ""))
        c["staffing"] = c["staffing"] or bool(STAFFING.search(name + " " + dom))
        c["roofing"] = c["roofing"] or bool(re.search(r"(?i)roof", name + " " + dom)) or dom in pool
        c["platform"] = sorted(set(c["platform"]) | set(platform_hits(name, "", [dom] if dom else [])))
        c["in_pool"] = dom in pool
    roof = {k: v for k, v in comp.items() if v["roofing"] and not v["staffing"] and v["bd_role"]}
    indep = {k: v for k, v in roof.items() if not v["platform"]}
    stats = {"since": SINCE, "postings_unique": len(rows), "api_totals_per_query": per_q,
             "hiring_companies_all": len(comp), "staffing_or_recruiters_dropped": sum(v["staffing"] for v in comp.values()),
             "roofing_companies_hiring_bd": len(roof), "of_which_commercial_in_title_or_description": sum(1 for v in roof.values() if v["commercial"]),
             "roofing_companies_independent": len(indep), "independent_with_commercial": sum(1 for v in indep.values() if v["commercial"]),
             "independent_in_quickenrich_pools": sum(1 for v in indep.values() if v.get("in_pool")),
             "platforms_hiring": sorted({p for v in roof.values() for p in v["platform"]}),
             "postings_at_roofing_companies": sum(v["postings"] for v in roof.values())}
    json.dump(rows, open(os.path.join(RUN, "jobs_postings.json"), "w"), indent=1)
    json.dump(stats, open(os.path.join(RUN, "jobs_stats.json"), "w"), indent=1)
    print(json.dumps(stats, indent=1))


if __name__ == "__main__":
    main()
