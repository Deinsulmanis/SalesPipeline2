"""Step 4 (AFTER OWNER APPROVAL ONLY): QuickEnrich email reveals. USES CREDITS (1 per contact found, 0 when not found).

Usage:
  python3 -I pe_reveal.py <run> --stage stage1|stage2|T1|T2|T3 --cap <total credits> --projected-cpl <credits per lead>
                          [--max <attempts this call>] [--execute]

Without --execute it only prints the plan (no calls). Picks:
  stage1 / stage2  the seeded pilot firms in <run>/pilot_plan.json, 1 reveal each (top-ranked contact)
  T1 / T2 / T3     every enrichable kept firm in that tier not yet revealed, up to 2 contacts each
Guards (fail closed):
  - first spend: refuses more than 100 attempts while the ledger is empty;
  - hard cap: stops before cumulative credits (whole ledger) would pass --cap;
  - cost stop: after 20 attempts, stops when credits per usable work email exceed 1.25 x --projected-cpl
    (the post-verification checkpoint recomputes this per contact-ready lead);
  - any HTTP error other than 404/429/5xx stops the run.
Call: GET https://app.quickenrich.io/api/employees/search with linkedin_url + company_url + first/last name (the API tries
the LinkedIn URL first, then name + company). Phone numbers in the response are ignored and never stored. Emails on
personal mail domains are kept in the ledger flagged personal and are not contact-ready.
Writes <run>/reveal/ledger.jsonl (append-only) and <run>/reveal/to_verify_<stage>.csv (work emails only). Prints counts only.
"""
import csv
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import domain, load_json  # noqa: E402

RUN = sys.argv[1]
A = sys.argv[2:]
arg = lambda k, d=None: A[A.index(k) + 1] if k in A else d  # noqa: E731
STAGE, CAP, CPL = arg("--stage"), int(arg("--cap", "0")), float(arg("--projected-cpl", "0"))
MAX = int(arg("--max", "100000"))
EXECUTE = "--execute" in A
URL = "https://app.quickenrich.io/api/employees/search"
PERSONAL = {"gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "aol.com", "icloud.com", "me.com", "mac.com", "msn.com",
            "live.com", "comcast.net", "att.net", "verizon.net", "sbcglobal.net", "bellsouth.net", "protonmail.com", "proton.me",
            "ymail.com", "gmx.com", "mail.com", "cox.net", "earthlink.net", "charter.net", "optonline.net"}


def ledger():
    p = os.path.join(RUN, "reveal", "ledger.jsonl")
    return [json.loads(x) for x in open(p)] if os.path.exists(p) else []


def plan(done_keys):
    fc = load_json(os.path.join(RUN, "firm_contacts.json"))
    if STAGE in ("stage1", "stage2"):
        pp = load_json(os.path.join(RUN, "pilot_plan.json"))
        keys = [k for p in pp.values() for k in p[f"{STAGE}_keys"]]
        return [(k, fc[k]["picked"][0], fc[k]["domain"]) for k in keys if fc.get(k, {}).get("picked") and (k, 0) not in done_keys]
    cl = load_json(os.path.join(RUN, "classified.json"))
    out = []
    for f in cl:
        if f["exclusions"] or f["tier"] != STAGE or not fc.get(f["key"], {}).get("picked"):
            continue
        for i, c in enumerate(fc[f["key"]]["picked"][:2]):
            if (f["key"], i) not in done_keys:
                out.append((f["key"], c, fc[f["key"]]["domain"]))
    return out


def reveal(c, dom):
    li = (c.get("employee_linkedin") or "").strip()
    q = {"linkedin_url": li if li.lower().startswith("http") else "", "company_url": dom,
         "first_name": c.get("first_name") or "", "last_name": c.get("last_name") or ""}
    req = urllib.request.Request(URL + "?" + urllib.parse.urlencode({k: v for k, v in q.items() if v}), headers={
        "Authorization": "Bearer " + os.environ["QUICK_ENRICH_API_KEY"], "Accept": "application/json"})
    for attempt in range(4):
        try:
            return json.load(urllib.request.urlopen(req, timeout=90))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return {"data": [], "meta": {"credits_used": 0, "reason": "404"}}
            if e.code == 429 or e.code >= 500:
                time.sleep(5 * (attempt + 1))
                continue
            raise SystemExit(f"reveal HTTP {e.code}: stopping (fail closed)")
        except (urllib.error.URLError, TimeoutError):
            time.sleep(5 * (attempt + 1))
    raise SystemExit("reveal: repeated failures, stopping (fail closed)")


def main():
    if not STAGE or not CAP or not CPL:
        raise SystemExit("--stage, --cap and --projected-cpl are required")
    led = ledger()
    done_keys = {(r["key"], r["slot"]) for r in led}
    spent = sum(r["credits_used"] for r in led)
    todo = plan(done_keys)[:MAX]
    if not led and len(todo) > 100:
        raise SystemExit(f"first spend is limited to 100 attempts; this stage plans {len(todo)} (use --max 100)")
    print(json.dumps({"stage": STAGE, "planned_attempts": len(todo), "spent_so_far": spent, "cap": CAP,
                      "max_new_credits": min(len(todo), CAP - spent), "execute": EXECUTE}))
    if not EXECUTE:
        return
    os.makedirs(os.path.join(RUN, "reveal"), exist_ok=True)
    out = open(os.path.join(RUN, "reveal", "ledger.jsonl"), "a")
    n = usable = credits = 0
    stop = None
    slots = {}
    for key, c, dom in todo:
        if spent + credits + 1 > CAP:
            stop = f"hard cap {CAP} reached"
            break
        d = reveal(c, dom)
        data = d.get("data") if isinstance(d.get("data"), dict) else {}
        meta = d.get("meta") or {}
        email = (data.get("email") or "").strip().lower()
        edom = email.split("@")[-1] if email else ""
        used = meta.get("credits_used") or 0
        slot = slots.get(key, 0)
        slots[key] = slot + 1
        rec = {"key": key, "slot": slot if STAGE.startswith("T") else 0, "stage": STAGE, "emp_id": c.get("emp_id"),
               "first_name": c.get("first_name"), "last_name": c.get("last_name"), "title": c.get("title"), "domain": dom,
               "email": email, "personal_email": edom in PERSONAL, "on_domain": bool(email) and domain(edom) == dom,
               "email_verification_date": data.get("email_verification_date"), "credits_used": used,
               "remaining_credits": meta.get("remaining_credits"), "reason": meta.get("reason"), "ts": time.time()}
        out.write(json.dumps(rec) + "\n")
        out.flush()
        n += 1
        credits += used
        usable += bool(email) and edom not in PERSONAL
        if n >= 20 and credits / max(usable, 1) > 1.25 * CPL:
            stop = f"credits per usable email {credits / max(usable, 1):.2f} > 1.25 x {CPL}"
            break
        time.sleep(0.2)
    out.close()
    rows = [r for r in ledger() if r["stage"] == STAGE and r["email"] and not r["personal_email"]]
    with open(os.path.join(RUN, "reveal", f"to_verify_{STAGE}.csv"), "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["email"])
        for r in rows:
            w.writerow([r["email"]])
    print(json.dumps({"attempts": n, "credits_used": credits, "usable_work_emails": usable, "stopped": stop,
                      "cumulative_credits": spent + credits}))


if __name__ == "__main__":
    main()
