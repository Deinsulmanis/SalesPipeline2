"""Commercial roofing: build the send-ready CSV (private) from the full run. Free; no API calls.

Usage: python3 -I roof_build_csv.py <run> [--prod-sql] [--qe-raw <dir>] [--archive-small-no-revenue]

Inputs (all in <run>, private): icp_decisions.json (roof_gate.py --accept-mixed), firms_P*_deduped.json,
reveal/results_full.json (roof_reveal_full.py), verification.json ({email: {validity, is_domain_catchall, is_disposable,
is_consumer, validated_at}} from the GetLeads email validation job), prod_hits.json (list of domains / emails already in
production outreach_leads, from the read-only SQL that --prod-sql prints), optional jobs_postings.json / ads_stats.json
(pilot signals).

Email rules (owner decision 2026-11-24 mapping): valid -> send; catch-all / accept-all -> send, flagged, queued last;
invalid / unknown / ambiguous (not catch-all) / temp_error / disposable / not verified -> held.
Company association (playbook Stage 6.5): the address must be on the firm's own domain (or a host the site redirects to),
or appear on the firm's own pages; otherwise held as OFF_DOMAIN_UNTIED / FREE_MAILBOX_UNTIED.
A contact whose title is an assistant / intern / former role is held as TITLE_NOT_BUYER. One row per email and per firm.
--qe-raw <dir>: read qe_raw_P*.json (QuickEnrich contact-finder rows) from <dir> and add a revenue_band column.
--archive-small-no-revenue (owner decision 2026-12-05, needs --qe-raw): send-quality rows in band "1 - 4" / "5 - 19"
whose QuickEnrich revenue is not available go to <run>/archive_5_19_no_revenue.csv (hold_reason SMALL_BAND_NO_REVENUE)
instead of send_ready.csv; small-band rows with a revenue figure stay in the send list. Writes <run>/send_ready.csv, <run>/held.csv and <run>/build_summary.json (counts only).
"""
import csv
import json
import os
import re
import sys

RUN = sys.argv[1]
SMALL_BANDS = {"1 - 4", "5 - 19"}
NO_REV = {"", "Not Available", "N/A", None}


def arg(flag):
    return sys.argv[sys.argv.index(flag) + 1] if flag in sys.argv else None


def host(u):
    return re.sub(r"^www\.", "", re.sub(r"^https?://", "", (u or "").lower())).split("/")[0]


def qe_revenue(qdir):
    rev = {}
    for name in sorted(os.listdir(qdir)):
        if not re.match(r"qe_raw_P\w*\.json$", name):
            continue
        d = json.load(open(os.path.join(qdir, name)))
        rows = d if isinstance(d, list) else [x for v in d.values() for x in (v if isinstance(v, list) else [v])]
        for r in rows:
            if isinstance(r, dict) and host(r.get("company_url")):
                k, v = host(r.get("company_url")), r.get("revenue")
                if k not in rev or rev[k] in NO_REV:
                    rev[k] = v
    return rev
SRC = {"P1": "firms_P1_deduped.json", "P2": "firms_P2_deduped.json", "P3x": "firms_P3_deduped.json"}
FREE = {"gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "aol.com", "icloud.com", "live.com", "msn.com", "comcast.net",
        "att.net", "sbcglobal.net", "bellsouth.net", "verizon.net", "me.com", "ymail.com", "protonmail.com", "cox.net",
        "charter.net", "frontier.com", "windstream.net", "earthlink.net", "mail.com", "gmx.com", "zoho.com"}
SVC = {"svc_single_ply": "single_ply", "svc_metal": "metal", "svc_coatings": "coatings",
       "svc_repair_service_agreements": "repair_service", "svc_storm_insurance": "storm_insurance"}
VERT = {"v_warehouse_industrial": "warehouse_industrial", "v_retail": "retail", "v_office": "office",
        "v_multifamily_hoa": "multifamily_hoa", "v_healthcare_education": "healthcare_education"}


def jload(name, default):
    p = os.path.join(RUN, name)
    return json.load(open(p)) if os.path.exists(p) else default


def site(domain):
    rec = jload(os.path.join("sitecache", domain + ".json"), {"pages": []})
    text = "\n".join(p.get("text") or "" for p in rec.get("pages", []))
    hosts = {re.sub(r"^www\.", "", re.sub(r"^https?://", "", p.get("final_url") or "").split("/")[0].lower()) for p in rec.get("pages", [])}
    return text.lower(), hosts - {""}


def main():
    dec = {(d["pool"], d["domain"]): d for d in jload("icp_decisions.json", []) if d["decision"] == "PASS"}
    firms = {}
    for pool, f in SRC.items():
        for x in jload(f, []):
            firms[(pool, x["domain"])] = x
    reveals = {r["domain"]: r for r in jload(os.path.join("reveal", "results_full.json"), [])}
    ver = jload("verification.json", {})
    prod = {x.lower() for x in jload("prod_hits.json", [])}
    hiring = {}
    for p in jload("jobs_postings.json", []):
        d = (p.get("company_domain") or "").lower().removeprefix("www.")
        if d:
            hiring[d] = hiring.get(d, 0) + 1
    ads = {}  # pilot Adyntel results (<run>/ads_run/ads/<domain>.google.json, checked 2026-12-04): current = shown in last 30 days
    adir = os.path.join(RUN, "ads_run", "ads")
    if os.path.isdir(adir):
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        sys.argv_saved, sys.argv = sys.argv, [sys.argv[0], RUN, "stats"]
        from roof_ads import last_shown  # noqa: E402
        sys.argv = sys.argv_saved
        import datetime
        for fn in os.listdir(adir):
            jj = json.load(open(os.path.join(adir, fn)))
            res = jj.get("response") if isinstance(jj.get("response"), dict) else {}
            n = len(res.get("ads") or []) or (res.get("total_ad_count") or res.get("total_ads") or 0)
            ls = last_shown(res) if n else None
            ads[fn.split(".google.json")[0]] = {"current": bool(ls) and (datetime.date(2026, 12, 4) - datetime.date.fromisoformat(ls)).days <= 30}
    if "--prod-sql" in sys.argv:
        vals = set()
        for (pool, d), x in dec.items():
            vals.add(d)
            r = reveals.get(d)
            if r and r.get("email"):
                vals.add(r["email"].lower())
                vals.add(r["email"].split("@")[-1].lower())
        vals = sorted(v for v in vals if v.split("@")[-1] not in FREE or "@" in v)
        arr = ",".join("'" + v.replace("'", "") + "'" for v in vals)
        print("with x as (select lower(regexp_replace(regexp_replace(coalesce(website,''),'^https?://(www\\.)?',''),'[/?:].*$','')) w, "
              "lower(coalesce(email_normalized,email,'')) em from outreach_leads) "
              f"select coalesce(json_agg(distinct v),'[]') hits from unnest(array[{arr}]) v where exists (select 1 from x where "
              "x.w = v or x.em = v or split_part(x.em,'@',2) = v)")
        return
    qdir = arg("--qe-raw")
    revenue = qe_revenue(qdir) if qdir else {}
    if "--archive-small-no-revenue" in sys.argv and not qdir:
        sys.exit("--archive-small-no-revenue needs --qe-raw <dir>")
    send, held, seen_email, seen_dom = [], [], set(), set()
    for (pool, d), dd in sorted(dec.items(), key=lambda kv: (kv[0][1], kv[0][0])):  # P1 < P2 < P3x for a shared domain
        if d in seen_dom:
            continue
        seen_dom.add(d)
        f = firms[(pool, d)]
        c = f["contact"]
        r = reveals.get(d)
        j = dd.get("jev") or {}
        base = {"email": "", "first_name": (c.get("first_name") or "").strip(), "last_name": (c.get("last_name") or "").strip(),
                "title": (c.get("title") or "").strip(), "company_name": f.get("company_name"), "website": f.get("company_url") or d,
                "domain": d, "city": f.get("city"), "state": f.get("region_code"), "employee_band": f.get("employee_count"),
                **({"revenue_band": revenue.get(d) or "Not Available"} if qdir else {}),
                "segment": "COMMERCIAL_ROOFING", "focus_tag": dd.get("focus_tag"), "icp_reason_code": dd.get("reason_code"),
                "source_pool": pool, "services": ";".join(v for k, v in SVC.items() if (j.get(k) or 0) >= 0.6),
                "verticals": ";".join(v for k, v in VERT.items() if (j.get(k) or 0) >= 0.6),
                "multi_location": "Y" if (j.get("multi_location") or 0) >= 0.6 else "N",
                "hiring_sales_or_estimator_90d": "Y" if hiring.get(d) else "N",
                "google_ads_last_30d": {True: "Y", False: "N"}.get((ads.get(d) or {}).get("current"), "not_checked"),
                "linkedin_url": c.get("employee_linkedin") if (c.get("employee_linkedin") or "").startswith("http") else "",
                "email_status": "", "send_priority": "", "email_on_company_domain": "", "verified_at": "",
                "jev_model": dd.get("jev_model"), "contact_source": "QuickEnrich", "campaign": "ScaleLab commercial roofing (new, copy TBD)"}
        hold = None
        t = base["title"]
        if re.search(r"(?i)\bassistant\b|\bintern\b", t) or (re.search(r"(?i)\bformer\b", t) and not re.search(r"(?i)owner|president|ceo|founder", t)):
            hold = "TITLE_NOT_BUYER"
        elif d.lower() in prod:
            hold = "IN_PRODUCTION"
        elif not r:
            hold = "NOT_REVEALED"
        elif not r.get("email"):
            hold = "EMAIL_NOT_FOUND"
        if hold:
            held.append(dict(base, hold_reason=hold))
            continue
        email = r["email"].strip()
        el, edom = email.lower(), email.split("@")[-1].lower()
        base["email"] = email
        text, hosts = site(d)
        on_dom = edom == d or edom in hosts
        base["email_on_company_domain"] = "Y" if on_dom else "N"
        v = ver.get(el)
        if el in prod or edom in prod:
            hold = "IN_PRODUCTION"
        elif el in seen_email:
            hold = "DUPLICATE_EMAIL"
        elif not on_dom and el not in text:
            hold = "FREE_MAILBOX_UNTIED" if edom in FREE else "OFF_DOMAIN_UNTIED"
        elif not v:
            hold = "NOT_VERIFIED"
        else:
            val = (v.get("validity") or "").lower()
            catch = bool(v.get("is_domain_catchall")) or val in ("catch-all", "catch_all", "accept-all", "accept_all")
            base["verified_at"] = v.get("validated_at") or ""
            if v.get("is_disposable"):
                hold = "DISPOSABLE"
            elif val == "valid" and not catch:
                base["email_status"], base["send_priority"] = "valid", "1"
            elif catch and val in ("valid", "ambiguous", "catch-all", "catch_all", "accept-all", "accept_all"):
                base["email_status"], base["send_priority"] = "catch_all", "2 (queue last)"
            else:
                hold = "EMAIL_" + (val.upper() or "UNKNOWN")
        seen_email.add(el)
        (held.append(dict(base, hold_reason=hold)) if hold else send.append(base))
    archive = []
    if "--archive-small-no-revenue" in sys.argv:
        archive = [dict(x, hold_reason="SMALL_BAND_NO_REVENUE") for x in send
                   if x["employee_band"] in SMALL_BANDS and x["revenue_band"] in NO_REV | {"Not Available"}]
        keep = {id(x) for x in send if not (x["employee_band"] in SMALL_BANDS and x["revenue_band"] in NO_REV | {"Not Available"})}
        send = [x for x in send if id(x) in keep]
    cols = list(send[0].keys()) if send else []
    for name, rows, extra in (("send_ready.csv", send, []), ("held.csv", held, ["hold_reason"]),
                              ("archive_5_19_no_revenue.csv", archive, ["hold_reason"])):
        if not rows:
            continue
        rows = sorted(rows, key=lambda x: (x.get("send_priority") or "9", x["focus_tag"] != "COMMERCIAL_CORE", x["domain"]))
        with open(os.path.join(RUN, name), "w", newline="") as fh:
            w = csv.DictWriter(fh, fieldnames=(cols or list(rows[0].keys())) + [e for e in extra if e not in cols], extrasaction="ignore")
            w.writeheader()
            w.writerows([{k: re.sub(r"\s+", " ", v).strip() if isinstance(v, str) else v for k, v in x.items()} for x in rows])
    summ = {"pass_firms": len(seen_dom), "send_ready": len(send),
            "send_ready_by_focus": {k: sum(1 for x in send if x["focus_tag"] == k) for k in ("COMMERCIAL_CORE", "MIXED_COMMERCIAL_RESIDENTIAL")},
            "send_ready_by_status": {k: sum(1 for x in send if x["email_status"] == k) for k in ("valid", "catch_all")},
            "send_ready_by_pool": {k: sum(1 for x in send if x["source_pool"] == k) for k in SRC},
            "send_ready_by_band": {b: sum(1 for x in send if x["employee_band"] == b) for b in sorted({x["employee_band"] for x in send})},
            "send_ready_small_band_by_revenue": {v: sum(1 for x in send if x["employee_band"] in SMALL_BANDS and x.get("revenue_band") == v)
                                                 for v in sorted({x.get("revenue_band") or "" for x in send if x["employee_band"] in SMALL_BANDS})},
            "archived_small_no_revenue": len(archive),
            "held": len(held), "held_by_reason": {}}
    for x in held:
        summ["held_by_reason"][x["hold_reason"]] = summ["held_by_reason"].get(x["hold_reason"], 0) + 1
    json.dump(summ, open(os.path.join(RUN, "build_summary.json"), "w"), indent=1)
    print(json.dumps(summ, indent=1))


if __name__ == "__main__":
    main()
