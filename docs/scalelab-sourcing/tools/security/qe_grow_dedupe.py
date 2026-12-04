"""Security QuickEnrich grow run: dedupe a new firm list against everything seen so far. Free, no network.

Usage: python3 -I qe_grow_dedupe.py <out_dir> <firms.json> --sweep <sweep_dir> --seen <firms.json> [<firms.json> ...]
                                     [--prod <prod_hits.json> ...] [--candidates-only]

Drops a firm when its domain (or its contact's email domain) is:
  SEEN_QE         in an earlier QuickEnrich firm list (--seen; e.g. the 2026-12-04 pull of 3,056, gated or dropped)
  PRIOR_SECURITY  in the 2026-12-03 sweep (603 domains + redirects, 212 domains + buyer email domains; qe_prior.py)
  PRODUCTION      in outreach_leads / linkedin_outreach (--prod: exact matches from a read-only Supabase query)
  GOV_MIL_EDU / PLATFORM / FRANCHISE   as in qe_dedupe.py
--candidates-only writes <out_dir>/prod_candidates.json (domains left before the production check) and stops.
Otherwise writes <out_dir>/firms_new.json, <out_dir>/dedupe_drops.json and <out_dir>/companies.json (sec_gate input;
firms in QuickEnrich bands "< 5" and 1000+ get pre_gate REJECT/OUT_OF_SIZE). Prints counts only.
"""
import collections
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from qe_prior import FREE_MAIL, load_prior, root  # noqa: E402
from sec_config import franchise_hits, platform_hits  # noqa: E402

OUT_OF_SIZE = {"< 5", "1000 - 4999", "5000 - 9999", ">10000"}


def opt_list(args, name):
    if name not in args:
        return []
    out = []
    for a in args[args.index(name) + 1:]:
        if a.startswith("--"):
            break
        out.append(a)
    return out


def primary(src):
    for s in "ADBC":  # guard phrases first, then the new phrases, then the two industries
        if s in src:
            return s
    return src[:1] or "?"


def main():
    out_dir, firms_path, args = sys.argv[1], sys.argv[2], sys.argv[3:]
    os.makedirs(out_dir, exist_ok=True)
    firms = json.load(open(firms_path))
    seen = set()
    for p in opt_list(args, "--seen"):
        for f in json.load(open(p)):
            seen.add(root(f["domain"]))
            e = root((f.get("contact") or {}).get("email_domain"))
            if e and e not in FREE_MAIL:
                seen.add(e)
    prior = load_prior(opt_list(args, "--sweep")[0])
    prod = set()
    for p in opt_list(args, "--prod"):
        prod |= set(json.load(open(p)))
    keep, drops, cands = [], [], []
    for f in firms:
        doms = {root(f["domain"]), root((f.get("contact") or {}).get("email_domain"))} - {""} - FREE_MAIL
        why = None
        if doms & seen:
            why = "SEEN_QE"
        elif doms & set(prior):
            why = "PRIOR_SECURITY"
        elif any(d.endswith((".gov", ".mil", ".edu")) for d in doms):
            why = "GOV_MIL_EDU"
        else:
            p = platform_hits(f.get("company_name") or "", "", sorted(doms))
            fr = [h for h in franchise_hits(f.get("company_name") or "", "", sorted(doms)) if h != "franchise wording on site"]
            if p:
                why = "PLATFORM"
            elif fr:
                why = "FRANCHISE"
            elif doms & prod:
                why = "PRODUCTION"
        if why:
            drops.append({"domain": f["domain"], "sources": f.get("sources", ""), "why": why})
        else:
            keep.append(f)
            cands += sorted(doms)
    if "--candidates-only" in args:
        json.dump(sorted(set(cands)), open(os.path.join(out_dir, "prod_candidates.json"), "w"))
        print(json.dumps({"in": len(firms), "candidates": len(keep), "candidate_domains": len(set(cands)),
                          "drops": dict(collections.Counter(d["why"] for d in drops))}))
        return
    json.dump(keep, open(os.path.join(out_dir, "firms_new.json"), "w"), indent=1)
    json.dump(drops, open(os.path.join(out_dir, "dedupe_drops.json"), "w"), indent=1)
    comps = []
    for f in keep:
        band = f.get("employee_count") or "Not Available"
        c = {"domain": f["domain"], "company_name": f.get("company_name") or f["domain"], "employee_band": band,
             "band_501_1000": band == "500 - 999", "pool_query": "qe_" + f.get("sources", ""), "source": f.get("sources", ""),
             "primary_source": primary(f.get("sources", "")), "has_email": f.get("has_email", True), "pre_gate": None, "job_names": []}
        if band in OUT_OF_SIZE:
            c["pre_gate"] = "REJECT/OUT_OF_SIZE"
            c["pre_reason"] = f"QuickEnrich band {band} (ICP 10-1,000 staff)"
        comps.append(c)
    json.dump(comps, open(os.path.join(out_dir, "companies.json"), "w"), indent=1)
    print(json.dumps({"in": len(firms), "dropped": len(drops), "kept": len(keep),
                      "drops_by_reason": dict(collections.Counter(d["why"] for d in drops).most_common()),
                      "kept_by_primary_source": dict(collections.Counter(c["primary_source"] for c in comps)),
                      "kept_without_email_contact": sum(1 for c in comps if not c["has_email"]),
                      "kept_out_of_size": sum(1 for c in comps if c["pre_gate"])}, indent=1))


if __name__ == "__main__":
    main()
