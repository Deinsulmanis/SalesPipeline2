"""Decide whether an email domain that differs from the firm's website is the same firm (free, plain HTTP GET).

Usage: python3 -I pe_alias.py <run> [--recheck]   (--recheck: look again at every pair not yet shown to be the same firm)

For each revealed email whose domain is not the firm's domain: fetch both homepages. Same firm when one is a subdomain
of the other, or either site redirects to the other, or the firm's own site shows email addresses at the email domain
(a plain link does not count: firms link to portfolio companies), or the email domain's page links to the firm's domain, or that page
names the firm (its two first distinctive name words, or its only one when that is also in the email domain). A page that loads with no text,
or no page at all, is "no_content"/"unreachable": pe_leads then falls back to its shared-prefix rule. Anything else is
another company (a portfolio company, an affiliate, or the person's new firm) and the email is not used.
Writes <run>/reveal/domain_alias.json {"<firm domain>|<email domain>": {"same_firm": bool, "basis": str}}. Counts only.
"""
import concurrent.futures as cf
import json
import os
import re
import sys
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import GENERIC, domain, dump_json, load_json, tokens  # noqa: E402
from pe_sites import get, to_text  # noqa: E402

RUN = sys.argv[1]
OUT = os.path.join(RUN, "reveal", "domain_alias.json")


def distinctive_words(name):
    return [t for t in tokens(name) if len(t) >= 4 and t not in GENERIC]


def check(item):
    (fdom, edom), name = item
    if fdom.endswith("." + edom) or edom.endswith("." + fdom):
        return (fdom, edom), {"same_firm": True, "basis": "subdomain"}
    for u in (f"https://{fdom}", f"https://www.{fdom}", f"http://{fdom}"):
        try:
            _, fu, fh = get(u, timeout=15)
        except Exception:  # noqa: BLE001
            continue
        if domain(urllib.parse.urlparse(fu).netloc) == edom:
            return (fdom, edom), {"same_firm": True, "basis": "firm_redirects_to_it"}
        if re.search(r"[\w.+-]@(www\.)?" + re.escape(edom) + r"\b", fh, re.I):
            return (fdom, edom), {"same_firm": True, "basis": "firm_site_mails_at_it"}
        break
    for u in (f"https://{edom}", f"https://www.{edom}", f"http://{edom}"):
        try:
            _, fu, h = get(u, timeout=15)
        except Exception:  # noqa: BLE001
            continue
        host = domain(urllib.parse.urlparse(fu).netloc)
        if host == fdom:
            return (fdom, edom), {"same_firm": True, "basis": "redirects_to_firm"}
        if re.search(r"https?://(www\.)?" + re.escape(fdom), h, re.I):
            return (fdom, edom), {"same_firm": True, "basis": "links_to_firm"}
        t, d, txt = to_text(h)
        page = f"{t} {d} {txt[:4000]}".lower()
        if len(page.strip()) < 40:
            return (fdom, edom), {"same_firm": False, "basis": "no_content"}
        words = distinctive_words(name)
        label = edom.split(".")[0].replace("-", "")
        if (len(words) >= 2 and all(w in page for w in words[:2])) or (len(words) == 1 and words[0] in page and words[0] in label):
            return (fdom, edom), {"same_firm": True, "basis": "names_firm"}
        return (fdom, edom), {"same_firm": False, "basis": "other_company"}
    return (fdom, edom), {"same_firm": False, "basis": "unreachable"}


def main():
    C = {f["key"]: f for f in load_json(os.path.join(RUN, "classified.json"))}
    have = load_json(OUT, {})
    todo = {}
    for x in open(os.path.join(RUN, "reveal", "ledger.jsonl")):
        r = json.loads(x)
        if not r["email"] or r["on_domain"]:
            continue
        pair = (r["domain"], domain(r["email"].split("@")[-1]))
        if not pair[1]:  # a personal mail domain: never the firm's
            continue
        if "|".join(pair) not in have or ("--recheck" in sys.argv and not have["|".join(pair)]["same_firm"]):
            todo[pair] = C[r["key"]]["name"]
    have = {k: v for k, v in have.items() if k.split("|")[1]}
    with cf.ThreadPoolExecutor(12) as ex:
        for pair, res in ex.map(check, todo.items()):
            have["|".join(pair)] = res
    dump_json(have, OUT)
    c = {}
    for v in have.values():
        c[v["basis"]] = c.get(v["basis"], 0) + 1
    print(json.dumps({"pairs": len(have), "by_basis": c}))


if __name__ == "__main__":
    main()
