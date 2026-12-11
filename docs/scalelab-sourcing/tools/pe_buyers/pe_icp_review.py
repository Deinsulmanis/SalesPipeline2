"""ICP fit review (free, no API calls): builds compact evidence batches for a reviewer and merges the reviewer's labels.

Usage:
  python3 -I pe_icp_review.py <run> build --seed 20261211 [--t3 700] [--batch 250]
      Enrichable kept firms in order T1, T2, then a seeded random <--t3> of T3 -> <run>/icp_review/batch_NN.jsonl
      (one evidence record per firm: SEC facts, Form D fund names, QuickEnrich keywords/industry, homepage title and
      description, and short snippets from the firm's own site around buyer words and around non-ICP words).
  python3 -I pe_icp_review.py <run> build --all-title --seed 20261211
      The same, for kept firms whose only buyer-role contact with an email came from the every-title pull
      (pe_qe.py contacts-all): the ICP review must label them before any reveal.
  python3 -I pe_icp_review.py <run> pilot --seed 20261211
      Seeded random pilot from the ICP-fit enrichable firms: 50 per source (all when fewer), stratified by segment;
      stage 1 = the first two thirds of each source (<= 99 firms in all), stage 2 = the rest -> <run>/pilot_fit.json.
  python3 -I pe_icp_review.py <run> rebuild [--batch 240]
      "unsure" firms whose deeper fetch (pe_sites_deep.py) found new pages -> rbatch_NN.jsonl for a second look;
      their labels (rlabels_NN.jsonl) override the first ones at merge.
  python3 -I pe_icp_review.py <run> merge
      Reads <run>/icp_review/labels_NN.jsonl ({"key", "fit": "fit"|"not_fit"|"unsure", "segment", "reason"}) ->
      <run>/icp_review/labels.json and prints counts. Only "fit" firms are enriched.

Prints counts only.
"""
import collections
import glob
import json
import os
import random
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import dump_json, load_json  # noqa: E402

RUN, CMD = sys.argv[1], sys.argv[2]
A = sys.argv[3:]
arg = lambda k, d=None: A[A.index(k) + 1] if k in A else d  # noqa: E731
OUT = os.path.join(RUN, "icp_review")

POS = re.compile(r"(we acquire|we invest|acquisition criteria|investment criteria|portfolio compan|control|majority|buyout|"
                 r"recapitali[sz]|lower[- ]middle[- ]market|independent sponsor|search fund|holding company|permanent capital|"
                 r"family office|ebitda|platform|add-on|business owners)", re.I)
NEG = re.compile(r"(venture|seed|early[- ]stage|growth equity|minority|real estate|multifamily|propert(y|ies)|credit|lend|loan|"
                 r"mezzanine|debt|fund of funds|secondaries|wealth|financial plan|retirement|investment bank|sell-side|"
                 r"m&a advis|broker|hedge|public equit|long/short|consult|cfo services)", re.I)


def snippets(text, rx, n=3, width=110):
    out, last = [], -10 ** 9
    for m in rx.finditer(text):
        if m.start() - last < width * 2:
            continue
        last = m.start()
        s = text[max(0, m.start() - width): m.end() + width]
        out.append(re.sub(r"\s+", " ", s).strip())
        if len(out) >= n:
            break
    return out


def record(f):
    rec = load_json(os.path.join(RUN, "sitecache", (f.get("domain") or "x") + ".json")) or {}
    deep = load_json(os.path.join(RUN, "sitecache_deep", (f.get("domain") or "x") + ".json")) or {}
    pages = (rec.get("pages") or []) + (deep.get("pages") or [])
    home = pages[0] if pages else {}
    text = " ".join((p.get("text") or "")[:15000] for p in pages)
    adv = f.get("adv") or {}
    fd = f.get("formd") or {}
    qe = f.get("qe") or {}
    return {
        "key": f["key"], "name": f["name"], "domain": f.get("domain"), "state": f.get("state"), "source": f["source"],
        "rule_segment": f["segment"], "tier": f["tier"],
        "sec": {k: v for k, v in {"adviser_kind": adv.get("kind"), "pe_funds": adv.get("n_pe_funds"),
                                  "private_funds": adv.get("n_private_funds"), "largest_pe_fund_band": f.get("fund_size_band"),
                                  "employees": adv.get("employees"), "formd_fund_names": (fd.get("fund_names") or [])[:4],
                                  "formd_max_sold": fd.get("max_sold")}.items() if v not in (None, [], "")},
        "qe": {k: qe.get(k) for k in ("industry", "employee_count", "keywords") if qe.get(k)},
        "home_title": (home.get("title") or "")[:120], "home_desc": (home.get("desc") or "")[:220],
        "site_status": f["site_status"],
        "buyer_snippets": snippets(text, POS, n=5 if deep.get("pages") else 3),
        "non_icp_snippets": snippets(text, NEG, n=3 if deep.get("pages") else 2),
        "pages_read": [urlpath(p.get("url")) for p in pages][:8],
    }


def urlpath(u):
    m = re.match(r"https?://[^/]+(/[^?#]*)?", u or "")
    return (m.group(1) or "/") if m else ""


def build():
    C = load_json(os.path.join(RUN, "classified.json"))
    FC = load_json(os.path.join(RUN, "firm_contacts.json"))
    E = [f for f in C if not f["exclusions"] and (FC.get(f["key"]) or {}).get("picked")]
    if "--all-title" in A:  # firms with a buyer-role contact only in the every-title pull (pe_qe.py contacts-all)
        from pe_qe import title_role_ok
        at = load_json(os.path.join(RUN, "qe", "qe_all_title_contacts.json"), {})
        E = [f for f in C if not f["exclusions"] and f.get("domain") and any(
            title_role_ok(c.get("title"), f["name"], f["domain"]) and c.get("has_email") for c in at.get(f["domain"]) or [])]
    E.sort(key=lambda f: f["key"])
    t3 = [f for f in E if f["tier"] == "T3"]
    random.Random(int(arg("--seed", "20261211"))).shuffle(t3)
    order = [f for f in E if f["tier"] == "T1"] + [f for f in E if f["tier"] == "T2"] + t3[:int(arg("--t3", "700"))]
    random.Random(7).shuffle(order)  # mix tiers and sources across reviewers
    os.makedirs(OUT, exist_ok=True)
    size = int(arg("--batch", "250"))
    done = set(load_json(os.path.join(OUT, "labels.json"), {}))
    for bp in glob.glob(os.path.join(OUT, "batch_*.jsonl")):  # already queued for review
        done |= {json.loads(x)["key"] for x in open(bp) if x.strip()}
    order = [f for f in order if f["key"] not in done]
    nb = 0
    start = len(glob.glob(os.path.join(OUT, "batch_*.jsonl")))
    for i in range(0, len(order), size):
        p = os.path.join(OUT, f"batch_{start + nb:02d}.jsonl")
        with open(p, "w") as fh:
            for f in order[i:i + size]:
                fh.write(json.dumps(record(f), ensure_ascii=False) + "\n")
        nb += 1
    print(json.dumps({"firms": len(order), "batches": nb, "by_tier": collections.Counter(f["tier"] for f in order),
                      "by_source": collections.Counter(f["source"] for f in order)}))


def merge():
    labels = load_json(os.path.join(OUT, "labels.json"), {})
    for p in sorted(glob.glob(os.path.join(OUT, "labels_*.jsonl"))) + sorted(glob.glob(os.path.join(OUT, "rlabels_*.jsonl"))):
        for line in open(p):
            line = line.strip()
            if not line:
                continue
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("key") and r.get("fit") in ("fit", "not_fit", "unsure"):
                labels[r["key"]] = {k: r.get(k) for k in ("fit", "segment", "reason")}
    dump_json(labels, os.path.join(OUT, "labels.json"))
    C = {f["key"]: f for f in load_json(os.path.join(RUN, "classified.json"))}
    c = collections.Counter()
    for k, v in labels.items():
        f = C.get(k) or {}
        c[v["fit"]] += 1
        c[f"{f.get('source')}|{v['fit']}"] += 1
        if v["fit"] == "fit":
            c[f"seg:{v.get('segment')}"] += 1
            c[f"tier:{f.get('tier')}"] += 1
    print(json.dumps(dict(sorted(c.items())), indent=1))


def rebuild():
    """Second look: "unsure" firms whose deeper site fetch found new pages -> rbatch_NN.jsonl (labels go to rlabels_NN)."""
    labels = load_json(os.path.join(OUT, "labels.json"), {})
    C = load_json(os.path.join(RUN, "classified.json"))
    queued = set()
    for bp in glob.glob(os.path.join(OUT, "rbatch_*.jsonl")):
        queued |= {json.loads(x)["key"] for x in open(bp) if x.strip()}
    todo = [f for f in sorted(C, key=lambda x: x["key"]) if (labels.get(f["key"]) or {}).get("fit") == "unsure"
            and f["key"] not in queued and f.get("domain")
            and (load_json(os.path.join(RUN, "sitecache_deep", f["domain"] + ".json")) or {}).get("pages")]
    size = int(arg("--batch", "240"))
    start = len(glob.glob(os.path.join(OUT, "rbatch_*.jsonl")))
    nb = 0
    for i in range(0, len(todo), size):
        with open(os.path.join(OUT, f"rbatch_{start + nb:02d}.jsonl"), "w") as fh:
            for f in todo[i:i + size]:
                fh.write(json.dumps(record(f), ensure_ascii=False) + "\n")
        nb += 1
    print(json.dumps({"unsure_with_new_pages": len(todo), "batches": nb}))


def pilot():
    labels = load_json(os.path.join(OUT, "labels.json"), {})
    C = load_json(os.path.join(RUN, "classified.json"))
    FC = load_json(os.path.join(RUN, "firm_contacts.json"))
    rng = random.Random(int(arg("--seed", "20261211")))
    plan = {}
    for src in ("adv", "formd", "qe"):
        pool = sorted([f for f in C if f["source"] == src and not f["exclusions"] and (FC.get(f["key"]) or {}).get("picked")
                       and (labels.get(f["key"]) or {}).get("fit") == "fit"], key=lambda f: f["key"])
        n = min(50, len(pool))
        by_seg = collections.defaultdict(list)
        for f in pool:
            by_seg[labels[f["key"]].get("segment") or "pe_fund"].append(f)
        alloc = {g: int(n * len(v) / len(pool)) for g, v in by_seg.items()} if pool else {}
        for g in sorted(by_seg, key=lambda g: -(n * len(by_seg[g]) / len(pool) - alloc[g]))[:n - sum(alloc.values())]:
            alloc[g] += 1
        pick = []
        for g, v in sorted(by_seg.items()):
            v = v[:]
            rng.shuffle(v)
            pick += v[:alloc[g]]
        rng.shuffle(pick)
        s1 = min(33, round(len(pick) * 2 / 3))
        plan[src] = {"fit_enrichable_pool": len(pool), "allocation": alloc, "stage1_keys": [f["key"] for f in pick[:s1]],
                     "stage2_keys": [f["key"] for f in pick[s1:]],
                     "contacts_per_firm": round(sum(len(FC[f["key"]]["picked"]) for f in pool) / max(len(pool), 1), 2)}
    dump_json(plan, os.path.join(RUN, "pilot_fit.json"))
    print(json.dumps({k: {kk: (len(vv) if isinstance(vv, list) else vv) for kk, vv in v.items()} for k, v in plan.items()}))


if __name__ == "__main__":
    {"build": build, "merge": merge, "pilot": pilot, "rebuild": rebuild}[CMD]()
