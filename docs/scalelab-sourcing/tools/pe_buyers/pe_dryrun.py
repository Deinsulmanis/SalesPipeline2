"""Step 3: free cost dry run (no network, no spend).

Usage: python3 -I pe_dryrun.py <run_dir> --seed 20261211 [--p-found 0.96] [--p-ready 0.99] [--p-valid 0.55]
                                [--usd-per-credit 0.004] [--verify-usd 0.0005]

Per kept firm: target-title contacts known to QuickEnrich (free contact finder; keyword pull + domain query), filtered to the
ICP titles, ranked founder > managing partner > CEO/president > MD > CIO > principal > BD/origination, max 2, preferring
contacts with an email on file (has_email). A firm is enrichable when it has at least one such contact with has_email.
Form D related persons are matched to those contacts by first + last name (free).

Projections come ONLY from seeded random samples of >= 50 firms per source and per source x segment cell (the whole cell
when it has fewer than 50 firms), drawn from the kept pool (firms without a domain stay in the pool and count as 0).
The full free census is shown next to it as a cross-check. Reveal yield (p_found) and verification rates (p_ready = VALID +
catch-all flagged, p_valid = VALID only) are the commercial-roofing measurements until the pilot replaces them.
Writes <run>/dryrun.json, <run>/pilot_plan.json and <run>/firm_contacts.json (names inside, private). Prints counts only.
"""
import collections
import json
import math
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import dump_json, load_json  # noqa: E402
from pe_qe import rank, title_ok  # noqa: E402

RUN = sys.argv[1]
A = sys.argv[2:]
arg = lambda k, d: type(d)(A[A.index(k) + 1]) if k in A else d  # noqa: E731
SEED = arg("--seed", 20261211)
P_FOUND, P_READY, P_VALID = arg("--p-found", 0.96), arg("--p-ready", 0.99), arg("--p-valid", 0.55)
USD_CREDIT, USD_VERIFY = arg("--usd-per-credit", 0.004), arg("--verify-usd", 0.0005)
N = 50


def wilson(k, n, z=1.96):
    if not n:
        return (0.0, 0.0)
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (round(max(0, c - h), 3), round(min(1, c + h), 3))


def main():
    U = [f for f in load_json(os.path.join(RUN, "classified.json")) if not f["exclusions"]]
    dc = load_json(os.path.join(RUN, "qe", "qe_domain_contacts.json"), {})
    kw = {f["domain"]: f["contacts"] for f in load_json(os.path.join(RUN, "qe", "qe_keyword_firms.json"), [])}
    firm_contacts, stats = {}, collections.Counter()
    for f in U:
        d = f.get("domain") or ""
        seen, cs = set(), []
        for c in (dc.get(d) or []) + (kw.get(d) or []):
            k = c.get("emp_id") or (c.get("first_name"), c.get("last_name"))
            if k in seen or not title_ok(c.get("title")):
                continue
            seen.add(k)
            cs.append(c)
        named = {(p["first"].lower(), p["last"].lower()) for p in f.get("named_persons") or []}
        for c in cs:
            c["formd_named"] = ((c.get("first_name") or "").lower(), (c.get("last_name") or "").lower()) in named
        cs.sort(key=lambda c: (not c.get("has_email"), not c["formd_named"], rank(c.get("title"))[0], (c.get("title") or "")))
        pick = [c for c in cs if c.get("has_email")][:2]
        f["n_target_contacts"] = len(cs)
        f["n_with_email"] = sum(1 for c in cs if c.get("has_email"))
        f["reveals"] = len(pick)
        f["enrichable"] = bool(pick)
        firm_contacts[f["key"]] = {"domain": d, "picked": pick, "other_target_contacts": len(cs) - len(pick)}
        stats["formd_named_firms"] += bool(named)
        stats["formd_named_persons"] += len(named)
        stats["formd_named_matched_eligible"] += sum(1 for c in pick if c["formd_named"])
    dump_json(firm_contacts, os.path.join(RUN, "firm_contacts.json"))

    def cell_stats(pool, label):
        rng = random.Random(f"{SEED}-{label}")
        samp = pool if len(pool) <= N else rng.sample(pool, N)
        k = sum(1 for f in samp if f["enrichable"])
        rv = sum(f["reveals"] for f in samp)
        enr_rate = k / len(samp) if samp else 0
        rpf = rv / k if k else 0
        proj_reveals = len(pool) * enr_rate * rpf
        census_enr = sum(1 for f in pool if f["enrichable"])
        census_rev = sum(f["reveals"] for f in pool)
        credits = proj_reveals * P_FOUND
        ready = credits * P_READY
        return {"pool": len(pool), "sample_n": len(samp), "sample_is_census": len(samp) == len(pool),
                "sample_enrichable_rate": round(enr_rate, 3), "ci95": wilson(k, len(samp)), "reveals_per_enrichable": round(rpf, 2),
                "proj_enrichable_firms": round(len(pool) * enr_rate), "proj_reveals": round(proj_reveals),
                "proj_credits": round(credits), "proj_contact_ready": round(ready), "proj_valid_only": round(credits * P_VALID),
                "proj_usd": round(credits * USD_CREDIT + credits * USD_VERIFY, 2),
                "credits_per_ready_lead": round(credits / ready, 3) if ready else None,
                "usd_per_ready_lead": round((credits * USD_CREDIT + credits * USD_VERIFY) / ready, 4) if ready else None,
                "census_enrichable": census_enr, "census_reveals": census_rev,
                "sample_keys": [f["key"] for f in samp]}

    out = {"assumptions": {"p_found": P_FOUND, "p_ready": P_READY, "p_valid": P_VALID, "usd_per_credit": USD_CREDIT,
                           "verify_usd": USD_VERIFY, "seed": SEED, "sample_n": N},
           "by_source": {}, "by_source_segment": {}, "by_source_tier_census": {}, "totals": {}, "formd_named": dict(stats)}
    srcs = sorted({f["source"] for f in U})
    for s in srcs:
        pool = [f for f in U if f["source"] == s]
        out["by_source"][s] = cell_stats(pool, s)
        for seg in sorted({f["segment"] for f in pool}):
            out["by_source_segment"][f"{s}|{seg}"] = cell_stats([f for f in pool if f["segment"] == seg], f"{s}|{seg}")
        for t in ("T1", "T2", "T3"):
            tp = [f for f in pool if f["tier"] == t]
            out["by_source_tier_census"][f"{s}|{t}"] = {"firms": len(tp), "enrichable": sum(f["enrichable"] for f in tp),
                                                        "reveals": sum(f["reveals"] for f in tp)}
    seg_cells = out["by_source_segment"].values()
    tot = {k: sum(c[k] for c in seg_cells) for k in ("pool", "proj_enrichable_firms", "proj_reveals", "proj_credits",
                                                    "proj_contact_ready", "proj_valid_only", "census_enrichable", "census_reveals")}
    tot["proj_usd"] = round(sum(c["proj_usd"] for c in seg_cells), 2)
    tot["credits_per_ready_lead"] = round(tot["proj_credits"] / tot["proj_contact_ready"], 3) if tot["proj_contact_ready"] else None
    tot["usd_per_ready_lead"] = round(tot["proj_usd"] / tot["proj_contact_ready"], 4) if tot["proj_contact_ready"] else None
    out["totals"] = tot
    # Pilot plan: per source, a seeded random sample of 50 ENRICHABLE firms (stratified by segment, largest remainder),
    # 1 reveal each (top-ranked contact). Stage 1 = first 33 per source (<= 99 credits); stage 2 completes 50 per source.
    plan = {}
    for s in srcs:
        enr = [f for f in U if f["source"] == s and f["enrichable"]]
        by_seg = collections.defaultdict(list)
        for f in enr:
            by_seg[f["segment"]].append(f)
        raw = {g: N * len(v) / len(enr) for g, v in by_seg.items()} if enr else {}
        alloc = {g: int(x) for g, x in raw.items()}
        for g in sorted(raw, key=lambda g: raw[g] - alloc[g], reverse=True)[: max(0, min(N, len(enr)) - sum(alloc.values()))]:
            alloc[g] += 1
        picks = []
        for g, v in sorted(by_seg.items()):
            rng = random.Random(f"{SEED}-pilot-{s}-{g}")
            picks += [(g, f["key"]) for f in rng.sample(v, min(alloc.get(g, 0), len(v)))]
        random.Random(f"{SEED}-pilot-order-{s}").shuffle(picks)
        plan[s] = {"enrichable_pool": len(enr), "allocation": alloc, "stage1_keys": [k for _, k in picks[:33]],
                   "stage2_keys": [k for _, k in picks[33:]], "reveals_per_firm": 1}
    dump_json(plan, os.path.join(RUN, "pilot_plan.json"))
    dump_json(out, os.path.join(RUN, "dryrun.json"))
    slim = {k: ({kk: {x: y for x, y in vv.items() if x != "sample_keys"} for kk, vv in v.items()} if isinstance(v, dict) and k.startswith("by_source")
                and k != "by_source_tier_census" else v) for k, v in out.items()}
    print(json.dumps(slim, indent=1))
    print(json.dumps({s: {"pool": p["enrichable_pool"], "alloc": p["allocation"], "stage1": len(p["stage1_keys"]),
                          "stage2": len(p["stage2_keys"])} for s, p in plan.items()}, indent=1))


if __name__ == "__main__":
    main()
