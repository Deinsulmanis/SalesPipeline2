"""Commercial roofing pilot: Jev ICP gate for US independent roofing contractors with a COMMERCIAL core
(segments/commercial-roofing-icp-draft.md). Adapted from tools/security/sec_gate.py: crawl cache (roof_fetch.py /
pw_fetch.js), one Jev request per readable site, the shared run budget (jevlib.Budget, V4_JEV_BUDGET_USD), code
thresholds, fail closed (a Jev error stops the run; nothing is substituted). Other gates are not touched.

Usage: V4_JEV_BUDGET_USD=<cap> python3 -I roof_gate.py <run> [--limit N]
Reads <run>/companies.json (+ sitecache/, pwcache/ merged) and optional <run>/manual_review.json (tighten only).
Cache: <run>/jev_icp/<domain>.json. Writes <run>/icp_decisions.json and prints counts per pool (counts only).
--limit N judges at most N new sites (the cost checkpoint before the full sample).

PASS = identity >= 0.7, business_type commercial_roofing_contractor (p >= 0.7), commercial_focus commercial_core
(p >= 0.7), platform_owned < 0.5, franchise < 0.5. Everything else is HOLD or REJECT with a reason code.

--accept-mixed (owner decision 2026-12-05): a firm whose only open point is the commercial focus also PASSES when
commercial_focus is commercial_core or mixed and p(commercial_core) + p(mixed) >= 0.7. It is tagged
focus_tag MIXED_COMMERCIAL_RESIDENTIAL with reason_code VERIFIED_MIXED_ROOFER; strict passes are tagged COMMERCIAL_CORE.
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
from roof_config import ACQ_RE, acquirer_mentions, franchise_hits, ownership_phrases, platform_hits  # noqa: E402

RUN = sys.argv[1]
# <run>/ownership_review.json: {domain: {"owner": "independent" | "pe_or_platform", "note": ..., "source": url}} from the
# free ownership news check. It decides holds whose only open points are ownership ones (same rule as sec_gate.py),
# and "independent" also clears a platform / franchise hit that came only from site text (never a name or domain hit).
_OR = os.path.join(RUN, "ownership_review.json")
OWN_REVIEW = json.load(open(_OR)) if os.path.exists(_OR) else {}
ACCEPT_MIXED = "--accept-mixed" in sys.argv
LIMIT = int(sys.argv[sys.argv.index("--limit") + 1]) if "--limit" in sys.argv else None
RESERVE = 9000  # tokens reserved per request (corrected from the response's usage)
T = {"identity": 0.7, "identity_conflict": 0.5, "type": 0.7, "commercial": 0.7, "reject": 0.8, "hold": 0.5, "svc": 0.6}
KW = re.compile(r"(?i)\b(roof\w*|commercial|industrial|residential|homeowner\w*|home|homes|flat|low[- ]slope|single[- ]ply|tpo|epdm|"
                r"pvc|modified bitumen|mod[- ]bit|built[- ]up|bur|coating\w*|silicone|acrylic|metal|standing seam|shingle\w*|"
                r"asphalt|tile|slate|re-?roof\w*|tear[- ]off|repair\w*|maintenance|service agreement\w*|preventative|inspection\w*|"
                r"warrant\w*|leak\w*|storm|hail|wind|insurance|claim\w*|adjuster\w*|restoration|warehouse\w*|plant\w*|manufactur\w*|"
                r"distribution|logistics|retail|shopping|office\w*|multi-?family|apartment\w*|hoa|condo\w*|property|properties|"
                r"facility|facilities|healthcare|hospital\w*|school\w*|education|church\w*|government|municipal|general contractor\w*|"
                r"carlisle|gaf|firestone|johns manville|duro-last|versico|elevate|certified|licensed|founded|since \d{4}|"
                r"family[- ]owned|veteran[- ]owned|owned|locations?|branch\w*|offices?|serving|statewide|nationwide|franchis\w*|"
                r"company|part of|member of|acquir\w*|joined|partner\w*|portfolio|supplier|supply|distributor|manufacturer|"
                r"consult\w*|engineer\w*|siding|gutter\w*|windows?|solar|remodel\w*)\b")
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
    name = c.get("company_name") or ""
    plat = platform_hits(name, full, finals + [c["domain"]])
    fr = franchise_hits(name, full, finals + [c["domain"]])
    if (OWN_REVIEW.get(c["domain"]) or {}).get("owner") == "independent":  # a reviewed false hit in site text
        plat = [h for h in plat if platform_hits(name, "", finals + [c["domain"]])]
        fr = [h for h in fr if h != "franchise wording on site" and franchise_hits(name, "", finals + [c["domain"]])]
    acq = []
    for m in ACQ_RE.finditer(full):
        ctx = full[max(0, m.start() - 160): m.end() + 160]
        acq.append({"text": re.sub(r"\s+", " ", ctx).strip()[:300], "years": [int(y) for y in re.findall(r"\b(20[12]\d)\b", ctx)]})
    return {"chars": total, "accessible": total >= 800, "error": rec.get("error"), "pages": titles, "excerpts": ex[:55],
            "platform_hits": plat, "franchise_hits": fr, "franchise_code": [h for h in fr if h != "franchise wording on site"],
            "ownership_phrases": ownership_phrases(full, name), "acquisition_mentions": acq[:4],
            "acquirer_mentions": acquirer_mentions(full), "final_hosts": finals}


QUESTIONS = {
    "identity_match": {"type": "noul", "instructions": "Do the first_party_website pages belong to the business named in company_record (same name or an obvious trading name), rather than an unrelated business, a parked domain or an empty page?"},
    "business_type": {"type": "choice", "instructions": "Based only on the first_party_website excerpts, what kind of business is this?", "criteria": {
        "commercial_roofing_contractor": "A roofing contractor that installs, replaces, repairs or maintains roofs on commercial, industrial, institutional or multifamily buildings (roofing is a main line of work, possibly alongside residential roofing or sheet metal).",
        "residential_roofer": "A roofing (or roofing + exteriors) contractor that works on houses, with commercial buildings absent or only a side mention.",
        "supplier_or_manufacturer": "Sells or makes roofing materials, coatings, equipment or software (a distributor, supply store, manufacturer or manufacturer's rep), not an installing contractor.",
        "consultant_or_inspector": "A roof consultant, engineer, inspector, estimator-for-hire, public adjuster or roof-asset-management firm that does not install roofs itself.",
        "not_roofing": "Not a roofing business (e.g. a general contractor, remodeler, siding / gutter / window / solar company or other trade where roofing is not a main line, or an unrelated business).",
        "insufficient": "Too thin or ambiguous to tell."}},
    "commercial_focus": {"type": "choice", "instructions": "How central is commercial roofing work (warehouses, industrial plants, retail, offices, multifamily / HOA / condo buildings, property managers, schools, healthcare) to this company?", "criteria": {
        "commercial_core": "Commercial roofing is the main business or a clearly established core division (dedicated commercial services, low-slope / flat roof systems such as TPO, EPDM, PVC, mod-bit, BUR or coatings, commercial project or client examples).",
        "mixed": "The company does both, and commercial is a real but secondary line next to a residential focus.",
        "residential_led": "Mostly homeowners; commercial work is mentioned only in passing.",
        "residential_only": "Only houses / homeowners.",
        "insufficient": "Cannot tell."}},
    "storm_insurance_only": {"type": "noul", "instructions": "Does the company appear to be mainly a storm-damage / insurance-claim restoration business (hail and wind claims, working with insurance adjusters, storm chasing) rather than an ongoing roofing contractor serving commercial clients?"},
    "svc_single_ply": {"type": "noul", "instructions": "Does the company install or repair single-ply or other low-slope / flat roof systems (TPO, EPDM, PVC, modified bitumen, built-up)?"},
    "svc_metal": {"type": "noul", "instructions": "Does the company install or repair metal roofs (standing seam, metal panels) on commercial or industrial buildings?"},
    "svc_coatings": {"type": "noul", "instructions": "Does the company apply roof coatings or restoration systems (silicone, acrylic, spray foam)?"},
    "svc_repair_service_agreements": {"type": "noul", "instructions": "Does the company offer roof repair, leak response, preventive maintenance programs or service agreements for building owners?"},
    "svc_storm_insurance": {"type": "noul", "instructions": "Does the company offer storm-damage or insurance-claim roofing work?"},
    "v_warehouse_industrial": {"type": "noul", "instructions": "Does the company mention serving warehouses, industrial, manufacturing, logistics or distribution buildings?"},
    "v_retail": {"type": "noul", "instructions": "Does the company mention serving retail, restaurants or shopping centers?"},
    "v_office": {"type": "noul", "instructions": "Does the company mention serving office buildings or commercial real estate?"},
    "v_multifamily_hoa": {"type": "noul", "instructions": "Does the company mention serving apartment / multifamily communities, HOAs, condos or property managers?"},
    "v_healthcare_education": {"type": "noul", "instructions": "Does the company mention serving hospitals / healthcare, schools / universities, churches or government buildings?"},
    "franchise": {"type": "noul", "instructions": "Is this business a franchise unit ('independently owned and operated franchise') or a franchisor?"},
    "platform_owned": {"type": "noul", "instructions": "Is this company a national roofing platform, a private-equity-backed roll-up, or a brand or local office that belongs to one (e.g. 'a ___ company', 'part of the ___ family', 'now part of ___', 'partnered with ___ Capital'), rather than an independent owner-operated or family-owned company?"},
    "acquires_others": {"type": "noul", "instructions": "Do the excerpts say the company acquires other roofing companies (e.g. 'we recently acquired ___', an acquisitions page, 'looking to sell your roofing company?')?"},
    "multi_location": {"type": "noul", "instructions": "Does the company operate from more than one office or branch location (several cities or states with their own offices)?"},
}


def state_for(c, ev):
    return {"company_record": {"name": c["company_name"], "domain": c["domain"], "vendor_employee_band_UNVERIFIED": c.get("employee_band")},
            "first_party_website": {"pages_fetched": ev["pages"], "excerpts": ev["excerpts"]},
            "note": "Only the first_party_website excerpts are first-party evidence."}


def p(a, k, opt=None):
    x = a[k]
    return x["noul"] if x["type"] == "noul" else x["probabilities"].get(opt, 0.0)


def decide(c, ev, res):
    if ev["platform_hits"]:
        return "REJECT", "PE_PLATFORM", f"known platform named: {', '.join(ev['platform_hits'][:3])}", {}
    if ev["franchise_code"]:
        return "REJECT", "FRANCHISE", f"known franchise named: {', '.join(ev['franchise_code'][:2])}", {}
    if not ev["accessible"] or res is None:
        return "HOLD", "UNVERIFIED", f"first-party site not readable ({ev['error'] or str(ev['chars']) + ' chars'})", {}
    a = res["answers"]
    j = {"identity": round(p(a, "identity_match"), 3), "type": a["business_type"]["choice"],
         "type_p": round(max(a["business_type"]["probabilities"].values()), 3), "commercial": a["commercial_focus"]["choice"],
         "commercial_p": round(max(a["commercial_focus"]["probabilities"].values()), 3),
         "core_p": round(p(a, "commercial_focus", "commercial_core"), 3), "mixed_p": round(p(a, "commercial_focus", "mixed"), 3),
         "storm_only": round(p(a, "storm_insurance_only"), 3), "franchise": round(p(a, "franchise"), 3),
         "platform": round(p(a, "platform_owned"), 3), "acquirer": round(p(a, "acquires_others"), 3),
         "multi_location": round(p(a, "multi_location"), 3)}
    for k in QUESTIONS:
        if k.startswith(("svc_", "v_")):
            j[k] = round(p(a, k), 3)
    if j["identity"] < T["identity_conflict"]:
        return "HOLD", "IDENTITY_CONFLICT", f"identity conflict (p={j['identity']})", j
    sure = j["identity"] >= T["identity"] and j["type_p"] >= T["reject"]
    code = {"supplier_or_manufacturer": "SUPPLIER_MANUFACTURER", "consultant_or_inspector": "CONSULTANT_INSPECTOR",
            "not_roofing": "NOT_ROOFING"}.get(j["type"])
    if sure and code:
        return "REJECT", code, f"site shows {j['type'].replace('_', ' ')} (p={j['type_p']})", j
    if j["identity"] >= T["identity"] and j["commercial"] in ("residential_only", "residential_led") and j["commercial_p"] >= T["reject"]:
        return "REJECT", "RESIDENTIAL_LED", f"{j['commercial'].replace('_', ' ')} (p={j['commercial_p']})", j
    if sure and j["type"] == "residential_roofer" and j["commercial"] != "commercial_core":
        return "REJECT", "RESIDENTIAL_LED", f"residential roofer (p={j['type_p']}; focus {j['commercial']})", j
    if j["identity"] >= T["identity"] and j["storm_only"] >= T["reject"]:
        return "REJECT", "STORM_INSURANCE_ONLY", f"storm / insurance restoration business (p={j['storm_only']})", j
    if j["franchise"] >= T["reject"]:
        return "REJECT", "FRANCHISE", f"franchise unit or franchisor (p={j['franchise']})", j
    if j["platform"] >= T["reject"]:
        return "REJECT", "PE_PLATFORM", f"site reads as a platform / PE-owned brand (p={j['platform']}); {'; '.join(ev['ownership_phrases'][:2])}", j
    why, code, focus = [], "UNVERIFIED", "COMMERCIAL_CORE"
    if j["identity"] < T["identity"]:
        why.append(f"identity weak (p={j['identity']})")
    if not (j["type"] == "commercial_roofing_contractor" and j["type_p"] >= T["type"]):
        why.append(f"commercial roofing contractor not shown ({j['type']}, p={j['type_p']})")
    mixed_ok = j["commercial"] in ("commercial_core", "mixed") and j["core_p"] + j["mixed_p"] >= T["commercial"]
    if not (j["commercial"] == "commercial_core" and j["commercial_p"] >= T["commercial"]) and ACCEPT_MIXED and mixed_ok:
        focus = "MIXED_COMMERCIAL_RESIDENTIAL"
    elif not (j["commercial"] == "commercial_core" and j["commercial_p"] >= T["commercial"]):
        why.append(f"commercial not core ({j['commercial']}, p={j['commercial_p']})")
        if j["commercial"] == "mixed" and len(why) == 1:
            code = "MIXED_FOCUS"
    if j["storm_only"] >= T["hold"]:
        why.append(f"possibly storm / insurance-led (p={j['storm_only']})")
    if j["franchise"] >= T["hold"] or ev["franchise_hits"]:
        why.append(f"possible franchise (p={j['franchise']}; {', '.join(ev['franchise_hits'][:1])})")
    if j["platform"] >= T["hold"] or ev["ownership_phrases"]:
        why.append(f"possible platform / PE ownership (p={j['platform']}; {'; '.join(ev['ownership_phrases'][:1])})")
    if j["acquirer"] >= T["hold"] or ev["acquirer_mentions"] or ev["acquisition_mentions"]:
        why.append(f"acquisition mention (acquirer p={j['acquirer']}): ownership to check")
    if why:
        own = ("possible franchise", "possible platform", "acquisition mention")
        if all(w.startswith(own) for w in why):
            rv = OWN_REVIEW.get(c["domain"])
            if rv and rv.get("owner") == "pe_or_platform":
                return "REJECT", "PE_PLATFORM", f"ownership check: {rv.get('note', 'PE / platform owner')}", j
            if rv and rv.get("owner") == "independent":
                why = []  # falls through to PASS
            else:
                code = "POSSIBLE_FRANCHISE" if all(w.startswith("possible franchise") for w in why) else "POSSIBLE_PLATFORM"
                return "HOLD", code, "; ".join(why) + " [ownership check pending]", j
        else:
            return "HOLD", code, "; ".join(why), j
    svc = [k[4:] for k in j if k.startswith("svc_") and j[k] >= T["svc"]]
    vert = [k[2:] for k in j if k.startswith("v_") and j[k] >= T["svc"]]
    j["focus_tag"] = focus
    if focus != "COMMERCIAL_CORE":
        return "PASS", "VERIFIED_MIXED_ROOFER", f"independent US roofing contractor, commercial and residential ({', '.join(svc) or 'services unnamed'}; {', '.join(vert) or 'verticals unnamed'})", j
    return "PASS", "VERIFIED_COMMERCIAL_ROOFER", f"independent US commercial roofing contractor ({', '.join(svc) or 'services unnamed'}; {', '.join(vert) or 'verticals unnamed'})", j


def main():
    comps = json.load(open(os.path.join(RUN, "companies.json")))
    os.makedirs(os.path.join(RUN, "jev_icp"), exist_ok=True)
    merge_pw()
    budget = jevlib.Budget(RUN)
    todo = []
    for c in comps:
        if c.get("pre_gate"):
            continue
        cache = os.path.join(RUN, "jev_icp", c["domain"] + ".json")
        if not os.path.exists(cache):
            ev = evidence(c)
            if ev["accessible"] and not ev["platform_hits"] and not ev["franchise_code"]:
                todo.append((c, ev, cache))
    if LIMIT is not None:
        todo = todo[:LIMIT]
    stop, failures = threading.Event(), []

    def ask_one(item):
        c, ev, cache = item
        if stop.is_set():
            return
        if not budget.reserve(RESERVE):
            stop.set()
            print("BUDGET STOP before", c["domain"], flush=True)
            return
        try:
            res = jevlib.ask(state_for(c, ev), QUESTIONS)
        except Exception as e:  # fail closed, no substitute
            failures.append((c["domain"], str(e)))
            stop.set()
            return
        budget.settle(RESERVE, res.get("usage"), "roof_gate", c["domain"], res.get("model"))
        json.dump(res, open(cache, "w"), indent=1)

    with cf.ThreadPoolExecutor(int(os.environ.get("ROOF_GATE_THREADS", "6"))) as ex:
        list(ex.map(ask_one, todo))
    if failures:
        print("JEV FAILURE - fail closed:", failures[:3])
        sys.exit(2)
    rp = os.path.join(RUN, "manual_review.json")
    review = json.load(open(rp)) if os.path.exists(rp) else {}
    out, stats = [], collections.defaultdict(collections.Counter)
    for c in comps:
        if c.get("pre_gate"):
            dec, code = c["pre_gate"].split("/")
            stats[c["pool"]][(dec, code)] += 1
            out.append({"domain": c["domain"], "pool": c["pool"], "decision": dec, "reason_code": code, "reason": c.get("pre_reason"),
                        "jev": {}, "decided_by": "code (size band)", "employee_band": c.get("employee_band")})
            continue
        ev = evidence(c)
        cache = os.path.join(RUN, "jev_icp", c["domain"] + ".json")
        res = json.load(open(cache)) if ev["accessible"] and os.path.exists(cache) else None
        dec, code, reason, j = decide(c, ev, res)
        if ev["accessible"] and res is None and not ev["platform_hits"] and not ev["franchise_code"]:
            dec, code, reason = "HOLD", "NOT_JUDGED", "readable site not judged (budget stop or --limit)"
        mr = review.get(c["domain"])
        if mr and ((dec == "PASS" and mr.get("decision") in ("HOLD", "REJECT")) or (dec == "HOLD" and mr.get("decision") == "REJECT")):
            dec, code, reason = mr["decision"], mr.get("code", "MANUAL_REVIEW"), "manual review: " + mr.get("reason", "")
        stats[c["pool"]][(dec, code)] += 1
        out.append({"domain": c["domain"], "pool": c["pool"], "company_name": c["company_name"], "decision": dec, "reason_code": code,
                    "reason": reason, "focus_tag": j.get("focus_tag") if dec == "PASS" else None, "jev": j, "jev_model": (res or {}).get("model"), "site_chars": ev["chars"],
                    "decided_by": "code (platform / franchise list)" if (ev["platform_hits"] or ev["franchise_code"]) else "Jev answers + code thresholds",
                    "platform_hits": ev["platform_hits"], "ownership_phrases": ev["ownership_phrases"],
                    "acquisition_mentions": ev["acquisition_mentions"], "franchise_hits": ev["franchise_hits"],
                    "employee_band": c.get("employee_band"), "region_code": c.get("region_code")})
    json.dump(out, open(os.path.join(RUN, "icp_decisions.json"), "w"), indent=1)
    summary = {}
    for pool, st in sorted(stats.items()):
        n = sum(st.values())
        summary[pool] = {"gated": n, "PASS": sum(v for k, v in st.items() if k[0] == "PASS"),
                         "pass_pct": round(100 * sum(v for k, v in st.items() if k[0] == "PASS") / n, 1),
                         "reasons": {f"{k[0]}:{k[1]}": v for k, v in st.most_common()}}
    print(json.dumps(summary, indent=1))
    print("jev_spent_usd", round(budget.ledger_usd(), 5), "cap", v4config.JEV_BUDGET_USD,
          "requests", sum(1 for _ in open(budget.ledger)) if os.path.exists(budget.ledger) else 0)


if __name__ == "__main__":
    main()
