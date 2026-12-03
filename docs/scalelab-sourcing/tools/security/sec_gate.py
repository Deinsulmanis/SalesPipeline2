"""Contract security pilot: Jev ICP gate for US independent contract security (guard / patrol) companies serving
commercial clients (segments/security-guard-icp-draft.md). Same pattern as qualify.py + icp_decide.py and fire_gate.py:
crawl cache (fetch_sites.py / pw_fetch.js), one Jev request per readable site, the shared run budget (jevlib.Budget,
V4_JEV_BUDGET_USD), code thresholds, fail closed. Other gates are not touched.

Usage: V4_JEV_BUDGET_USD=<cap> python3 -I sec_gate.py <run> [--only @domains.json]
Reads <run>/companies.json (+ sitecache/, pwcache/ merged) and optional <run>/manual_review.json (tighten only: PASS->HOLD/
REJECT, HOLD->REJECT). Cache: <run>/jev_icp/<domain>.json. Writes <run>/icp_decisions.json and prints counts.
"""
import collections
import concurrent.futures as cf
import json
import os
import re
import sys
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)
import jevlib  # noqa: E402
import v4config  # noqa: E402
from sec_config import ACQ_RE, KNOWN_ACQUIRERS, acquirer_mentions, franchise_hits, ownership_phrases, platform_hits  # noqa: E402

RUN = sys.argv[1]
# <run>/acquirer_review.json: {domain: {"owner": "independent" | "pe_or_platform" | "unclear", "note": ..., "source": url}}
_AR = os.path.join(RUN, "acquirer_review.json")
ACQ_REVIEW = json.load(open(_AR)) if os.path.exists(_AR) else {}
T = {"identity": 0.7, "identity_conflict": 0.5, "type": 0.7, "guard": 0.7, "commercial": 0.7, "reject": 0.8,
     "hold": 0.5, "svc": 0.6}
KW = re.compile(r"(?i)\b(secur\w*|guard\w*|officers?|patrol\w*|armed|unarmed|uniformed|post orders|site|construction|warehouse\w*|"
                r"industrial|logistics|distribution|retail|healthcare|hospital\w*|office\w*|property|properties|hoa|apartment\w*|"
                r"multi-?family|residential|homeowner\w*|cannabis|dispensar\w*|event\w*|concert\w*|crowd|executive protection|"
                r"bodyguard|investigat\w*|alarm\w*|monitoring|camera\w*|cctv|access control|integrat\w*|install\w*|training|"
                r"academy|licensed|license|bsis|ppo|founded|since \d{4}|family[- ]owned|veteran[- ]owned|owned|locations?|branch\w*|"
                r"offices?|serving|statewide|nationwide|franchis\w*|company|part of|member of|acquir\w*|joined|partner\w*|portfolio)\b")
SKIP_TXT = re.compile(r"(?i)cookie|privacy policy|all rights reserved|javascript")


def merge_pw():
    pw = os.path.join(RUN, "pwcache")
    if not os.path.isdir(pw):
        return
    for f in os.listdir(pw):
        a_path = os.path.join(RUN, "sitecache", f)
        try:
            b = json.load(open(os.path.join(pw, f)))
            a = json.load(open(a_path)) if os.path.exists(a_path) else {"pages": []}
        except ValueError:
            continue
        if sum(len(p.get("text") or "") for p in b["pages"]) > sum(len(p.get("text") or "") for p in a["pages"]):
            json.dump(b, open(a_path, "w"))


def evidence(c):
    path = os.path.join(RUN, "sitecache", c["domain"] + ".json")
    rec = json.load(open(path)) if os.path.exists(path) else {"pages": [], "error": "not fetched"}
    pages = [p for p in rec.get("pages", []) if p.get("text")]
    total = sum(len(p["text"]) for p in pages)
    seen, ex = set(), []
    for p in pages:
        url = p.get("final_url") or p.get("url")
        for ln in re.split(r"\n|(?<=[.!?])\s+", p["text"]):
            ln = re.sub(r"\s+", " ", ln).strip()
            if 20 <= len(ln) <= 350 and KW.search(ln) and not SKIP_TXT.search(ln) and ln.lower() not in seen:
                seen.add(ln.lower())
                ex.append({"url": url, "text": ln})
    titles = [{"url": p.get("final_url") or p.get("url"), "title": (p.get("title") or "")[:140]} for p in pages][:9]
    full = "\n".join([(p.get("title") or "") + "\n" + p["text"] for p in pages])
    finals = sorted({re.sub(r"^www\.", "", re.sub(r"^https?://", "", (p.get("final_url") or "")).split("/")[0].lower()) for p in pages} - {""})
    names = " ".join([c.get("company_name") or "", " ".join(c.get("job_names") or [])])
    plat = platform_hits(names, full, finals + [c["domain"]])
    fr = franchise_hits(names, full, finals)
    own = ownership_phrases(full, c.get("company_name"))
    acq = []
    for m in ACQ_RE.finditer(full):
        ctx = full[max(0, m.start() - 160): m.end() + 160]
        yrs = [int(y) for y in re.findall(r"\b(20[12]\d)\b", ctx)]
        acq.append({"text": re.sub(r"\s+", " ", ctx).strip()[:300], "years": yrs})
    return {"chars": total, "accessible": total >= 800, "error": rec.get("error"), "pages": titles, "excerpts": ex[:50],
            "platform_hits": plat, "franchise_hits": fr, "franchise_code": [h for h in fr if h != "franchise wording on site"],
            "ownership_phrases": own, "acquisition_mentions": acq[:4], "acquirer_mentions": acquirer_mentions(full), "final_hosts": finals}


QUESTIONS = {
    "identity_match": {"type": "noul", "instructions": "Do the first_party_website pages belong to the business named in company_record (same name or an obvious trading name), rather than an unrelated business, a parked domain or an empty page?"},
    "business_type": {"type": "choice", "instructions": "Based only on the first_party_website excerpts, what kind of business is this?", "criteria": {
        "contract_guard_patrol": "A contract security company that provides security officers / guards (armed or unarmed) and/or mobile patrol to client sites.",
        "alarm_monitoring_integrator": "An alarm, monitoring, CCTV, access-control or security systems installation / integration company, without guards or patrol as a main service.",
        "private_investigation": "A private investigation firm (investigations, surveillance for cases, background checks) without guard services as a main line.",
        "event_crowd_management": "An event security / crowd management / event staffing company working mainly at concerts, sports and events.",
        "executive_protection": "An executive protection / bodyguard / close protection firm.",
        "security_training_school": "A security guard training school, academy or licensing course provider.",
        "staffing_agency": "A general staffing or recruiting agency.",
        "not_security": "Not a contract security business (e.g. in-house security of another business, a public body, an equipment seller, a consultant, unrelated business).",
        "insufficient_evidence": "Too thin or ambiguous to tell."}},
    "provides_guard_patrol": {"type": "noul", "instructions": "Does the company provide security officers / guards or mobile patrol services to client sites?"},
    "commercial_focus": {"type": "choice", "instructions": "Who are the company's clients for guard or patrol services?", "criteria": {
        "commercial_core": "Businesses and organisations (warehouses, industrial, construction sites, property managers / HOAs / apartment communities, retail, healthcare, offices, cannabis, logistics, schools) are a core part of the business.",
        "residential_led": "Mostly private homeowners / residences, with commercial work mentioned only in passing.",
        "residential_only": "Only private homes / residences.",
        "insufficient": "Cannot tell."}},
    "event_only": {"type": "noul", "instructions": "Does the company appear to work ONLY at events (concerts, festivals, sports, private events) rather than ongoing site security for clients?"},
    "franchise": {"type": "noul", "instructions": "Is this business a franchise unit ('independently owned and operated franchise') or a franchisor selling security franchises?"},
    "svc_armed": {"type": "noul", "instructions": "Does the company offer armed security officers?"},
    "svc_unarmed": {"type": "noul", "instructions": "Does the company offer unarmed security officers?"},
    "svc_mobile_patrol": {"type": "noul", "instructions": "Does the company offer mobile / vehicle patrol services?"},
    "svc_alarm_monitoring": {"type": "noul", "instructions": "Does the company also offer alarm monitoring, alarm response, cameras or remote video monitoring?"},
    "v_industrial_logistics": {"type": "noul", "instructions": "Does the company mention serving warehouses, industrial, manufacturing, logistics or distribution sites?"},
    "v_construction": {"type": "noul", "instructions": "Does the company mention serving construction sites?"},
    "v_property_hoa": {"type": "noul", "instructions": "Does the company mention serving property managers, HOAs, apartment or multifamily communities, or commercial real estate?"},
    "v_retail_healthcare_office": {"type": "noul", "instructions": "Does the company mention serving retail, healthcare / hospitals, corporate offices or cannabis businesses?"},
    "platform_owned": {"type": "noul", "instructions": "Is this company a national security platform, a private-equity-backed roll-up, or a brand or local office that belongs to one (e.g. 'a ___ company', 'part of the ___ family', 'now part of ___', 'formerly ___'), rather than an independent owner-operated or family-owned company?"},
    "recent_acquisition": {"type": "noul", "instructions": "Do the excerpts say the company was recently acquired by, joined, merged with or 'partnered with' a larger group or investor?"},
    "acquires_others": {"type": "noul", "instructions": "Do the excerpts say the company acquires other security companies (e.g. 'we recently acquired ___', an acquisitions page, 'looking to sell your security company?')?"},
    "multi_location": {"type": "noul", "instructions": "Does the company operate from more than one office or branch location (several cities or states with their own offices)?"},
}


def state_for(c, ev):
    return {"company_record": {"name": c["company_name"], "domain": c["domain"], "vendor_employee_band_UNVERIFIED": c.get("employee_band")},
            "first_party_website": {"pages_fetched": ev["pages"], "excerpts": ev["excerpts"]},
            "note": "Only the first_party_website excerpts are first-party evidence."}


def p(a, k, opt=None):
    x = a[k]
    return x["noul"] if x["type"] == "noul" else x["probabilities"].get(opt, 0.0)


def recent_year(ev):
    yrs = [y for m in ev.get("acquisition_mentions", []) for y in m["years"]]
    return max(yrs) if yrs else None


def decide(c, ev, res):
    if ev["platform_hits"]:
        return "REJECT", "PE_PLATFORM", f"known platform named: {', '.join(ev['platform_hits'][:3])}", {}
    if ev["franchise_code"]:
        return "REJECT", "FRANCHISE", f"known franchise named: {', '.join(ev['franchise_code'][:2])}", {}
    if not ev["accessible"] or res is None:
        return "HOLD", "UNVERIFIED", f"first-party site not readable ({ev['error'] or str(ev['chars']) + ' chars'})", {}
    a = res["answers"]
    j = {"identity": round(p(a, "identity_match"), 3), "type": a["business_type"]["choice"], "type_p": round(max(a["business_type"]["probabilities"].values()), 3),
         "guard": round(p(a, "provides_guard_patrol"), 3), "commercial": a["commercial_focus"]["choice"],
         "commercial_p": round(max(a["commercial_focus"]["probabilities"].values()), 3), "event_only": round(p(a, "event_only"), 3),
         "franchise": round(p(a, "franchise"), 3), "platform": round(p(a, "platform_owned"), 3),
         "recent_acq": round(p(a, "recent_acquisition"), 3), "acquirer": round(p(a, "acquires_others"), 3), "multi_location": round(p(a, "multi_location"), 3)}
    for k in ("armed", "unarmed", "mobile_patrol", "alarm_monitoring"):
        j["svc_" + k] = round(p(a, "svc_" + k), 3)
    for k in ("industrial_logistics", "construction", "property_hoa", "retail_healthcare_office"):
        j["v_" + k] = round(p(a, "v_" + k), 3)
    if j["identity"] < T["identity_conflict"]:
        return "HOLD", "UNVERIFIED", f"identity conflict (p={j['identity']})", j
    sure = j["identity"] >= T["identity"] and j["type_p"] >= T["reject"]
    if sure and j["type"] == "alarm_monitoring_integrator" and j["guard"] < 0.5:
        return "REJECT", "ALARM_INTEGRATOR_ONLY", f"alarm / integrator, no guard or patrol (p={j['type_p']}, guard={j['guard']})", j
    code = {"private_investigation": "PI_ONLY", "event_crowd_management": "EVENT_ONLY", "executive_protection": "EXEC_PROTECTION_ONLY",
            "security_training_school": "NOT_SECURITY", "staffing_agency": "NOT_SECURITY", "not_security": "NOT_SECURITY"}.get(j["type"])
    if sure and code and j["guard"] < 0.5:
        return "REJECT", code, f"site shows {j['type'].replace('_', ' ')} (p={j['type_p']}, guard={j['guard']})", j
    if j["identity"] >= T["identity"] and j["event_only"] >= T["reject"]:
        return "REJECT", "EVENT_ONLY", f"event-only security (p={j['event_only']})", j
    if j["identity"] >= T["identity"] and j["commercial"] == "residential_only" and j["commercial_p"] >= T["reject"]:
        return "REJECT", "RESIDENTIAL_ONLY", f"residential only (p={j['commercial_p']})", j
    if j["franchise"] >= T["reject"]:
        return "REJECT", "FRANCHISE", f"franchise unit or franchisor (p={j['franchise']})", j
    if j["platform"] >= T["reject"]:
        return "REJECT", "PE_PLATFORM", f"site reads as a platform / PE-owned brand (p={j['platform']}); {'; '.join(ev['ownership_phrases'][:2])}", j
    why = []
    if j["identity"] < T["identity"]:
        why.append(f"identity weak (p={j['identity']})")
    guard_ok = (j["type"] == "contract_guard_patrol" and j["type_p"] >= T["type"]) or \
               (j["guard"] >= T["guard"] and j["type"] not in ("staffing_agency", "security_training_school", "not_security"))
    if not guard_ok or j["guard"] < T["guard"]:
        why.append(f"guard / patrol not shown ({j['type']}, p={j['type_p']}, guard={j['guard']})")
    if not (j["commercial"] == "commercial_core" and j["commercial_p"] >= T["commercial"]):
        why.append(f"commercial not core ({j['commercial']}, p={j['commercial_p']})")
    if j["event_only"] >= T["hold"]:
        why.append(f"possibly event-only (p={j['event_only']})")
    if j["franchise"] >= T["hold"] or ev["franchise_hits"]:
        why.append(f"possible franchise (p={j['franchise']}; {', '.join(ev['franchise_hits'][:1])})")
    if j["platform"] >= T["hold"]:
        why.append(f"possible platform / PE ownership (p={j['platform']})")
    if ev["ownership_phrases"]:
        why.append(f"ownership phrase to check: {ev['ownership_phrases'][0]}")
    if j["acquirer"] >= T["hold"] or ev["acquirer_mentions"]:
        why.append(f"acquires other firms (p={j['acquirer']}): ownership to check")
    yr = recent_year(ev)
    if j["recent_acq"] >= T["hold"] and (yr is None or yr >= v4config.RUN_DAY.year - 1):
        why.append(f"recent acquisition / investor mention (p={j['recent_acq']}, year={yr})")
    if c["domain"] in KNOWN_ACQUIRERS and not any(w.startswith("acquires other") for w in why):
        why.append("known acquirer from the pilot: ownership to check")
    if why:
        own_keys = ("possible platform", "ownership phrase", "recent acquisition", "acquires other", "known acquirer")
        if all(w.startswith(own_keys) for w in why):
            # Owner decision 2026-12-03: acquisition / ownership news check decides these.
            rv = ACQ_REVIEW.get(c["domain"])
            if rv and rv.get("owner") == "pe_or_platform":
                return "REJECT", "PE_PLATFORM", f"news check: {rv.get('note', 'PE / platform owner')}", j
            if rv and rv.get("owner") == "independent":
                j["acquirer_independent"] = True
                return "PASS", "VERIFIED_CONTRACT_SECURITY", f"independent after news check ({rv.get('note', 'no PE / platform owner found')}); was: {'; '.join(why)}", j
            return "HOLD", "POSSIBLE_PLATFORM", "; ".join(why) + " [news check pending]", j
        if all(w.startswith(own_keys + ("possible franchise",)) for w in why):
            return "HOLD", "POSSIBLE_FRANCHISE" if all(w.startswith("possible franchise") for w in why) else "POSSIBLE_PLATFORM", "; ".join(why), j
        return "HOLD", "UNVERIFIED", "; ".join(why), j
    svc = [k[4:] for k in j if k.startswith("svc_") and j[k] >= T["svc"]]
    vert = [k[2:] for k in j if k.startswith("v_") and j[k] >= T["svc"]]
    big = " [FLAG: GetLeads band 501-1,000]" if c.get("band_501_1000") else ""
    return "PASS", "VERIFIED_CONTRACT_SECURITY", f"independent US contract security, commercial clients ({', '.join(svc) or 'services unnamed'}; {', '.join(vert) or 'verticals unnamed'}){big}", j


def main():
    comps = json.load(open(os.path.join(RUN, "companies.json")))
    only = None
    if "--only" in sys.argv:
        arg = sys.argv[sys.argv.index("--only") + 1]
        only = set(json.load(open(arg[1:])) if arg.startswith("@") else arg.split(","))
    os.makedirs(os.path.join(RUN, "jev_icp"), exist_ok=True)
    merge_pw()
    budget = jevlib.Budget(RUN)
    todo = []
    for c in comps:
        if c.get("pre_gate") or (only is not None and c["domain"] not in only):
            continue
        cache = os.path.join(RUN, "jev_icp", c["domain"] + ".json")
        if not os.path.exists(cache):
            ev = evidence(c)
            if ev["accessible"] and not ev["platform_hits"] and not ev["franchise_code"]:
                todo.append((c, ev, cache))
    stop = threading.Event()
    failures = []

    def ask_one(item):
        c, ev, cache = item
        if stop.is_set():
            return
        if not budget.reserve(6000):
            stop.set()
            print("BUDGET STOP before", c["domain"], flush=True)
            return
        try:
            res = jevlib.ask(state_for(c, ev), QUESTIONS)
        except Exception as e:  # fail closed, no substitute
            failures.append((c["domain"], str(e)))
            stop.set()
            return
        budget.settle(6000, res.get("usage"), "sec_gate", c["domain"], res.get("model"))
        json.dump(res, open(cache, "w"), indent=1)

    with cf.ThreadPoolExecutor(6) as ex:
        list(ex.map(ask_one, todo))
    if failures:
        print("JEV FAILURE - fail closed:", failures[:3])
        sys.exit(2)
    review = {}
    rp = os.path.join(RUN, "manual_review.json")
    if os.path.exists(rp):
        review = json.load(open(rp))
    out, stats = [], collections.Counter()
    for c in comps:
        if c.get("pre_gate"):
            dec, code = c["pre_gate"].split(":", 1)[0].split("/")
            stats[(dec, code)] += 1
            out.append({"domain": c["domain"], "company_name": c["company_name"], "decision": dec, "reason_code": code,
                        "reason": c.get("pre_reason") or code, "jev": {}, "decided_by": "code (before crawl)"})
            continue
        if only is not None and c["domain"] not in only:
            continue
        ev = evidence(c)
        cache = os.path.join(RUN, "jev_icp", c["domain"] + ".json")
        res = json.load(open(cache)) if ev["accessible"] and os.path.exists(cache) else None
        dec, code, reason, j = decide(c, ev, res)
        if ev["accessible"] and res is None and not ev["platform_hits"] and not ev["franchise_code"]:
            dec, code, reason = "HOLD", "NOT_JUDGED", "readable site not judged (Jev budget stop)"
        mr = review.get(c["domain"])
        if mr and ((dec == "PASS" and mr.get("decision") in ("HOLD", "REJECT")) or (dec == "HOLD" and mr.get("decision") == "REJECT")):  # tighten only
            dec, code, reason = mr["decision"], mr.get("code", "MANUAL_REVIEW"), "manual review: " + mr.get("reason", "")
        stats[(dec, code)] += 1
        out.append({"domain": c["domain"], "company_name": c["company_name"], "decision": dec, "reason_code": code, "reason": reason,
                    "jev": j, "jev_model": (res or {}).get("model"), "site_chars": ev["chars"],
                    "decided_by": "code (platform / franchise list)" if (ev["platform_hits"] or ev["franchise_code"]) else "Jev answers + code thresholds",
                    "platform_hits": ev["platform_hits"], "ownership_phrases": ev["ownership_phrases"],
                    "acquisition_mentions": ev["acquisition_mentions"], "acquirer_mentions": ev["acquirer_mentions"],
                    "franchise_hits": ev["franchise_hits"], "final_hosts": ev["final_hosts"],
                    "multi_location": (j.get("multi_location") or 0) >= 0.6, "acquirer_independent": bool(j.get("acquirer_independent")), "employee_band": c.get("employee_band"),
                    "band_11_50": c.get("band_11_50"), "band_501_1000": c.get("band_501_1000"), "pool_query": c.get("pool_query"),
                    "source": c.get("source")})
    name = "icp_decisions_partial.json" if only is not None else "icp_decisions.json"
    json.dump(out, open(os.path.join(RUN, name), "w"), indent=1)
    print(json.dumps({f"{k[0]}:{k[1]}": v for k, v in stats.most_common()}, indent=1))
    print("jev_spent_usd", round(budget.ledger_usd(), 5), "cap", v4config.JEV_BUDGET_USD)


if __name__ == "__main__":
    main()
