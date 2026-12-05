"""Security final pass: classify ads and sales hiring with Jev, apply the ownership news check, score, tag, write review files.

Usage: V4_RUN_DATE=YYYY-MM-DD V4_JEV_BUDGET_USD=<cap> python3 -I sec_score.py <run> --stage hiring|ads|build [--hiring-since YYYY-MM-DD]

Stages (each Jev answer is cached in <run>/score_cache/, so a re-run never pays twice):
  hiring  for each firm with GetLeads Sales & BD postings (<run>/jobs/batch_*.json), one Jev request: is each posting an
          in-house sales / business development role at the target firm whose job is winning commercial clients for its
          security services? (not a guard post, not a recruiter, not a role placed at another company)
  ads     for each firm with Google (or Meta) ads in <run>/ads/, one Jev request: audience of the ads taken together
          (CLIENT_ACQUISITION / GUARD_RECRUITMENT / MIXED / UNRELATED_OR_UNCLEAR), attribution to the target firm, and per
          ad whether it is aimed at organizations buying security services (not job seekers, not homeowners)
  build   no network. Scores in code with the approved weights (40/25/15/10/10):
            client-facing ads 40   attribution p >= 0.7 and at least one CURRENT ad (V4_AD_WINDOW_DAYS) with client p >= 0.7
            own sales/BD hiring 25 at least one posting since --hiring-since with in-house p >= 0.7
            expansion 15, other growth 10: not checked in this run (UNKNOWN, 0 points)
            sustained ads 10       >= 3 client-facing ads and the earliest started >= 60 days before the run date
          Bucket: HIGH_PRIORITY >= 60, STANDARD 20-59, LOW_SIGNAL < 20. A firm whose ads were not looked up is
          INSUFFICIENT_EVIDENCE unless its known points already reach 20 (missing evidence can only add points).
          Ownership (owner rule): flagged firms (multi-location, platform wording, acquisition mention) need the news
          check: INDEPENDENT -> PASS, PE_OR_PLATFORM -> REJECT (PE_PLATFORM), UNCLEAR or not answered -> HOLD.
          Unflagged firms and firms already found independent pass.
          Tag: V4|SEC|<PASS|HOLD|REJECT>|<bucket or reason>|<ad class>|COPY_TIER_PENDING (copy tier waits for owner copy).
          Personalization fields come from evidence only (gate answers p >= 0.7, ads, postings); no copy is written.
Writes (private) company-qualification.csv, ad-intent-and-signals.csv, ranked-companies.csv, approved-contacts.csv,
review-holds.csv, tagged-leads-all.csv and score_summary.json in <run>. Prints counts only.
"""
import collections
import concurrent.futures as cf
import csv
import datetime
import glob
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import jevlib  # noqa: E402
import v4config  # noqa: E402

RUN, args = sys.argv[1], sys.argv[2:]
STAGE = args[args.index("--stage") + 1]
SINCE = datetime.date.fromisoformat(args[args.index("--hiring-since") + 1]) if "--hiring-since" in args else None
TODAY = v4config.RUN_DAY
WIN = v4config.AD_WINDOW_DAYS
CACHE = os.path.join(RUN, "score_cache")
os.makedirs(CACHE, exist_ok=True)
LEADS = json.load(open(os.path.join(RUN, "leads.json")))
FIRMS = {}
for x in LEADS:
    FIRMS.setdefault(x["lead"]["domain"], x)

SVC = {"svc_armed": "armed guards", "svc_unarmed": "unarmed guards", "svc_mobile_patrol": "mobile patrol",
       "svc_alarm_monitoring": "alarm monitoring"}
VERT = {"v_industrial_logistics": "industrial / logistics", "v_construction": "construction sites",
        "v_property_hoa": "property management / HOA", "v_retail_healthcare_office": "retail / healthcare / office"}


def d10(v):
    if v in (None, ""):
        return None
    if isinstance(v, (int, float)) or (isinstance(v, str) and v.isdigit()):
        return datetime.datetime.fromtimestamp(int(v), datetime.timezone.utc).date()
    try:
        return datetime.date.fromisoformat(str(v)[:10])
    except ValueError:
        return None


def resp(path):
    if not os.path.exists(path):
        return None
    j = json.load(open(path))
    return j.get("response") if isinstance(j.get("response"), dict) else {}


def ads_for(d):
    """All ads seen for a domain; text from extract-text when it exists. None = never looked up."""
    gp, tp, mp = (os.path.join(RUN, "ads", f"{d}.{k}.json") for k in ("google", "google.text", "meta"))
    if not any(os.path.exists(p) for p in (gp, tp, mp)):
        return None
    ads, seen = [], set()
    t = resp(tp)
    if t and t.get("processed_ads"):
        for a in t["processed_ads"]:
            txt = (a.get("raw_text") or "").strip()
            if not txt or txt.lower() in seen:
                continue
            seen.add(txt.lower())
            last = d10(a.get("last_seen"))
            ads.append({"platform": "Google", "advertiser": a.get("advertiser_name"), "start": a.get("start"),
                        "last_seen": a.get("last_seen"), "current": bool(last and (TODAY - last).days <= WIN),
                        "text": txt[:400], "url": a.get("original_url")})
    else:
        for a in (resp(gp) or {}).get("ads") or []:
            last = d10(a.get("last_seen"))
            ads.append({"platform": "Google", "advertiser": a.get("advertiser_name"), "start": a.get("start"),
                        "last_seen": a.get("last_seen"), "current": bool(last and (TODAY - last).days <= WIN),
                        "text": None, "url": a.get("original_url")})
    for a in (resp(mp) or {}).get("results") or []:
        if isinstance(a, list):
            a = a[0] if a else {}
        s = a.get("snapshot") or {}
        c = (s.get("cards") or [{}])[0]
        body = c.get("body") or ((s.get("body") or {}).get("text") if isinstance(s.get("body"), dict) else s.get("body")) or ""
        end = d10(a.get("end_date_string") or a.get("end_date"))
        txt = ((c.get("title") or "") + " | " + body).strip(" |")
        if not txt or txt.lower() in seen:
            continue
        seen.add(txt.lower())
        ads.append({"platform": "Meta", "advertiser": s.get("page_name"), "start": a.get("start_date_string") or a.get("start_date"),
                    "last_seen": a.get("end_date_string") or a.get("end_date"),
                    "current": bool(a.get("is_active")) or bool(end and (TODAY - end).days <= WIN),
                    "text": txt[:400], "url": c.get("link_url") or s.get("link_url")})
    return ads[:30]


def postings_for():
    out = {}
    for p in sorted(glob.glob(os.path.join(RUN, "jobs", "batch_*.json"))):
        for c in json.load(open(p)).get("companies") or []:
            if c.get("matched") and c.get("postings"):
                ps = [x for x in c["postings"] if not SINCE or (d10(x.get("posted_at")) and d10(x["posted_at"]) >= SINCE)]
                if ps:
                    out[c["query"]] = ps[:10]
    return out


def cached(kind, d, payload):
    h = hashlib.sha1(json.dumps(payload, sort_keys=True).encode()).hexdigest()[:12]
    return os.path.join(CACHE, f"{d}.{kind}.{h}.json")


def run_jev(kind, jobs):
    """jobs: list of (domain, state, questions). One Jev request each, budget-guarded, cached, 6 at a time."""
    budget = jevlib.Budget(RUN)
    todo = [(d, st, qs, cached(kind, d, [st, qs])) for d, st, qs in jobs]
    todo = [t for t in todo if not os.path.exists(t[3])]
    stats = collections.Counter(cached_before=len(jobs) - len(todo))

    def one(t):
        d, st, qs, path = t
        reserve = 1500 + len(json.dumps(st)) // 3 + 120 * len(qs)
        if not budget.reserve(reserve):
            return "budget_stop"
        try:
            r = jevlib.ask(st, qs)
        except Exception as e:  # fail closed: the firm stays unscored for this signal
            budget.settle(reserve, None, kind, d, v4config.JEV_MODEL)
            return "error:" + type(e).__name__
        budget.settle(reserve, r.get("usage"), "sec_score_" + kind, d, r.get("model"))
        json.dump({"domain": d, "model": r.get("model"), "answers": r["answers"]}, open(path, "w"))
        return "ok"

    with cf.ThreadPoolExecutor(6) as ex:
        for res in ex.map(one, todo):
            stats[res] += 1
    print(json.dumps({"stage": kind, "requests": len(jobs), **stats, "jev_spent_usd_run_ledger": round(budget.ledger_usd(), 5),
                      "cap_usd": v4config.JEV_BUDGET_USD}))


def stage_hiring():
    jobs = []
    for d, ps in postings_for().items():
        f = FIRMS[d]["gate"]
        st = {"target_company": f.get("company_name"), "target_domain": d,
              "target_business": "independent US contract security firm (guards / patrol) serving commercial clients",
              "postings": [{"id": f"p{i}", "title": p.get("title"), "posted_at": p.get("posted_at"), "location": p.get("location"),
                            "description": (p.get("description") or "")[:1500]} for i, p in enumerate(ps)]}
        qs = {f"p{i}": {"type": "noul", "instructions": (
            f"Is posting p{i} an in-house sales or business development job at the target company whose purpose is to win new "
            "commercial clients or contracts for the company's own security services? Answer no for security officer / guard "
            "posts, site supervisors, recruiters or HR, account roles that only service existing sites, and jobs at a different company.")}
            for i, _ in enumerate(ps)}
        jobs.append((d, st, qs))
    run_jev("hiring", jobs)


def stage_ads():
    jobs = []
    for d, f in FIRMS.items():
        ads = ads_for(d)
        real = [a for a in ads or [] if a["text"]]
        if not real:
            continue
        st = {"target_company": f["gate"].get("company_name"), "target_domain": d,
              "target_business": "US contract security firm (guards / patrol)",
              "ads": [{"id": f"a{i}", **{k: a[k] for k in ("platform", "advertiser", "start", "last_seen", "text")}} for i, a in enumerate(real)]}
        qs = {"ad_class": {"type": "choice", "instructions": "Taking all ads together, who are they trying to win? The advertiser is a security guard company.",
                           "criteria": {"CLIENT_ACQUISITION": "Ads sell security services (guards, patrol, monitoring) to businesses, property managers or other organizations.",
                                        "GUARD_RECRUITMENT": "Ads promote jobs to security officers / job seekers.",
                                        "MIXED": "Some ads clearly sell services to organizations, others clearly recruit officers.",
                                        "UNRELATED_OR_UNCLEAR": "Audience cannot be resolved, or the ads sell something else (e.g. home alarms to homeowners, training courses)."}},
              "attribution": {"type": "noul", "instructions": "Do these ads promote the target_company itself (its own name or brand appears, or the advertiser is clearly the same business), rather than an unrelated business?"}}
        for i, _ in enumerate(real):
            qs[f"client_a{i}"] = {"type": "noul", "instructions": f"Is ad a{i} aimed at businesses, property managers or other organizations that buy security services, rather than at job seekers or homeowners?"}
        jobs.append((d, st, qs))
    run_jev("ads", jobs)


def latest(kind, d):
    ps = sorted(glob.glob(os.path.join(CACHE, f"{d}.{kind}.*.json")), key=os.path.getmtime)
    return json.load(open(ps[-1])) if ps else None


def ownership():
    flagged = {f["domain"]: f for f in json.load(open(os.path.join(RUN, "ownership_check_input.json")))}
    res = {}
    for p in sorted(glob.glob(os.path.join(RUN, "ownership", "result_*.json"))):
        for r in json.load(open(p)):
            res[r["domain"]] = r
    out = {}
    for d, x in FIRMS.items():
        g = x["gate"]
        if d in res and d in flagged:
            r = res[d]
            dec = (r.get("decision") or "UNCLEAR").upper()
            out[d] = {"ownership": dec, "owner": r.get("owner") or "", "evidence_url": r.get("evidence_url") or "",
                      "evidence_date": r.get("evidence_date") or "", "note": (r.get("note") or "")[:300],
                      "flags": ",".join(flagged[d]["flags"])}
        elif d in flagged:
            out[d] = {"ownership": "NOT_ANSWERED", "owner": "", "evidence_url": "", "evidence_date": "", "note": "news check gave no answer",
                      "flags": ",".join(flagged[d]["flags"])}
        elif g.get("acquirer_independent") is True:
            out[d] = {"ownership": "INDEPENDENT", "owner": "", "evidence_url": "", "evidence_date": "", "note": "independent (earlier news check)", "flags": ""}
        else:
            out[d] = {"ownership": "NOT_FLAGGED", "owner": "", "evidence_url": "", "evidence_date": "", "note": "no multi-location, platform or acquisition flag", "flags": ""}
    return out


def stage_build():
    posts = postings_for()
    own = ownership()
    firm_rows = {}
    for d, x in FIRMS.items():
        g, jv = x["gate"], x["gate"].get("jev") or {}
        ads = ads_for(d)
        real = [a for a in ads or [] if a["text"]]
        s = {"client_facing_ads": 0, "own_company_bd_hiring": 0, "market_expansion": 0, "sustained_client_ads": 0, "other_commercial_growth": 0}
        a_info = {"ad_check": "NOT_CHECKED" if ads is None else "CHECKED", "ads_seen": len(ads or []), "ads_current": sum(a["current"] for a in ads or []),
                  "ad_class": "NOT_CHECKED" if ads is None else ("NO_ADS_OBSERVED" if not ads else "UNRELATED_OR_UNCLEAR"),
                  "attribution_p": "", "client_ads_total": 0, "client_ads_current": 0, "ad_evidence_url": "", "ad_example": ""}
        if ads and not real:
            a_info["ad_class"] = "STALE_ADS_TEXT_NOT_EXTRACTED" if not a_info["ads_current"] else "ADS_TEXT_MISSING"
        if real:
            j = latest("ads", d)
            if not j:
                a_info["ad_class"] = "CLASSIFICATION_MISSING"
            else:
                A = j["answers"]
                for i, a in enumerate(real):
                    a["client_p"] = (A.get(f"client_a{i}") or {}).get("noul") or 0
                a_info["ad_class"] = A["ad_class"]["choice"]
                a_info["attribution_p"] = round(A["attribution"]["noul"], 3)
                cli = [a for a in real if a["client_p"] >= 0.7]
                cur = [a for a in cli if a["current"]]
                a_info["client_ads_total"], a_info["client_ads_current"] = len(cli), len(cur)
                if cur:
                    a_info["ad_evidence_url"] = cur[0].get("url") or ""
                    a_info["ad_example"] = (cur[0]["text"] or "")[:160]
                if a_info["attribution_p"] >= 0.7 and cur:
                    s["client_facing_ads"] = 40
                    starts = [d10(a["start"]) for a in cli if d10(a["start"])]
                    if len(cli) >= 3 and starts and (TODAY - min(starts)).days >= 60:
                        s["sustained_client_ads"] = 10
        h_info = {"sales_postings_90d": len(posts.get(d, [])), "inhouse_sales_postings": 0, "hiring_title": "", "hiring_posted": "", "hiring_url": ""}
        if d in posts:
            j = latest("hiring", d)
            if j:
                good = [(p, j["answers"].get(f"p{i}", {}).get("noul") or 0) for i, p in enumerate(posts[d])]
                good = [p for p, q in good if q >= 0.7]
                h_info["inhouse_sales_postings"] = len(good)
                if good:
                    s["own_company_bd_hiring"] = 25
                    h_info.update(hiring_title=good[0].get("title") or "", hiring_posted=str(good[0].get("posted_at") or "")[:10],
                                  hiring_url=good[0].get("linkedin_job_url") or (good[0].get("job_urls") or {}).get("indeed") or "")
            else:
                h_info["inhouse_sales_postings"] = "NOT_CLASSIFIED"
        total = sum(s.values())
        if a_info["ad_check"] == "NOT_CHECKED" and total < 20:
            bucket = "INSUFFICIENT_EVIDENCE"
        else:
            bucket = "HIGH_PRIORITY" if total >= 60 else "STANDARD" if total >= 20 else "LOW_SIGNAL"
        o = own[d]
        if o["ownership"] in ("INDEPENDENT", "NOT_FLAGGED"):
            status, why = "PASS", ""
        elif o["ownership"] == "PE_OR_PLATFORM":
            status, why = "REJECT", "PE_PLATFORM"
        else:
            status, why = "HOLD", "OWNERSHIP_" + o["ownership"]
        svcs = [v for k, v in SVC.items() if (jv.get(k) or 0) >= 0.7]
        verts = [v for k, v in VERT.items() if (jv.get(k) or 0) >= 0.7]
        hooks = []
        if s["client_facing_ads"]:
            hooks.append(f"running current Google ads for its security services ({a_info['client_ads_current']} client-facing)")
        if s["own_company_bd_hiring"]:
            hooks.append(f"hiring: {h_info['hiring_title']} (posted {h_info['hiring_posted']})")
        firm_rows[d] = {
            "company_name": g.get("company_name") or x["lead"]["company_name"], "domain": d, "company_icp": status, "hold_or_reject_reason": why,
            "gate_reason": g.get("reason") or "", "ownership_check": o["ownership"], "ownership_flags": o["flags"], "owner": o["owner"],
            "ownership_evidence_url": o["evidence_url"], "ownership_evidence_date": o["evidence_date"], "ownership_note": o["note"],
            "multi_location": g.get("multi_location", ""), "employee_band": g.get("employee_band", ""),
            **s, "score_total": total, "signal_priority": bucket, "evidence_coverage": "PARTIAL (expansion and other growth not checked)",
            "scoring_version": v4config.SCORING_VERSION, **a_info, **h_info,
            "segment": "priority (hiring sales / BD)" if s["own_company_bd_hiring"] else "standard",
            "p_services": "; ".join(svcs), "p_verticals": "; ".join(verts), "p_signal_hooks": "; ".join(hooks),
            "tag": "|".join(["V4", "SEC", status, why or bucket, a_info["ad_class"], "COPY_TIER_PENDING"]),
        }
    # write files
    def w(name, rows, cols):
        with open(os.path.join(RUN, name), "w", newline="") as fh:
            wr = csv.DictWriter(fh, fieldnames=cols, extrasaction="ignore")
            wr.writeheader()
            wr.writerows(rows)
    F = list(firm_rows.values())
    qual = ["company_name", "domain", "company_icp", "hold_or_reject_reason", "gate_reason", "ownership_check", "ownership_flags", "owner",
            "ownership_evidence_url", "ownership_evidence_date", "ownership_note", "multi_location", "employee_band"]
    sig = ["company_name", "domain", "ad_check", "ads_seen", "ads_current", "ad_class", "attribution_p", "client_ads_total", "client_ads_current",
           "ad_example", "ad_evidence_url", "sales_postings_90d", "inhouse_sales_postings", "hiring_title", "hiring_posted", "hiring_url"]
    score_cols = ["client_facing_ads", "own_company_bd_hiring", "market_expansion", "sustained_client_ads", "other_commercial_growth", "score_total",
                  "signal_priority", "evidence_coverage", "scoring_version"]
    w("company-qualification.csv", F, qual)
    w("ad-intent-and-signals.csv", F, sig)
    order = {"HIGH_PRIORITY": 0, "STANDARD": 1, "LOW_SIGNAL": 2, "INSUFFICIENT_EVIDENCE": 3}
    ranked = sorted(F, key=lambda r: (r["company_icp"] != "PASS", order[r["signal_priority"]], -r["score_total"], r["domain"]))
    w("ranked-companies.csv", [dict(r, rank=i + 1) for i, r in enumerate(ranked)], ["rank", "company_name", "domain", "company_icp", "tag"] + score_cols + ["ad_class", "segment"])
    lead_cols = ["tag", "company_icp", "hold_or_reject_reason", "signal_priority", "score_total", "segment", "company_name", "domain", "buyer_tier",
                 "first_name", "last_name", "title", "email", "email_status", "linkedin_url", "ad_class", "client_ads_current", "inhouse_sales_postings",
                 "hiring_title", "ownership_check", "p_services", "p_verticals", "p_signal_hooks", "ad_example", "ad_evidence_url", "hiring_url",
                 "lead_source", "verified_by", "copy_tier"]
    rows = []
    for x in LEADS:
        fr = firm_rows[x["lead"]["domain"]]
        lead = {k: v for k, v in x["lead"].items() if k not in ("segment", "hiring_sales")}
        rows.append({**lead, **fr, "company_name": x["lead"]["company_name"], "copy_tier": "COPY_TIER_PENDING"})
    rows.sort(key=lambda r: (r["company_icp"] != "PASS", order[r["signal_priority"]], -r["score_total"], r["domain"]))
    w("tagged-leads-all.csv", rows, lead_cols)
    w("approved-contacts.csv", [r for r in rows if r["company_icp"] == "PASS"], lead_cols)
    w("review-holds.csv", [r for r in rows if r["company_icp"] != "PASS"], lead_cols + ["ownership_flags", "owner", "ownership_evidence_url", "ownership_note"])
    C = collections.Counter
    summ = {"leads": len(rows), "firms": len(F),
            "icp": dict(C(r["company_icp"] for r in rows)), "hold_reject_reasons": dict(C(r["hold_or_reject_reason"] for r in rows if r["hold_or_reject_reason"])),
            "bucket_pass_leads": dict(C(r["signal_priority"] for r in rows if r["company_icp"] == "PASS")),
            "bucket_all_leads": dict(C(r["signal_priority"] for r in rows)),
            "ad_check": dict(C(r["ad_check"] for r in F)), "ad_class": dict(C(r["ad_class"] for r in F)),
            "firms_ad_points_40": sum(1 for r in F if r["client_facing_ads"]), "firms_sustained_10": sum(1 for r in F if r["sustained_client_ads"]),
            "firms_with_sales_postings": sum(1 for r in F if r["sales_postings_90d"]), "firms_hiring_points_25": sum(1 for r in F if r["own_company_bd_hiring"]),
            "ownership": dict(C(r["ownership_check"] for r in F)), "email_status_pass": dict(C(r["email_status"] for r in rows if r["company_icp"] == "PASS")),
            "buyer_tier_pass": dict(C(r["buyer_tier"] for r in rows if r["company_icp"] == "PASS")),
            "with_services_field": sum(1 for r in rows if r["p_services"]), "with_vertical_field": sum(1 for r in rows if r["p_verticals"]),
            "with_signal_hook": sum(1 for r in rows if r["p_signal_hooks"]),
            "tags": dict(C(r["tag"] for r in rows).most_common())}
    json.dump(summ, open(os.path.join(RUN, "score_summary.json"), "w"), indent=1)
    print(json.dumps(summ, indent=1))


if __name__ == "__main__":
    {"hiring": stage_hiring, "ads": stage_ads, "build": stage_build}[STAGE]()
