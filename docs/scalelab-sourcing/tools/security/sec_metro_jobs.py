"""Security pilot fulfilment signal (a), free: NON-security employers posting in-house security officer / guard / loss
prevention / security supervisor jobs in the last 30 days in a metro (outsourcing prospects for a guard company).

Input: GetLeads search_jobs posting-level results (group_by none; title_keywords security+officer, security+guard,
loss+prevention, security+supervisor; city + region TX/OH/AZ; posted since 2026-11-03), read from helper transcripts
(insurance/transcripts.calls, which follows results saved to files).

Rules (code, no judgement):
  - the posting location must contain the metro's state and one of the metro's cities (geo fields when present; the city filter is loose);
  - security providers are removed: a security word in the employer name or domain, or a known platform / franchise;
  - staffing / recruiting firms are removed;
  - postings from one multi-community senior-living ATS (LCS, location tags unreliable) collapse into one employer;
  - public bodies (city, county, state, school, university, federal) are kept but counted separately (they buy by tender).
Usage: python3 -I sec_metro_jobs.py <run> <transcript|dir> [...]
Writes <run>/fulfilment/metro_inhouse_security.json (private) and prints counts and 5 examples per metro.
"""
import collections
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "insurance"))
from sec_config import FRANCHISES, PLATFORMS  # noqa: E402
from transcripts import calls  # noqa: E402

METROS = {
    "Dallas": {"region": "TX", "cities": r"dallas|irving|plano|garland|mesquite|richardson|carrollton|grand prairie|addison|farmers branch|coppell|lewisville|frisco|arlington|denton|mckinney|allen|grapevine|desoto|lancaster|duncanville|rowlett|euless|fort worth"},
    "Columbus": {"region": "OH", "cities": r"columbus|westerville|dublin|hilliard|grove city|reynoldsburg|gahanna|worthington|grandview|upper arlington|groveport|obetz|new albany|whitehall|lockbourne|canal winchester|pickerington|delaware|lewis center|marysville"},
    "Phoenix": {"region": "AZ", "cities": r"phoenix|tempe|mesa|scottsdale|chandler|glendale|gilbert|peoria|goodyear|avondale|tolleson|surprise|buckeye|laveen|paradise valley"},
}
STATE_NAMES = {"TX": "texas", "OH": "ohio", "AZ": "arizona"}
SECURITY = re.compile(r"(?i)secur|guard|patrol|protect|sentry|sentinel|watchm|defen[sc]e|investigat|\bswat\b|tactical|vigilant|secret service|apd\b|loss prevention services|dunbar|crowd management|armored|allied|^signal\b|signal of|crime detection|intelligence inc|event services|continuitygs|\bvss\b|^archer$|^lookout$|^tier one$|\bprotective\b|"
                      + "|".join(PLATFORMS.values()) + "|" + "|".join(FRANCHISES.values()))
STAFFING = re.compile(r"(?i)staff|recruit|placement|personnel|talent|employment|temps?\b|workforce|labor ready|hire|manpower|aerotek|"
                      r"randstad|adecco|kelly services|insight global|robert half|express employment|people ?ready|jobot|appleone")
PUBLIC = re.compile(r"(?i)\b(city of|county|state of|department|school|district|university|college|federal|government|authority|"
                    r"municipal|transit|public|u\.s\.|veterans affairs)\b")


def first_url(r):
    ju = r.get("job_urls")
    if isinstance(ju, dict):
        ju = list(ju.values())
    return r.get("linkedin_job_url") or ((ju or [None])[0] if isinstance(ju, list) else None)


def main():
    run = sys.argv[1]
    seen_post = set()
    per = {m: collections.OrderedDict() for m in METROS}
    stats = collections.Counter()
    for inp, res in calls(sys.argv[2:], "search_jobs"):
        if inp.get("group_by") not in (None, "none") or not isinstance(res.get("data"), list):
            continue
        metro = next((m for m, v in METROS.items() if (inp.get("city") or "").lower() == m.lower() and inp.get("region") == v["region"]), None)
        if not metro:
            continue
        q = "+".join(inp.get("title_keywords") or [])
        for r in res["data"]:
            key = first_url(r) or (r.get("title"), r.get("company_name"), r.get("location"))
            if str(key) in seen_post:
                continue
            seen_post.add(str(key))
            stats[metro + ":postings"] += 1
            loc = (r.get("location") or "").lower()
            v = METROS[metro]
            st = (r.get("geo_admin_district") or "").upper()
            city = (r.get("geo_locality") or "").lower() or loc
            state_ok = st == v["region"] if st else (v["region"].lower() in re.split(r"[,\s]+", loc) or STATE_NAMES[v["region"]] in loc)
            if not (state_ok and re.search(v["cities"], city)):
                stats[metro + ":outside_metro"] += 1
                continue
            name = (r.get("company_name") or "").strip()
            dom = (r.get("company_domain") or "").lower().removeprefix("www.")
            if not name and not dom:
                stats[metro + ":no_employer"] += 1
                continue
            if SECURITY.search(name + " " + dom):
                stats[metro + ":security_provider"] += 1
                continue
            if STAFFING.search(name + " " + dom):
                stats[metro + ":staffing"] += 1
                continue
            # one senior-living operator posts many out-of-state communities through one ATS, all tagged with the metro: one employer
            if "eexs.fa.us2.oraclecloud.com" in str(first_url(r) or "") or name.lower() == "lcs":
                name, dom = "LCS (senior living; multi-community ATS, locations unreliable)", "lcs-ats"
            k = dom or name.lower()
            e = per[metro].setdefault(k, {"employer": name, "domain": dom, "public": bool(PUBLIC.search(name)), "postings": 0, "queries": [],
                                          "example": None})
            e["postings"] += 1
            if q not in e["queries"]:
                e["queries"].append(q)
            if not e["example"]:
                e["example"] = {"title": r.get("title"), "location": r.get("location"), "posted_at": r.get("posted_at"),
                                "url": first_url(r)}
    out = {m: list(v.values()) for m, v in per.items()}
    os.makedirs(os.path.join(run, "fulfilment"), exist_ok=True)
    json.dump(out, open(os.path.join(run, "fulfilment", "metro_inhouse_security.json"), "w"), indent=1)
    summary = {}
    for m, rows in out.items():
        priv = [e for e in rows if not e["public"]]
        priv.sort(key=lambda e: -e["postings"])
        norm = {re.sub(r"\b(inc|llc|lp|corp|corporation|company|companies|the|international|hotels?|resorts?|&)\b|[^a-z ]", "", e["employer"].lower()).split()[0]
                if re.sub(r"[^a-z ]", "", e["employer"].lower()).split() else e["employer"] for e in priv}
        summary[m] = {"private_employers_distinct_names": len(norm),"postings_returned": stats[m + ":postings"], "outside_metro": stats[m + ":outside_metro"],
                      "security_provider_postings": stats[m + ":security_provider"], "staffing_postings": stats[m + ":staffing"],
                      "employers_non_security": len(rows), "of_which_private": len(priv), "of_which_public": len(rows) - len(priv),
                      "examples": [{"employer": e["employer"], "postings": e["postings"], **e["example"]} for e in priv[:5]]}
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main()
