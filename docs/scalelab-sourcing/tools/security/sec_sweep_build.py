"""Security sweep (2026-12-03): build contact_ready.csv from gated firms and GetLeads reveal exports.

Owner rules for the sweep (brief 2026-12-03):
  - one buyer per firm, highest tier available, no randomization:
      tier_1  owner / co-owner / CEO / president / founder / general manager of the whole firm
      tier_2  regional VP / regional, branch, area or district manager, ONLY at a multi-branch firm (gate multi_location)
      tier_3  operations manager / director of operations, ONLY when the firm has no tier_1 or tier_2 with a VALID email
  - GetLeads email_status VALID only; anything else goes to to_verify.csv (single "email" column), never contact_ready;
  - flags: acquirer_independent (ownership news check passed), hiring_sales (firm posts its own sales / BD roles; these
    rows are the "priority" segment);
  - phones and personal emails are never read or written.

Inputs (all under runs-private/, never committed):
  <run>/icp_decisions.json                 sweep firms (sec_gate.py)
  <extra_run>/icp_decisions.json ...       other gated runs to merge (e.g. the pilot re-gate)
  <run>/exports/reveal_*.csv               GetLeads export_contacts CSVs for PASS firms (names / work emails)
  <run>/carryover_buyers.json              optional {domain: buyer} carried from the pilot (same fields as below)
  <run>/hiring_sales.json                  optional {domain: [posting titles]}
  <run>/prod_domains.json                  optional production domains (dedupe)

Usage: python3 -I sec_sweep_build.py <run> [<extra_run> ...]
Writes <run>/contact_ready.csv, <run>/to_verify.csv, <run>/sweep_summary.json and prints counts only.
"""
import collections
import csv
import glob
import json
import os
import re
import ssl
import subprocess
import sys
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from sec_config import NOT_BUYER, OPS_MGR, REGIONAL  # noqa: E402

T1_RX = re.compile(r"(?i)\b(owner|co-owner|president|ceo|chief executive officer|founder|co-founder|general manager|managing partner|principal)\b")
T1_EXCL = re.compile(r"(?i)vice[- ]president|\bvp\b|assistant|former|product owner|executive assistant|board|to the president|branch|regional|"
                     r"\barea\b|district|account|sales|\bsite\b")
# "V President" (VP), deputies, division presidents ("President - Electronic Security")
T1_EXCL2 = re.compile(r"(?i)\bv\.? president|deputy|president\s*[-\u2013]\s*(?!ceo|owner|founder|chief)\w")
TIER_RANK = {"tier_1": 1, "tier_2": 2, "tier_3": 3}
COLUMNS = ["segment", "company_name", "domain", "buyer_tier", "first_name", "last_name", "title", "email", "email_status",
           "linkedin_url", "acquirer_independent", "hiring_sales", "multi_location", "employee_band", "pool_query", "source",
           "gate_reason"]


def tier_of(title, multi_location):
    t = (title or "").strip()
    if not t:
        return None
    if T1_RX.search(t) and not T1_EXCL.search(t) and not T1_EXCL2.search(t):
        gm_only = re.search(r"(?i)general manager", t) and not re.search(r"(?i)owner|president|ceo|chief executive|founder", t)
        if not gm_only or re.fullmatch(r"(?i)\s*(general manager|gm)\s*", t):  # GM of the whole firm, not a branch / site GM
            return "tier_1"
    if NOT_BUYER.search(t):
        return None
    if REGIONAL.search(t) or re.search(r"(?i)regional vice president|regional vp", t):
        return "tier_2" if multi_location else None
    if OPS_MGR.search(t) and not re.search(r"(?i)chief operating officer|\bcoo\b|vice president|\bvp\b", t):
        return "tier_3"
    return None


def mx_ok(domain):
    try:
        out = subprocess.run(["dig", "+short", "MX", domain], capture_output=True, text=True, timeout=10).stdout.strip()
        return bool(out)
    except Exception:
        return None


def site_text(runs, domain):
    for r in runs:
        for sub in ("sitecache", "pwcache"):
            path = os.path.join(r, sub, domain + ".json")
            if os.path.exists(path):
                try:
                    rec = json.load(open(path))
                except ValueError:
                    continue
                yield " ".join((pg.get("text") or "") + " " + (pg.get("final_url") or "") for pg in rec.get("pages", []))


def redirect_host(edom):
    """Final host after fetching https://<email domain> (free; None on failure)."""
    req = urllib.request.Request("https://" + edom, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=12, context=ssl.create_default_context()) as r:
            return re.sub(r"^www\.", "", urllib.parse.urlparse(r.geturl()).netloc.lower().split(":")[0])
    except Exception:
        return None


def domain_proof(runs, cache, d, edom, final_hosts):
    """An email on another domain counts only with free proof that it is the same firm: the email domain appears on the
    firm's own site (e.g. its contact email), or https://<email domain> redirects to the firm's domain. Cached."""
    key = d + "|" + edom
    if key not in cache:
        how = None
        if any(edom in t.lower() for t in site_text(runs, d)):
            how = "email domain shown on the firm's site"
        else:
            h = redirect_host(edom)
            if h and (h == d or h.endswith("." + d) or h in final_hosts):
                how = "email domain redirects to the firm's site"
        cache[key] = how
    return cache[key]


def load_decisions(runs):
    dec = {}
    for r in runs:
        p = os.path.join(r, "icp_decisions.json")
        for d in json.load(open(p)):
            dec.setdefault(d["domain"], {**d, "_run": os.path.basename(r.rstrip("/"))})
    return dec


def reveal_rows(run):
    for path in sorted(glob.glob(os.path.join(run, "exports", "reveal_*.csv"))):
        for r in csv.DictReader(open(path, newline="")):
            yield os.path.basename(path), r


def main():
    run, extra = sys.argv[1], sys.argv[2:]
    dec = load_decisions([run] + extra)
    prod = set(json.load(open(os.path.join(run, "prod_domains.json")))) if os.path.exists(os.path.join(run, "prod_domains.json")) else set()
    hiring = json.load(open(os.path.join(run, "hiring_sales.json"))) if os.path.exists(os.path.join(run, "hiring_sales.json")) else {}
    carry = json.load(open(os.path.join(run, "carryover_buyers.json"))) if os.path.exists(os.path.join(run, "carryover_buyers.json")) else {}
    passes = {d for d, v in dec.items() if v["decision"] == "PASS" and d not in prod}

    cands = collections.defaultdict(list)
    for d, b in carry.items():
        cands[d].append(dict(b, source="pilot reveal (carried over)"))
    for fname, r in reveal_rows(run):
        d = (r.get("company_domain") or "").lower().removeprefix("www.").strip()
        cands[d].append({"first_name": r.get("first_name"), "last_name": r.get("last_name"), "title": r.get("current_title"),
                         "email": (r.get("work_email") or "").strip().lower(), "email_status": (r.get("email_status") or "").upper(),
                         "linkedin_url": r.get("linkedin_url"), "source": "GetLeads export " + fname.removesuffix(".csv")})

    proof_path = os.path.join(run, "email_domain_proof.json")
    proof = json.load(open(proof_path)) if os.path.exists(proof_path) else {}
    mismatch = []
    ready, verify, held = [], [], collections.Counter()
    for d in sorted(passes):
        v = dec[d]
        multi = bool(v.get("multi_location"))
        best = None
        for c in cands.get(d, []):
            t = tier_of(c.get("title"), multi)
            if not t or not c.get("email"):
                continue
            c = dict(c, buyer_tier=t)
            valid = c["email_status"] == "VALID"
            key = (0 if valid else 1, TIER_RANK[t])
            if best is None or key < best[0]:
                best = (key, c)
        if not best:
            held["no eligible buyer revealed"] += 1
            continue
        c = best[1]
        # tier_3 only when no VALID tier_1 / tier_2 exists (guaranteed by the sort above when VALID rows are present)
        edom = c["email"].split("@")[-1]
        proof_note = None
        if edom != d and not edom.endswith("." + d) and edom not in (v.get("final_hosts") or []):
            proof_note = domain_proof([run] + extra, proof, d, edom, v.get("final_hosts") or [])
            if not proof_note:
                held["email domain differs from company domain (unproven)"] += 1
                mismatch.append({"domain": d, "company_name": v["company_name"], "email_domain": edom, "buyer_tier": c["buyer_tier"]})
                continue
        if mx_ok(edom) is False:
            held["no MX record"] += 1
            continue
        if c["email_status"] != "VALID":
            verify.append(c["email"])
            held["not VALID (to_verify.csv)"] += 1
            continue
        hs = d in hiring
        ready.append({"segment": "priority (hiring sales / BD)" if hs else "standard", "company_name": v["company_name"], "domain": d,
                      "buyer_tier": c["buyer_tier"], "first_name": c.get("first_name"), "last_name": c.get("last_name"), "title": c.get("title"),
                      "email": c["email"], "email_status": c["email_status"], "linkedin_url": c.get("linkedin_url"),
                      "acquirer_independent": bool(v.get("acquirer_independent") or (v.get("jev") or {}).get("acquirer_independent")),
                      "hiring_sales": hs, "multi_location": multi, "employee_band": v.get("employee_band"), "pool_query": v.get("pool_query"),
                      "source": c["source"] + (f"; {proof_note}" if proof_note else ""), "gate_reason": v.get("reason")})
    ready.sort(key=lambda r: (r["segment"] != "priority (hiring sales / BD)", TIER_RANK[r["buyer_tier"]], r["company_name"].lower()))
    with open(os.path.join(run, "contact_ready.csv"), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=COLUMNS)
        w.writeheader()
        w.writerows(ready)
    with open(os.path.join(run, "to_verify.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["email"])
        for e in sorted(set(verify)):
            w.writerow([e])
    json.dump(proof, open(proof_path, "w"), indent=1)
    with open(os.path.join(run, "email_domain_mismatch.csv"), "w", newline="") as f:  # company-level, private
        w = csv.DictWriter(f, fieldnames=["domain", "company_name", "email_domain", "buyer_tier"])
        w.writeheader()
        w.writerows(mismatch)
    summary = {"gated": len(dec), "passes": len(passes), "passes_in_production": sum(1 for d, v in dec.items() if v["decision"] == "PASS" and d in prod),
               "contact_ready": len(ready), "by_tier": dict(collections.Counter(r["buyer_tier"] for r in ready)),
               "priority_hiring_sales": sum(r["hiring_sales"] for r in ready), "acquirer_independent": sum(r["acquirer_independent"] for r in ready),
               "by_pool": dict(collections.Counter(r["pool_query"] for r in ready)), "by_source_run": dict(collections.Counter(dec[r["domain"]]["_run"] for r in ready)),
               "email_domain_proven": sum(1 for r in ready if "email domain" in r["source"]),
               "not_ready": dict(held), "to_verify": len(set(verify))}
    json.dump(summary, open(os.path.join(run, "sweep_summary.json"), "w"), indent=1)
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main()
