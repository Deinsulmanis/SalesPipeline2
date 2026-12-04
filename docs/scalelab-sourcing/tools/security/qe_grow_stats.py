"""Security QuickEnrich grow run: counts for the run report. Free, no network. Counts only on stdout (no names, emails).

Usage: python3 -I qe_grow_stats.py <grow_run> <test_run> <sweep_dir>
  Step 1  <test_run>: 2026-12-04 PASS list re-deduped exactly against the sweep (qe_prior.load_prior)
  Step 2  <grow_run>/regate: re-gate of the new HOLDs (sec_deep crawl, services / about pages, news check)
  Step 3  <grow_run>/s3: widened contact-finder pull, deduped and gated
  Step 4  <grow_run>/cf: company-finder checkpoint sample, deduped and gated
Writes <grow_run>/grow_stats.json.
"""
import collections
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from qe_prior import load_prior, prior_why  # noqa: E402

G, T, S = sys.argv[1], sys.argv[2], sys.argv[3]
CF_POOL = 2936


def load(p):
    return json.load(open(p))


def by(rows, key):
    return dict(sorted(collections.Counter(key(r) for r in rows).items()))


def step1():
    prior = load_prior(S)
    firms = {f["domain"]: f for f in load(os.path.join(T, "firms_deduped.json"))}
    dec = load(os.path.join(T, "icp_decisions.json"))
    prim = lambda s: "A" if "A" in s else ("B" if "B" in s else "C")  # noqa: E731
    new_pass = [d for d in dec if d["decision"] == "PASS"
                and not prior_why(prior, d["domain"], firms[d["domain"]]["contact"].get("email_domain"))]
    rv = load(os.path.join(T, "reveal", "results.json"))
    np = {d["domain"] for d in new_pass}
    return {"pass_before_dedupe": sum(1 for d in dec if d["decision"] == "PASS"), "new_pass": len(new_pass),
            "new_pass_by_source": by(new_pass, lambda d: prim(firms[d["domain"]]["sources"])),
            "new_pass_with_email_contact": len(new_pass),  # the 12-04 pull asked has_email = true
            "revealed_found_at_new_pass": sum(1 for x in rv if x["found"] and x["domain"] in np)}, np


def gated(run, group_key=None):
    comps = {c["domain"]: c for c in load(os.path.join(run, "companies.json"))}
    dec = load(os.path.join(run, "icp_decisions.json"))
    out = {"firms": len(dec), "decisions": by(dec, lambda d: d["decision"]),
           "reasons": by(dec, lambda d: d["decision"] + ":" + d["reason_code"])}
    p = [d for d in dec if d["decision"] == "PASS"]
    out["pass"] = len(p)
    out["pass_by_source"] = by(p, lambda d: comps[d["domain"]].get("primary_source") or "?")
    out["pass_without_email_contact"] = sum(1 for d in p if comps[d["domain"]].get("has_email") is False)
    if group_key:
        out["pass_by_group"] = by(p, lambda d: comps[d["domain"]][group_key])
        out["decisions_by_group"] = by(dec, lambda d: comps[d["domain"]][group_key] + ":" + d["decision"])
    return out, {d["domain"] for d in p}


def jev(run):
    """USD spent by sec_gate in this run dir (its own ledger total, printed on the last line of gate.log)."""
    p = os.path.join(run, "gate.log")
    if not os.path.exists(p):
        return None
    vals = [line.split()[1] for line in open(p) if line.startswith("jev_spent_usd")]
    return float(vals[-1]) if vals else None


def main():
    s1, p1 = step1()
    rg_dir = os.path.join(G, "regate")
    # Step 2 primary source: the test run's sources (A/B/C)
    tcomps = {c["domain"]: c for c in load(os.path.join(T, "companies.json"))}
    rcomps = load(os.path.join(rg_dir, "companies.json"))
    for c in rcomps:
        src = tcomps.get(c["domain"], {}).get("source", "") or c.get("source", "")
        c["primary_source"] = "A" if "A" in src else ("B" if "B" in src else "C")
    json.dump(rcomps, open(os.path.join(rg_dir, "companies.json"), "w"), indent=1)
    s2, p2 = gated(rg_dir, "regate_group")
    s3, p3 = gated(os.path.join(G, "s3"))
    s4, p4 = gated(os.path.join(G, "cf"))
    meta = load(os.path.join(G, "cf", "cf_sample_meta.json"))
    drops = load(os.path.join(G, "cf", "dedupe_drops.json"))
    s4.update({"credits_spent_sample": meta["credits_spent"], "credits_spent_probe": 1, "rows": meta["rows"],
               "cells_nonempty": meta["cells_nonempty"], "partial_cells": meta["partial_cells"],
               "rows_by_cell": by(load(os.path.join(G, "cf", "cf_rows.json")), lambda r: r["_cell"]),
               "dropped": by(drops, lambda d: d["why"].replace("SEEN_2026_12_04", "SEEN_QE")),
               "new_after_dedupe": meta["rows"] - len(drops)})
    rate = s4["pass"] / meta["rows"]
    s4["new_pass_per_row"] = round(rate, 4)
    s4["projected_new_pass_full_pool"] = round(CF_POOL * rate)
    s4["credits_per_new_pass"] = round(meta["credits_spent"] / max(1, s4["pass"]), 2)
    overlap = len((p1 & p2) | (p1 & p3) | (p2 & p3) | (p4 & (p1 | p2 | p3)))
    out = {"step1": s1, "step2": s2, "step3": s3, "step4": s4, "pass_overlap_between_steps": overlap,
           "new_pass_free_steps_1_3": len(p1 | p2 | p3), "new_pass_with_step4_sample": len(p1 | p2 | p3 | p4),
           "jev_usd": {"regate": jev(rg_dir), "s3": jev(os.path.join(G, "s3")), "cf": jev(os.path.join(G, "cf"))}}
    json.dump(out, open(os.path.join(G, "grow_stats.json"), "w"), indent=1)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
