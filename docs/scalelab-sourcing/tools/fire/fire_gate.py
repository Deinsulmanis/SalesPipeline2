"""Fire protection pilot: Jev ICP gate for US independent fire protection companies doing commercial ITM
(segments/fire-protection-icp-draft.md). Same pattern as qualify.py + icp_decide.py and insurance/agency_gate.py:
the crawl cache format (fetch_sites.py / pw_fetch.js), one Jev request per readable site, the shared run budget
(jevlib.Budget, V4_JEV_BUDGET_USD) and code thresholds. The staffing and insurance gates are not touched.

Usage: V4_JEV_BUDGET_USD=<cap> python3 -I fire_gate.py <run> [--only @domains.json]
Reads <run>/companies.json (+ sitecache/, pwcache/ merged). A company with pre_gate "DECISION/CODE" is recorded as decided by
code without a Jev call. Cache: <run>/jev_icp/<domain>.json. Fail closed: a Jev error stops the run (exit 2).
Writes <run>/icp_decisions.json and prints counts.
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
from fire_config import ACQ_RE, ownership_phrases, platform_hits  # noqa: E402

RUN = sys.argv[1]
T = {"identity": 0.7, "identity_conflict": 0.5, "type": 0.7, "itm": 0.7, "commercial": 0.7, "us": 0.7, "reject": 0.8,
     "platform_hold": 0.5, "fire_core": 0.7, "svc": 0.6}
KW = re.compile(r"(?i)\b(fire|sprinkler\w*|alarm\w*|extinguisher\w*|suppression|backflow|hood|kitchen|clean agent|fm-?200|special hazard|"
                r"inspect\w*|test(ing)?|maintenance|service\w*|monitoring|nfpa|install\w*|design|commercial|residential|homeowner\w*|"
                r"industrial|multi-?family|family[- ]owned|owned|founded|since \d{4}|locations?|branch\w*|offices?|serving|"
                r"company|part of|member of|acquir\w*|joined|partner\w*|portfolio|manufactur\w*|distribut\w*|wholesale|engineer\w*|consult\w*)\b")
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
    plat = platform_hits(" ".join([c.get("company_name") or "", " ".join(c.get("job_names") or [])]), full, finals)
    own = ownership_phrases(full, c.get("company_name"))
    acq = []
    for m in ACQ_RE.finditer(full):
        ctx = full[max(0, m.start() - 160): m.end() + 160]
        yrs = [int(y) for y in re.findall(r"\b(20[12]\d)\b", ctx)]
        acq.append({"text": re.sub(r"\s+", " ", ctx).strip()[:300], "years": yrs})
    return {"chars": total, "accessible": total >= 800, "error": rec.get("error"), "pages": titles, "excerpts": ex[:50],
            "platform_hits": plat, "ownership_phrases": own, "acquisition_mentions": acq[:4], "final_hosts": finals}


QUESTIONS = {
    "identity_match": {"type": "noul", "instructions": "Do the first_party_website pages belong to the business named in company_record (same name or an obvious trading name), rather than an unrelated business, a parked domain or an empty page?"},
    "business_type": {"type": "choice", "instructions": "Based only on the first_party_website excerpts, what kind of business is this?", "criteria": {
        "fire_protection_contractor": "A fire protection contractor that installs and/or services fire sprinkler, fire alarm, suppression or related fire and life-safety systems for customers.",
        "fire_equipment_service": "A fire equipment sales-and-service company (extinguishers, kitchen hood suppression, emergency lighting, inspections) that sends technicians to customer sites.",
        "security_integrator_with_fire": "A security, low-voltage or electrical integrator whose offering includes fire alarm systems alongside security, access control, cameras or communications.",
        "manufacturer_distributor": "A manufacturer, wholesaler, distributor or equipment supplier of fire protection products, without field installation or service as its main business.",
        "design_engineering_consultant": "A fire protection engineering, design, code-consulting or plan-review firm, or a third-party inspector working for authorities, that does not install or service systems itself.",
        "general_mep_contractor": "A plumbing, HVAC, mechanical or general contractor for which fire protection is one of many trades.",
        "not_fire": "Not a fire protection business (e.g. fire damage restoration, a fire department or academy, a staffing agency, unrelated business).",
        "insufficient_evidence": "Too thin or ambiguous to tell."}},
    "offers_itm": {"type": "noul", "instructions": "Does the company offer inspection, testing, maintenance, repair or ongoing service of fire protection or fire alarm systems (e.g. annual / quarterly inspections, service department, service agreements, extinguisher inspections, backflow testing)?"},
    "install_only": {"type": "noul", "instructions": "Does the company appear to only design and install new fire protection systems, with no inspection, testing or service offering?"},
    "commercial_focus": {"type": "choice", "instructions": "Who are the company's customers for fire protection work?", "criteria": {
        "commercial_core": "Commercial, industrial, institutional or multi-family buildings are a core part of the business (whether or not it also serves homes).",
        "residential_led": "Mostly homeowners / residential, with commercial work mentioned only in passing.",
        "residential_only": "Only homes / residential customers.",
        "insufficient": "Cannot tell."}},
    "fire_core": {"type": "noul", "instructions": "Is fire protection / fire and life safety a primary line of business for this company (a main service with its own pages), rather than a minor add-on?"},
    "svc_sprinkler": {"type": "noul", "instructions": "Does the company install or service fire sprinkler systems?"},
    "svc_alarm": {"type": "noul", "instructions": "Does the company install, service or monitor fire alarm / detection systems?"},
    "svc_extinguisher": {"type": "noul", "instructions": "Does the company sell or service portable fire extinguishers?"},
    "svc_kitchen_special_hazard": {"type": "noul", "instructions": "Does the company install or service kitchen hood suppression or special-hazard / clean-agent suppression systems?"},
    "svc_backflow": {"type": "noul", "instructions": "Does the company test or repair backflow prevention devices?"},
    "us_presence": {"type": "noul", "instructions": "Do the excerpts show the company is based in or serves customers in the United States (a US city, state or address)?"},
    "platform_owned": {"type": "noul", "instructions": "Is this company a national fire / life-safety platform, a private-equity-backed roll-up, or a brand or local office that belongs to one (e.g. 'a ___ company', 'part of the ___ family', 'proud member of ___', 'formerly ___, now ___'), rather than an independent owner-operated or family-owned company?"},
    "recent_acquisition": {"type": "noul", "instructions": "Do the excerpts say the company was recently acquired by, joined, merged with or 'partnered with' a larger group or investor?"},
    "multi_location": {"type": "noul", "instructions": "Does the company operate from more than one office or branch location?"},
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
    if ev["platform_hits"]:  # code rule: a known platform on the site, in the name or in the job-board name
        return "REJECT", "PE_PLATFORM", f"known platform named: {', '.join(ev['platform_hits'][:3])}", {}
    if not ev["accessible"] or res is None:
        return "HOLD", "UNVERIFIED", f"first-party site not readable ({ev['error'] or str(ev['chars']) + ' chars'})", {}
    a = res["answers"]
    j = {"identity": round(p(a, "identity_match"), 3), "type": a["business_type"]["choice"], "type_p": round(max(a["business_type"]["probabilities"].values()), 3),
         "itm": round(p(a, "offers_itm"), 3), "install_only": round(p(a, "install_only"), 3),
         "commercial": a["commercial_focus"]["choice"], "commercial_p": round(max(a["commercial_focus"]["probabilities"].values()), 3),
         "fire_core": round(p(a, "fire_core"), 3), "us": round(p(a, "us_presence"), 3), "platform": round(p(a, "platform_owned"), 3),
         "recent_acq": round(p(a, "recent_acquisition"), 3), "multi_location": round(p(a, "multi_location"), 3)}
    for k in ("sprinkler", "alarm", "extinguisher", "kitchen_special_hazard", "backflow"):
        j["svc_" + k] = round(p(a, "svc_" + k), 3)
    if j["identity"] < T["identity_conflict"]:
        return "HOLD", "UNVERIFIED", f"identity conflict (p={j['identity']})", j
    if j["identity"] >= T["identity"] and j["type_p"] >= T["reject"]:
        code = {"manufacturer_distributor": "MANUFACTURER_DISTRIBUTOR", "design_engineering_consultant": "DESIGN_CONSULTANT",
                "not_fire": "NOT_FIRE"}.get(j["type"])
        if code:
            return "REJECT", code, f"site shows {j['type'].replace('_', ' ')} (p={j['type_p']})", j
    if j["identity"] >= T["identity"] and j["commercial"] == "residential_only" and j["commercial_p"] >= T["reject"]:
        return "REJECT", "RESIDENTIAL_ONLY", f"residential only (p={j['commercial_p']})", j
    if j["platform"] >= T["reject"]:
        return "REJECT", "PE_PLATFORM", f"site reads as a platform / PE-owned brand (p={j['platform']}); {'; '.join(ev['ownership_phrases'][:2])}", j
    if j["identity"] >= T["identity"] and j["install_only"] >= T["reject"] and j["itm"] < 0.5:
        return "REJECT", "INSTALL_ONLY", f"install only, no service / inspection (p={j['install_only']})", j
    why = []
    if j["identity"] < T["identity"]:
        why.append(f"identity weak (p={j['identity']})")
    fire_ok = (j["type"] in ("fire_protection_contractor", "fire_equipment_service") and j["type_p"] >= T["type"]) or \
              (j["type"] in ("security_integrator_with_fire", "general_mep_contractor", "fire_protection_contractor", "fire_equipment_service") and j["fire_core"] >= T["fire_core"])
    if not fire_ok:
        why.append(f"fire protection not core ({j['type']}, p={j['type_p']}, fire_core={j['fire_core']})")
    if j["itm"] < T["itm"]:
        why.append(f"inspection / service not shown (p={j['itm']})")
    if not (j["commercial"] == "commercial_core" and j["commercial_p"] >= T["commercial"]):
        why.append(f"commercial not core ({j['commercial']}, p={j['commercial_p']})")
    if j["us"] < T["us"]:
        why.append(f"US presence not shown (p={j['us']})")
    if j["platform"] >= T["platform_hold"]:
        why.append(f"possible platform / PE ownership (p={j['platform']})")
    if ev["ownership_phrases"]:
        why.append(f"ownership phrase to check: {ev['ownership_phrases'][0]}")
    yr = recent_year(ev)
    if j["recent_acq"] >= T["platform_hold"] and (yr is None or yr >= v4config.RUN_DAY.year - 1):
        why.append(f"recent acquisition / investor mention (p={j['recent_acq']}, year={yr})")
    if why:
        code = "POSSIBLE_PLATFORM" if any(w.startswith(("possible platform", "ownership phrase", "recent acquisition")) for w in why) and len(why) == sum(
            1 for w in why if w.startswith(("possible platform", "ownership phrase", "recent acquisition"))) else "UNVERIFIED"
        return "HOLD", code, "; ".join(why), j
    lines = [k[4:] for k in j if k.startswith("svc_") and j[k] >= T["svc"]]
    return "PASS", "VERIFIED_FIRE_ITM", f"independent US fire protection company with commercial ITM ({', '.join(lines) or 'service lines unnamed'})", j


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
            if ev["accessible"] and not ev["platform_hits"]:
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
        budget.settle(6000, res.get("usage"), "fire_gate", c["domain"], res.get("model"))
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
        if ev["accessible"] and res is None and not ev["platform_hits"]:
            dec, code, reason = "HOLD", "NOT_JUDGED", "readable site not judged (Jev budget stop)"
        mr = review.get(c["domain"])
        if mr and ((dec == "PASS" and mr.get("decision") in ("HOLD", "REJECT")) or (dec == "HOLD" and mr.get("decision") == "REJECT")):  # tighten only
            dec, code, reason = mr["decision"], mr.get("code", "MANUAL_REVIEW"), "manual review: " + mr.get("reason", "")
        stats[(dec, code)] += 1
        out.append({"domain": c["domain"], "company_name": c["company_name"], "decision": dec, "reason_code": code, "reason": reason,
                    "jev": j, "jev_model": (res or {}).get("model"), "site_chars": ev["chars"],
                    "decided_by": "code (platform list)" if ev["platform_hits"] else "Jev answers + code thresholds",
                    "platform_hits": ev["platform_hits"], "ownership_phrases": ev["ownership_phrases"],
                    "acquisition_mentions": ev["acquisition_mentions"], "final_hosts": ev["final_hosts"],
                    "multi_location": (j.get("multi_location") or 0) >= 0.6, "employee_band": c.get("employee_band"),
                    "source": c.get("source")})
    name = "icp_decisions_partial.json" if only is not None else "icp_decisions.json"
    json.dump(out, open(os.path.join(RUN, name), "w"), indent=1)
    print(json.dumps({f"{k[0]}:{k[1]}": v for k, v in stats.most_common()}, indent=1))
    print("jev_spent_usd", round(budget.ledger_usd(), 5), "cap", v4config.JEV_BUDGET_USD)


if __name__ == "__main__":
    main()
