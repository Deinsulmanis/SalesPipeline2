"""QuickEnrich contact finder for the PE-buyers run. FREE ONLY: every page is checked for credits_used == 0 and the script
stops (fail closed) on any charge. The API key comes from QUICK_ENRICH_API_KEY and is never printed or written.

  python3 -I pe_qe.py pull <run>        Step 1c: bio_li keyword pools (US, <= 249 staff or n/a, target titles)
  python3 -I pe_qe.py contacts <run>    target-title contacts for every candidate domain (company_url filter, batched)
  python3 -I pe_qe.py signals <run>     hiring_for (BD / origination / deal sourcing roles, past 3 months) and press "M&A"
                                        flags per kept domain (free; press items carry no date in the API)
  python3 -I pe_qe.py contacts-all <run>  every title, for kept firms the ICP review has not seen (no ICP-title contact with
                                        an email under QuickEnrich's own title filter); title_role_ok applies afterwards
  python3 -I pe_qe.py resolve <run>     domains for firms with none (company_name query; accepted only when a Form D
                                        related person is a contact there, or the normalized name and state both match)

The account is limited to 5 pages (500 rows) per query with no cursor, so queries are split until each slice fits.
Writes private files under <run>/qe/. Prints counts only.
"""
import collections
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import adviser_core, domain, dump_json, fund_stem, load_json, norm  # noqa: E402

URL = "https://app.quickenrich.io/api/employees/contact-finder"
CAP = 500
KEYWORDS = ["family office", "holding company", "independent sponsor", "search fund", "lower middle market", "buyout",
            "recapitalization"]
TITLE_INCLUDE = ["Founder", "Managing Partner", "Managing Director", "Principal", "President", "CEO", "Chief Executive",
                 "CIO", "Chief Investment", "Business Development", "Origination"]
TITLE_EXCLUDE = ["Vice", "VP", "Associate", "Analyst", "Assistant", "Intern"]
TITLE = {"include": TITLE_INCLUDE, "exclude": TITLE_EXCLUDE}
SIZES = ["< 5", "5 - 19", "20 - 99", "100 - 249", "Not Available"]
TITLE_OK = re.compile(r"(?i)\b(co-?founder|founder|founding partner|managing partner|managing director|principal|president|ceo|"
                      r"chief executive|cio|chief investment|business development|origination|originations)\b")
TITLE_BAD = re.compile(r"(?i)\b(vp|svp|evp|avp|vice|associate|analyst|assistant|intern|internship)\b")
RANK = [("founder", r"founder|founding partner"), ("managing_partner", r"managing partner"), ("ceo_president", r"\bceo\b|chief executive|\bpresident\b"),
        ("managing_director", r"managing director"), ("cio", r"\bcio\b|chief investment"), ("principal", r"\bprincipal\b"),
        ("bd_origination", r"business development|origination")]
STATS = collections.Counter()


def title_ok(t):
    return bool(TITLE_OK.search(t or "")) and not TITLE_BAD.search(t or "")


TITLE_NOT_ROLE = re.compile(r"(?i)chief of staff|\boffice of\b|office manager|\bea\b|executive assistant|"
                            r"\b(to|for) (the )?(ceo|founder|president|managing partner)\b|administrator|\bformer\b|\bex-|"
                            r"\bretired\b|principal (financial|accounting) officer|\badvisor to\b")
ROLE = re.compile(r"(?i)\b(co-?ceo|ceo|chief executive( officer)?|president|managing partner|managing director|co-?founder|"
                  r"founder|principal)\b")
TITLE_WORDS = set("""head investor investors relations operations operating operational strategy strategic finance financial
portfolio company companies business development origination originations investment investments private equity capital
markets market debt human alternative alternatives direct team lead structured credit general counsel chief officer
compliance ownership culture transaction transactions execution marketing software recapitalizations buyouts buyout growth
manufacturing services sales fund funds the and group partner partners founder cofounder board directors director chair
chairman member managing president ceo cfo coo cco cio cto acquisitions acquisition deal deals sourcing new york west east
coast north south america americas usa healthcare health technology tech industrial industrials consumer energy
infrastructure real estate impact esg sustainability data digital platform platforms special situations opportunities value
middle lower small cap emerging managers manager office family principal sole committee executive senior global
international national regional division sector sectors vertical industries million billion aum llc inc ltd officer
officers investing advisory advisors advisor services firm""".split())


def title_role_ok(t, firm_name, firm_domain):
    """Stricter than title_ok, for the lead list: not an assistant/office/former role that merely names a CEO or founder,
    and not a role at another company ("President at <portfolio company>", "CEO - <operating company>"). A role naming a
    company counts only when that name is the firm's (its name or its domain)."""
    t = t or ""
    if not title_ok(t) or TITLE_NOT_ROLE.search(t):
        return False
    own = {w for w in re.findall(r"[a-z]+", (firm_name or "").lower()) if len(w) >= 3}
    label = (firm_domain or "").split(".")[0].replace("-", "")
    for seg in re.split(r"[|;/◆•·]", t):
        m = ROLE.search(seg)
        if not m:
            continue
        names = [w for w in re.findall(r"[A-Za-z][A-Za-z'&.]+", seg[m.end():]) if (w[0].isupper() and len(w.strip(".&'")) >= 3
                 and w.strip(".&'").lower() not in TITLE_WORDS)]
        if names and not any(w.strip(".&'").lower() in own or w.strip(".&'").lower() in label for w in names):
            return False
    return True


def rank(t):
    for i, (_, rx) in enumerate(RANK):
        if re.search(rx, t or "", re.I):
            return i, RANK[i][0]
    return len(RANK), "other"


def post(body):
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={
        "Authorization": "Bearer " + os.environ["QUICK_ENRICH_API_KEY"], "Accept": "application/json",
        "Content-Type": "application/json"})
    for attempt in range(6):
        try:
            d = json.load(urllib.request.urlopen(req, timeout=90))
            break
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                time.sleep(5 * (attempt + 1))
                continue
            raise SystemExit(f"contact-finder HTTP {e.code}: {e.read()[:300]!r}")
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            time.sleep(5 * (attempt + 1))
    else:
        raise SystemExit("contact-finder: repeated failures, stopping (fail closed)")
    meta = d.get("meta") or {}
    STATS["calls"] += 1
    if meta.get("credits_used"):
        raise SystemExit(f"contact-finder charged credits ({meta['credits_used']}): stopping (fail closed)")
    STATS["remaining_credits"] = meta.get("remaining_credits")
    time.sleep(0.55)
    return d.get("data") or [], meta.get("total") or 0


def fetch_all(body):
    """All rows of a query that fits the 500-row cap. Returns (rows, total)."""
    rows, total = post(dict(body, page=1, per_page=100))
    for n in range(2, min(5, -(-total // 100)) + 1):
        rows += post(dict(body, page=n, per_page=100))[0]
    return rows, total


def regions():
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "qe_region_codes.json")
    if not os.path.exists(p):
        with urllib.request.urlopen("https://app.quickenrich.io/api/lookups/region-codes", timeout=60) as r:
            json.dump([x["region_code"] for x in json.load(r)["data"]], open(p, "w"))
    return json.load(open(p))


def collect(body, level, label, log):
    """Split by size band -> state -> title term until each slice is under the cap."""
    first, total = post(dict(body, page=1, per_page=100))
    if total <= CAP or level > 2:
        rows = list(first)
        for n in range(2, min(5, -(-total // 100)) + 1):
            rows += post(dict(body, page=n, per_page=100))[0]
        log.append({"slice": label, "total": total, "got": len(rows), "truncated": total > CAP})
        return rows
    subs = []
    if level == 0:
        subs = [(dict(body, number_of_employees={"include": [b], "exclude": []}), f"band={b}") for b in SIZES]
    elif level == 1:
        rc = regions()
        subs = [(dict(body, region_code={"include": [r], "exclude": []}), f"state={r}") for r in rc]
    elif level == 2:
        subs = [(dict(body, title={"include": [t], "exclude": TITLE_EXCLUDE}), f"title={t}") for t in TITLE_INCLUDE]
    rows = []
    for sub, lab in subs:
        rows += collect(sub, level + 1, f"{label} {lab}".strip(), log)
    return rows


def row_domain(r):
    return domain(r.get("company_url")) or domain(r.get("email_domain"))


def slim(r):
    return {k: r.get(k) for k in ("emp_id", "first_name", "last_name", "title", "employee_linkedin", "has_email", "has_phone",
                                  "email_domain", "company_name", "company_url", "company_linked", "employee_count", "industry",
                                  "region_code", "city", "revenue")}


def cmd_pull(run):
    out_dir = os.path.join(run, "qe")
    base = {"country_code": {"include": ["US"], "exclude": []}, "title": TITLE,
            "number_of_employees": {"include": SIZES, "exclude": []}}
    firms, logs = {}, {}
    for kw in KEYWORDS:
        log = []
        rows = collect(dict(base, bio_li={"include": [kw], "exclude": []}), 0, kw, log)
        logs[kw] = log
        seen = set()
        for r in rows:
            k = r.get("emp_id") or (r.get("first_name"), r.get("last_name"), r.get("company_url"))
            if k in seen:
                continue
            seen.add(k)
            d = row_domain(r)
            if not d:
                STATS["rows_no_domain"] += 1
                continue
            f = firms.setdefault(d, {"domain": d, "company_name": r.get("company_name"), "employee_count": r.get("employee_count"),
                                     "industry": r.get("industry"), "region_code": r.get("region_code"), "city": r.get("city"),
                                     "company_linked": r.get("company_linked"), "keywords": [], "contacts": {}})
            if kw not in f["keywords"]:
                f["keywords"].append(kw)
            f["contacts"][str(k)] = slim(r)
        STATS[f"kw_rows:{kw}"] = len(seen)
        STATS[f"kw_truncated_slices:{kw}"] = sum(x["truncated"] for x in log)
    for f in firms.values():
        f["contacts"] = list(f["contacts"].values())
    dump_json(list(firms.values()), os.path.join(out_dir, "qe_keyword_firms.json"))
    dump_json(logs, os.path.join(out_dir, "qe_pull_slices.json"))
    kwc = collections.Counter(k for f in firms.values() for k in f["keywords"])
    print(json.dumps({"firms": len(firms), "by_keyword": kwc.most_common(), "multi_keyword": sum(len(f["keywords"]) > 1 for f in firms.values()),
                      "stats": STATS}, indent=1))


def contacts_for(domains, out_path, title=TITLE):
    """Target-title contacts (no country filter) for each domain; batches of 20 split until under the cap. With
    title=None every title is returned (the caller applies title_ok): QuickEnrich's title filter misses some wordings."""
    done = load_json(out_path, {})
    todo = [d for d in sorted(set(domains)) if d and d not in done]
    print(f"contacts: {len(todo)} domains to query ({len(done)} cached)", flush=True)

    def run_batch(batch):
        body = {"company_url": {"include": batch, "exclude": []}, **({"title": title} if title else {})}
        rows, total = post(dict(body, page=1, per_page=100))
        if total > CAP and len(batch) > 1:
            h = len(batch) // 2
            return run_batch(batch[:h]) + run_batch(batch[h:])
        for n in range(2, min(5, -(-total // 100)) + 1):
            rows += post(dict(body, page=n, per_page=100))[0]
        if total > CAP:
            STATS["truncated_single_domain"] += 1
        return rows

    for i in range(0, len(todo), 20):
        batch = todo[i:i + 20]
        rows = run_batch(batch)
        got = collections.defaultdict(dict)
        for r in rows:
            d = row_domain(r)
            if d in batch:
                got[d][str(r.get("emp_id") or (r.get("first_name"), r.get("last_name")))] = slim(r)
            else:
                STATS["rows_other_domain"] += 1
        for d in batch:
            done[d] = list(got.get(d, {}).values())
        if (i // 20) % 25 == 0:
            dump_json(done, out_path)
            print(f"  {i + len(batch)}/{len(todo)} calls={STATS['calls']}", flush=True)
    dump_json(done, out_path)
    return done


def kept_domains(run):
    u = load_json(os.path.join(run, "classified.json")) or load_json(os.path.join(run, "universe.json"))
    return [f["domain"] for f in u if f.get("domain") and not f["exclusions"]]


def cmd_contacts(run):
    doms = kept_domains(run)
    done = contacts_for(doms, os.path.join(run, "qe", "qe_domain_contacts.json"))
    have = sum(1 for d in doms if done.get(d))
    elig = sum(1 for d in doms if any(title_ok(c.get("title")) and c.get("has_email") for c in done.get(d, [])))
    print(json.dumps({"domains": len(doms), "with_any_target_contact": have, "with_eligible_email_contact": elig, "stats": STATS}, indent=1))


def presence(domains, extra, out_path, label):
    """Which domains return any contact for `extra` filters (company_url batches of 20, split while total > 100)."""
    done = load_json(out_path, {})
    todo = [d for d in sorted(set(domains)) if d and d not in done]
    print(f"{label}: {len(todo)} domains to query ({len(done)} cached)", flush=True)

    def run_batch(batch):
        rows, total = post(dict(extra, company_url={"include": batch, "exclude": []}, page=1, per_page=100))
        if total > 100 and len(batch) > 1:
            h = len(batch) // 2
            return run_batch(batch[:h]) | run_batch(batch[h:])
        return {row_domain(r) for r in rows}

    for i in range(0, len(todo), 20):
        batch = todo[i:i + 20]
        hit = run_batch(batch)
        for d in batch:
            done[d] = d in hit
        if (i // 20) % 25 == 0:
            dump_json(done, out_path)
            print(f"  {label} {i + len(batch)}/{len(todo)} calls={STATS['calls']}", flush=True)
    dump_json(done, out_path)
    return done


def cmd_signals(run):
    doms = kept_domains(run)
    hb = presence(doms, {"hiring_for": {"include": ["business development", "origination", "deal sourcing"], "exclude": []}},
                  os.path.join(run, "qe", "qe_hiring_bd.json"), "hiring_for")
    ma = presence(doms, {"press": {"include": ["M&A"], "exclude": []}}, os.path.join(run, "qe", "qe_press_ma.json"), "press_ma")
    print(json.dumps({"domains": len(set(doms)), "qe_hiring_bd": sum(1 for d in set(doms) if hb.get(d)),
                      "qe_press_ma": sum(1 for d in set(doms) if ma.get(d)), "stats": STATS}, indent=1))


def decide(x, cands):
    """person match > unique exact core name in the same state > unique exact core name in any state."""
    want = " ".join(adviser_core(x["name"])) or norm(x["name"])
    ph = sorted(((c["person_hits"], c["domain"]) for c in cands if c["person_hits"]), reverse=True)
    if ph:
        return ph[0][1], f"person_match_{ph[0][0]}"
    exact = [c for c in cands if any(" ".join(adviser_core(n)) == want for n in c["names"])]
    same = [c for c in exact if x.get("state") and x["state"] in c["states"]]
    if len(same) == 1:
        return same[0]["domain"], "exact_name_same_state"
    if len(exact) == 1:
        return exact[0]["domain"], "exact_name_any_state"
    return None, ("ambiguous_exact_name" if exact else None)


def cmd_resolve(run):
    """Firms in <run>/to_resolve.json: [{key, name, query, state, persons:[[first,last],...]}]. Candidates are stored, so
    the rules in decide() can be re-applied without new calls. Entries from an older format with candidates found but not
    stored are queried again."""
    items = load_json(os.path.join(run, "to_resolve.json"), [])
    out_path = os.path.join(run, "qe", "qe_resolved.json")
    done = load_json(out_path, {})
    todo = [x for x in items if x["key"] not in done or ("cands" not in done[x["key"]] and done[x["key"]].get("total"))]
    print(f"resolve: {len(todo)} firms to query ({len(done)} cached)", flush=True)

    def one(x):
        q = x["query"]
        if not q:
            return x["key"], {"status": "no_query", "cands": []}
        rows, total = post({"company_name": {"include": [q], "exclude": []}, "country_code": {"include": ["US"], "exclude": []},
                            "page": 1, "per_page": 100})
        persons = {(a.lower(), b.lower()) for a, b in x.get("persons") or []}
        cands = {}
        for r in rows:
            d = row_domain(r)
            if not d:
                continue
            c = cands.setdefault(d, {"domain": d, "person_hits": 0, "names": [], "states": [], "n": 0})
            c["n"] += 1
            if (r.get("company_name") or "") not in c["names"]:
                c["names"].append(r.get("company_name") or "")
            st = (r.get("region_code") or "").upper()
            if st not in c["states"]:
                c["states"].append(st)
            if ((r.get("first_name") or "").lower(), (r.get("last_name") or "").lower()) in persons:
                c["person_hits"] += 1
        return x["key"], {"total": total, "cands": sorted(cands.values(), key=lambda c: -c["n"])[:30]}

    import concurrent.futures as cf
    with cf.ThreadPoolExecutor(int(os.environ.get("QE_WORKERS", "3"))) as ex:
        for i, (k, v) in enumerate(ex.map(one, todo)):
            done[k] = v
            if i % 50 == 0:
                dump_json(done, out_path)
                print(f"  {i + 1}/{len(todo)} calls={STATS['calls']}", flush=True)
    by_key = {x["key"]: x for x in items}
    for k, v in done.items():
        if "cands" in v and k in by_key:
            best, how = decide(by_key[k], v["cands"])
            v.update({"status": "resolved" if best else (how or ("no_query" if v.get("status") == "no_query" else "not_found")),
                      "domain": best, "how": how, "n_candidates": len(v["cands"])})
    dump_json(done, out_path)
    print(json.dumps({"items": len(items), "status": collections.Counter(v["status"] for k, v in done.items() if k in by_key).most_common(),
                      "how": collections.Counter(v.get("how") for k, v in done.items() if k in by_key and v.get("domain")).most_common(),
                      "stats": STATS}, indent=1))


def cmd_contacts_all(run):
    labels = load_json(os.path.join(run, "icp_review", "labels.json"), {})
    u = [f for f in load_json(os.path.join(run, "classified.json")) if f.get("domain") and not f["exclusions"]
         and f["key"] not in labels]
    got = contacts_for([f["domain"] for f in u], os.path.join(run, "qe", "qe_all_title_contacts.json"), title=None)
    firms = [f for f in u if any(title_role_ok(c.get("title"), f["name"], f["domain"]) and c.get("has_email")
                                 for c in got.get(f["domain"]) or [])]
    print(json.dumps({"firms": len(u), "firms_with_new_buyer_contact_with_email": len(firms),
                      "by_tier": collections.Counter(f["tier"] for f in firms), "stats": STATS}))


if __name__ == "__main__":
    cmd, run = sys.argv[1], sys.argv[2]
    os.makedirs(os.path.join(run, "qe"), exist_ok=True)
    {"pull": cmd_pull, "contacts": cmd_contacts, "resolve": cmd_resolve, "signals": cmd_signals,
     "contacts-all": cmd_contacts_all}[cmd](run)
