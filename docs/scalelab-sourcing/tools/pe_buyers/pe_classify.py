"""Step 1/2: segment, ICP exclusions, signal tags and tier for every firm (free, rule-based, no network, no paid model).

Usage: python3 -I pe_classify.py <run_dir> <new_fund_cutoff YYYY-MM-DD> <recent_cutoff YYYY-MM-DD>

Reads <run>/universe.json, <run>/sitecache/, <run>/jobs/postings.json, <run>/qe/qe_hiring_bd.json, <run>/qe/qe_press_ma.json.
Segments: pe_fund | indie_sponsor | family_office | holdco_search | unclear.
Exclusions (text rules apply only when there is no control-acquisition evidence, i.e. "-only"): venture_only,
growth_minority_only, real_estate, credit_lender, fund_of_funds, wealth_manager, advisor_not_buyer (sell-side bank, broker,
consultant), operating_company (holding-company keyword hit with no investor framing), plus the SEC rules already applied.
Signals: new_fund (Form D filed on/after new_fund_cutoff), hiring_bd (GetLeads open BD/origination/deal-sourcing posting
matched by domain or name; QuickEnrich hiring_for as a second free source), recent_platform (a site page puts an acquisition
announcement next to a date on/after recent_cutoff), axial (site HTML links to axial.net or names Axial). QuickEnrich "M&A"
press is reported as ma_press_undated and does not count toward the tier (the API gives no date).
Tier: T1 new_fund or hiring_bd; T2 recent_platform or axial; T3 none.
Writes <run>/classified.json. Prints counts only.
"""
import collections
import datetime as dt
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import adviser_core, dump_json, load_json  # noqa: E402

RUN, NEWCUT, RECENT = sys.argv[1], sys.argv[2], sys.argv[3]

R = lambda p: re.compile(p, re.I)  # noqa: E731
ACQ = R(r"\b(acquir(e|es|ed|ing)|acquisitions?|buy-?outs?|control (investments?|equity|positions?)|majority (stakes?|interests?|"
        r"investments?|ownership|recapitali[sz]ations?)|recapitali[sz]ations?|management buy|succession|ownership transition|"
        r"business owners?|founder[- ]owned|family[- ]owned (businesses|companies)|portfolio compan(y|ies)|platform (investments?|"
        r"compan(y|ies))|add-?on|bolt-?on|ebitda|operating (businesses|companies)|permanent capital|long-term (owners?|hold)|"
        r"buy,? build|search fund|independent sponsor|lower[- ]middle[- ]market|privately[- ]held (businesses|companies))\b")
INVESTOR = R(r"(acquisition criteria|investment criteria|what we look for|ideal (company|business|candidate|partner)|we acquire|"
             r"we invest|we partner with|portfolio compan|our portfolio|current portfolio|sell your (business|company)|"
             r"selling your (business|company)|business owners|ebitda|transaction types|target (companies|criteria)|"
             r"\$\d+(\.\d+)?\s?(m|mm|million)\b.{0,40}\b(ebitda|revenue))")
CONTROL = R(r"\b((?<!non-)(?<!non)control|majority|buy-?outs?|acquir(e|es|ing)|recapitali[sz]ation|100%|full ownership|outright)\b")
VENTURE = R(r"\b(venture capital|seed[- ]stage|pre-?seed|seed rounds?|early[- ]stage|series a\b|start-?ups?|accelerator|"
            r"incubator|venture fund)\b")
GROWTH_MIN = R(r"\b(growth equity|growth capital|minority (investments?|stakes?|positions?|equity|recapitali[sz]ations?)|"
               r"non-?control)\b")
REAL_ESTATE = R(r"\b(real estate|multi-?family|commercial properties|property acquisitions|apartment communities|"
                r"single-?family rentals?|industrial properties|self-?storage|reits?|net lease|ground-?up development)\b")
RE_HEAD = R(r"\b(real estate|realty|properties|reit)\b")  # firm name or homepage title/description
CREDIT = R(r"\b(private credit|direct lending|senior (secured )?(debt|loans?)|unitranche|mezzanine|asset-?based lend\w*|"
           r"term loans?|lenders?|lending|credit facilit(y|ies)|subordinated debt|specialty finance|factoring)\b")
EQUITY = R(r"\b(equity|buy-?outs?|acquir(e|es|ing)|ownership)\b")
FOF = R(r"\b(funds? of funds|funds-of-funds|secondaries|lp interests|primary fund commitments|manager selection|"
        r"fund investments in third-party)\b")
WEALTH = R(r"\b(wealth management|wealth advis[oe]rs?|financial planning|financial planners?|retirement planning|"
           r"retirement plans?|estate planning|tax planning|certified financial planner|cfp|401\(?k\)?|private wealth|"
           r"financial advis[oe]rs?|investment management for (individuals|families))\b")
ADVISORY = R(r"\b(investment bank(ing)?|sell-?side|m&a advis\w*|mergers and acquisitions advis\w*|business brokers?|"
             r"business brokerage|exit planning|valuation services|we represent (sellers|business owners)|transaction advisory|"
             r"quality of earnings|placement agent|member finra|sipc|broker-?dealer|buy-?side advisory|buy-?side search|"
             r"deal origination services|sourcing services|outsourced (deal )?sourcing|m&a coverage|business valuations?)\b")
OWN_DEALS = R(r"(our portfolio|portfolio compan|we acquire|we invest|our investments|current investments|acquisition criteria|"
              r"investment criteria)")
INDIE = R(r"\b(independent sponsors?|fundless sponsors?|deal[- ]by[- ]deal|transaction[- ]by[- ]transaction|pledge fund)\b")
HOLDCO = R(r"\b(search funds?|search investors?|searchers?|entrepreneurship through acquisition|acquisition entrepreneurs?|"
           r"self-funded search|holding company|holdco|permanent capital|evergreen (capital|fund|structure)|long-term hold\w*|"
           r"hold (businesses|companies) (forever|indefinitely)|buy,? build,? and hold|no fund life|no (exit )?timeline|"
           r"forever (home|owner))\b")
FAMILY = R(r"\b(family office|single[- ]family office|family investment office|family capital|family-backed|"
           r"our family'?s capital|family holding company|family-owned investment)\b")
PE = R(r"\b(private equity (firm|fund|investor|partners?)|fund [ivx]+\b|committed capital|limited partners|buyout fund|"
       r"institutional investors)\b")
DATE_NEAR = R(r"(acquir(ed|es|ition of)|has acquired|completes? (the )?(acquisition|investment)|announces? (the )?(acquisition|"
              r"investment|partnership)|invest(ed|ment) in|recapitali[sz]ation of|partners? with)")
MONTHS = "(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)"
DATE_RX = R(rf"\b{MONTHS}\.?\s+(\d{{1,2}},?\s+)?(20\d\d)\b|\b(\d{{1,2}})/(\d{{1,2}})/(20\d\d)\b|\b(20\d\d)-(\d\d)-(\d\d)\b")
MON = {m: i for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1)}
OPERATING_IND = {"Construction", "Software Development", "IT Services and IT Consulting", "Manufacturing", "Restaurants",
                 "Retail", "Oil and Gas", "Telecommunications", "Hospitals and Health Care", "Advertising Services",
                 "Staffing and Recruiting", "Technology, Information and Internet", "Food and Beverage Services",
                 "Transportation, Logistics, Supply Chain and Storage", "Wholesale", "Truck Transportation", "Utilities",
                 "Medical Practices", "Hospitality", "Consumer Services", "Retail Apparel and Fashion", "Automotive",
                 "Farming", "Mining", "Wellness and Fitness Services", "Education Administration Programs", "Insurance",
                 "Banking", "Accounting", "Law Practice", "Real Estate", "Leasing Non-residential Real Estate",
                 "Leasing Residential Real Estate", "Pharmaceutical Manufacturing", "Biotechnology Research",
                 "Airlines and Aviation", "Aviation and Aerospace Component Manufacturing", "Marketing Services",
                 "Civil Engineering", "Architecture and Planning", "Environmental Services", "Renewable Energy Power Generation",
                 "Electric Power Generation", "Chemical Manufacturing", "Machinery Manufacturing", "Motor Vehicle Manufacturing",
                 "Food and Beverage Manufacturing", "Entertainment Providers", "Media Production", "Non-profit Organizations",
                 "Government Administration", "Higher Education", "Primary and Secondary Education", "Religious Institutions"}


def site_text(dom):
    rec = load_json(os.path.join(RUN, "sitecache", dom + ".json")) if dom else None
    if not rec:
        return "", False, None
    parts = []
    for p in rec.get("pages", []):
        parts += [p.get("title") or "", p.get("desc") or "", (p.get("text") or "")[:15000]]
    return "\n".join(parts), bool(rec.get("axial_html")), rec.get("error")


def dated_acq(text, cutoff):
    for m in DATE_NEAR.finditer(text):
        win = text[max(0, m.start() - 160): m.end() + 160]
        for d in DATE_RX.finditer(win):
            g = d.groups()
            try:
                if g[0]:
                    y, mth = int(g[2]), MON[g[0].lower()[:3]]
                elif g[3]:
                    y, mth = int(g[5]), int(g[3])
                else:
                    y, mth = int(g[6]), int(g[7])
                if dt.date(y, mth, 1).isoformat()[:7] >= cutoff[:7] and dt.date(y, mth, 1) <= dt.date.today():
                    return True
            except (ValueError, KeyError):
                continue
    return False


def name_key(s):
    return " ".join(adviser_core(s or ""))


def main():
    u = load_json(os.path.join(RUN, "universe.json"))
    posts = load_json(os.path.join(RUN, "jobs", "postings.json"), [])
    qe_hire = load_json(os.path.join(RUN, "qe", "qe_hiring_bd.json"), {})
    qe_ma = load_json(os.path.join(RUN, "qe", "qe_press_ma.json"), {})
    by_dom = collections.defaultdict(set)
    by_name = collections.defaultdict(set)
    for p in posts:
        if p.get("company_domain"):
            by_dom[p["company_domain"]].add(p["title"])
        k = name_key(p.get("company_name"))
        if len(k.split()) >= 2 or (k and len(k) >= 6):
            by_name[k].add(p["title"])
    c = collections.Counter()
    for f in u:
        dom = f.get("domain") or ""
        text, axial_html, err = site_text(dom)
        f["site_status"] = "no_domain" if not dom else ("fetched" if len(text) > 400 else ("thin" if text else "failed"))
        lt = text.lower()
        hits = {k: len(rx.findall(lt)) for k, rx in (("acq", ACQ), ("investor", INVESTOR), ("control", CONTROL),
                                                      ("venture", VENTURE), ("growth_min", GROWTH_MIN), ("re", REAL_ESTATE),
                                                      ("credit", CREDIT), ("equity", EQUITY), ("fof", FOF), ("wealth", WEALTH),
                                                      ("advisory", ADVISORY), ("own_deals", OWN_DEALS), ("indie", INDIE),
                                                      ("holdco", HOLDCO), ("family", FAMILY), ("pe", PE))}
        f["text_hits"] = {k: v for k, v in hits.items() if v}
        sec = bool({"adv", "formd"} & set(f["sources"]))
        qe = f.get("qe") or {}
        kws = qe.get("keywords") or []
        ex = list(f["exclusions"])
        if not ex and f["site_status"] in ("fetched", "thin"):
            acq_ev = hits["acq"] + hits["investor"] > 0
            ctrl = hits["control"] > 0
            if hits["wealth"] >= 2 and hits["wealth"] > hits["investor"] + hits["own_deals"]:
                ex.append("wealth_manager")
            elif hits["advisory"] >= 2 and not hits["own_deals"]:
                ex.append("advisor_not_buyer")
            elif hits["re"] >= 5 and hits["re"] > hits["acq"] + hits["investor"] and not hits["pe"]:
                ex.append("real_estate")
            elif hits["credit"] >= 3 and not (hits["equity"] or ctrl):
                ex.append("credit_lender")
            elif hits["credit"] >= 8 and hits["credit"] >= hits["control"]:
                # lenders also say "equity" (equity owners, equity co-invest); heavy credit language outweighing control
                ex.append("credit_lender")
            elif RE_HEAD.search((f.get("name") or "") + " " + text[:300]) and not hits["pe"]:
                ex.append("real_estate")
            elif hits["venture"] >= 2 and not ctrl:
                ex.append("venture_only")
            elif hits["growth_min"] >= 1 and not ctrl:
                ex.append("growth_minority_only")
            elif hits["fof"] >= 2 and not ctrl:
                ex.append("fund_of_funds")
            elif not sec and not acq_ev and (set(kws) <= {"holding company", "family office"}):
                ex.append("operating_company" if "holding company" in kws else "no_acquisition_evidence")
        if not ex and not sec and qe.get("industry") in OPERATING_IND and not (hits["pe"] or hits["indie"]) and (
                f["site_status"] in ("failed", "no_domain") or hits["investor"] < 3):
            ex.append("operating_company")
        # Keyword-only firms (no SEC filing behind them) must show first-person buyer language on their own site.
        # A random check of the looser rules found wealth managers, sell-side bankers and CFO/consulting shops passing,
        # because ACQ words such as "business owners", "EBITDA" and "succession" are common on their sites too.
        if not ex and not sec:
            if f["site_status"] not in ("fetched", "thin"):
                ex.append("no_site_evidence")
            elif hits["wealth"] and not hits["own_deals"]:
                ex.append("wealth_manager")
            elif hits["advisory"] and not hits["own_deals"]:
                ex.append("advisor_not_buyer")
            elif not (hits["own_deals"] or hits["pe"] or hits["indie"] or hits["holdco"]
                      or (hits["investor"] >= 2 and hits["control"])):
                ex.append("no_buyer_evidence")
        f["exclusions"] = ex
        # segment
        if hits["indie"] or "independent sponsor" in kws:
            seg = "indie_sponsor"
        elif hits["holdco"] or "search fund" in kws or ("holding company" in kws and (hits["acq"] or hits["investor"])):
            seg = "holdco_search"
        elif hits["family"] or "family office" in kws:
            seg = "family_office"
        elif sec or hits["pe"] or kws and set(kws) & {"buyout", "recapitalization", "lower middle market"} and (hits["acq"] or hits["investor"]):
            seg = "pe_fund"
        else:
            seg = "unclear"
        if sec and seg in ("holdco_search",) and not hits["holdco"]:
            seg = "pe_fund"
        f["segment"] = seg
        # signals
        sig = []
        if (f.get("formd") or {}).get("last_filing", "") >= NEWCUT:
            sig.append("new_fund")
        titles = set(by_dom.get(dom, set())) if dom else set()
        nk = name_key(f.get("name"))
        if nk in by_name:
            titles |= by_name[nk]
        if titles:
            sig.append("hiring_bd")
            f["hiring_bd_titles"] = sorted(titles)[:5]
            f["hiring_bd_source"] = "getleads_jobs"
        elif qe_hire.get(dom):
            sig.append("hiring_bd")
            f["hiring_bd_source"] = "quickenrich_hiring_for"
        if text and dated_acq(text, RECENT):
            sig.append("recent_platform")
        if axial_html:
            sig.append("axial")
        f["signals"] = sig
        f["ma_press_undated"] = bool(qe_ma.get(dom))
        f["tier"] = "T1" if {"new_fund", "hiring_bd"} & set(sig) else ("T2" if {"recent_platform", "axial"} & set(sig) else "T3")
        k = "kept" if not ex else "excluded"
        c[k] += 1
        if k == "kept":
            c[f"seg:{seg}"] += 1
            c[f"tier:{f['tier']}"] += 1
            c[f"site:{f['site_status']}"] += 1
            for s in sig:
                c[f"sig:{s}"] += 1
            if f.get("hiring_bd_source"):
                c[f"hire_src:{f['hiring_bd_source']}"] += 1
        for e in ex:
            c[f"ex:{e}"] += 1
    dump_json(u, os.path.join(RUN, "classified.json"))
    print(dict(sorted(c.items())))


if __name__ == "__main__":
    main()
