"""Security QuickEnrich test: gate counts by source (Step 3) and the projection (Step 5). Counts only, no names.

Usage: python3 -I qe_stats.py <run> [--prior-ready 212] [--target 1000] [--usd-per-credit 0.004,0.0048]

Primary source per firm: A if the guard-keyword (bio_li) query found it, else B, else C (B and C are disjoint industries).
Projection per source: kept firms x measured PASS rate x measured email-find rate x VALID rate (60% / 90% until the owner's
verification is back). QuickEnrich charges 1 credit per email found, so credits per send-ready lead = 1 / VALID rate.
"""
import collections
import json
import os
import sys

RUN = sys.argv[1]
args = sys.argv[2:]


def arg(name, default):
    return args[args.index(name) + 1] if name in args else default


PRIOR = int(arg("--prior-ready", 212))
TARGET = int(arg("--target", 1000))
USD = [float(x) for x in arg("--usd-per-credit", "0.004,0.0048").split(",")]
VALID = (0.60, 0.90)


def primary(src):
    return "A" if "A" in src else ("B" if "B" in src else "C")


def main():
    firms = {f["domain"]: f for f in json.load(open(os.path.join(RUN, "firms_deduped.json")))}
    dec = json.load(open(os.path.join(RUN, "icp_decisions.json")))
    gate = collections.defaultdict(collections.Counter)
    reasons = collections.defaultdict(collections.Counter)
    for d in dec:
        s = primary(firms[d["domain"]]["sources"])
        gate[s][d["decision"]] += 1
        reasons[d["decision"]][d["reason_code"]] += 1
        if d["decision"] == "HOLD" and d["reason_code"] == "UNVERIFIED":
            r = d["reason"]
            k = ("site not readable" if r.startswith("first-party site not readable") else "identity conflict" if r.startswith("identity conflict")
                 else "guard / patrol or commercial core not shown")
            reasons["HOLD detail"][k] += 1
    # tags: each firm counted under every query that found it (A/B/C overlap), for the by-query view
    gate_by_tag = {t: collections.Counter(d["decision"] for d in dec if t in firms[d["domain"]]["sources"]) for t in "ABC"}
    out = {"gate_by_primary_source": {k: dict(v) for k, v in sorted(gate.items())},
           "gate_by_query_tag": {k: dict(v) for k, v in gate_by_tag.items()},
           "reasons": {k: dict(v.most_common()) for k, v in reasons.items()},
           "pass_size_mix": dict(collections.Counter(firms[d["domain"]]["employee_count"] for d in dec if d["decision"] == "PASS").most_common())}
    rv_path = os.path.join(RUN, "reveal", "results.json")
    if os.path.exists(rv_path):
        rv = json.load(open(rv_path))
        att, found = len(rv), sum(r["found"] for r in rv)
        credits = sum(r["credits_used"] for r in rv)
        find = found / att if att else 0
        meta = json.load(open(os.path.join(RUN, "reveal", "sample_meta.json")))
        pc = meta["allocation"].get("prior_check", {})
        per_src = {}
        for s in sorted(gate):
            n = sum(gate[s].values())
            p = gate[s]["PASS"] / n if n else 0
            rs = [r for r in rv if r["primary_source"] == s]
            f_s = sum(r["found"] for r in rs) / len(rs) if rs else None
            c = pc.get(s, {"checked": 0, "likely_prior": 0})
            prior = c["likely_prior"] / c["checked"] if c["checked"] else 0.0
            new_pass = gate[s]["PASS"] * (1 - prior)  # PASS firms not likely already in the 2026-12-03 sweep
            per_src[s] = {"gated": n, "pass": gate[s]["PASS"], "pass_rate": round(p, 3),
                          "likely_prior_rate": round(prior, 3), "prior_checked": c["checked"], "new_pass_est": round(new_pass),
                          "reveal_sample": len(rs), "find_rate_sample": None if f_s is None else round(f_s, 3),
                          "emails_if_all_new_passes_revealed": round(new_pass * find),
                          "send_ready_low": round(new_pass * find * VALID[0]),
                          "send_ready_high": round(new_pass * find * VALID[1])}
        new_needed = max(TARGET - PRIOR, 0)
        pool_low = sum(v["send_ready_low"] for v in per_src.values())
        pool_high = sum(v["send_ready_high"] for v in per_src.values())
        proj = {"new_send_ready_needed": new_needed,
                "this_pool_send_ready_low_high": [pool_low, pool_high],
                "pool_covers_target": {"at_60pct": pool_low >= new_needed, "at_90pct": pool_high >= new_needed}}
        for v in VALID:
            credits_needed = new_needed / v                # credits are charged per email found
            attempts_needed = new_needed / (find * v) if find else None
            passes_available = sum(per_src[s]["new_pass_est"] for s in per_src)
            proj[f"valid_{int(v * 100)}"] = {
                "credits_for_target": round(credits_needed), "reveal_attempts_for_target": None if attempts_needed is None else round(attempts_needed),
                "passes_available": passes_available, "usd": [round(credits_needed * u, 2) for u in USD],
                "credits_to_reveal_whole_pool": round(passes_available * find), "send_ready_from_whole_pool": round(passes_available * find * v)}
        out["checkpoint"] = {"attempted": att, "found": found, "find_rate": round(find, 3), "credits_used": credits,
                             "credits_per_email": round(credits / found, 3) if found else None,
                             "usd_per_email": [round(credits / found * u, 4) for u in USD] if found else None,
                             "email_domain_matches": sum(r["email_domain_matches"] for r in rv)}
        out["projection_by_source"] = per_src
        out["projection"] = proj
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
