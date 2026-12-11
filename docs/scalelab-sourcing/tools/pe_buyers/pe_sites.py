"""Fetch first-party website pages for every kept firm with a domain (free, read-only, plain HTTP GET).

Usage: python3 -I pe_sites.py <run_dir> [--workers 24]

For each domain: the homepage plus up to 3 internal pages (one about/approach, one criteria/strategy, one news/portfolio).
Writes <run>/sitecache/<domain>.json: {pages:[{url, status, title, desc, text (<=20k chars)}], axial_html, error}.
axial_html is true when the raw HTML links to axial.net or names Axial as a word (case-sensitive), checked on every page.
Resumable (skips domains already cached). Prints counts only.
"""
import concurrent.futures as cf
import html
import json
import os
import re
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import load_json  # noqa: E402

RUN = sys.argv[1]
WORKERS = int(sys.argv[sys.argv.index("--workers") + 1]) if "--workers" in sys.argv else 24
OUT = os.path.join(RUN, "sitecache")
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
GROUPS = [("about", re.compile(r"about|who-?we|our-?firm|overview|approach|philosophy|story|company", re.I)),
          ("criteria", re.compile(r"criteria|strategy|focus|invest|what-?we|acquisition|sellers?|owners|partner-?with|ideal", re.I)),
          ("news", re.compile(r"news|press|portfolio|transactions|deals|companies|insights|media|announcements", re.I))]
SKIP = re.compile(r"\.(pdf|jpe?g|png|gif|svg|zip|docx?|xlsx?|mp4|webp)$|^(mailto|tel|javascript):|login|portal|investor-?login", re.I)
AXIAL = re.compile(r"axial\.net|\bAxial\b")


def get(url, timeout=15):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html,*/*"})
    with urllib.request.urlopen(req, timeout=timeout, context=ssl.create_default_context()) as r:
        ct = r.headers.get("Content-Type", "")
        body = r.read(1_500_000)
        if "html" not in ct and "text" not in ct:
            return r.status, r.geturl(), ""
        return r.status, r.geturl(), body.decode(r.headers.get_content_charset() or "utf-8", errors="ignore")


def to_text(h):
    t = re.search(r"<title[^>]*>(.*?)</title>", h, re.S | re.I)
    d = re.search(r'<meta[^>]+name=["\']description["\'][^>]+content=["\']([^"\']*)', h, re.I)
    h2 = re.sub(r"<(script|style|noscript|svg)[^>]*>.*?</\1>", " ", h, flags=re.S | re.I)
    h2 = re.sub(r"<(br|p|div|li|h[1-6]|tr|section|article)[^>]*>", "\n", h2, flags=re.I)
    txt = html.unescape(re.sub(r"<[^>]+>", " ", h2))
    txt = re.sub(r"[ \t\r\f\v]+", " ", txt)
    txt = re.sub(r"\n\s*\n+", "\n", txt).strip()
    return (html.unescape(t.group(1)).strip() if t else ""), (html.unescape(d.group(1)).strip() if d else ""), txt


def links(h, base):
    host = urllib.parse.urlparse(base).netloc.lower().removeprefix("www.")
    out = []
    for m in re.finditer(r'href=["\']([^"\'#]+)', h, re.I):
        try:
            u = urllib.parse.urljoin(base, m.group(1).strip())
            p = urllib.parse.urlparse(u)
        except ValueError:
            continue
        if p.scheme in ("http", "https") and p.netloc.lower().removeprefix("www.") == host and not SKIP.search(p.path):
            u = p._replace(query="", fragment="").geturl().rstrip("/")
            if u not in out and u.rstrip("/") != base.rstrip("/"):
                out.append(u)
    return out


def fetch(dom):
    try:
        return _fetch(dom)
    except Exception as e:  # noqa: BLE001
        with open(os.path.join(OUT, dom + ".json"), "w") as fh:
            json.dump({"domain": dom, "pages": [], "axial_html": False, "error": "crash:" + type(e).__name__}, fh)
        return "fail"


def _fetch(dom):
    path = os.path.join(OUT, dom + ".json")
    if os.path.exists(path):
        return "cached"
    rec = {"domain": dom, "pages": [], "axial_html": False, "error": None}
    home = None
    for u in (f"https://{dom}", f"https://www.{dom}", f"http://{dom}"):
        try:
            st, fu, h = get(u)
            home = (fu, h)
            rec["pages"].append({"url": fu, "status": st, **dict(zip(("title", "desc", "text"), to_text(h)))})
            break
        except Exception as e:  # noqa: BLE001
            rec["error"] = type(e).__name__
    if home:
        rec["error"] = None
        rec["axial_html"] = bool(AXIAL.search(home[1]))
        ls = links(home[1], home[0])
        picked = []
        for _, rx in GROUPS:
            for u in ls:
                if u not in picked and rx.search(urllib.parse.urlparse(u).path):
                    picked.append(u)
                    break
        for u in picked[:3]:
            try:
                st, fu, h = get(u)
                rec["axial_html"] = rec["axial_html"] or bool(AXIAL.search(h))
                rec["pages"].append({"url": fu, "status": st, **dict(zip(("title", "desc", "text"), to_text(h)))})
            except Exception:  # noqa: BLE001
                pass
    for p in rec["pages"]:
        p["text"] = p["text"][:20000]
    with open(path, "w") as fh:
        json.dump(rec, fh)
    return "ok" if home else "fail"


def main():
    os.makedirs(OUT, exist_ok=True)
    u = load_json(os.path.join(RUN, "universe.json")) or load_json(os.path.join(RUN, "universe_pre.json"))
    doms = sorted({f["domain"] for f in u if f.get("domain") and not f["exclusions"]})
    print(f"domains {len(doms)}", flush=True)
    stats = {}
    with cf.ThreadPoolExecutor(WORKERS) as ex:
        for i, r in enumerate(ex.map(fetch, doms), 1):
            stats[r] = stats.get(r, 0) + 1
            if i % 500 == 0:
                print(i, stats, flush=True)
    print("done", stats)


if __name__ == "__main__":
    main()
