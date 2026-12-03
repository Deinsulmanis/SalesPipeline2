"""Fire pilot buyers: free GetLeads contact counts per PASS company, then at most one GetLeads contact record per company
(paid, owner cap), taken in buyer order. Everything is read from transcripts (insurance/transcripts.calls); nothing retyped.

Buyer order (owner brief 2026-12-03), one per company, no randomization:
  1  owner / co-owner / founder / president / CEO  (buyer_pick.tier Tier 1: the one staffing rule, imported, unchanged)
  2  VP or Director of Sales / Business Development, CRO, head of sales (buyer_pick Tier 2 commercial + fire DIRECTOR_SALES)
  2b service sales manager / inspection sales manager / service manager (fire_config.SERVICE_SALES)
  3  general manager or branch manager, ONLY at a single-location firm (gate multi_location false)
  Never: COO / CMO / bare VP (not in the fire buyer list), finance, HR, recruiting, IT, PMs, estimators, techs, inspectors.

Free counts (helper agents, count_contacts per domain, current role): title groups T1, T2 (2 + 2b), T3, each with and
without email_status VALID. Paid step (search_contacts, limit 1, email_status VALID, by tier) is made inline.

Usage: python3 -I fire_pick.py <run> <transcript|dir> [...]
Reads <run>/icp_decisions.json. Writes <run>/buyer_counts.json, <run>/buyers.json (private: names / emails),
<run>/to_verify.csv (non-VALID GetLeads emails only; single "email" column) and prints counts only.
"""
import csv
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "insurance"))
from buyer_pick import tier as staffing_tier  # noqa: E402
from fire_config import SERVICE_SALES, SERVICE_SALES_NOT, DIRECTOR_SALES, GM_BRANCH  # noqa: E402
from transcripts import calls  # noqa: E402

T1 = ["owner", "co-owner", "president", "ceo", "chief executive officer", "founder", "co-founder"]
T1_EXCL = ["vice president", "vp", "assistant", "former", "product owner", "executive assistant", "board", "to the president"]
T2 = ["vp of sales", "vice president of sales", "vice president sales", "vp sales", "vp business development", "vice president of business development",
      "director of sales", "sales director", "director of business development", "business development director", "chief revenue officer", "head of sales",
      "service sales manager", "service sales", "inspection sales", "service manager", "service account manager"]
T2_EXCL = ["customer service", "assistant", "coordinator", "technician", "inspector", "customer service representative", "former"]
T3 = ["general manager", "branch manager"]
T3_EXCL = ["assistant", "former"]
GROUPS = {"T1": T1, "T2": T2, "T3": T3}


def fire_tier(title, multi_location):
    """(tier label, sort key) or None."""
    t = (title or "").strip()
    st = staffing_tier(t)
    if st and st[0] == 1 and not re.search(r"(?i)managing partner|principal", t):
        return ("1", (1, st[1]))
    if st and st[0] == 1:
        return ("1", (1, 9))
    if st and st[0] == 2 and st[1] in (0, 1):
        return ("2", (2, st[1]))
    if DIRECTOR_SALES.search(t):
        return ("2", (2, 2))
    if SERVICE_SALES.search(t) and not SERVICE_SALES_NOT.search(t):
        return ("2b", (3, 0 if re.search(r"(?i)sales|inspection", t) else 1))
    if GM_BRANCH.search(t) and not re.search(r"(?i)assistant|former", t):
        return ("3", (4, 0)) if not multi_location else None
    return None


def group_of(inp):
    jt = inp.get("job_titles") or []
    for k, v in GROUPS.items():
        if jt == v:
            return k
    return None


def mx_ok(domain):
    try:
        out = subprocess.run(["dig", "+short", "MX", domain], capture_output=True, text=True, timeout=10).stdout.strip()
        return bool(out)
    except Exception:
        return None


def main():
    run = sys.argv[1]
    dec = {d["domain"]: d for d in json.load(open(os.path.join(run, "icp_decisions.json")))}
    passes = [d for d, v in dec.items() if v["decision"] == "PASS"]
    counts = {d: {} for d in passes}
    reveals = {}
    for inp, res in calls(sys.argv[2:], "count_contacts"):
        doms = inp.get("domains") or []
        g = group_of(inp)
        if len(doms) != 1 or doms[0] not in counts or not g or "total_matching" not in res:
            continue
        key = g + ("_valid" if inp.get("email_status") == ["VALID"] else "_any")
        counts[doms[0]][key] = int(res["total_matching"])
    for inp, res in calls(sys.argv[2:], "search_contacts"):
        doms = inp.get("domains") or []
        if len(doms) != 1 or doms[0] not in counts:
            continue
        rows = res.get("contacts") or res.get("results") or res.get("data") or []
        reveals.setdefault(doms[0], []).extend({"group": group_of(inp), "row": r} for r in rows)
    json.dump(counts, open(os.path.join(run, "buyer_counts.json"), "w"), indent=1)

    def found(d, valid):
        c = counts[d]
        sfx = "_valid" if valid else "_any"
        multi = dec[d].get("multi_location")
        return (c.get("T1" + sfx, 0) + c.get("T2" + sfx, 0) + (0 if multi else c.get("T3" + sfx, 0))) > 0

    counted = [d for d in passes if counts[d]]
    buyers, verify, stats = {}, [], {"pass": len(passes), "counted": len(counted),
                                     "buyer_found": sum(1 for d in counted if found(d, False)),
                                     "buyer_valid": sum(1 for d in counted if found(d, True)),
                                     "t1_valid": sum(1 for d in counted if counts[d].get("T1_valid", 0) > 0)}
    held = {}
    for d, items in reveals.items():
        best = None
        for it in items:
            r = it["row"]
            title = r.get("current_title") or r.get("job_title") or r.get("title") or r.get("Job Title") or ""
            ft = fire_tier(title, dec[d].get("multi_location"))
            email = (r.get("email") or r.get("work_email") or r.get("Email") or "").strip().lower()
            status = (r.get("email_status") or r.get("Email Status") or "").upper()
            if not ft or not email:
                continue
            cand = {"domain": d, "company": dec[d]["company_name"], "first": r.get("first_name") or r.get("First Name"),
                    "last": r.get("last_name") or r.get("Last Name"), "title": title, "tier": ft[0], "email": email, "email_status": status,
                    "linkedin": r.get("linkedin_url") or r.get("LinkedIn URL"), "source": "getleads_search_contacts"}
            if best is None or ft[1] < best["_k"]:
                cand["_k"] = ft[1]
                best = cand
        if not best:
            held[d] = "revealed record not an eligible buyer"
            continue
        best.pop("_k")
        edom = best["email"].split("@")[-1]
        if edom != d and not edom.endswith("." + d) and edom not in dec[d].get("final_hosts", []):
            best["qc"] = "HOLD: email domain differs from company domain (unproven)"
        elif best["tier"] == "3" and "branch" in best["title"].lower():
            best["qc"] = "HOLD: branch manager title implies more than one location"
        elif mx_ok(edom) is False:
            best["qc"] = "HOLD: no MX record"
        elif best["email_status"] == "VALID":
            best["qc"] = "VERIFIED (GetLeads VALID)"
        else:
            best["qc"] = "VERIFY_PENDING"
            verify.append(best["email"])
        buyers[d] = best
    json.dump({"buyers": buyers, "held": held}, open(os.path.join(run, "buyers.json"), "w"), indent=1)
    with open(os.path.join(run, "to_verify.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["email"])
        for e in sorted(set(verify)):
            w.writerow([e])
    stats.update({"revealed_companies": len(reveals), "contact_ready": sum(1 for b in buyers.values() if b["qc"].startswith("VERIFIED")),
                  "verify_pending": len(set(verify)), "qc_holds": sum(1 for b in buyers.values() if b["qc"].startswith("HOLD")) + len(held),
                  "by_tier": {t: sum(1 for b in buyers.values() if b["tier"] == t) for t in ("1", "2", "2b", "3")}})
    print(json.dumps(stats, indent=1))


if __name__ == "__main__":
    main()
