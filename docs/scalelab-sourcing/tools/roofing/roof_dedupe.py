"""Commercial roofing pilot: free dedupe (B2).

Usage: python3 -I roof_dedupe.py <run>

Reads <run>/firms_P1/P2/P3.json (roof_qe_pull.py) and drops firms whose domain (or the owner's email domain) is:
  PRODUCTION    in outreach_leads / linkedin_outreach (read-only Supabase): <run>/prod_hits.json. Built from (a) every
                roofing-related production domain (website, email domain or company containing "roof"; 151 domains) and
                (b) an exact read-only lookup of every sampled firm's domains (roof_sample.py --prod-check output).
                linkedin_outreach joins outreach_leads by lead_id (0 orphans), so it is covered.
  GOV_MIL_EDU   .gov, .mil or .edu
  PLATFORM / FRANCHISE  roof_config platform or franchise list, matched on company name and domain (no site text yet)
Writes <run>/firms_<P>_deduped.json and <run>/dedupe_drops.json; prints counts per pool (counts only).
"""
import collections
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from roof_config import franchise_hits, platform_hits  # noqa: E402

RUN = sys.argv[1]


def main():
    prod = set()
    for f in ("prod_roof_domains.json", "prod_hits.json"):
        p = os.path.join(RUN, f)
        if os.path.exists(p):
            prod |= set(json.load(open(p)))
    stats, drops = {}, []
    for pool in ("P1", "P2", "P3"):
        path = os.path.join(RUN, f"firms_{pool}.json")
        if not os.path.exists(path):
            continue
        firms, keep = json.load(open(path)), []
        for f in firms:
            doms = {f["domain"], (f["contact"].get("email_domain") or "").lower().removeprefix("www.")} - {""}
            why = None
            if doms & prod:
                why = "PRODUCTION"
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
                drops.append({"pool": pool, "domain": f["domain"], "why": why})
            else:
                keep.append(f)
        json.dump(keep, open(os.path.join(RUN, f"firms_{pool}_deduped.json"), "w"), indent=1)
        stats[pool] = {"in": len(firms), "kept": len(keep),
                       "drops": collections.Counter(d["why"].split(":")[0] for d in drops if d["pool"] == pool).most_common(),
                       "brands": collections.Counter(d["why"] for d in drops if d["pool"] == pool and ":" in d["why"]).most_common()}
    json.dump(drops, open(os.path.join(RUN, "dedupe_drops.json"), "w"), indent=1)
    print(json.dumps(stats, indent=1))


if __name__ == "__main__":
    main()
