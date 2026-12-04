"""Security QuickEnrich grow run: email reveals for the picked buyers. USES QUICKENRICH CREDITS (1 per email found).

Usage: python3 -I qe_reveal_bulk.py <grow_run> --max-credits N --seed S [--checkpoint 100] [--min-find 0.705] [--continue]

Reads <grow_run>/reveal/targets.json (qe_reveal_targets.py) and reveals each buyer with GET /api/employees/search
(LinkedIn URL + company URL + first / last name). Order: seeded shuffle, so the first --checkpoint reveals are a random
sample of all targets. Without --continue the run stops after the checkpoint and prints the find rate; with --continue
it goes on only if the checkpoint's find rate is >= --min-find (default 0.705 = the 94% projection less 25%).
Hard cap: stops before the credits spent in this folder (all runs) could pass --max-credits; stops if one call is
charged more than 1 credit; fails closed on any other API error, keeping what was already revealed.
Resumable: results are appended to <grow_run>/reveal/results.jsonl (private: names / emails) one line per reveal.
Prints counts only. Never prints the key.
"""
import json
import os
import random
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

URL = "https://app.quickenrich.io/api/employees/search"


def opt(args, name, default=None, cast=str):
    return cast(args[args.index(name) + 1]) if name in args else default


def reveal(t):
    c = t["contact"]
    li = (c.get("employee_linkedin") or "").strip()
    li = li if li.lower().startswith(("http://", "https://")) else ""  # QuickEnrich uses "N/A" for no profile
    q = {"linkedin_url": li, "company_url": c.get("company_url") or t["domain"],
         "first_name": c.get("first_name") or "", "last_name": c.get("last_name") or ""}
    req = urllib.request.Request(URL + "?" + urllib.parse.urlencode({k: v for k, v in q.items() if v}), headers={
        "Authorization": "Bearer " + os.environ["QUICK_ENRICH_API_KEY"], "Accept": "application/json"})
    for attempt in range(4):
        try:
            return json.load(urllib.request.urlopen(req, timeout=90))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return {"success": False, "code": 404, "data": [], "meta": {"credits_used": 0, "reason": "NOT_FOUND_404"}}
            if e.code == 429 or e.code >= 500:
                time.sleep(5 * (attempt + 1))
                continue
            raise SystemExit(f"email search HTTP {e.code} (fail closed; results so far are saved)")
        except (urllib.error.URLError, TimeoutError):
            time.sleep(5 * (attempt + 1))
    raise SystemExit("email search: repeated failures (fail closed; results so far are saved)")


def main():
    G, args = sys.argv[1], sys.argv[2:]
    cap, seed = opt(args, "--max-credits", cast=int), opt(args, "--seed", cast=int)
    ck, min_find = opt(args, "--checkpoint", 100, int), opt(args, "--min-find", 0.705, float)
    if cap is None or seed is None:
        raise SystemExit("--max-credits and --seed are required")
    d = os.path.join(G, "reveal")
    targets = [t for t in json.load(open(os.path.join(d, "targets.json"))) if t["buyer_tier"] != "NO_BUYER"]
    targets.sort(key=lambda t: t["domain"])
    random.Random(seed).shuffle(targets)
    res_p = os.path.join(d, "results.jsonl")
    done = [json.loads(x) for x in open(res_p)] if os.path.exists(res_p) else []
    seen = {r["domain"] for r in done}
    spent = sum(r["credits_used"] for r in done)

    def status(stop):
        f = sum(r["found"] for r in done)
        cks = done[:ck]
        print(json.dumps({"stopped": stop, "targets": len(targets), "attempted": len(done), "found": f,
                          "credits_spent": spent, "cap": cap,
                          "checkpoint_find_rate": round(sum(r["found"] for r in cks) / len(cks), 3) if cks else None,
                          "remaining_credits": done[-1].get("remaining_credits") if done else None}))

    if len(done) >= ck and "--continue" in args:
        rate = sum(r["found"] for r in done[:ck]) / ck
        if rate < min_find:
            status(f"checkpoint find rate {rate:.3f} < {min_find}: not continuing")
            return
    with open(res_p, "a") as fh:
        for t in targets:
            if t["domain"] in seen:
                continue
            if len(done) >= ck and "--continue" not in args:
                status("checkpoint reached")
                return
            if spent + 1 > cap:
                status("credit cap reached")
                return
            r = reveal(t)
            data = r.get("data") or {}
            data = data if isinstance(data, dict) else {}
            meta = r.get("meta") or {}
            used = meta.get("credits_used") or 0
            if used > 1:
                raise SystemExit(f"charged {used} credits for one reveal: stopping")
            email = (data.get("email") or "").strip()
            rec = {"domain": t["domain"], "step": t["step"], "found": bool(email), "email": email,
                   "email_verification_date": data.get("email_verification_date"), "credits_used": used,
                   "remaining_credits": meta.get("remaining_credits"), "reason": meta.get("reason"),
                   "response_keys": sorted(data.keys())}
            fh.write(json.dumps(rec) + "\n")
            fh.flush()
            done.append(rec)
            seen.add(t["domain"])
            spent += used
            time.sleep(0.2)
    status("all targets attempted")


if __name__ == "__main__":
    main()
