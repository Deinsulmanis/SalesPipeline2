"""Security QuickEnrich test: free dedupe (Step 2).

Usage: python3 -I qe_dedupe.py <run> [--prior <domains.json> ...]

Reads <run>/firms.json (qe_pull.py) and drops firms whose domain (or the buyer's email domain) is:
  PRODUCTION     in outreach_leads / linkedin_outreach: <run>/prod_hits.json, the exact production matches from a
                 read-only Supabase query (website + email domains of every outreach_leads row; linkedin_outreach
                 joins by lead_id, so it is covered)
  PRIOR_SECURITY in any --prior domain list (the 603 pilot / sweep domains, the 212 contact_ready list)
  PLATFORM / FRANCHISE  sec_config platform or franchise list, matched on company name and domain (no site text yet)
  GOV_MIL_EDU    .gov, .mil or .edu
Writes <run>/firms_deduped.json (kept) and <run>/dedupe_drops.json, prints counts by source (counts only).
"""
import collections
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from sec_config import franchise_hits, platform_hits  # noqa: E402

RUN = sys.argv[1]
args = sys.argv[2:]
PRIOR = set()
if "--prior" in args:
    for a in args[args.index("--prior") + 1:]:
        if a.startswith("--"):
            break
        PRIOR |= {d.lower().removeprefix("www.") for d in json.load(open(a))}


def main():
    firms = json.load(open(os.path.join(RUN, "firms.json")))
    prod = set(json.load(open(os.path.join(RUN, "prod_hits.json"))))
    keep, drops = [], []
    for f in firms:
        doms = {f["domain"], (f["contact"].get("email_domain") or "").lower().removeprefix("www.")} - {""}
        why = None
        if doms & prod:
            why = "PRODUCTION"
        elif doms & PRIOR:
            why = "PRIOR_SECURITY"
        elif any(d.endswith((".gov", ".mil", ".edu")) for d in doms):
            why = "GOV_MIL_EDU"
        else:
            p = platform_hits(f.get("company_name") or "", "", sorted(doms))
            fr = [h for h in franchise_hits(f.get("company_name") or "", "", sorted(doms)) if h != "franchise wording on site"]
            if p:
                why = "PLATFORM: " + ", ".join(p)
            elif fr:
                why = "FRANCHISE: " + ", ".join(fr)
        if why:
            drops.append({"domain": f["domain"], "sources": f["sources"], "why": why})
        else:
            keep.append(f)
    json.dump(keep, open(os.path.join(RUN, "firms_deduped.json"), "w"), indent=1)
    json.dump(drops, open(os.path.join(RUN, "dedupe_drops.json"), "w"), indent=1)

    def by_src(rows):
        return {s: sum(1 for r in rows if s in r["sources"]) for s in "ABC"}
    print(json.dumps({"in": len(firms), "dropped": len(drops), "kept": len(keep),
                      "drops_by_reason": collections.Counter(d["why"].split(":")[0] for d in drops).most_common(),
                      "platform_brands": collections.Counter(d["why"] for d in drops if d["why"].startswith(("PLATFORM", "FRANCHISE"))).most_common(),
                      "kept_by_source": by_src(keep), "prior_list_size": len(PRIOR)}, indent=1))


if __name__ == "__main__":
    main()
