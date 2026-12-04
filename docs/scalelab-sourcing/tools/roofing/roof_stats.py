"""Commercial roofing pilot: counts and projection for the run report (Part C). Reads the private run folder, prints and
writes <run>/stats.json (counts and percentages only; no names or emails).

Usage: python3 -I roof_stats.py <run>
Projection per pool (never blended): pool x pass % x email found % x VALID % (60-90% until the owner's verification).
Pass % and found % come from that pool's own seeded samples; pools whose reveal sample is small are flagged.
"""
import collections
import json
import math
import os
import sys

RUN = sys.argv[1]
VALID = (0.6, 0.9)


def wilson(k, n, z=1.96):
    if not n:
        return (0, 0)
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (round(100 * (c - h), 1), round(100 * (c + h), 1))


def main():
    meta = json.load(open(os.path.join(RUN, "sample_meta.json")))
    dec = json.load(open(os.path.join(RUN, "icp_decisions.json")))
    rev = json.load(open(os.path.join(RUN, "reveal", "results.json")))
    out = {"pools": {}, "total": {}}
    for pool, size in meta["pool_sizes"].items():
        rows = [d for d in dec if d["pool"] == pool]
        n = len(rows)
        k = sum(d["decision"] == "PASS" for d in rows)
        mixed = sum(d["reason_code"] == "MIXED_FOCUS" for d in rows)
        rv = [r for r in rev if r["pool"] == pool]
        found = sum(r["found"] for r in rv)
        fr = found / len(rv) if rv else 0
        pr = k / n
        pas = size * pr
        emails = pas * fr
        out["pools"][pool] = {
            "pool_firms": size, "gated": n, "pass": k, "pass_pct": round(100 * pr, 1), "pass_ci95": wilson(k, n),
            "mixed_hold": mixed, "pass_plus_mixed_pct": round(100 * (k + mixed) / n, 1),
            "reasons": dict(collections.Counter(f"{d['decision']}:{d['reason_code']}" for d in rows).most_common()),
            "reveal_attempted": len(rv), "reveal_found": found, "found_pct": round(100 * fr, 1),
            "on_domain": sum(r["email_domain_matches"] for r in rv), "credits": sum(r["credits_used"] for r in rv),
            "reveal_sample_small": len(rv) < 20,
            "projected_pass": round(pas), "projected_pass_plus_mixed": round(size * (k + mixed) / n),
            "projected_emails": round(emails),
            "contact_ready_60": round(emails * VALID[0]), "contact_ready_90": round(emails * VALID[1]),
            "credits_to_reveal_all_pass": round(emails), "credits_per_contact_ready": [round(1 / VALID[1], 2), round(1 / VALID[0], 2)],
            "jev_requests_to_gate_pool": size,
        }
    P = out["pools"]
    for key in ("pool_firms", "projected_pass", "projected_pass_plus_mixed", "projected_emails", "contact_ready_60",
                "contact_ready_90", "credits_to_reveal_all_pass", "reveal_attempted", "reveal_found", "on_domain", "credits", "gated", "pass"):
        out["total"][key] = sum(v[key] for v in P.values())
    t = out["total"]
    t["found_pct"] = round(100 * t["reveal_found"] / t["reveal_attempted"], 1)
    t["on_domain_pct_of_found"] = round(100 * t["on_domain"] / t["reveal_found"], 1)
    t["credits_per_email"] = round(t["credits"] / t["reveal_found"], 2)
    jev = [json.loads(l) for l in open(os.path.join(RUN, "jev_usage.jsonl"))]
    tok = sum(u["usage"]["input_tokens"] + u["usage"]["output_tokens"] for u in jev)
    t["jev_requests"] = len(jev)
    t["jev_usd"] = round(tok * 0.042 / 1e6, 4)
    t["jev_usd_per_request"] = round(tok * 0.042 / 1e6 / len(jev), 6)
    t["jev_usd_to_gate_all_pools"] = round(t["pool_firms"] * t["jev_usd_per_request"], 2)
    t["jev_models"] = sorted({u["model"] for u in jev})
    json.dump(out, open(os.path.join(RUN, "stats.json"), "w"), indent=1)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
