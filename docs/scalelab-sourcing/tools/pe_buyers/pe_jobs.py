"""Step 2 hiring_bd signal from GetLeads job search (free: jobs fair-use budget, 0 plan credits; stops if credits_used).

Usage: python3 -I pe_jobs.py <run_dir>

Open US postings whose title is a business-development / origination / deal-sourcing role and whose description names a
buyer context (private equity, family office, lower middle market, acquisitions). Postings are matched to the universe by
company domain. Writes <run>/jobs/postings.json (public postings) and <run>/jobs/hiring_bd.json {domain: [titles]}.
Prints counts only.
"""
import collections
import json
import os
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import domain, dump_json, load_json  # noqa: E402

RUN = sys.argv[1]
URL = "https://app.getleads.io/api/v1/jobs/search"
QUERIES = {
    "bd_private_equity": {"title_keywords": ["business", "development"], "description_keywords": ["private equity"]},
    "bd_family_office": {"title_keywords": ["business", "development"], "description_keywords": ["family office"]},
    "bd_lower_middle_market": {"title_keywords": ["business", "development"], "description_keywords": ["lower middle market"]},
    "bd_acquisitions": {"title_keywords": ["business", "development"], "description_keywords": ["acquisitions", "portfolio companies"]},
    "origination_private_equity": {"title_keywords": ["origination"], "description_keywords": ["private equity"]},
    "origination_acquisition": {"title_keywords": ["origination"], "description_keywords": ["acquisition"]},
    "deal_sourcing": {"title_keywords": ["deal", "sourcing"]},
    "sourcing_private_equity": {"title_keywords": ["sourcing"], "description_keywords": ["private equity"]},
    "bd_search_fund": {"title_keywords": ["business", "development"], "description_keywords": ["search fund"]},
    "bd_independent_sponsor": {"title_keywords": ["business", "development"], "description_keywords": ["independent sponsor"]},
}


def post(body):
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={"Content-Type": "application/json",
                                                                               "Authorization": "Bearer proxy-injected"})
    err = ""
    for attempt in range(4):
        try:
            d = json.load(urllib.request.urlopen(req, timeout=300))
            break
        except urllib.error.HTTPError as e:
            err = f"HTTP {e.code} {e.read()[:200]!r}"
            if e.code < 500 and e.code != 429:
                raise SystemExit(f"GetLeads jobs search failed: {err}")
            time.sleep(10 * (attempt + 1))
        except (urllib.error.URLError, TimeoutError) as e:
            err = type(e).__name__
            time.sleep(10 * (attempt + 1))
    else:
        raise SystemExit(f"GetLeads jobs search failed ({err}, offset {body.get('offset')}): fail closed")
    if d.get("credits_used"):
        raise SystemExit("jobs search charged plan credits: stopping")
    return d


def main():
    u = load_json(os.path.join(RUN, "universe.json")) or load_json(os.path.join(RUN, "universe_pre.json"))
    doms = {f["domain"] for f in u if f.get("domain")}
    postings, stats = {}, collections.Counter()
    for name, q in QUERIES.items():
        off = 0
        while True:
            d = post(dict(q, country="US", status="open", limit=100, offset=off))
            rows = d.get("data") or []
            stats[f"q:{name}"] += len(rows)
            stats["fair_use_units"] += d.get("records_charged") or len(rows)
            for r in rows:
                k = r.get("linkedin_job_url") or json.dumps([r.get("title"), r.get("company_domain"), r.get("posted_at"), r.get("location")])
                postings[k] = {"query": name, "title": r.get("title"), "company_name": r.get("company_name"),
                               "company_domain": domain(r.get("company_domain")), "posted_at": r.get("posted_at"),
                               "is_open": r.get("is_open"), "location": r.get("location")}
            total = d.get("total_results") or d.get("total") or 0
            off += 100
            if not rows or off >= total or off >= 2000:
                break
            time.sleep(1)
    hits = collections.defaultdict(set)
    for p in postings.values():
        if p["company_domain"] in doms:
            hits[p["company_domain"]].add(p["title"])
    dump_json(list(postings.values()), os.path.join(RUN, "jobs", "postings.json"))
    dump_json({k: sorted(v) for k, v in hits.items()}, os.path.join(RUN, "jobs", "hiring_bd.json"))
    print(json.dumps({"postings": len(postings), "posting_domains": len({p["company_domain"] for p in postings.values()}),
                      "universe_domains_hiring_bd": len(hits), "stats": stats}, indent=1))


if __name__ == "__main__":
    main()
