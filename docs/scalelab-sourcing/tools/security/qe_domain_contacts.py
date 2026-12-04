"""Security QuickEnrich grow run: free check for emailable contacts at given PASS firms (contact finder, 0 credits).

Usage: python3 -I qe_domain_contacts.py <run_dir> <out_name> [--control <domain>]
Reads <run_dir>/icp_decisions.json + companies.json; for each PASS firm asks the contact finder (filter company_url =
domain, country US) for (a) any contact and (b) contacts with has_email = true. Stops (fail closed) if any call reports
credits_used > 0. Writes <run_dir>/<out_name>.json ({domain: {any, with_email, decision_maker_with_email}}), which holds
counts and titles only (no names, no emails). Prints counts only.
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

URL = "https://app.quickenrich.io/api/employees/contact-finder"
DM = re.compile(r"owner|ceo|chief executive|president|founder|general manager|managing (partner|director)|principal|"
                r"\bcoo\b|chief operating|vice president|\bvp\b|director of operations|operations director", re.I)


def post(body):
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={
        "Authorization": "Bearer " + os.environ["QUICK_ENRICH_API_KEY"], "Content-Type": "application/json",
        "Accept": "application/json"})
    for attempt in range(4):
        try:
            r = json.load(urllib.request.urlopen(req, timeout=60))
            if (r.get("meta") or {}).get("credits_used"):
                raise SystemExit("contact finder charged credits: stopping (fail closed)")
            return r
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                time.sleep(5 * (attempt + 1))
                continue
            raise SystemExit(f"contact finder HTTP {e.code} (fail closed)")
        except (urllib.error.URLError, TimeoutError):
            time.sleep(5 * (attempt + 1))
    raise SystemExit("contact finder: repeated failures (fail closed)")


def check(d):
    base = {"company_url": {"include": [d], "exclude": []}, "country_code": {"include": ["US"], "exclude": []}}
    a = post(dict(base, page=1, per_page=1))
    e = post(dict(base, has_email=True, page=1, per_page=100))
    rows = e.get("data") or []
    return {"any": (a.get("meta") or {}).get("total") or 0, "with_email": (e.get("meta") or {}).get("total") or 0,
            "decision_maker_with_email": sum(1 for x in rows if DM.search(x.get("title") or ""))}


def main():
    run, name = sys.argv[1], sys.argv[2]
    if "--control" in sys.argv:
        c = check(sys.argv[sys.argv.index("--control") + 1])
        print(json.dumps({"control": c}))
        if not c["any"]:
            raise SystemExit("control domain returned no contacts: filter not working, stopping")
    comps = {c["domain"]: c for c in json.load(open(os.path.join(run, "companies.json")))}
    doms = [d["domain"] for d in json.load(open(os.path.join(run, "icp_decisions.json"))) if d["decision"] == "PASS"]
    if "--no-email-only" in sys.argv:
        doms = [d for d in doms if comps[d].get("has_email") is False]
    out_p = os.path.join(run, name + ".json")
    out = json.load(open(out_p)) if os.path.exists(out_p) else {}
    for d in doms:
        if d not in out:
            out[d] = check(d)
            time.sleep(0.4)
            json.dump(out, open(out_p, "w"), indent=1)
    v = [out[d] for d in doms]
    print(json.dumps({"firms": len(v), "any_contact": sum(1 for x in v if x["any"]),
                      "with_email_contact": sum(1 for x in v if x["with_email"]),
                      "decision_maker_with_email": sum(1 for x in v if x["decision_maker_with_email"])}))


if __name__ == "__main__":
    main()
