"""Commercial roofing pilot: free QuickEnrich contact-finder pull (B1). 0 credits (checked on every page).

Usage: python3 -I roof_qe_pull.py <run_dir> [P1 P2 ...]      (e.g. runs-private/roofing-pilot-2026-12-04)

US company HQ, has_email=true, title include Owner / CEO / President / Founder, exclude "Vice", employees not "< 5".
Pools (each pulled and reported separately; never blended):
  P1  bio_li (company LinkedIn About) has a commercial roofing phrase (roof_config.P1_TERMS)
  P2  industry_linkedin in roof_config.P2_INDUSTRIES (LinkedIn has no "Roofing" label; see the run report)
  P3  industry_linkedin Construction / Specialty Trade Contractors AND bio_li has "roofing" / "roofer" (optional, for scale)
One contact per company domain (Owner > CEO > President > Founder). The free plan returns at most 5 pages (500 rows) per
query, so a query is split by size band, then state (+ rest of US), then title term, then industry, then About term,
until every slice fits (bio-term slices can overlap; rows are de-duplicated by emp_id).

Writes (private, names inside): <run>/qe_raw_<P>.json, <run>/firms_<P>.json, <run>/pull_slices.json. Prints counts only.
The API key comes from QUICK_ENRICH_API_KEY and is never printed or written.
"""
import collections
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from roof_config import P1_TERMS, P2_INDUSTRIES, P3_INDUSTRIES, P3_TERMS, domain  # noqa: E402

RUN = sys.argv[1]
WANT = sys.argv[2:] or ["P1", "P2"]
URL = "https://app.quickenrich.io/api/employees/contact-finder"
BASE = {
    "title": {"include": ["Owner", "CEO", "President", "Founder"], "exclude": ["Vice"]},
    "country_code": {"include": ["US"], "exclude": []},
    "number_of_employees": {"include": [], "exclude": ["< 5"]},
    "has_email": True,
}
QUERIES = {
    "P1": {"bio_li": {"include": P1_TERMS, "exclude": []}},
    "P2": {"industry_linkedin": {"include": P2_INDUSTRIES, "exclude": []}},
    "P3": {"industry_linkedin": {"include": P3_INDUSTRIES, "exclude": []}, "bio_li": {"include": P3_TERMS, "exclude": []}},
}
RANK = [("owner", re.compile(r"(?i)\bowner\b")), ("ceo", re.compile(r"(?i)\bceo\b|chief executive")),
        ("president", re.compile(r"(?i)\bpresident\b")), ("founder", re.compile(r"(?i)founder"))]
BANDS = ["5 - 19", "20 - 99", "100 - 249", "250 - 499", "500 - 999", "1000 - 4999", "5000 - 9999", ">10000", "Not Available"]
REGIONS = ["AZ", "CA", "CO", "CT", "DC", "FL", "GA", "ID", "IL", "MA", "MD", "MI", "MN", "MO", "NC", "NJ", "NV", "NY", "OH",
           "OR", "PA", "TN", "TX", "UT", "VA", "WA"]
CAP = 500


def post(body):
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={
        "Authorization": "Bearer " + os.environ["QUICK_ENRICH_API_KEY"], "Accept": "application/json",
        "Content-Type": "application/json"})
    for attempt in range(5):
        try:
            return json.load(urllib.request.urlopen(req, timeout=90))
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                time.sleep(5 * (attempt + 1))
                continue
            raise SystemExit(f"contact-finder HTTP {e.code}: {e.read()[:300]!r}")
        except (urllib.error.URLError, TimeoutError):
            time.sleep(5 * (attempt + 1))
    raise SystemExit("contact-finder: repeated failures, stopping (fail closed)")


def page(body, n):
    d = post(dict(body, page=n, per_page=100))
    meta = d.get("meta") or {}
    if meta.get("credits_used"):
        raise SystemExit(f"contact-finder charged credits ({meta['credits_used']}): stopping")
    time.sleep(0.55)
    return d.get("data") or [], meta.get("total") or 0


def slices(body, level):
    if level == 0:
        for b in BANDS:
            yield dict(body, number_of_employees={"include": [b], "exclude": []}), f"band={b}"
    elif level == 1:
        for r in REGIONS:
            yield dict(body, region_code={"include": [r], "exclude": []}), f"region={r}"
        yield dict(body, region_code={"include": [], "exclude": REGIONS}), "region=rest"
    elif level == 2:
        for t in BASE["title"]["include"]:
            yield dict(body, title={"include": [t], "exclude": ["Vice"]}), f"title={t}"
    elif level == 3:  # region_code only accepts 26 lookup states, so the "rest" slice splits by industry, then bio term
        inds = (body.get("industry_linkedin") or {}).get("include") or []
        for i in (inds if len(inds) > 1 else [None]):
            yield (dict(body, industry_linkedin={"include": [i], "exclude": []}) if i else body), f"industry={i or 'all'}"
    elif level == 4:
        terms = (body.get("bio_li") or {}).get("include") or []
        for t in (terms if len(terms) > 1 else [None]):
            yield (dict(body, bio_li={"include": [t], "exclude": []}) if t else body), f"bio={t or 'all'}"


def collect(body, level, label, log):
    first, total = page(body, 1)
    if total <= CAP or level > 4:
        rows = list(first)
        for n in range(2, min(5, -(-total // 100)) + 1):
            rows += page(body, n)[0]
        log.append({"slice": label, "total": total, "got": len(rows), "truncated": total > CAP})
        return rows
    rows = []
    for sub, lab in slices(body, level):
        rows += collect(sub, level + 1, f"{label} {lab}".strip(), log)
    return rows


def rank(title):
    for i, (_, rx) in enumerate(RANK):
        if rx.search(title or ""):
            return i
    return len(RANK)


def main():
    os.makedirs(RUN, exist_ok=True)
    lp = os.path.join(RUN, "pull_slices.json")
    log_all = json.load(open(lp)) if os.path.exists(lp) else {}
    out_stats = {}
    for tag in WANT:
        log = []
        rows, seen = [], set()
        for r in collect(dict(BASE, **QUERIES[tag]), 0, tag, log):
            k = r.get("emp_id") or (r.get("employee_linkedin"), r.get("company_url"))
            if k not in seen:
                seen.add(k)
                rows.append(r)
        json.dump(rows, open(os.path.join(RUN, f"qe_raw_{tag}.json"), "w"), indent=1)
        firms = {}
        for r in rows:
            d = domain(r.get("company_url"))
            if d and r.get("has_email"):
                firms.setdefault(d, []).append(r)
        out = []
        for d, cs in firms.items():
            best = sorted(cs, key=lambda c: (rank(c.get("title")), (c.get("title") or "").lower()))[0]
            rk = rank(best.get("title"))
            out.append({"domain": d, "pool": tag, "company_name": best.get("company_name"), "company_url": best.get("company_url"),
                        "employee_count": best.get("employee_count") or "Not Available", "industry": best.get("industry"),
                        "region_code": best.get("region_code"), "city": best.get("city"), "company_linked": best.get("company_linked"),
                        "buyer_rank": RANK[rk][0] if rk < 4 else "other",
                        "contact": {k: best.get(k) for k in ("emp_id", "first_name", "last_name", "title", "employee_linkedin", "email_domain")},
                        "n_contacts": len(cs)})
        json.dump(sorted(out, key=lambda x: x["domain"]), open(os.path.join(RUN, f"firms_{tag}.json"), "w"), indent=1)
        log_all[tag] = log
        out_stats[tag] = {"rows": len(rows), "unique_firms": len(out), "truncated_slices": sum(x["truncated"] for x in log),
                          "slices": len(log), "size_mix": collections.Counter(f["employee_count"] for f in out).most_common(),
                          "industry_top": collections.Counter(f["industry"] for f in out).most_common(8),
                          "buyer_rank": collections.Counter(f["buyer_rank"] for f in out).most_common()}
    json.dump(log_all, open(lp, "w"), indent=1)
    print(json.dumps(out_stats, indent=1))


if __name__ == "__main__":
    main()
