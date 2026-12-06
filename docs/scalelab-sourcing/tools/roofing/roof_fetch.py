"""Commercial roofing pilot: free first-party crawl of the gate sample. Wraps ../fetch_sites.py (unchanged) with roofing
page priorities (commercial / services / industries / projects / about / locations / news).

Usage: python3 -I roof_fetch.py <run>     (reads <run>/companies.json, writes <run>/sitecache/<domain>.json)
Then re-render thin or blocked sites with: node ../pw_fetch.js <run> dom1 dom2 ... (merged by roof_gate.py)
"""
import concurrent.futures as cf
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import fetch_sites as fs  # noqa: E402

fs.KEY = re.compile(r"(commercial|industrial|roof|service|industr|market|sector|client|customer|project|portfolio|about|who-we|"
                    r"what-we|team|leadership|location|office|branch|maintenance|repair|coating|tpo|epdm|single-ply|metal|"
                    r"warranty|property|facility|news|contact|career|residential|storm|insurance)", re.I)

if __name__ == "__main__":
    comps = json.load(open(os.path.join(fs.RUN, "companies.json")))
    doms = [c["domain"] for c in comps if c.get("pre_gate") is None]
    with cf.ThreadPoolExecutor(24) as ex:
        res = list(ex.map(fs.safe_crawl, doms))
    thin = []
    for d, _ in res:
        rec = json.load(open(os.path.join(fs.OUT, d + ".json")))
        if sum(len(p.get("text") or "") for p in rec.get("pages", [])) < 800:
            thin.append(d)
    json.dump(thin, open(os.path.join(fs.RUN, "thin_sites.json"), "w"))
    print(json.dumps({"crawled": len(doms), "thin_or_blocked": len(thin)}))
