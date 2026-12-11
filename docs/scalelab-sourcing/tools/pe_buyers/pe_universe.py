"""Merge the three firm sources into one universe, deduped by domain (free, no network).

  python3 -I pe_universe.py pre <run>    adv_firms.json + formd_firms.json + qe/qe_keyword_firms.json -> universe_pre.json
                                         and to_resolve.json (kept firms with no domain, for `pe_qe.py resolve`)
  python3 -I pe_universe.py post <run>   applies qe/qe_resolved.json, dedupes by domain -> universe.json

Sources: adv (Form ADV advisers with PE funds), formd (Form D PE fund sponsors not in the ADV PE set: matched to a non-PE
adviser or Form D only), qe (QuickEnrich bio keyword pool). A firm keeps every source it appears in; `source` is the first
of adv > formd > qe, for per-source sampling. Prints counts only.
"""
import collections
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import NAME_FLAGS, adviser_core, band_gav, distinctive, dump_json, fund_stem, load_json, norm  # noqa: E402

CMD, RUN = sys.argv[1], sys.argv[2]
EXCL_FLAGS = ("real_estate_name", "credit_name", "venture_name", "vehicle_name", "fof_name", "spv_name")


def new(key, name):
    return {"key": key, "name": name, "domain": "", "sources": [], "state": "", "exclusions": [], "adv": None, "formd": None,
            "qe": None, "named_persons": []}


def persons_from(groups):
    out = {}
    for g in groups:
        for p in g.get("related", []):
            k = (p["first"].lower(), p["last"].lower())
            cur = out.setdefault(k, {"first": p["first"], "last": p["last"], "rel": set(), "clarification": set()})
            cur["rel"].update(p["rel"])
            cur["clarification"].update(p["clarification"])
    return [dict(v, rel=sorted(v["rel"]), clarification=sorted(v["clarification"])[:3]) for v in out.values()]


def formd_summary(groups, newcut_flag=True):
    fns = sorted({n for g in groups for n in g["fund_names"]})
    return {"n_funds": sum(g["n_funds"] for g in groups), "fund_names": fns[:25], "last_filing": max(g["last_filing"] for g in groups),
            "max_sold": max(g["max_sold"] for g in groups), "max_offering": max(g["max_offering"] for g in groups),
            "new_fund": any(g["new_fund"] for g in groups),
            "match": sorted({g["group_key"].split(":")[0] for g in groups})}


def pre():
    adv = load_json(os.path.join(RUN, "adv_firms.json"), [])
    idx = {a["crd"]: a for a in load_json(os.path.join(RUN, "adv_index.json"), [])}
    fdg = load_json(os.path.join(RUN, "formd_firms.json"), [])
    qe = load_json(os.path.join(RUN, "qe", "qe_keyword_firms.json"), [])
    firms = {}
    for a in adv:
        f = firms.setdefault("crd:" + a["crd"], new("crd:" + a["crd"], a["name"]))
        f["sources"].append("adv")
        f["domain"], f["state"] = a["domain"], a["state"]
        f["exclusions"] += a["exclusions"]
        f["adv"] = {k: a.get(k) for k in ("crd", "kind", "name", "legal_name", "employees", "n_pe_funds", "n_private_funds",
                                          "total_gav", "max_pe_fund_gav", "fund_size_band", "gav_basis", "also", "latest_adv_date",
                                          "sched_d_fof_share", "domain_basis")}
    by_crd = collections.defaultdict(list)
    for g in fdg:
        if g["adv_crd"]:
            by_crd[g["adv_crd"]].append(g)
    for crd, gs in by_crd.items():
        key = "crd:" + crd
        if key not in firms:
            a = idx[crd]
            f = firms[key] = new(key, a["name"])
            f["domain"], f["state"] = a.get("domain") or "", a["state"]
            f["exclusions"] += [e for e in a.get("exclusions") or [] if e != "fund_over_1b"]
            f["adv_non_pe"] = {"crd": crd, "employees": a.get("employees"), "also": a.get("also")}
        f = firms[key]
        if f.get("adv_non_pe") and max(max(g["max_offering"], g["max_sold"]) for g in gs) > 1e9:
            f["exclusions"].append("fund_over_1b")  # the adviser's own 1B check covered all its funds, not these PE funds
        f["sources"].append("formd")
        f["formd"] = formd_summary(gs)
        f["named_persons"] = persons_from(gs)
    for g in fdg:
        if g["adv_crd"]:
            continue
        key = g["group_key"]
        f = firms.setdefault(key, new(key, g["name"]))
        f["sources"].append("formd")
        f["state"] = g["state"]
        f["formd"] = formd_summary([g])
        f["formd"]["stems"] = g.get("stems")
        f["named_persons"] = persons_from([g])
        if max(g["max_offering"], g["max_sold"]) > 1e9:
            f["exclusions"].append("fund_over_1b")
        per_fund = [[k for k, rx in NAME_FLAGS.items() if rx.search(n)] for n in g["fund_names"]]
        if per_fund and all(any(x in EXCL_FLAGS for x in fl) for fl in per_fund):
            top = collections.Counter(x for fl in per_fund for x in fl if x in EXCL_FLAGS).most_common(1)[0][0]
            f["exclusions"].append("name_" + top.replace("_name", ""))
    for q in qe:
        key = "dom:" + q["domain"]
        f = firms.setdefault(key, new(key, q["company_name"]))
        f["sources"].append("qe")
        f["domain"] = f["domain"] or q["domain"]
        f["state"] = f["state"] or (q.get("region_code") or "")
        f["qe"] = {k: q.get(k) for k in ("company_name", "employee_count", "industry", "region_code", "city", "keywords", "company_linked")}
        f["qe"]["n_contacts_pull"] = len(q["contacts"])
    to_resolve = []
    for f in firms.values():
        if f["domain"] or f["exclusions"]:
            continue
        if "adv" in f["sources"] or f.get("adv_non_pe"):
            name = (f["adv"] or {}).get("name") or f["name"]
            q = " ".join(adviser_core(name))
        else:
            stems = (f["formd"] or {}).get("stems") or []
            toks = (stems[0][0] if stems else " ".join(fund_stem(f["name"]))).split()
            if not distinctive(toks):
                q = ""
            elif toks[0] in distinctive(toks[:1]) and len(toks[0]) >= 4:
                q = toks[0]
            else:
                q = " ".join(toks[:2])
        if q and not distinctive(q.split()):
            q = ""
        to_resolve.append({"key": f["key"], "name": f["name"], "query": q, "state": f["state"],
                           "persons": [[p["first"], p["last"]] for p in f["named_persons"]][:40]})
    dump_json(list(firms.values()), os.path.join(RUN, "universe_pre.json"))
    dump_json(to_resolve, os.path.join(RUN, "to_resolve.json"))
    c = collections.Counter()
    for f in firms.values():
        c["firms"] += 1
        c["src:" + "+".join(sorted(set(f["sources"])))] += 1
        c["kept" if not f["exclusions"] else "excluded"] += 1
        if not f["exclusions"]:
            c["kept_with_domain" if f["domain"] else "kept_no_domain"] += 1
    c["to_resolve"] = len(to_resolve)
    c["to_resolve_with_query"] = sum(1 for x in to_resolve if x["query"])
    print(dict(c))


def post():
    firms = load_json(os.path.join(RUN, "universe_pre.json"))
    res = load_json(os.path.join(RUN, "qe", "qe_resolved.json"), {})
    for f in firms:
        r = res.get(f["key"])
        if r and r.get("domain") and not f["domain"]:
            f["domain"], f["domain_basis"] = r["domain"], "qe_" + (r.get("how") or "")
        elif f["domain"]:
            f["domain_basis"] = f.get("domain_basis") or ("adv_website" if f["adv"] else "qe_contact")
    merged, nodom, members = {}, [], collections.defaultdict(list)
    for f in firms:
        if not f["domain"]:
            nodom.append(f)
            continue
        members[f["domain"]].append({"sources": list(f["sources"]), "exclusions": list(f["exclusions"])})
        m = merged.get(f["domain"])
        if not m:
            merged[f["domain"]] = f
            continue
        m["sources"] = m["sources"] + f["sources"]
        for k in ("adv", "formd", "qe"):
            if not m.get(k) and f.get(k):
                m[k] = f[k]
        seen = {(p["first"].lower(), p["last"].lower()) for p in m["named_persons"]}
        m["named_persons"] += [p for p in f["named_persons"] if (p["first"].lower(), p["last"].lower()) not in seen]
        m.setdefault("merged_keys", []).append(f["key"])
    for d, ms in members.items():
        adv_ms = [x for x in ms if "adv" in x["sources"]]
        # ADV exclusions are authoritative when an ADV record is present; otherwise any record's exclusion applies.
        merged[d]["exclusions"] = sorted({e for x in (adv_ms or ms) for e in x["exclusions"]})
    out = list(merged.values()) + nodom
    for f in out:
        f["sources"] = [s for s in ("adv", "formd", "qe") if s in f["sources"]]
        f["source"] = f["sources"][0]
        f["fund_size_band"] = (f["adv"] or {}).get("fund_size_band") or (band_gav(max((f["formd"] or {}).get("max_offering") or 0,
                                                                                         (f["formd"] or {}).get("max_sold") or 0) or None)
                                                                          if f["formd"] else "unknown")
    dump_json(out, os.path.join(RUN, "universe.json"))
    c = collections.Counter()
    for f in out:
        c["firms"] += 1
        c["src:" + "+".join(f["sources"])] += 1
        k = "kept" if not f["exclusions"] else "excluded"
        c[k] += 1
        if k == "kept":
            c["kept_with_domain" if f["domain"] else "kept_no_domain"] += 1
            c["kept_src:" + f["source"]] += 1
    c["resolved"] = sum(1 for r in res.values() if r.get("domain"))
    print(dict(c))


if __name__ == "__main__":
    {"pre": pre, "post": post}[CMD]()
