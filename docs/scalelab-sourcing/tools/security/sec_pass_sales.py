"""Security pilot demand check, part 2 (free): which gate PASSES posted their own sales / business-development roles since
2026-06-01 (GetLeads search_jobs, company_domain + job_functions ["Sales & Business Development"], group_by none), read
from helper transcripts. A firm hiring its own BD / sales staff is trying to grow new business: a demand signal for
booked meetings.

Usage: python3 -I sec_pass_sales.py <run> <transcript|dir> [...]
Prints counts and posting titles by company name (no people).
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "insurance"))
from transcripts import calls  # noqa: E402

SALES_TITLE = re.compile(r"(?i)sales|business development|account executive|\bbdr\b|\bsdr\b|growth|client development|account manager")


def main():
    run = sys.argv[1]
    dec = {d["domain"]: d for d in json.load(open(os.path.join(run, "icp_decisions.json")))}
    passes = {d for d, r in dec.items() if r["decision"] == "PASS"}
    seen, hits = set(), {}
    for inp, res in calls(sys.argv[2:], "search_jobs"):
        d = (inp.get("company_domain") or "").lower()
        if d not in passes or inp.get("job_functions") != ["Sales & Business Development"] or not isinstance(res.get("data"), list):
            continue
        seen.add(d)
        titles = [r.get("title") for r in res["data"] if r.get("title")]
        if titles:
            hits[d] = titles
    real = {d: t for d, t in hits.items() if any(SALES_TITLE.search(x) for x in t)}
    print(json.dumps({"passes": len(passes), "checked": len(seen), "with_sales_function_posting": len(hits),
                      "with_sales_or_bd_title": len(real),
                      "examples": [(dec[d]["company_name"], t[:3]) for d, t in list(real.items())[:12]]}, indent=1))


if __name__ == "__main__":
    main()
