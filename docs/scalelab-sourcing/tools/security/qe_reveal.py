"""Security QuickEnrich test: checkpoint email reveals (Step 4). USES QUICKENRICH CREDITS.

Usage: python3 -I qe_reveal.py <run> --n 50 --seed <int> [--dry-run]

Takes a seeded random sample of PASS firms from <run>/icp_decisions.json, split across sources in proportion to the PASS
count of each primary source (A if the firm came from the guard-keyword query, else B, else C), and reveals the chosen
buyer's email with GET /api/employees/search (LinkedIn URL + company URL + first / last name; QuickEnrich tries the
LinkedIn URL first). QuickEnrich charges 1 credit only when an email is returned.

Approximate dedupe against the 2026-12-03 security sweep (owner decision 2026-12-04, its private 603 / 212 lists are not
available): before a firm enters the sample, a free GetLeads contact count (0 credits) checks whether GetLeads lists a
VALID, current, US-HQ tier_1 contact at the domain. The sweep listed exactly those pool firms, so a hit is treated as
LIKELY_PRIOR and the next seeded firm is drawn instead. The skip rate is reported and used as the overlap estimate.

Hard cap: --n reveals (attempts), never more than 50, and the script refuses to run twice into the same run folder.
Writes (private): <run>/reveal/sample.json, <run>/reveal/results.json, <run>/to_verify.csv (single "email" column,
for the owner to verify; Claude Code does not verify). Prints counts only. Never prints the key.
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
DRY = "--dry-run" in args
HARD_CAP = 50
URL = "https://app.quickenrich.io/api/employees/search"


def primary(src):
    return "A" if "A" in src else ("B" if "B" in src else "C")


GL_URL = "https://app.getleads.io/api/v1/contacts/search/count"
T1 = ["owner", "co-owner", "president", "ceo", "chief executive officer", "founder", "co-founder", "general manager",
      "managing partner", "principal"]
T1_EXCL = ["vice president", "vp", "assistant", "former", "product owner", "executive assistant", "board", "to the president"]


def likely_prior(domain):
    """Free GetLeads count (proxy-injected auth). Fail closed: any error stops the run."""
    body = {"domains": [domain], "email_status": ["VALID"], "job_titles": T1, "exclude_job_titles": T1_EXCL,
            "headquarters_countries": ["United States"]}
    req = urllib.request.Request(GL_URL, data=json.dumps(body).encode(), headers={
        "Content-Type": "application/json", "Authorization": "Bearer proxy-injected"})
    for attempt in range(3):
        try:
            d = json.load(urllib.request.urlopen(req, timeout=60))
            break
        except (urllib.error.URLError, TimeoutError):
            time.sleep(5 * (attempt + 1))
    else:
        raise SystemExit("GetLeads count failed (fail closed)")
    if d.get("credits_used"):
        raise SystemExit("GetLeads count charged credits: stopping")
    return (d.get("total_matching") or 0) > 0


def sample():
    dec = {d["domain"]: d for d in json.load(open(os.path.join(RUN, "icp_decisions.json"))) if d["decision"] == "PASS"}
    firms = [f for f in json.load(open(os.path.join(RUN, "firms_deduped.json"))) if f["domain"] in dec]
    groups = {}
    for f in firms:
        groups.setdefault(primary(f["sources"]), []).append(f)
    total = sum(len(v) for v in groups.values())
    # largest-remainder apportionment of N across sources by PASS share
    raw = {k: N * len(v) / total for k, v in groups.items()}
    alloc = {k: int(x) for k, x in raw.items()}
    for k in sorted(raw, key=lambda k: raw[k] - alloc[k], reverse=True)[: N - sum(alloc.values())]:
        alloc[k] += 1
    rng = random.Random(SEED)
    pick, checked = [], {}
    for k in sorted(groups):
        pool = sorted(groups[k], key=lambda f: f["domain"])
        rng.shuffle(pool)
        got, c = 0, {"checked": 0, "likely_prior": 0}
        for f in pool:
            if got >= alloc[k]:
                break
            c["checked"] += 1
            if likely_prior(f["domain"]):
                c["likely_prior"] += 1
                continue
            pick.append(dict(f, primary_source=k))
            got += 1
        checked[k] = c
    return pick, {k: len(v) for k, v in groups.items()}, dict(alloc, prior_check=checked)


def reveal(f):
    c = f["contact"]
    li = (c.get("employee_linkedin") or "").strip()
    li = li if li.lower().startswith(("http://", "https://")) else ""  # QuickEnrich uses "N/A" for no profile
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
    pick, pass_by_src, alloc = sample()
    json.dump(pick, open(os.path.join(out_dir, "sample.json"), "w"), indent=1)
    json.dump({"seed": SEED, "n": N, "pass_by_primary_source": pass_by_src, "allocation": alloc},
              open(os.path.join(out_dir, "sample_meta.json"), "w"), indent=1)
    print(json.dumps({"pass_by_primary_source": pass_by_src, "allocation": alloc, "sample": len(pick)}))
    if DRY:
        return
    results, credits = [], 0
    for f in pick[:HARD_CAP]:
        try:
            d = reveal(f)
        except RuntimeError as e:  # fail closed, but keep what was already revealed (and paid for)
            json.dump(results, open(os.path.join(out_dir, "results_partial.json"), "w"), indent=1)
            raise SystemExit(f"{e} (stopped after {len(results)} reveals; partial results saved)")
        data = d.get("data") or {}
        email = (data.get("email") or "").strip() if isinstance(data, dict) else ""
        used = (d.get("meta") or {}).get("credits_used") or 0
        credits += used
        results.append({"domain": f["domain"], "primary_source": f["primary_source"], "found": bool(email), "email": email,
                        "email_domain_matches": bool(email) and email.split("@")[-1].lower().removeprefix("www.") == f["domain"],
                        "email_verification_date": data.get("email_verification_date") if isinstance(data, dict) else None,
                        "credits_used": used, "remaining_credits": (d.get("meta") or {}).get("remaining_credits"),
                        "reason": (d.get("meta") or {}).get("reason")})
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
        s = by.setdefault(r["primary_source"], {"attempted": 0, "found": 0, "credits": 0})
        s["attempted"] += 1
        s["found"] += r["found"]
        s["credits"] += r["credits_used"]
    print(json.dumps({"attempted": len(results), "found": sum(r["found"] for r in results), "credits_used": credits,
                      "email_domain_matches": sum(r["email_domain_matches"] for r in results),
                      "remaining_credits": results[-1]["remaining_credits"] if results else None, "by_source": by}, indent=1))


if __name__ == "__main__":
    main()
