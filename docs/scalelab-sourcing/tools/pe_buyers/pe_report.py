"""Counts-only dry-run tables (markdown) for the run report. No names, emails or domains are printed.

Usage: python3 -I pe_report.py <run_dir> > tables.md
"""
import collections
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import load_json  # noqa: E402

RUN = sys.argv[1]
SEGS = ["pe_fund", "indie_sponsor", "family_office", "holdco_search", "unclear"]
SRCS = ["adv", "formd", "qe"]


def table(head, rows):
    out = ["| " + " | ".join(head) + " |", "|" + "|".join("---" for _ in head) + "|"]
    out += ["| " + " | ".join(str(x) for x in r) + " |" for r in rows]
    return "\n".join(out)


def main():
    C = load_json(os.path.join(RUN, "classified.json"))
    D = load_json(os.path.join(RUN, "dryrun.json"))
    K = [f for f in C if not f["exclusions"]]
    print("### Universe by source (after domain dedupe)\n")
    rows = []
    for s in SRCS:
        allf = [f for f in C if f["source"] == s]
        kept = [f for f in K if f["source"] == s]
        rows.append([s, len(allf), len(allf) - len(kept), len(kept), sum(1 for f in kept if f.get("domain")),
                     sum(1 for f in kept if not f.get("domain"))])
    rows.append(["**total**", len(C), len(C) - len(K), len(K), sum(1 for f in K if f.get("domain")), sum(1 for f in K if not f.get("domain"))])
    print(table(["source (primary)", "firms", "excluded", "kept", "kept with domain", "kept, no domain"], rows))
    print("\n### Overlap between sources (kept firms, by every source a firm appears in)\n")
    combo = collections.Counter("+".join(f["sources"]) for f in K)
    print(table(["sources", "kept firms"], sorted(combo.items(), key=lambda x: -x[1])))
    print("\n### Exclusion reasons (a firm can have more than one)\n")
    ex = collections.Counter(e for f in C for e in f["exclusions"])
    print(table(["reason", "firms"], ex.most_common()))
    print("\n### Kept firms: source x segment x tier\n")
    rows = []
    for s in SRCS:
        for g in SEGS:
            cell = [f for f in K if f["source"] == s and f["segment"] == g]
            if not cell:
                continue
            t = collections.Counter(f["tier"] for f in cell)
            rows.append([s, g, len(cell), t["T1"], t["T2"], t["T3"]])
    tt = collections.Counter(f["tier"] for f in K)
    rows.append(["**all**", "", len(K), tt["T1"], tt["T2"], tt["T3"]])
    print(table(["source", "segment", "firms", "T1", "T2", "T3"], rows))
    print("\n### Segment totals (kept)\n")
    sg = collections.Counter(f["segment"] for f in K)
    print(table(["segment", "firms"], [[g, sg[g]] for g in SEGS]))
    print("\n### Signals (kept firms)\n")
    sig = collections.Counter(s for f in K for s in f["signals"])
    hs = collections.Counter(f.get("hiring_bd_source") for f in K if "hiring_bd" in f["signals"])
    rows = [[s, sig[s]] for s in ("new_fund", "hiring_bd", "recent_platform", "axial")]
    rows += [["hiring_bd via GetLeads jobs", hs.get("getleads_jobs", 0)], ["hiring_bd via QuickEnrich hiring_for only", hs.get("quickenrich_hiring_for", 0)],
             ["ma_press_undated (QuickEnrich, not in tier)", sum(1 for f in K if f.get("ma_press_undated"))]]
    print(table(["signal", "firms"], rows))
    print("\n### Fund size band (kept)\n")
    fb = collections.Counter(f.get("fund_size_band") or "unknown" for f in K)
    print(table(["band", "firms"], sorted(fb.items(), key=lambda x: -x[1])))
    print("\n### Website fetch (kept)\n")
    ss = collections.Counter(f["site_status"] for f in K)
    print(table(["status", "firms"], ss.most_common()))
    print("\n### Contacts (free QuickEnrich contact finder, ICP titles, max 2 per firm)\n")
    FC = load_json(os.path.join(RUN, "firm_contacts.json"), {})

    def crow(label, cell):
        fc = [FC.get(f["key"]) or {"picked": [], "other_target_contacts": 0} for f in cell]
        return [label, len(cell), sum(1 for x in fc if x["picked"] or x["other_target_contacts"]),
                sum(1 for x in fc if x["picked"]), sum(len(x["picked"]) for x in fc)]
    rows = [crow(s, [f for f in K if f["source"] == s]) for s in SRCS] + [crow("**all**", K)]
    print(table(["source", "kept firms", "with an ICP-title contact", "with one that has an email on file (enrichable)",
                 "contacts to reveal (<=2/firm)"], rows))
    fn = D["formd_named"]
    print(f"\nForm D named persons: {fn['formd_named_persons']} people at {fn['formd_named_firms']} kept firms; "
          f"{fn['formd_named_matched_eligible']} of them are among the picked contacts (ICP title, email on file).\n")
    print("### Projection from seeded random samples (>=50 per cell; whole cell when smaller)\n")
    a = D["assumptions"]
    print(f"Assumptions until the pilot measures them: reveal finds an email for {a['p_found']:.0%} of picked contacts "
          f"(1 credit each, 0 when not found); {a['p_ready']:.0%} of found emails are contact-ready (VALID or catch-all, "
          f"flagged); {a['p_valid']:.0%} VALID only. ${a['usd_per_credit']}/credit (QuickEnrich list price), "
          f"${a['verify_usd']}/address GetLeads verification.\n")
    rows = []
    for k, v in D["by_source_segment"].items():
        s, g = k.split("|")
        rows.append([s, g, v["pool"], v["sample_n"] if not v["sample_is_census"] else f"{v['sample_n']} (all)",
                     f"{v['sample_enrichable_rate']:.0%} ({v['ci95'][0]:.0%}-{v['ci95'][1]:.0%})", v["reveals_per_enrichable"],
                     v["proj_reveals"], v["proj_credits"], v["proj_contact_ready"], v["proj_valid_only"], v["census_reveals"]])
    print(table(["source", "segment", "pool", "sample", "enrichable (95% CI)", "reveals/firm", "proj. reveals",
                 "proj. credits", "proj. contact-ready", "proj. VALID only", "census reveals"], rows))
    print()
    rows = []
    for s, v in D["by_source"].items():
        rows.append([s, v["pool"], v["sample_n"], f"{v['sample_enrichable_rate']:.0%} ({v['ci95'][0]:.0%}-{v['ci95'][1]:.0%})",
                     v["proj_credits"], v["proj_contact_ready"], v["credits_per_ready_lead"], f"${v['usd_per_ready_lead']}"])
    print(table(["source", "pool", "sample", "enrichable (95% CI)", "proj. credits", "proj. contact-ready",
                 "credits / ready lead", "$ / ready lead"], rows))
    t = D["totals"]
    print(f"\n**Totals (sum of source x segment cells):** {t['proj_reveals']} reveals, {t['proj_credits']} QuickEnrich credits, "
          f"{t['proj_contact_ready']} contact-ready leads ({t['proj_valid_only']} VALID only), ${t['proj_usd']} all-in, "
          f"{t['credits_per_ready_lead']} credits (${t['usd_per_ready_lead']}) per contact-ready lead. "
          f"Census cross-check: {t['census_reveals']} contacts to reveal at {t['census_enrichable']} enrichable firms.\n")
    print("### Tier census (kept firms / enrichable / contacts to reveal)\n")
    rows = []
    for s in SRCS:
        r = [s]
        for tname in ("T1", "T2", "T3"):
            v = D["by_source_tier_census"].get(f"{s}|{tname}", {"firms": 0, "enrichable": 0, "reveals": 0})
            r.append(f"{v['firms']} / {v['enrichable']} / {v['reveals']}")
        rows.append(r)
    tot = {tname: [sum(D["by_source_tier_census"].get(f"{s}|{tname}", {}).get(k, 0) for s in SRCS) for k in ("firms", "enrichable", "reveals")]
           for tname in ("T1", "T2", "T3")}
    rows.append(["**all**"] + [" / ".join(str(x) for x in tot[tname]) for tname in ("T1", "T2", "T3")])
    print(table(["source", "T1", "T2", "T3"], rows))
    P = load_json(os.path.join(RUN, "pilot_plan.json"))
    print("\n### Pilot sample plan (seeded, stratified by segment, 1 reveal per firm)\n")
    rows = [[s, p["enrichable_pool"], ", ".join(f"{g} {n}" for g, n in sorted(p["allocation"].items())), len(p["stage1_keys"]),
             len(p["stage2_keys"])] for s, p in P.items()]
    print(table(["source", "enrichable pool", "allocation of 50", "stage 1 firms", "stage 2 firms"], rows))


if __name__ == "__main__":
    main()
