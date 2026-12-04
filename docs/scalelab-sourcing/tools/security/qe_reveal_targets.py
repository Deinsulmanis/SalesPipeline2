"""Security QuickEnrich grow run: pick one buyer per new PASS firm for email reveals. Free (contact finder, 0 credits).

Usage: python3 -I qe_reveal_targets.py <grow_run> <test_run> <sweep_dir>

Target firms (new PASS firms, none in the sweep or production, none already revealed):
  step1  2026-12-04 PASS list after the exact sweep dedupe (qe_prior), minus the 50 firms revealed on 2026-12-04
  step2  re-gate PASS (<grow_run>/regate)
  step3  widened-pull PASS (<grow_run>/s3)
  step4  company-finder checkpoint PASS (<grow_run>/cf)
For each firm the contact finder is asked (company_url = domain, country US, has_email = true, up to 100 contacts) and
one buyer is picked with the sweep's owner rules (sec_sweep_build.tier_of), highest tier first, no randomization:
  tier_1 owner / co-owner / CEO / president / founder / GM of the whole firm; tier_2 regional roles only at a
  multi-location firm; tier_3 operations manager / director of operations.
Inside a tier: owner > CEO > president > founder > managing partner > managing director > GM > principal, then
emp_id. Firms with no qualifying contact are listed as NO_BUYER and not revealed.
Writes (private) <grow_run>/reveal/targets.json and lookup cache <grow_run>/reveal/lookup/<domain>.json.
Stops (fail closed) if a call reports credits_used > 0. Prints counts only.
"""
import collections
import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from qe_domain_contacts import post  # noqa: E402  (fails closed on any charged credit)
from qe_prior import load_prior, prior_why  # noqa: E402
from sec_sweep_build import TIER_RANK, tier_of  # noqa: E402

ORDER = [r"\bowner\b", r"\bceo\b|chief executive", r"\bpresident\b", r"founder", r"managing partner", r"managing director",
         r"general manager", r"\bprincipal\b"]


def rank(title):
    for i, rx in enumerate(ORDER):
        if re.search(rx, title or "", re.I):
            return i
    return len(ORDER)


def lookup(cache_dir, d):
    p = os.path.join(cache_dir, d + ".json")
    if os.path.exists(p):
        return json.load(open(p))
    r = post({"company_url": {"include": [d], "exclude": []}, "country_code": {"include": ["US"], "exclude": []},
              "has_email": True, "page": 1, "per_page": 100})
    rows = [x for x in (r.get("data") or []) if (x.get("company_url") or "").lower().removeprefix("www.") == d]
    json.dump(rows, open(p, "w"))
    time.sleep(0.4)
    return rows


def main():
    G, T, S = sys.argv[1], sys.argv[2], sys.argv[3]
    out_dir = os.path.join(G, "reveal")
    cache = os.path.join(out_dir, "lookup")
    os.makedirs(cache, exist_ok=True)
    prior = load_prior(S)
    tfirms = {f["domain"]: f for f in json.load(open(os.path.join(T, "firms_deduped.json")))}
    revealed = {x["domain"] for x in json.load(open(os.path.join(T, "reveal", "results.json")))}
    firms = {}
    for d in json.load(open(os.path.join(T, "icp_decisions.json"))):
        f = tfirms[d["domain"]]
        if d["decision"] == "PASS" and not prior_why(prior, f["domain"], f["contact"].get("email_domain")) \
                and f["domain"] not in revealed:
            firms[f["domain"]] = ("step1", d)
    for step, sub in (("step2", "regate"), ("step3", "s3"), ("step4", "cf")):
        for d in json.load(open(os.path.join(G, sub, "icp_decisions.json"))):
            if d["decision"] == "PASS":
                firms.setdefault(d["domain"], (step, d))
    targets, stats = [], collections.Counter()
    for dom, (step, dec) in sorted(firms.items()):
        multi = bool(dec.get("multi_location"))
        best = None
        for x in lookup(cache, dom):
            t = tier_of(x.get("title"), multi)
            if not t:
                continue
            key = (TIER_RANK[t], rank(x.get("title")), str(x.get("emp_id") or ""))
            if best is None or key < best[0]:
                best = (key, t, x)
        rec = {"domain": dom, "step": step, "company_name": dec.get("company_name"), "multi_location": multi,
               "employee_band": dec.get("employee_band"), "pool_query": dec.get("pool_query"), "source": dec.get("source"),
               "gate_reason": dec.get("reason"), "acquirer_independent": dec.get("acquirer_independent")}
        if best:
            _, t, x = best
            rec.update(buyer_tier=t, contact={k: x.get(k) for k in ("emp_id", "first_name", "last_name", "title",
                                                                     "employee_linkedin", "company_url")})
            stats[f"{step}:{t}"] += 1
        else:
            rec["buyer_tier"] = "NO_BUYER"
            stats[f"{step}:NO_BUYER"] += 1
        targets.append(rec)
    json.dump(targets, open(os.path.join(out_dir, "targets.json"), "w"), indent=1)
    print(json.dumps({"firms": len(targets), "to_reveal": sum(1 for t in targets if t["buyer_tier"] != "NO_BUYER"),
                      "by_step_tier": dict(sorted(stats.items()))}, indent=1))


if __name__ == "__main__":
    main()
