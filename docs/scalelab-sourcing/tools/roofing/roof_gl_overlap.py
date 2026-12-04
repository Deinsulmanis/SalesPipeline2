"""Commercial roofing pilot: free GetLeads overlap counts (B1). 0 credits (checked on every response).

Usage: python3 -I roof_gl_overlap.py <run>
For each QuickEnrich pool (firms_P1/P2/P3.json) counts, with GetLeads' free company count (domain filter in chunks), how
many pool domains are also in the GetLeads company pool (US HQ, 11-500 staff, P1 keywords in the About text), and how many
GetLeads lists at all. Writes <run>/gl_overlap.json (counts only). Fail closed on any error or charge.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

RUN = sys.argv[1]
URL = "https://app.getleads.io/api/v1/companies/search/count"
KW = ("commercial roofing,industrial roofing,flat roof,low-slope,TPO,EPDM,PVC roofing,modified bitumen,roof coatings,"
      "commercial roof repair")
GL_POOL = {"headquarters_countries": ["United States"], "company_size": ["11 to 50", "51 to 200", "201 to 500"], "company_description": KW}


def count(body):
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={"Content-Type": "application/json",
                                                                               "Authorization": "Bearer proxy-injected"})
    for attempt in range(4):
        try:
            d = json.load(urllib.request.urlopen(req, timeout=180))
            break
        except (urllib.error.URLError, TimeoutError):
            time.sleep(5 * (attempt + 1))
    else:
        raise SystemExit("GetLeads count failed (fail closed)")
    if d.get("credits_used"):
        raise SystemExit("GetLeads count charged credits: stopping")
    return d.get("total_matching") or 0


def chunked(doms, extra, n=200):
    return sum(count(dict(extra, domains=doms[i:i + n])) for i in range(0, len(doms), n))


def main():
    out = {"gl_pool_total": count(GL_POOL)}
    for p in ("P1", "P2", "P3"):
        f = os.path.join(RUN, f"firms_{p}.json")
        if not os.path.exists(f):
            continue
        doms = [x["domain"] for x in json.load(open(f))]
        out[p] = {"firms": len(doms), "in_getleads_any": chunked(doms, {}), "in_getleads_pool": chunked(doms, GL_POOL)}
        print(p, out[p], flush=True)
    json.dump(out, open(os.path.join(RUN, "gl_overlap.json"), "w"), indent=1)
    print(json.dumps(out))


if __name__ == "__main__":
    main()
