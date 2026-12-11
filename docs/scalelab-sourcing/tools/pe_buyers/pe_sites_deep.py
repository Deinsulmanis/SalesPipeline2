"""Deeper website fetch for firms the ICP review could not decide ("unsure"). Free, read-only, plain HTTP GET.

Usage: python3 -I pe_sites_deep.py <run> [--workers 24]

For each "unsure" firm in <run>/icp_review/labels.json that has a domain: the homepage again, up to 8 internal links whose
path looks like about / strategy / criteria / portfolio / team, and a few common paths (/about, /strategy,
/investment-criteria, /portfolio, ...). Keeps pages with real text that the first fetch did not already have.
Writes <run>/sitecache_deep/<domain>.json ({pages: [...]}); resumable. Prints counts only.
"""
import concurrent.futures as cf
import json
import os
import re
import sys
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import load_json  # noqa: E402
from pe_sites import get, links, to_text  # noqa: E402

RUN = sys.argv[1]
WORKERS = int(sys.argv[sys.argv.index("--workers") + 1]) if "--workers" in sys.argv else 24
OUT = os.path.join(RUN, "sitecache_deep")
WANT = re.compile(r"about|who-?we|firm|overview|approach|philosophy|strategy|criteria|focus|invest|what-?we|acquisition|"
                  r"sellers?|owners|partner|portfolio|companies|transactions|team|process", re.I)
PATHS = ["about", "about-us", "approach", "strategy", "investment-strategy", "investment-criteria", "criteria", "focus",
         "portfolio", "what-we-do", "our-firm", "firm", "overview"]


def fetch(dom):
    path = os.path.join(OUT, dom + ".json")
    if os.path.exists(path):
        return "cached"
    old = load_json(os.path.join(RUN, "sitecache", dom + ".json")) or {}
    seen = {(p.get("url") or "").rstrip("/") for p in old.get("pages") or []}
    rec = {"domain": dom, "pages": []}
    home = None
    for u in ([p["url"] for p in (old.get("pages") or [])[:1] if p.get("url")] + [f"https://{dom}", f"https://www.{dom}"]):
        try:
            _, fu, h = get(u)
            home = (fu, h)
            break
        except Exception:  # noqa: BLE001
            continue
    if not home:
        rec["error"] = "unreachable"
    else:
        base = home[0].rstrip("/")
        cand = [u for u in links(home[1], home[0]) if WANT.search(urllib.parse.urlparse(u).path)][:8]
        cand += [f"{base}/{p}" for p in PATHS]
        texts = {(p.get("text") or "")[:500] for p in old.get("pages") or []}
        for u in cand:
            if len(rec["pages"]) >= 6 or u.rstrip("/") in seen:
                continue
            seen.add(u.rstrip("/"))
            try:
                st, fu, h = get(u, timeout=12)
            except Exception:  # noqa: BLE001
                continue
            t, d, txt = to_text(h)
            if len(txt) < 300 or txt[:500] in texts or fu.rstrip("/") == base:
                continue
            texts.add(txt[:500])
            rec["pages"].append({"url": fu, "status": st, "title": t, "desc": d, "text": txt[:20000]})
    with open(path, "w") as fh:
        json.dump(rec, fh)
    return "ok" if rec["pages"] else ("unreachable" if not home else "nothing_new")


def main():
    os.makedirs(OUT, exist_ok=True)
    labels = load_json(os.path.join(RUN, "icp_review", "labels.json"), {})
    C = {f["key"]: f for f in load_json(os.path.join(RUN, "classified.json"))}
    doms = sorted({C[k]["domain"] for k, v in labels.items() if v.get("fit") == "unsure" and C.get(k, {}).get("domain")})
    print(f"domains {len(doms)}", flush=True)
    stats = {}
    with cf.ThreadPoolExecutor(WORKERS) as ex:
        for r in ex.map(fetch, doms):
            stats[r] = stats.get(r, 0) + 1
    print("done", stats)


if __name__ == "__main__":
    main()
