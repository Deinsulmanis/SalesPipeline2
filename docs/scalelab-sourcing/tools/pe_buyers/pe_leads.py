"""Checkpoint report and leads.csv (free, local files only).

Usage: python3 -I pe_leads.py <run> [--projected-cpl 1.01]

Joins reveal/ledger.jsonl, verification.json, classified.json and icp_review/labels.json.
A contact-ready lead: ICP-fit firm, a work email (not a personal mail domain) on the firm's own domain or an obvious alias of it,
whose local part fits the contact's name (not someone else's address, not a shared mailbox, one row per address), GetLeads status
valid or catch_all. Ambiguous and greylisted emails are kept in leads.csv, flagged, and not counted as contact-ready; invalid,
disposable and consumer emails are dropped. Phones are never stored.
Writes <run>/leads.csv (firm, domain, segment, tier, signals, fund_size_band, source, contact name, title, email,
verify_status, verify_date) and <run>/checkpoint.json; prints counts only.
"""
import collections
import csv
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import email_name_check, load_json  # noqa: E402

RUN = sys.argv[1]
A = sys.argv[2:]
CPL = float(A[A.index("--projected-cpl") + 1]) if "--projected-cpl" in A else 1.01
READY = ("valid", "catch_all")


def same_firm(r):
    """Email on the firm's domain, or on an obvious alias of it (jordanellecapital.com vs jordanellecap.com): the
    second-level labels share a prefix of at least 6 letters. A portfolio company's domain does not count."""
    if r["on_domain"]:
        return True
    a = (r.get("domain") or "").split(".")[0]
    b = r["email"].split("@")[-1].split(".")[0] if r.get("email") else ""
    n = 0
    while n < min(len(a), len(b)) and a[n] == b[n]:
        n += 1
    return n >= 6


def main():
    led = [json.loads(x) for x in open(os.path.join(RUN, "reveal", "ledger.jsonl"))]
    ver = load_json(os.path.join(RUN, "verification.json"), {})
    C = {f["key"]: f for f in load_json(os.path.join(RUN, "classified.json"))}
    labels = load_json(os.path.join(RUN, "icp_review", "labels.json"), {})
    stats = collections.defaultdict(collections.Counter)
    rows = []
    # one row per email: an address QuickEnrich returned for two people is kept only for the person whose name fits it
    order_t = {"T1": 0, "T2": 1, "T3": 2}
    owner = {}
    for i, r in sorted(enumerate(led), key=lambda x: (order_t.get(C[x[1]["key"]]["tier"], 9), x[0])):
        if r["email"] and email_name_check(r.get("first_name"), r.get("last_name"), r["email"]) == "match":
            owner.setdefault(r["email"], i)
    for i, r in enumerate(led):
        f = C[r["key"]]
        groups = ["all", "src:" + f["source"], "stage:" + r["stage"]]
        st = (ver.get(r["email"]) or {}).get("status") if r["email"] else None
        work = bool(r["email"]) and not r["personal_email"]
        name = email_name_check(r.get("first_name"), r.get("last_name"), r["email"]) if r["email"] else None
        firm_email = work and same_firm(r) and name == "match" and owner.get(r["email"]) == i
        ready = firm_email and st in READY
        for g in groups:
            s = stats[g]
            s["attempts"] += 1
            s["credits"] += r["credits_used"]
            s["email_found"] += bool(r["email"])
            s["personal_email"] += bool(r["email"]) and r["personal_email"]
            s["work_email_other_company"] += work and not same_firm(r)
            s["email_not_this_person"] += work and name == "mismatch"
            s["generic_mailbox"] += work and name == "generic"
            s["duplicate_email"] += work and name == "match" and owner.get(r["email"]) != i
            s["charged_without_email"] += (not r["email"]) and r["credits_used"] > 0
            s["verified"] += work and st is not None
            if work and st:
                s["status:" + st] += 1
            s["contact_ready"] += ready
        if firm_email and st and st in READY + ("ambiguous", "greylisted"):
            lab = labels.get(r["key"]) or {}
            rows.append({"firm": f["name"], "domain": f.get("domain"), "segment": lab.get("segment") or f["segment"],
                         "tier": f["tier"], "signals": ";".join(f["signals"]), "fund_size_band": f.get("fund_size_band") or "",
                         "source": f["source"], "contact_name": " ".join(x for x in (r.get("first_name"), r.get("last_name")) if x),
                         "title": r.get("title") or "", "email": r["email"], "verify_status": st,
                         "verify_date": ((ver.get(r["email"]) or {}).get("validated_at") or "")[:10]})
    order = {"T1": 0, "T2": 1, "T3": 2}
    rows.sort(key=lambda x: (order.get(x["tier"], 9), x["verify_status"] != "valid", x["firm"].lower(), x["contact_name"]))
    with open(os.path.join(RUN, "leads.csv"), "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(rows[0].keys()) if rows else ["firm"])
        w.writeheader()
        w.writerows(rows)
    out = {}
    for g, s in sorted(stats.items()):
        d = dict(s)
        d["credits_per_contact_ready"] = round(s["credits"] / s["contact_ready"], 3) if s["contact_ready"] else None
        d["within_1_25x"] = d["credits_per_contact_ready"] is not None and d["credits_per_contact_ready"] <= 1.25 * CPL
        out[g] = d
    seg = collections.Counter((x["segment"], x["tier"]) for x in rows if x["verify_status"] in READY)
    out["leads_csv"] = {"rows": len(rows), "contact_ready_rows": sum(1 for x in rows if x["verify_status"] in READY),
                        "valid": sum(1 for x in rows if x["verify_status"] == "valid"),
                        "catch_all": sum(1 for x in rows if x["verify_status"] == "catch_all"),
                        "ambiguous_flagged": sum(1 for x in rows if x["verify_status"] == "ambiguous"),
                        "greylisted_flagged": sum(1 for x in rows if x["verify_status"] == "greylisted"),
                        "firms": len({x["domain"] for x in rows}),
                        "ready_by_segment_tier": {f"{a}|{b}": n for (a, b), n in sorted(seg.items())},
                        "projected_cpl": CPL, "ceiling": round(1.25 * CPL, 3)}
    with open(os.path.join(RUN, "checkpoint.json"), "w") as fh:
        json.dump(out, fh, indent=1)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
