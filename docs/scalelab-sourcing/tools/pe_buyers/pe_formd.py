"""Step 1b: SEC Form D private equity fund filings, last 24 months, matched to Form ADV (free, no network).

Usage: python3 -I pe_formd.py <run_dir> <cutoff YYYY-MM-DD> <new_fund_cutoff YYYY-MM-DD> <quarter_dir> [...]
         [--edgar <edgar_formd.jsonl>]

quarter_dir: an unzipped SEC "Form D data set" quarter (FORMDSUBMISSION/OFFERING/ISSUERS/RELATEDPERSONS .tsv).
--edgar:     output of pe_edgar_d.py for filings newer than the latest quarterly data set.

Keeps offerings with investment fund type "Private Equity Fund", filed on/after <cutoff>, primary issuer in a US state.
Each fund (issuer CIK) is matched to an adviser in <run>/adv_index.json:
  1. exact normalized fund name in the adviser's Schedule D 7.B.1 fund list;
  2. else the fund-name stem starts with the adviser's core name (2+ tokens with a distinctive one, or 1 distinctive token
     of 5+ letters in the same state);
  3. else 2+ related persons (or the only one) already appear on funds matched to one adviser.
Unmatched US funds are clustered into sponsors by shared related persons (names on <= 20 unmatched funds) or the same stem.
Writes <run>/formd_funds.json and <run>/formd_firms.json (sponsor groups, with related persons: names stay private).
Prints counts only.
"""
import collections
import csv
import datetime as dt
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import NAME_FLAGS, US_STATES, adviser_core, distinctive, dump_json, fund_stem, load_json, norm, num, strip_legal, tokens  # noqa: E402

args = sys.argv[1:]
EDGAR = None
if "--edgar" in args:
    i = args.index("--edgar")
    EDGAR = args[i + 1]
    del args[i:i + 2]
RUN, CUT, NEWCUT, QDIRS = args[0], args[1], args[2], args[3:]
def tsv(path):
    with open(path, encoding="utf-8", errors="replace", newline="") as fh:
        return list(csv.DictReader(fh, delimiter="\t", quoting=csv.QUOTE_NONE))


def pdate(s):
    s = (s or "").strip()
    for fmt in ("%d-%b-%Y", "%Y-%m-%d"):
        try:
            return dt.datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            pass
    return ""


def load_quarters():
    out = []
    for q in QDIRS:
        sub = {r["ACCESSIONNUMBER"]: r for r in tsv(os.path.join(q, "FORMDSUBMISSION.tsv"))}
        iss = {}
        for r in tsv(os.path.join(q, "ISSUERS.tsv")):
            if r["IS_PRIMARYISSUER_FLAG"].strip().upper() in ("YES", "Y", "TRUE"):
                iss[r["ACCESSIONNUMBER"]] = r
        rel = collections.defaultdict(list)
        for r in tsv(os.path.join(q, "RELATEDPERSONS.tsv")):
            rel[r["ACCESSIONNUMBER"]].append({
                "first": r["FIRSTNAME"].strip(), "middle": r["MIDDLENAME"].strip(), "last": r["LASTNAME"].strip(),
                "rel": [x.strip() for x in (r["RELATIONSHIP_1"], r["RELATIONSHIP_2"], r["RELATIONSHIP_3"]) if x.strip()],
                "clarification": r["RELATIONSHIPCLARIFICATION"].strip()})
        for o in tsv(os.path.join(q, "OFFERING.tsv")):
            if o["INVESTMENTFUNDTYPE"].strip().lower() != "private equity fund":
                continue
            a = o["ACCESSIONNUMBER"]
            s, i = sub.get(a, {}), iss.get(a, {})
            out.append({"accession": a, "filing_date": pdate(s.get("FILING_DATE")), "form": s.get("SUBMISSIONTYPE", ""),
                        "cik": i.get("CIK", "").lstrip("0"), "issuer": i.get("ENTITYNAME", "").strip(),
                        "state": i.get("STATEORCOUNTRY", "").strip().upper(), "city": i.get("CITY", "").strip(),
                        "phone": i.get("ISSUERPHONENUMBER", "").strip(), "industry_group": o["INDUSTRYGROUPTYPE"],
                        "fund_type": o["INVESTMENTFUNDTYPE"], "is_amendment": o["ISAMENDMENT"],
                        "total_offering": o["TOTALOFFERINGAMOUNT"], "total_sold": o["TOTALAMOUNTSOLD"], "related": rel.get(a, [])})
    return out


def load_edgar():
    out = []
    if EDGAR and os.path.exists(EDGAR):
        for line in open(EDGAR):
            r = json.loads(line)
            r["cik"] = str(r.get("cik", "")).lstrip("0")
            r["state"] = (r.get("state") or "").upper()
            out.append(r)
    return out


def build_adv_index(adv):
    by_fund = collections.defaultdict(set)
    by_core = collections.defaultdict(set)
    for a in adv:
        for fn in a.get("fund_names") or []:
            k = " ".join(strip_legal(tokens(fn)))
            if k:
                by_fund[k].add(a["crd"])
        for core in {a.get("core") or "", a.get("core_legal") or ""}:
            if core:
                by_core[core].add(a["crd"])
    return by_fund, by_core


def match(fund, adv_by_crd, by_fund, by_core):
    k = " ".join(strip_legal(tokens(fund["issuer"])))
    crds = by_fund.get(k)
    if crds:
        return pick(crds, fund, adv_by_crd), "schedule_d_fund_name"
    stem = fund_stem(fund["issuer"])
    best = None
    for n in range(len(stem), 0, -1):
        core = " ".join(stem[:n])
        if core not in by_core:
            continue
        toks = stem[:n]
        dist = distinctive(toks)
        if n >= 2 and dist:
            best = (by_core[core], "name_stem")
        elif n == 1 and dist and len(toks[0]) >= 5:
            same = {c for c in by_core[core] if adv_by_crd[c]["state"] == fund["state"]}
            if same:
                best = (same, "name_stem_1tok_same_state")
        if best:
            break
    if best:
        return pick(best[0], fund, adv_by_crd), best[1]
    return None, None


def pick(crds, fund, adv_by_crd):
    cs = sorted(crds, key=lambda c: (not adv_by_crd[c].get("any_pe"), adv_by_crd[c]["state"] != fund["state"], c))
    return cs[0]


def main():
    filings = [f for f in load_quarters() + load_edgar() if f["filing_date"] >= CUT]
    seen, uniq = set(), []
    for f in sorted(filings, key=lambda x: x["filing_date"]):
        if f["accession"] not in seen:
            seen.add(f["accession"])
            uniq.append(f)
    stats = collections.Counter(filings=len(uniq))
    funds = {}
    for f in uniq:
        key = f["cik"] or norm(f["issuer"])
        fd = funds.setdefault(key, {"cik": f["cik"], "issuer": f["issuer"], "state": f["state"], "city": f["city"],
                                    "phone": f["phone"], "filings": [], "related": {}, "max_sold": 0, "max_offering": 0,
                                    "indefinite_offering": False})
        fd["issuer"], fd["state"], fd["city"] = f["issuer"] or fd["issuer"], f["state"] or fd["state"], f["city"] or fd["city"]
        fd["filings"].append({"date": f["filing_date"], "form": f["form"], "accession": f["accession"]})
        sold, offer = num(f["total_sold"]), num(f["total_offering"])
        fd["max_sold"] = max(fd["max_sold"], sold or 0)
        fd["max_offering"] = max(fd["max_offering"], offer or 0)
        if str(f["total_offering"]).strip().lower() == "indefinite":
            fd["indefinite_offering"] = True
        for p in f["related"]:
            if p["first"] and p["last"]:
                pk = (p["first"].lower(), p["last"].lower())
                cur = fd["related"].setdefault(pk, {"first": p["first"], "middle": p["middle"], "last": p["last"],
                                                    "rel": set(), "clarification": set()})
                cur["rel"].update(p["rel"])
                if p["clarification"]:
                    cur["clarification"].add(p["clarification"])
    adv = load_json(os.path.join(RUN, "adv_index.json"), [])
    adv_by_crd = {a["crd"]: a for a in adv}
    by_fund, by_core = build_adv_index(adv)
    fund_list = []
    for fd in funds.values():
        fd["related"] = [dict(v, rel=sorted(v["rel"]), clarification=sorted(v["clarification"])) for v in fd["related"].values()]
        fd["last_filing"] = max(x["date"] for x in fd["filings"])
        fd["us"] = fd["state"] in US_STATES
        fd["name_flags"] = [k for k, rx in NAME_FLAGS.items() if rx.search(fd["issuer"])]
        crd, how = match(fd, adv_by_crd, by_fund, by_core)
        fd["adv_crd"], fd["adv_match"] = crd, how
        fd["stem"] = " ".join(fund_stem(fd["issuer"]))
        fund_list.append(fd)
        stats["funds"] += 1
        stats["funds_us" if fd["us"] else "funds_non_us"] += 1
        stats["match_" + (how or "none")] += 1
    # Related-person overlap: unmatched funds whose people already appear on funds matched to one adviser.
    pk = lambda p: (p["first"].lower().strip(), p["last"].lower().strip())  # noqa: E731
    person_crds = collections.defaultdict(collections.Counter)
    for fd in fund_list:
        if fd["adv_crd"]:
            for p in fd["related"]:
                person_crds[pk(p)][fd["adv_crd"]] += 1
    for fd in fund_list:
        if fd["adv_crd"]:
            continue
        score = collections.Counter()
        for p in fd["related"]:
            cs = person_crds.get(pk(p))
            if cs and len(cs) <= 3:
                for c in cs:
                    score[c] += 1
        if score:
            c, n = score.most_common(1)[0]
            if n >= 2 or (n == 1 and len(fd["related"]) == 1 and len(person_crds[pk(fd["related"][0])]) == 1):
                fd["adv_crd"], fd["adv_match"] = c, "related_person_overlap"
                stats["match_none"] -= 1
                stats["match_related_person_overlap"] += 1
    # Cluster the remaining US funds by shared related persons (names on <= 20 unmatched funds) or the same distinctive stem.
    rest = [fd for fd in fund_list if not fd["adv_crd"] and fd["us"]]
    parent = list(range(len(rest)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    by_person, by_stem = collections.defaultdict(list), collections.defaultdict(list)
    for i, fd in enumerate(rest):
        for p in fd["related"]:
            by_person[pk(p)].append(i)
        if distinctive(fd["stem"].split()):
            by_stem[fd["stem"]].append(i)
    for idx in list(by_person.values()) + list(by_stem.values()):
        if 1 < len(idx) <= 20 or idx in by_stem.values():
            for j in idx[1:]:
                parent[find(j)] = find(idx[0])
    for i, fd in enumerate(rest):
        fd["cluster"] = find(i)
    dump_json(fund_list, os.path.join(RUN, "formd_funds.json"))

    groups = {}
    for fd in fund_list:
        if fd["adv_crd"]:
            a = adv_by_crd[fd["adv_crd"]]
            key = ("adv", fd["adv_crd"])
            g = groups.setdefault(key, {"group_key": "adv:" + fd["adv_crd"], "adv_crd": fd["adv_crd"], "adv_any_pe": a.get("any_pe"),
                                        "name": a["name"], "domain": a.get("domain") or "", "state": a["state"],
                                        "us_hq": a["us_hq"], "funds": []})
        else:
            if not fd["us"]:
                continue
            key = ("cluster", fd["cluster"])
            st = fd["stem"] if distinctive(fd["stem"].split()) else norm(fd["issuer"])
            g = groups.setdefault(key, {"group_key": "cluster:" + st, "adv_crd": None, "adv_any_pe": None, "name": fd["issuer"],
                                        "domain": "", "state": fd["state"], "us_hq": True, "funds": []})
        g["funds"].append(fd)
    firms = []
    for g in groups.values():
        fs = g.pop("funds")
        rel = {}
        for fd in fs:
            for p in fd["related"]:
                pk = (p["first"].lower(), p["last"].lower())
                cur = rel.setdefault(pk, {"first": p["first"], "last": p["last"], "rel": set(), "clarification": set()})
                cur["rel"].update(p["rel"])
                cur["clarification"].update(p["clarification"])
        g["n_funds"] = len(fs)
        g["fund_ciks"] = [fd["cik"] for fd in fs]
        g["fund_names"] = sorted({fd["issuer"] for fd in fs})
        g["last_filing"] = max(fd["last_filing"] for fd in fs)
        g["max_sold"] = max(fd["max_sold"] for fd in fs)
        g["max_offering"] = max(fd["max_offering"] for fd in fs)
        g["name_flags"] = sorted({x for fd in fs for x in fd["name_flags"]})
        g["all_vehicle_names"] = all("vehicle_name" in fd["name_flags"] for fd in fs)
        g["stems"] = collections.Counter(fd["stem"] for fd in fs).most_common(3)
        g["related"] = [dict(v, rel=sorted(v["rel"]), clarification=sorted(v["clarification"])) for v in rel.values()]
        g["phones_present"] = any(fd["phone"] for fd in fs)
        g["new_fund"] = g["last_filing"] >= NEWCUT
        firms.append(g)
    dump_json(firms, os.path.join(RUN, "formd_firms.json"))
    adv_pe = [g for g in firms if g["adv_crd"] and g["adv_any_pe"]]
    adv_other = [g for g in firms if g["adv_crd"] and not g["adv_any_pe"]]
    only = [g for g in firms if not g["adv_crd"]]
    print(dict(stats))
    print({"groups": len(firms), "matched_adv_pe_firms": len(adv_pe), "matched_adv_non_pe_advisers": len(adv_other),
           "formd_only_sponsors": len(only), "formd_only_with_named_person": sum(1 for g in only if g["related"]),
           "formd_only_new_fund_12m": sum(1 for g in only if g["new_fund"]),
           "formd_only_offering_over_1b": sum(1 for g in only if max(g["max_offering"], g["max_sold"]) > 1e9),
           "formd_only_all_vehicle_names": sum(1 for g in only if g["all_vehicle_names"]),
           "formd_only_n_funds": collections.Counter(min(g["n_funds"], 5) for g in only).most_common(),
           "formd_only_name_flags": collections.Counter(x for g in only for x in g["name_flags"]).most_common(),
           "named_persons_total": sum(len(g["related"]) for g in firms)})


if __name__ == "__main__":
    main()
