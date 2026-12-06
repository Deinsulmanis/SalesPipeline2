"""Commercial roofing: full owner-email reveal for every PASS firm (strict and MIXED). USES QUICKENRICH CREDITS
(1 per email found; not-found costs 0). Owner authorization 2026-12-05: QuickEnrich cap 3,000 credits.

Usage: python3 -I roof_reveal_full.py <run> --cap 3000 [--max 50] [--focus MIXED|CORE|ALL] [--reuse <results.json>]
                                       [--projected-cpl 1.0] [--threads 3] [--dry-run]

Candidates: PASS rows of <run>/icp_decisions.json (focus_tag COMMERCIAL_CORE or MIXED_COMMERCIAL_RESIDENTIAL), joined to
the firm's owner-level contact from roof_qe_pull.py (Owner > CEO > President > Founder). Reveal = GET /api/employees/search
(LinkedIn URL when present, else first/last name + company URL), as in roof_reveal.py.
--reuse loads an earlier run's results (the pilot checkpoint) so those firms are not paid for again.
Every attempt is appended to <run>/reveal/ledger.jsonl, so a rerun resumes and never reveals a firm twice.
Hard stops: credits spent in this run (ledger) + reveals in flight would pass --cap; the balance drop seen in
remaining_credits passes --cap; after 50 reveals, credits per email found > 125% of --projected-cpl; any API error
other than 404 / 429 / 5xx (fail closed: nothing is substituted). --max N caps attempts in this invocation (checkpoint).
Writes (private): reveal/ledger.jsonl, reveal/results_full.json. Prints counts only; never prints the key or emails.
"""
import concurrent.futures as cf
import json
import os
import random
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

RUN = sys.argv[1]
A = sys.argv[2:]


def opt(k, d=None, f=str):
    return f(A[A.index(k) + 1]) if k in A else d


CAP = opt("--cap", None, int)
MAX = opt("--max", None, int)
FOCUS = opt("--focus", "ALL")
REUSE = opt("--reuse")
CPL = opt("--projected-cpl", 1.0, float)
THREADS = opt("--threads", 3, int)
DRY = "--dry-run" in A
URL = "https://app.quickenrich.io/api/employees/search"
SRC = {"P1": "firms_P1_deduped.json", "P2": "firms_P2_deduped.json", "P3x": "firms_P3_deduped.json"}
OUT = os.path.join(RUN, "reveal")
LEDGER = os.path.join(OUT, "ledger.jsonl")
lock = threading.Lock()


def candidates():
    dec = json.load(open(os.path.join(RUN, "icp_decisions.json")))
    firms = {}
    for pool, f in SRC.items():
        for x in json.load(open(os.path.join(RUN, f))):
            firms[(pool, x["domain"])] = x
    want = {"ALL": ("COMMERCIAL_CORE", "MIXED_COMMERCIAL_RESIDENTIAL"), "CORE": ("COMMERCIAL_CORE",),
            "MIXED": ("MIXED_COMMERCIAL_RESIDENTIAL",)}[FOCUS]
    out, seen = [], set()
    for d in sorted(dec, key=lambda d: d["pool"]):  # a domain in two pools (P1 and P2) is revealed once, under P1
        if d["decision"] == "PASS" and d.get("focus_tag") in want and d["domain"] not in seen:
            seen.add(d["domain"])
            out.append(dict(firms[(d["pool"], d["domain"])], pool=d["pool"], focus_tag=d["focus_tag"]))
    random.Random("20261205-reveal").shuffle(out)  # seeded order, so a --max checkpoint is a random sample
    return out


LI_OK = re.compile(r"^https?://([a-z]{2,3}\.)?linkedin\.com/(in|pub)/[A-Za-z0-9%_.\-]+/?$")


def reveal(f, use_li=True):
    c = f["contact"]
    li = (c.get("employee_linkedin") or "").strip()
    li = li if use_li and LI_OK.match(li) else ""  # a malformed URL gets a 422: use name + company instead
    q = {"linkedin_url": li, "company_url": f.get("company_url") or f["domain"],
         "first_name": c.get("first_name") or "", "last_name": c.get("last_name") or ""}
    req = urllib.request.Request(URL + "?" + urllib.parse.urlencode({k: v for k, v in q.items() if v}), headers={
        "Authorization": "Bearer " + os.environ["QUICK_ENRICH_API_KEY"], "Accept": "application/json"})
    for attempt in range(4):
        try:
            return json.load(urllib.request.urlopen(req, timeout=90))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return {"success": False, "code": 404, "data": [], "meta": {"credits_used": 0, "reason": "HTTP_404"}}
            if e.code == 422 and li:
                return reveal(f, use_li=False)
            if e.code == 429 or e.code >= 500:
                time.sleep(6 * (attempt + 1))
                continue
            raise RuntimeError(f"email search HTTP {e.code}: {e.read()[:200]!r}")
        except (urllib.error.URLError, TimeoutError) as e:
            time.sleep(6 * (attempt + 1))
            last = e
    raise RuntimeError("email search: repeated failures")


def row(f, d):
    data = d.get("data") or {}
    data = data if isinstance(data, dict) else {}
    email = (data.get("email") or "").strip()
    m = d.get("meta") or {}
    return {"domain": f["domain"], "pool": f["pool"], "focus_tag": f["focus_tag"], "found": bool(email), "email": email,
            "email_domain_matches": bool(email) and email.split("@")[-1].lower().removeprefix("www.") == f["domain"],
            "email_verification_date": data.get("email_verification_date"), "credits_used": m.get("credits_used") or 0,
            "remaining_credits": m.get("remaining_credits"), "reason": m.get("reason"), "source": "full_run",
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}


def main():
    os.makedirs(OUT, exist_ok=True)
    if CAP is None:
        raise SystemExit("--cap is required")
    done = {}
    if os.path.exists(LEDGER):
        for ln in open(LEDGER):
            r = json.loads(ln)
            done[r["domain"]] = r
    reused = {}
    if REUSE:
        for r in json.load(open(REUSE)):
            reused[r["domain"]] = dict(r, source="pilot_checkpoint")
    cands = candidates()
    todo = [f for f in cands if f["domain"] not in done and f["domain"] not in reused]
    spent = sum(r["credits_used"] for r in done.values())
    plan = {"pass_firms": len(cands), "by_focus": {}, "already_revealed": len(cands) - len(todo), "to_reveal_now": min(len(todo), MAX or len(todo)),
            "credits_spent_so_far": spent, "cap": CAP, "projected_credits_now": round(min(len(todo), MAX or len(todo)) * 0.96 * CPL)}
    for f in cands:
        plan["by_focus"][f["focus_tag"]] = plan["by_focus"].get(f["focus_tag"], 0) + 1
    print(json.dumps(plan))
    if DRY:
        return
    todo = todo[:MAX] if MAX else todo
    st = {"spent": spent, "inflight": 0, "found": sum(r["found"] for r in done.values()), "n": len(done), "stop": None,
          "start_balance": None}
    stop = threading.Event()

    def one(f):
        with lock:
            if stop.is_set():
                return
            if st["spent"] + st["inflight"] + 1 > CAP:
                st["stop"] = f"cap {CAP} reached"
                stop.set()
                return
            st["inflight"] += 1
        try:
            d = reveal(f)
        except Exception as e:
            with lock:
                st["inflight"] -= 1
                st["stop"] = f"fail closed: {str(e)[:160]}"
            stop.set()
            return
        r = row(f, d)
        with lock:
            st["inflight"] -= 1
            st["spent"] += r["credits_used"]
            st["found"] += r["found"]
            st["n"] += 1
            open(LEDGER, "a").write(json.dumps(r) + "\n")
            bal = r["remaining_credits"]
            if bal is not None:
                if st["start_balance"] is None:
                    st["start_balance"] = bal + r["credits_used"]
                if st["start_balance"] - bal + spent > CAP:
                    st["stop"] = "balance drop passed the cap"
                    stop.set()
            if st["n"] >= 50 and st["spent"] / max(st["found"], 1) > 1.25 * CPL:
                st["stop"] = f"cost per email {st['spent'] / max(st['found'], 1):.2f} > 125% of {CPL}"
                stop.set()

    with cf.ThreadPoolExecutor(THREADS) as ex:
        list(ex.map(one, todo))
    rows = list(reused.values())
    for ln in open(LEDGER):
        rows.append(json.loads(ln))
    json.dump(rows, open(os.path.join(OUT, "results_full.json"), "w"), indent=1)
    by = {}
    for r in rows:
        k = f"{r['pool']}/{r.get('focus_tag') or 'pilot'}"
        s = by.setdefault(k, {"attempted": 0, "found": 0, "on_domain": 0, "credits": 0})
        s["attempted"] += 1
        s["found"] += r["found"]
        s["on_domain"] += r["email_domain_matches"]
        s["credits"] += r["credits_used"]
    print(json.dumps({"run_attempts": st["n"], "run_found": st["found"], "run_credits": st["spent"], "stopped": st["stop"],
                      "start_balance": st["start_balance"], "total_rows": len(rows), "by_pool_focus": by}, indent=1))


if __name__ == "__main__":
    main()
