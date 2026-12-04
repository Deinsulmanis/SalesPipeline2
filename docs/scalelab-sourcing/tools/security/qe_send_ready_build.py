"""Security QuickEnrich grow run: build the combined send-ready CSV (sweep 212 + new verified QuickEnrich buyers). Free.

Usage: python3 -I qe_send_ready_build.py <grow_run> <test_run> <sweep_dir> <validation_results.csv>

Rows:
  sweep   the 212 contact_ready rows of the 2026-12-03 sweep (GetLeads VALID), unchanged
  new     one buyer per new PASS firm, revealed by QuickEnrich: <test_run>/reveal (2026-12-04 checkpoint, firms not in
          the sweep) and <grow_run>/reveal/results.jsonl (qe_reveal_bulk.py)
A new row is send-ready only when all hold (the sweep's owner rules):
  - GetLeads email validation says "valid" (bulk validation, wallet);
  - the email domain is the firm's domain (or one of its redirect hosts), or free proof ties it to the firm
    (sec_sweep_build.domain_proof: the email domain is shown on the firm's site, or redirects to it);
  - a free-mail address (gmail.com etc.) is used only when the exact address is shown on the firm's own site;
  - the email and the firm are not already in the sweep (exact), and the email is not in production (prod check file).
A "valid" result on a catch-all domain is not counted as send-ready (the sweep's GetLeads VALID excludes CATCH_ALL): those
rows go to catchall_valid.csv for the owner to decide. Everything else goes to held.csv with the reason. Phones and personal emails are never read or written.
Writes (private) <grow_run>/send_ready_combined.csv, <grow_run>/catchall_valid.csv and <grow_run>/held.csv. Prints counts only.
"""
import collections
import csv
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from qe_prior import FREE_MAIL, root  # noqa: E402
from sec_sweep_build import COLUMNS, domain_proof, site_text  # noqa: E402

OUT_COLS = COLUMNS + ["lead_source", "verified_by"]


def main():
    G, T, S, VAL = sys.argv[1:5]
    runs = [T, os.path.join(G, "regate"), os.path.join(G, "s3"), os.path.join(G, "cf")]
    val = {}
    for r in csv.DictReader(open(VAL)):
        e = (r.get("email") or "").strip().lower()
        val[e] = {"validity": (r.get("validity") or r.get("result") or "").strip().lower(),
                  "catchall": str(r.get("is_domain_catchall") or "").strip().lower() in ("true", "1", "yes")}
    prod_free = set(json.load(open(os.path.join(G, "reveal", "prod_domain_hits.json"))))  # free-mail domains only
    sweep = list(csv.DictReader(open(os.path.join(S, "contact_ready.csv"))))
    sweep_emails = {r["email"].strip().lower() for r in sweep}
    sweep_doms = {root(r["domain"]) for r in sweep}

    # decisions for firm fields
    dec = {}
    for run in runs:
        p = os.path.join(run, "icp_decisions.json")
        for d in json.load(open(p)):
            if d["decision"] == "PASS":
                dec.setdefault(d["domain"], d)
    # new candidates: (domain, contact, email, lead_source, buyer_tier)
    cands = []
    prior_hits = json.load(open(os.path.join(T, "prior_hits.json")))
    sample = {f["domain"]: f for f in json.load(open(os.path.join(T, "reveal", "sample.json")))}
    for x in json.load(open(os.path.join(T, "reveal", "results.json"))):
        if x["found"] and x["domain"] not in prior_hits:
            cands.append((x["domain"], sample[x["domain"]]["contact"], x["email"], "qe_2026-12-04_test", "tier_1"))
    targets = {t["domain"]: t for t in json.load(open(os.path.join(G, "reveal", "targets.json")))}
    for line in open(os.path.join(G, "reveal", "results.jsonl")):
        x = json.loads(line)
        if x["found"]:
            t = targets[x["domain"]]
            cands.append((x["domain"], t["contact"], x["email"], "qe_2026-12-04_grow_" + t["step"], t["buyer_tier"]))

    rows, catch, held, seen_e, seen_d, proof_cache = [], [], [], set(), set(), {}
    why = collections.Counter()
    for dom, c, email, src, tier in cands:
        e = email.strip().lower()
        edom = root(e.split("@")[-1])
        d = dec.get(dom, {})
        final_hosts = {root(h) for h in (d.get("final_hosts") or [])}
        reason = None
        v = val.get(e)
        if dom in seen_d or root(dom) in sweep_doms:
            reason = "DUPLICATE_FIRM"
        elif e in seen_e or e in sweep_emails:
            reason = "DUPLICATE_EMAIL"
        elif v is None:
            reason = "NOT_VALIDATED"
        elif v["validity"] != "valid":
            reason = "VALIDATION_" + (v["validity"] or "unknown").upper()
        elif edom in FREE_MAIL or edom in prod_free:
            shown = any(e in t.lower() for t in site_text(runs, dom))
            reason = None if shown else "FREE_MAIL_NO_SITE_EVIDENCE"
        elif edom != root(dom) and edom not in final_hosts:
            reason = None if domain_proof(runs, proof_cache, dom, edom, final_hosts) else "EMAIL_DOMAIN_MISMATCH"
        li = (c.get("employee_linkedin") or "").strip()
        row = {"segment": "standard", "company_name": d.get("company_name") or dom, "domain": dom, "buyer_tier": tier,
               "first_name": c.get("first_name") or "", "last_name": c.get("last_name") or "", "title": c.get("title") or "",
               "email": e, "email_status": "VALID" if not reason else "", "linkedin_url": li if li.lower().startswith("http") else "",
               "acquirer_independent": d.get("acquirer_independent") if d.get("acquirer_independent") is not None else "",
               "hiring_sales": "", "multi_location": d.get("multi_location", ""), "employee_band": d.get("employee_band", ""),
               "pool_query": d.get("pool_query", ""), "source": d.get("source", ""), "gate_reason": d.get("reason", ""),
               "lead_source": src, "verified_by": "getleads_email_validation_2026-12-04" if not reason else ""}
        if reason:
            why[reason] += 1
            held.append(dict(row, held_reason=reason))
        elif v["catchall"]:
            catch.append(dict(row, email_status="VALID_CATCHALL", verified_by=row["verified_by"] + " (catch-all domain)"))
            seen_e.add(e)
            seen_d.add(dom)
        else:
            rows.append(row)
            seen_e.add(e)
            seen_d.add(dom)
    out = [dict(r, lead_source="security_sweep_2026-12-03", verified_by="getleads_valid_sweep_2026-12-03") for r in sweep]
    out += rows
    with open(os.path.join(G, "send_ready_combined.csv"), "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=OUT_COLS, extrasaction="ignore")
        w.writeheader()
        w.writerows(out)
    with open(os.path.join(G, "catchall_valid.csv"), "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=OUT_COLS, extrasaction="ignore")
        w.writeheader()
        w.writerows(catch)
    with open(os.path.join(G, "held.csv"), "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=OUT_COLS + ["held_reason"], extrasaction="ignore")
        w.writeheader()
        w.writerows(held)
    print(json.dumps({"sweep_rows": len(sweep), "new_candidates": len(cands), "new_send_ready": len(rows),
                      "combined_send_ready": len(out), "catchall_valid": len(catch), "held": len(held), "held_by_reason": dict(why.most_common()),
                      "new_by_source": dict(collections.Counter(r["lead_source"] for r in rows)),
                      "new_by_tier": dict(collections.Counter(r["buyer_tier"] for r in rows))}, indent=1))


if __name__ == "__main__":
    main()
