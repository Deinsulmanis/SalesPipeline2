"""Step 4 (AFTER OWNER APPROVAL ONLY): QuickEnrich email reveals. USES CREDITS (1 per contact found, 0 when not found).

Usage:
  python3 -I pe_reveal.py <run> --stage stage1|stage2|T1|T2|T3|fill --cap <total credits> --projected-cpl <credits per lead>
                          [--max <attempts this call>] [--execute]

Without --execute it only prints the plan (no calls). Picks:
  stage1 / stage2  the seeded pilot firms in <run>/pilot_fit.json (built from ICP-fit firms), 1 reveal each (top contact)
  T1 / T2 / T3     every enrichable ICP-fit firm in that tier not yet revealed, up to 2 contacts each
  fill             after pe_leads.py: ICP-fit firms with fewer than 2 contact-ready leads (reveal/firm_ready.json), the next
                   contacts in the dry run's order (ICP title, not yet revealed; those with an email on file per QuickEnrich
                   first: a contact without one costs nothing unless QuickEnrich finds an email), tiers T1
                   first, only as many as the firm is short. Skips a firm whose found emails all came back ambiguous or
                   greylisted (its mail server will not confirm a new address either).
  --pull-fill-contacts   free: contact finder (every title) for the fill firms' domains, so the fill plan also sees ICP-title
                   people QuickEnrich's own title filter missed (qe/qe_fill_contacts.json)
Only firms labeled "fit" in <run>/icp_review/labels.json are ever revealed.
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
import collections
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
from pe_qe import rank, title_ok, title_role_ok  # noqa: E402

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


def fit_keys():
    labels = load_json(os.path.join(RUN, "icp_review", "labels.json"), {})
    return {k for k, v in labels.items() if v.get("fit") == "fit"}


def fill_targets(fit, cl):
    """[(firm, group, domains of the firm)] for ICP-fit firms short of 2 contact-ready leads, T1 first, with the number
    still needed per group. Skips a firm whose found emails all came back ambiguous or greylisted."""
    led = ledger()
    ver = load_json(os.path.join(RUN, "verification.json"), {})
    ready = load_json(os.path.join(RUN, "reveal", "firm_ready.json"))
    alias = load_json(os.path.join(RUN, "reveal", "domain_alias.json"), {})
    groups = load_json(os.path.join(RUN, "reveal", "firm_groups.json"), {})
    to_alias = collections.defaultdict(set)
    for k, v in alias.items():
        if v["same_firm"]:
            to_alias[k.split("|")[0]].add(k.split("|")[1])
    have = {g["firm_email_domain"]: g["ready"] for g in ready.values()}
    statuses = collections.defaultdict(set)
    for r in led:
        if r["email"] and not r["personal_email"]:
            statuses[domain(r["email"].split("@")[-1])].add((ver.get(r["email"]) or {}).get("status"))
    need, out = {}, []
    order = {"T1": 0, "T2": 1, "T3": 2}
    for f in sorted(cl, key=lambda x: (order.get(x["tier"], 9), x["key"])):
        k, d = f["key"], f.get("domain") or ""
        if f["exclusions"] or k not in fit or not d:
            continue
        g = (ready.get(k) or {}).get("firm_email_domain") or groups.get(d) or next(iter(sorted(to_alias.get(d, []))), d)
        need.setdefault(g, 2 - have.get(g, 0))
        doms = {x for x, r in groups.items() if r == g} | {d, g} | to_alias.get(d, set())
        st = set().union(*[statuses.get(x, set()) for x in doms])
        if need[g] <= 0 or (st and not st & {"valid", "catch_all"}):
            continue
        out.append((f, g, sorted(doms)))
    return out, need


def fill_plan(fit, cl):
    led = ledger()
    dc = load_json(os.path.join(RUN, "qe", "qe_domain_contacts.json"), {})
    kw = {f["domain"]: f["contacts"] for f in load_json(os.path.join(RUN, "qe", "qe_keyword_firms.json"), [])}
    extra = load_json(os.path.join(RUN, "qe", "qe_fill_contacts.json"), {})
    for d, cs in load_json(os.path.join(RUN, "qe", "qe_all_title_contacts.json"), {}).items():
        extra[d] = (extra.get(d) or []) + cs
    seen_emp = {(r["key"], r["emp_id"]) for r in led}
    seen_name = {(r["key"], (r.get("first_name") or "").lower(), (r.get("last_name") or "").lower()) for r in led}
    seen_slot = collections.Counter(r["key"] for r in led)
    targets, need = fill_targets(fit, cl)
    out = []
    for f, g, doms in targets:
        k, d = f["key"], f["domain"]
        if need[g] <= 0:
            continue
        cs, ids = [], set()
        for c in (dc.get(d) or []) + (kw.get(d) or []) + [c for x in doms for c in extra.get(x) or []]:
            i = c.get("emp_id") or (c.get("first_name"), c.get("last_name"))
            nm = (k, (c.get("first_name") or "").lower(), (c.get("last_name") or "").lower())
            if (i in ids or not title_role_ok(c.get("title"), f["name"], d) or (k, c.get("emp_id")) in seen_emp
                    or nm in seen_name):
                continue
            ids.add(i)
            cs.append(c)
        cs.sort(key=lambda c: (not c.get("has_email"), rank(c.get("title"))[0], c.get("title") or ""))
        for c in cs[:need[g]]:
            out.append((k, seen_slot[k], c, d))
            seen_slot[k] += 1
            need[g] -= 1
    return out


def plan(done_keys):
    """(key, slot, contact, domain) to try, ICP-fit firms only (icp_review/labels.json)."""
    fc = load_json(os.path.join(RUN, "firm_contacts.json"))
    fit = fit_keys()
    if STAGE == "fill":
        return fill_plan(fit, load_json(os.path.join(RUN, "classified.json")))
    if STAGE in ("stage1", "stage2"):
        pp = load_json(os.path.join(RUN, "pilot_fit.json"))
        keys = [k for p in pp.values() for k in p[f"{STAGE}_keys"]]
        return [(k, 0, fc[k]["picked"][0], fc[k]["domain"]) for k in keys
                if k in fit and fc.get(k, {}).get("picked") and (k, 0) not in done_keys]
    cl = load_json(os.path.join(RUN, "classified.json"))
    out = []
    for f in sorted(cl, key=lambda x: x["key"]):
        if f["exclusions"] or f["tier"] != STAGE or f["key"] not in fit or not fc.get(f["key"], {}).get("picked"):
            continue
        for i, c in enumerate(fc[f["key"]]["picked"][:2]):
            if (f["key"], i) not in done_keys:
                out.append((f["key"], i, c, fc[f["key"]]["domain"]))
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


def pull_fill_contacts():
    """Free: QuickEnrich contact finder, every title, for the domains of firms the fill stage targets (its website and
    email-alias domains); stored in <run>/qe/qe_fill_contacts.json and filtered to ICP titles by the fill plan."""
    from pe_qe import STATS, contacts_for
    targets, _ = fill_targets(fit_keys(), load_json(os.path.join(RUN, "classified.json")))
    doms = sorted({x for _, _, ds in targets for x in ds})
    got = contacts_for(doms, os.path.join(RUN, "qe", "qe_fill_contacts.json"), title=None)
    rows = [c for x in doms for c in got.get(x) or []]
    print(json.dumps({"firms": len(targets), "domains": len(doms), "rows": len(rows),
                      "icp_title_rows": sum(title_ok(c.get("title")) for c in rows), "calls": STATS["calls"],
                      "remaining_credits": STATS["remaining_credits"]}))


def main():
    if "--pull-fill-contacts" in A:
        return pull_fill_contacts()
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
    for key, slot, c, dom in todo:
        if spent + credits + 1 > CAP:
            stop = f"hard cap {CAP} reached"
            break
        d = reveal(c, dom)
        data = d.get("data") if isinstance(d.get("data"), dict) else {}
        meta = d.get("meta") or {}
        email = (data.get("email") or "").strip().lower()
        if email and not domain(email.split("@")[-1]):
            email = ""  # "<name>@n/a": QuickEnrich's free placeholder when it has no address
        edom = email.split("@")[-1] if email else ""
        used = meta.get("credits_used") or 0
        rec = {"key": key, "slot": slot, "stage": STAGE, "emp_id": c.get("emp_id"),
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
