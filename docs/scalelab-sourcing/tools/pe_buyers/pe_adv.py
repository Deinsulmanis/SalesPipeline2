"""Step 1a: SEC Form ADV firm universe (free, public SEC data, no network).

Usage: python3 -I pe_adv.py <run_dir> <ia_roster.csv> <era_roster.csv> <adv_extract_dir>

Inputs (download from sec.gov first; see README):
  ia_roster / era_roster  monthly "Information About Registered Investment Advisers and Exempt Reporting Advisers" CSVs
                          (current status, HQ, website, 5A staff, PE fund counts, total private-fund gross assets)
  adv_extract_dir         IA_ADV_Base_A_*, ERA_ADV_Base_*, IA_Schedule_D_7B1_*, ERA_Schedule_D_7B1_* from
                          adv-filing-data-20111105-20241231-part1/part2.zip (per-fund Schedule D 7.B.1, through 2024-12-31)

Keeps advisers with a US main office and "Any PE Funds" = Y in the current roster. Per-fund size comes from the latest
Schedule D 7.B.1 in the bulk data (filed by 2024-12-31); when an adviser has none there, the fallback is the roster's total
private-fund gross assets / private-fund count (flagged gav_basis=avg_estimate).
Writes <run>/adv_index.json (every adviser in the roster, for Form D matching) and <run>/adv_firms.json (firm records with exclusion reasons; adviser names are public SEC data but stay private
with the run). Prints counts only.
"""
import collections
import csv
import datetime as dt
import glob
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import US_STATES, adviser_core, band_gav, dump_json, first_domain, norm, num  # noqa: E402

RUN, IA, ERA, XD = sys.argv[1:5]
YES = ("Y", "YES", "TRUE")


def yes(v):
    return str(v).strip().upper() in YES


def roster(path, kind):
    out = []
    with open(path, encoding="latin-1", newline="") as fh:
        for r in csv.DictReader(fh):
            country = r["Main Office Country"].strip()
            state = r["Main Office State"].strip().upper()
            us = country in ("United States", "US", "USA") or (not country and state in US_STATES)
            g = lambda k: r.get(k, "")  # noqa: E731
            rec = {
                "crd": r["Organization CRD#"].strip(), "kind": kind, "name": r["Primary Business Name"].strip(),
                "legal_name": r["Legal Name"].strip(), "state": state, "country": country or ("United States" if us else ""),
                "us_hq": us, "any_pe": yes(r["Any PE Funds"]), "website": r["Website Address"].strip(), "n_websites": g("Total Number of Website Addresses"),
                "domain": first_domain(r["Website Address"]),
                "latest_adv_date": r["Latest ADV Filing Date"].strip(), "status": r["SEC Current Status"].strip(),
                "employees": num(g("5A")) if kind == "RIA" else None,
                "n_private_funds": num(g("Count of Private Funds - 7B(1)")) or 0,
                "n_pe_funds": num(g("Total number of PE funds")) or 0,
                "total_gav": num(g("Total Gross Assets of Private Funds")),
                "also": [k.split()[1] for k in ("Any Hedge Funds", "Any Liquidity Funds", "Any Real Estate Funds",
                                                "Any Securitized Funds", "Any VC Funds", "Any Other Funds") if yes(g(k))],
            }
            if kind == "RIA":
                indiv = (num(g("5D(a)(1)")) or 0) + (num(g("5D(b)(1)")) or 0)
                rec["individual_clients"] = indiv
                rec["fin_planning"] = yes(g("5G(1)")) or yes(g("5G(2)"))
            out.append(rec)
    return out


def latest_filing_by_crd(paths):
    """FilingID -> (crd, date) and crd -> list of (date, filing_id)."""
    fid = {}
    for p in paths:
        with open(p, encoding="latin-1", newline="") as fh:
            r = csv.reader(fh)
            h = next(r)
            i_f, i_d, i_c = h.index("FilingID"), h.index("DateSubmitted"), h.index("1E1")
            for row in r:
                try:
                    d = dt.datetime.strptime(row[i_d].split()[0], "%m/%d/%Y").date()
                except (ValueError, IndexError):
                    continue
                fid[row[i_f]] = (row[i_c].strip(), d)
    return fid


def sched_d(paths, fid):
    """crd -> {filing_date, funds:[...]} for the latest filing that has 7.B.1 rows."""
    by_filing = collections.defaultdict(list)
    for p in paths:
        with open(p, encoding="latin-1", newline="") as fh:
            for row in csv.DictReader(fh):
                by_filing[row["FilingID"]].append({
                    "name": row["Fund Name"].strip(), "fund_id": row["Fund ID"].strip(), "type": row["Fund Type"].strip().lower(),
                    "type_other": row["Fund Type Other"].strip(), "gav": num(row["Gross Asset Value"]),
                    "fof": yes(row["Fund of Funds"]), "feeder": yes(row["Feeder Fund"]), "state": row["State"].strip(),
                    "country": row["Country"].strip()})
    best = {}
    for f, funds in by_filing.items():
        if f not in fid:
            continue
        crd, d = fid[f]
        if crd and (crd not in best or d > best[crd][0]):
            best[crd] = (d, funds)
    return {c: {"filing_date": d.isoformat(), "funds": fs} for c, (d, fs) in best.items()}


def websites(paths, fid):
    """crd -> websites listed in Schedule D 1.I of the latest filing that lists any."""
    by_filing = collections.defaultdict(list)
    for p in paths:
        with open(p, encoding="latin-1", newline="") as fh:
            for row in csv.DictReader(fh):
                by_filing[row["FilingID"]].append(row["Website"].strip())
    best = {}
    for f, ws in by_filing.items():
        if f in fid:
            crd, d = fid[f]
            if crd and (crd not in best or d > best[crd][0]):
                best[crd] = (d, ws)
    return {c: ws for c, (d, ws) in best.items()}


def pick_domain(f, extra):
    """Prefer a non-social domain sharing a token with the firm name; else the first non-social one."""
    cands = []
    for u in [f["website"]] + list(extra):
        d = first_domain(u)
        if d and d not in cands:
            cands.append(d)
    words = set(norm(f["name"] + " " + f["legal_name"]).replace("-", " ").split())
    for d in cands:
        stem = d.split(".")[0].replace("-", "")
        if any(len(w) >= 4 and w in stem for w in words):
            return d, "name_match"
    return (cands[0], "first_listed") if cands else ("", "none")


def main():
    firms = roster(IA, "RIA") + roster(ERA, "ERA")
    fid = latest_filing_by_crd(glob.glob(os.path.join(XD, "IA_ADV_Base_A_*.csv")) + glob.glob(os.path.join(XD, "ERA_ADV_Base_*.csv")))
    web = websites(glob.glob(os.path.join(XD, "IA_Schedule_D_1I_*.csv")) + glob.glob(os.path.join(XD, "ERA_Schedule_D_1I_*.csv")), fid)
    sd = sched_d(glob.glob(os.path.join(XD, "IA_Schedule_D_7B1_*.csv")) + glob.glob(os.path.join(XD, "ERA_Schedule_D_7B1_*.csv")), fid)
    stats = collections.Counter()
    for f in firms:
        f["domain"], f["domain_basis"] = pick_domain(f, web.get(f["crd"], []))
        s = sd.get(f["crd"])
        pe = [x for x in (s or {}).get("funds", []) if x["type"] == "private equity fund"]
        if pe:
            gavs = [x["gav"] for x in pe if x["gav"] is not None]
            f["gav_basis"] = "schedule_d_" + s["filing_date"][:4]
            f["max_pe_fund_gav"] = max(gavs) if gavs else None
            f["sched_d_pe_funds"] = len(pe)
            f["sched_d_fof_share"] = round(sum(x["fof"] for x in pe) / len(pe), 2)
        else:
            avg = (f["total_gav"] / f["n_private_funds"]) if f["total_gav"] and f["n_private_funds"] else None
            f["gav_basis"] = "avg_estimate" if avg is not None else "unknown"
            f["max_pe_fund_gav"] = avg
            f["sched_d_pe_funds"] = 0
            f["sched_d_fof_share"] = None
        f["fund_names"] = sorted({x["name"] for x in (s or {}).get("funds", []) if x["name"]})
        f["fund_size_band"] = band_gav(f["max_pe_fund_gav"])
        f["core"] = " ".join(adviser_core(f["name"]))
        f["core_legal"] = " ".join(adviser_core(f["legal_name"]))
        ex = []
        if not f["us_hq"]:
            ex.append("non_us_hq")
        if f["employees"] is not None and f["employees"] > 200:
            ex.append("staff_over_200")
        if f["max_pe_fund_gav"] is not None and f["max_pe_fund_gav"] > 1e9:
            ex.append("fund_over_1b")
        if f["sched_d_fof_share"] == 1.0:
            ex.append("fund_of_funds_only")
        if f["kind"] == "RIA" and f.get("fin_planning") and f.get("individual_clients", 0) > 50:
            ex.append("wealth_manager")
        f["exclusions"] = ex
        stats["firms"] += 1
        stats["kept" if not ex else "excluded"] += 1
        for e in ex:
            stats["ex_" + e] += 1
        stats["basis_" + f["gav_basis"][:10]] += 1
        stats["with_domain" if f["domain"] else "no_domain"] += 1
    dump_json([{k: f.get(k) for k in ("crd", "kind", "name", "legal_name", "state", "us_hq", "any_pe", "domain", "employees",
                                      "total_gav", "n_private_funds", "max_pe_fund_gav", "fund_size_band", "core", "core_legal",
                                      "fund_names", "exclusions", "also", "latest_adv_date")} for f in firms],
              os.path.join(RUN, "adv_index.json"))
    firms = [f for f in firms if f["any_pe"]]
    stats = collections.Counter({"pe_firms": len(firms), "pe_kept": sum(1 for f in firms if not f["exclusions"])})
    for f in firms:
        for e in f["exclusions"]:
            stats["pe_ex_" + e] += 1
    dump_json(firms, os.path.join(RUN, "adv_firms.json"))
    kept = [f for f in firms if not f["exclusions"]]
    print(dict(stats))
    print("kept by kind", collections.Counter(f["kind"] for f in kept))
    print("kept with domain", sum(1 for f in kept if f["domain"]), "kept band", collections.Counter(f["fund_size_band"] for f in kept).most_common())
    print("unique kept domains", len({f["domain"] for f in kept if f["domain"]}))


if __name__ == "__main__":
    main()
