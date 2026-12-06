"""Commercial roofing pilot: checkpoint owner-email reveals (B5). USES QUICKENRICH CREDITS (1 per email found).

Usage: python3 -I roof_reveal.py <run> --n 50 --seed 20261204 [--projected-cpl 1.0] [--dry-run]

Seeded random sample of PASS firms from <run>/icp_decisions.json, split across pools (P1 / P2 / P3x) in proportion to each
pool's projected PASS count (pool size x measured pass rate, largest remainder). Reveals the firm's owner-level contact
(from roof_qe_pull.py) with GET /api/employees/search (LinkedIn URL when present, else name + company URL).
Every sampled firm was already checked read-only against outreach_leads / linkedin_outreach (roof_sample.py --prod-sql).

Hard cap 50 attempts; refuses to run twice into the same run folder. Cost check after the first 10 reveals and after every
reveal from then on: stops if credits per email found is more than 25% over --projected-cpl.
Writes (private): <run>/reveal/sample.json, <run>/reveal/results.json, <run>/to_verify.csv (single "email" column; the
owner verifies in GetLeads, Claude Code does not verify). Prints counts only. Never prints the key.
"""
import csv
import json
import os
import random
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

RUN = sys.argv[1]
args = sys.argv[2:]
N = int(args[args.index("--n") + 1])
SEED = int(args[args.index("--seed") + 1])
CPL = float(args[args.index("--projected-cpl") + 1]) if "--projected-cpl" in args else 1.0
DRY = "--dry-run" in args
HARD_CAP = 50
URL = "https://app.quickenrich.io/api/employees/search"
SRC = {"P1": "firms_P1_deduped.json", "P2": "firms_P2_deduped.json", "P3x": "firms_P3_deduped.json"}


def sample():
    dec = json.load(open(os.path.join(RUN, "icp_decisions.json")))
    meta = json.load(open(os.path.join(RUN, "sample_meta.json")))
    firms = {}
    for pool, f in SRC.items():
        for x in json.load(open(os.path.join(RUN, f))):
            firms[(pool, x["domain"])] = x
    passes, rates = {}, {}
    for pool in SRC:
        rows = [d for d in dec if d["pool"] == pool]
        ok = [d for d in rows if d["decision"] == "PASS"]
        passes[pool] = sorted(firms[(pool, d["domain"])]["domain"] for d in ok)
        rates[pool] = len(ok) / len(rows)
    proj = {k: meta["pool_sizes"][k] * rates[k] for k in SRC}
    raw = {k: N * v / sum(proj.values()) for k, v in proj.items()}
    alloc = {k: int(x) for k, x in raw.items()}
    for k in sorted(raw, key=lambda k: raw[k] - alloc[k], reverse=True)[: N - sum(alloc.values())]:
        alloc[k] += 1
    pick = []
    for k in SRC:
        if alloc[k] > len(passes[k]):
            raise SystemExit(f"{k}: needs {alloc[k]} PASS firms, sample has {len(passes[k])}: gate more first")
        rng = random.Random(f"{SEED}-reveal-{k}")
        for d in rng.sample(passes[k], alloc[k]):
            pick.append(dict(firms[(k, d)], pool=k))
    return pick, {"pass_rate": {k: round(v, 4) for k, v in rates.items()}, "projected_pass": {k: round(v) for k, v in proj.items()},
                  "allocation": alloc}


def reveal(f):
    c = f["contact"]
    li = (c.get("employee_linkedin") or "").strip()
    li = li if li.lower().startswith(("http://", "https://")) else ""
    q = {"linkedin_url": li, "company_url": f.get("company_url") or f["domain"],
         "first_name": c.get("first_name") or "", "last_name": c.get("last_name") or ""}
    req = urllib.request.Request(URL + "?" + urllib.parse.urlencode({k: v for k, v in q.items() if v}), headers={
        "Authorization": "Bearer " + os.environ["QUICK_ENRICH_API_KEY"], "Accept": "application/json"})
    for attempt in range(3):
        try:
            return json.load(urllib.request.urlopen(req, timeout=90))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return {"success": False, "code": 404, "data": [], "meta": {"credits_used": 0}}
            if e.code == 429 or e.code >= 500:
                time.sleep(5 * (attempt + 1))
                continue
            raise RuntimeError(f"email search HTTP {e.code}: {e.read()[:200]!r}")
    raise RuntimeError("email search: repeated failures")


def main():
    if N > HARD_CAP:
        raise SystemExit(f"--n {N} is over the hard cap of {HARD_CAP}")
    out_dir = os.path.join(RUN, "reveal")
    if os.path.exists(os.path.join(out_dir, "results.json")) and not DRY:
        raise SystemExit("reveal/results.json exists: refusing to reveal again in this run")
    os.makedirs(out_dir, exist_ok=True)
    pick, meta = sample()
    json.dump(pick, open(os.path.join(out_dir, "sample.json"), "w"), indent=1)
    json.dump(dict(meta, seed=SEED, n=N, projected_cpl=CPL), open(os.path.join(out_dir, "sample_meta.json"), "w"), indent=1)
    print(json.dumps(dict(meta, sample=len(pick), projected_credits=round(len(pick) * CPL * 0.94),
                          with_linkedin=sum(1 for f in pick if (f["contact"].get("employee_linkedin") or "").startswith("http")))))
    if DRY:
        return
    results, credits, stop = [], 0, None
    for f in pick[:HARD_CAP]:
        try:
            d = reveal(f)
        except RuntimeError as e:
            json.dump(results, open(os.path.join(out_dir, "results_partial.json"), "w"), indent=1)
            raise SystemExit(f"{e} (stopped after {len(results)} reveals; partial results saved)")
        data = d.get("data") or {}
        email = (data.get("email") or "").strip() if isinstance(data, dict) else ""
        used = (d.get("meta") or {}).get("credits_used") or 0
        credits += used
        results.append({"domain": f["domain"], "pool": f["pool"], "found": bool(email), "email": email,
                        "email_domain_matches": bool(email) and email.split("@")[-1].lower().removeprefix("www.") == f["domain"],
                        "email_verification_date": data.get("email_verification_date") if isinstance(data, dict) else None,
                        "credits_used": used, "remaining_credits": (d.get("meta") or {}).get("remaining_credits"),
                        "reason": (d.get("meta") or {}).get("reason")})
        found = sum(r["found"] for r in results)
        if len(results) >= 10 and (credits / max(found, 1)) > 1.25 * CPL:
            stop = f"cost per email {credits / max(found, 1):.2f} credits is over 125% of the projected {CPL}"
            break
        time.sleep(0.2)
    json.dump(results, open(os.path.join(out_dir, "results.json"), "w"), indent=1)
    with open(os.path.join(RUN, "to_verify.csv"), "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["email"])
        for r in results:
            if r["email"]:
                w.writerow([r["email"]])
    by = {}
    for r in results:
        s = by.setdefault(r["pool"], {"attempted": 0, "found": 0, "on_domain": 0, "credits": 0})
        s["attempted"] += 1
        s["found"] += r["found"]
        s["on_domain"] += r["email_domain_matches"]
        s["credits"] += r["credits_used"]
    print(json.dumps({"attempted": len(results), "found": sum(r["found"] for r in results), "credits_used": credits,
                      "on_domain": sum(r["email_domain_matches"] for r in results), "stopped": stop,
                      "remaining_credits": results[-1]["remaining_credits"] if results else None, "by_pool": by}, indent=1))


if __name__ == "__main__":
    main()
