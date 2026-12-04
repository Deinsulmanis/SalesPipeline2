"""Security QuickEnrich grow run, Step 2: build a re-gate run for the new (not-in-sweep) 2026-12-04 HOLDs. Free.

Usage: python3 -I qe_regate_build.py <grow_run> <test_run>
  <grow_run>/hold_new.json      {unreadable|not_shown|identity|ownership: [domain]}, new firms only
  <grow_run>/sitecache2/        sec_deep.js crawl: homepage (longer wait) + best services link + best about link
  <grow_run>/acquirer_review.json  ownership news check for the "ownership" holds
Writes <grow_run>/regate/: companies.json, sitecache/ (evidence), jev_icp/ (cached answers reused for the ownership
holds only, so they are decided by the news check without a new Jev request), acquirer_review.json, manual_review.json.
Then run: V4_JEV_BUDGET_USD=<cap> python3 -I sec_gate.py <grow_run>/regate

Evidence per group:
  unreadable  the sec_deep pages (longer wait)
  not_shown   the sec_deep pages (homepage + services / about) when they hold >= 800 chars, else the old crawl
  ownership   the old crawl and cached Jev answers; the news check decides
"""
import json
import os
import shutil
import sys

G, T = sys.argv[1], sys.argv[2]
R = os.path.join(G, "regate")
for sub in ("sitecache", "jev_icp"):
    os.makedirs(os.path.join(R, sub), exist_ok=True)


def chars(path):
    if not os.path.exists(path):
        return 0
    return sum(len(p.get("text") or "") for p in json.load(open(path)).get("pages", []))


def main():
    hold = json.load(open(os.path.join(G, "hold_new.json")))
    comps = {c["domain"]: c for c in json.load(open(os.path.join(T, "companies.json")))}
    out, used = [], {"unreadable_new_crawl": 0, "not_shown_new_crawl": 0, "not_shown_old_crawl": 0, "ownership_cached": 0}
    for grp in ("unreadable", "not_shown", "ownership"):
        for d in hold[grp]:
            c = dict(comps[d], regate_group=grp)
            out.append(c)
            new, old = os.path.join(G, "sitecache2", d + ".json"), os.path.join(T, "sitecache", d + ".json")
            dst = os.path.join(R, "sitecache", d + ".json")
            if grp == "ownership":
                shutil.copy(old, dst)
                jc = os.path.join(T, "jev_icp", d + ".json")
                if os.path.exists(jc):
                    shutil.copy(jc, os.path.join(R, "jev_icp", d + ".json"))
                used["ownership_cached"] += 1
            elif grp == "unreadable":
                shutil.copy(new if os.path.exists(new) else old, dst)
                used["unreadable_new_crawl"] += 1
            else:
                if chars(new) >= 800:
                    shutil.copy(new, dst)
                    used["not_shown_new_crawl"] += 1
                else:
                    shutil.copy(old, dst)
                    used["not_shown_old_crawl"] += 1
    json.dump(out, open(os.path.join(R, "companies.json"), "w"), indent=1)
    for f in ("acquirer_review.json", "manual_review.json"):
        if os.path.exists(os.path.join(G, f)):
            shutil.copy(os.path.join(G, f), os.path.join(R, f))
    print(json.dumps({"firms": len(out), **used}))


if __name__ == "__main__":
    main()
