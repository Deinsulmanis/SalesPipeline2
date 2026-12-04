"""Exact dedupe against the 2026-12-03 security sweep (the 603 gated firms and the 212 contact_ready buyers).

Usage (report): python3 -I qe_prior.py <sweep_dir> <qe_run_dir>
  <sweep_dir>   runs-private/security-sweep-2026-12-03 with icp_decisions_all_603.json and contact_ready.csv
  <qe_run_dir>  a QuickEnrich run with firms_deduped.json and icp_decisions.json
Prints, counts only: firms and PASS firms by primary source, split into new vs already in the sweep. Writes
<qe_run_dir>/prior_hits.json ({domain: why}).

Prior keys: each 603 domain and its final redirect hosts; each 212 domain and the buyer's email domain (free mailbox
domains are never keys). A QuickEnrich firm is prior when its domain or its contact's email domain is a key.
"""
import collections
import csv
import json
import os
import re
import sys

FREE_MAIL = {"gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "aol.com", "icloud.com", "msn.com", "live.com",
             "comcast.net", "att.net", "sbcglobal.net", "verizon.net", "me.com", "ymail.com", "protonmail.com"}


def root(d):
    d = re.sub(r"^https?://", "", (d or "").strip().lower()).split("/")[0].split(":")[0].split("?")[0]
    return d[4:] if d.startswith("www.") else d


def load_prior(sweep_dir):
    prior = {}
    for x in json.load(open(os.path.join(sweep_dir, "icp_decisions_all_603.json"))):
        prior.setdefault(root(x["domain"]), "603")
        for h in x.get("final_hosts") or []:
            prior.setdefault(root(h), "603_redirect")
    for x in csv.DictReader(open(os.path.join(sweep_dir, "contact_ready.csv"))):
        prior[root(x["domain"])] = "212"
        e = root((x.get("email") or "").split("@")[-1])
        if e and e not in FREE_MAIL:
            prior.setdefault(e, "212_email")
    prior.pop("", None)
    return prior


def prior_why(prior, domain, email_domain=None):
    for d in (root(domain), root(email_domain)):
        if d and d not in FREE_MAIL and d in prior:
            return prior[d]
    return None


def primary(src):
    return "A" if "A" in src else ("B" if "B" in src else "C")


def main():
    sweep, run = sys.argv[1], sys.argv[2]
    prior = load_prior(sweep)
    firms = json.load(open(os.path.join(run, "firms_deduped.json")))
    dec = {d["domain"]: d["decision"] for d in json.load(open(os.path.join(run, "icp_decisions.json")))}
    hits, stats = {}, collections.defaultdict(collections.Counter)
    for f in firms:
        why = prior_why(prior, f["domain"], f["contact"].get("email_domain"))
        s = primary(f["sources"])
        k = "prior" if why else "new"
        stats[s][f"firms_{k}"] += 1
        stats[s][f"{dec.get(f['domain'], 'NONE')}_{k}"] += 1
        if why:
            hits[f["domain"]] = why
    json.dump(hits, open(os.path.join(run, "prior_hits.json"), "w"), indent=1)
    out = {s: dict(sorted(v.items())) for s, v in sorted(stats.items())}
    out["ALL"] = dict(sorted(sum(stats.values(), collections.Counter()).items()))
    out["prior_keys"] = len(prior)
    out["hits_by_why"] = dict(collections.Counter(hits.values()))
    rv = os.path.join(run, "reveal", "results.json")
    if os.path.exists(rv):  # how many paid reveals landed on sweep firms despite the 12-04 proxy check
        r = json.load(open(rv))
        out["revealed_47_in_prior"] = sum(1 for x in r if x["domain"] in hits)
        out["revealed_found_not_prior"] = sum(1 for x in r if x["found"] and x["domain"] not in hits)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
