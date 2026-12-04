"""Security QuickEnrich test: free contact-finder pull (Step 1).

Usage: python3 -I qe_pull.py <run_dir>          (e.g. runs-private/security-qe-test-2026-12-04)

QuickEnrich contact-finder is a free discovery endpoint (credits_used 0; no email or phone values). Three queries, US
company HQ, has_email=true, title include Owner / CEO / President / Founder, exclude "Vice", employees not "< 5":
  A  bio_li (company LinkedIn About) has a guard / patrol phrase
  B  industry_linkedin = "Security Guards and Patrol Services"
  C  industry_linkedin = "Security and Investigations"
Union, one contact per company domain (Owner > CEO > President > Founder), each firm tagged with its sources.

Profile "grow" (--profile grow, 2026-12-04 grow run): titles add General Manager / Managing Partner / Principal /
Managing Director, NO has_email filter (each contact keeps its has_email flag; a firm prefers a contact with an email),
and query D = new guard phrases in bio_li. Buyer order: Owner > CEO > President > Founder > Managing Partner >
Managing Director > General Manager > Principal.

Writes (private, names inside): <run>/qe_raw_<tag>.json, <run>/firms.json. Prints counts only.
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

RUN = sys.argv[1]
PROFILE = sys.argv[sys.argv.index("--profile") + 1] if "--profile" in sys.argv else "test"
URL = "https://app.quickenrich.io/api/employees/contact-finder"
BASE = {
    "title": {"include": ["Owner", "CEO", "President", "Founder"], "exclude": ["Vice"]},
    "country_code": {"include": ["US"], "exclude": []},
    "number_of_employees": {"include": [], "exclude": ["< 5"]},
    "has_email": True,
}
QUERIES = {
    "A": {"bio_li": {"include": ["security guard", "security officers", "guard services", "mobile patrol", "security patrol",
                                 "armed security", "unarmed security"], "exclude": []}},
    "B": {"industry_linkedin": {"include": ["Security Guards and Patrol Services"], "exclude": []}},
    "C": {"industry_linkedin": {"include": ["Security and Investigations"], "exclude": []}},
}
RANK = [("owner", re.compile(r"(?i)\bowner\b")), ("ceo", re.compile(r"(?i)\bceo\b|chief executive")),
        ("president", re.compile(r"(?i)\bpresident\b")), ("founder", re.compile(r"(?i)founder"))]
if PROFILE == "grow":
    BASE = {
        "title": {"include": ["Owner", "CEO", "President", "Founder", "General Manager", "Managing Partner", "Principal",
                              "Managing Director"], "exclude": ["Vice"]},
        "country_code": {"include": ["US"], "exclude": []},
        "number_of_employees": {"include": [], "exclude": ["< 5"]},
    }
    QUERIES = dict(QUERIES, D={"bio_li": {"include": ["security services company", "patrol services", "fire watch",
                                                      "loss prevention officers", "uniformed security"], "exclude": []}})
    RANK += [("managing_partner", re.compile(r"(?i)managing partner")), ("managing_director", re.compile(r"(?i)managing director")),
             ("general_manager", re.compile(r"(?i)general manager")), ("principal", re.compile(r"(?i)\bprincipal\b"))]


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


BANDS = ["5 - 19", "20 - 99", "100 - 249", "250 - 499", "500 - 999", "1000 - 4999", "5000 - 9999", ">10000", "Not Available"]
# region_code values the API accepts (GET /api/lookups/region-codes); "rest" = every other US state (exclude all of these)
REGIONS = ["AZ", "CA", "CO", "CT", "DC", "FL", "GA", "ID", "IL", "MA", "MD", "MI", "MN", "MO", "NC", "NJ", "NV", "NY", "OH",
           "OR", "PA", "TN", "TX", "UT", "VA", "WA"]
CAP = 500  # free plan: 5 pages x 100, no cursor


def page(body, n, per_page=100):
    d = post(dict(body, page=n, per_page=per_page))
    meta = d.get("meta") or {}
    if meta.get("credits_used"):
        raise SystemExit(f"contact-finder charged credits ({meta['credits_used']}): stopping")
    time.sleep(0.55)  # 120 req/min limit
    return d.get("data") or [], meta.get("total") or 0


def slices(body, level):
    """Split a query until each slice has <= CAP rows: size band, then state (+ rest of US), then single title term."""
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


def collect(body, level, label, log):
    first, total = page(body, 1)
    if total <= CAP or level > 2:
        rows = list(first)
        for n in range(2, min(5, -(-total // 100)) + 1):
            rows += page(body, n)[0]
        log.append({"slice": label, "total": total, "got": len(rows), "truncated": total > CAP})
        return rows
    rows = []
    for sub, lab in slices(body, level):
        rows += collect(sub, level + 1, f"{label} {lab}".strip(), log)
    return rows


def pull(tag, log):
    body = dict(BASE, **QUERIES[tag])
    n0 = len(log)
    rows, seen = [], set()
    for r in collect(body, 0, tag, log):
        k = r.get("emp_id") or (r.get("employee_linkedin"), r.get("company_url"))
        if k not in seen:
            seen.add(k)
            rows.append(r)
    total = sum(x["total"] for x in log[n0:])  # slice totals (title slices can overlap)
    return rows, total


def domain(u):
    d = re.sub(r"^https?://", "", (u or "").strip().lower()).split("/")[0].split("?")[0]
    return re.sub(r"^www\.", "", d).strip(".")


def rank(title):
    for i, (_, rx) in enumerate(RANK):
        if rx.search(title or ""):
            return i
    return len(RANK)


def main():
    os.makedirs(RUN, exist_ok=True)
    stats, firms, log = {}, {}, []
    for tag in QUERIES:
        rows, total = pull(tag, log)
        json.dump(rows, open(os.path.join(RUN, f"qe_raw_{tag}.json"), "w"), indent=1)
        doms = {domain(r.get("company_url")) for r in rows} - {""}
        stats[tag] = {"rows": len(rows), "api_total": total, "unique_firms": len(doms)}
        for r in rows:
            d = domain(r.get("company_url"))
            if not d or (PROFILE != "grow" and not r.get("has_email")):
                continue
            f = firms.setdefault(d, {"domain": d, "sources": set(), "contacts": []})
            f["sources"].add(tag)
            if not any(c.get("emp_id") == r.get("emp_id") for c in f["contacts"]):
                f["contacts"].append(r)
    out = []
    for d, f in firms.items():
        best = sorted(f["contacts"], key=lambda c: (not c.get("has_email"), rank(c.get("title")), (c.get("title") or "").lower()))[0]
        out.append({"domain": d, "sources": "".join(sorted(f["sources"])), "company_name": best.get("company_name"),
                    "company_url": best.get("company_url"), "employee_count": best.get("employee_count") or "Not Available",
                    "industry": best.get("industry"), "region_code": best.get("region_code"), "city": best.get("city"),
                    "company_linked": best.get("company_linked"), "buyer_rank": RANK[rank(best.get("title"))][0] if rank(best.get("title")) < len(RANK) else "other",
                    "has_email": bool(best.get("has_email")),
                    "contact": {k: best.get(k) for k in ("emp_id", "first_name", "last_name", "title", "employee_linkedin", "email_domain")},
                    "n_contacts": len(f["contacts"])})
    json.dump(log, open(os.path.join(RUN, "pull_slices.json"), "w"), indent=1)
    json.dump(sorted(out, key=lambda x: x["domain"]), open(os.path.join(RUN, "firms.json"), "w"), indent=1)
    print(json.dumps({"per_query": stats, "unique_firms": len(out),
                      "by_source_combo": collections.Counter(f["sources"] for f in out).most_common(),
                      "truncated_slices": [x for x in log if x["truncated"]],
                      "size_mix": collections.Counter(f["employee_count"] for f in out).most_common(),
                      "buyer_rank": collections.Counter(f["buyer_rank"] for f in out).most_common(),
                      "firms_without_email_contact": sum(1 for f in out if not f["has_email"])}, indent=1))


if __name__ == "__main__":
    main()
