"""Commercial roofing: read finished GetLeads email-validation jobs into <run>/verification.json. Free (the job was paid
when the CSV was uploaded: $0.0005 per address from the GetLeads wallet; owner authorization 2026-12-05).

Usage: python3 -I roof_verify_ingest.py <run> <job_id> [<job_id> ...]

Polls GET https://app.getleads.io/api/v1/email/validate/bulk/<job_id> (auth is injected by the proxy) until the job is
completed or failed, downloads the result CSV from download_url, and merges one record per email:
{validity, is_domain_catchall, is_disposable, is_consumer, validated_at, job_id}. Prints counts only, never emails.
"""
import csv
import io
import json
import os
import sys
import time
import urllib.request

RUN, JOBS = sys.argv[1], sys.argv[2:]
BASE = "https://app.getleads.io/api/v1/email/validate/bulk/"


def get(url, raw=False):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"Accept": "*/*"}), timeout=120) as r:
        b = r.read()
    return b.decode("utf-8", "ignore") if raw else json.loads(b)


def truthy(v):
    return str(v).strip().lower() in ("true", "1", "yes", "t")


def main():
    path = os.path.join(RUN, "verification.json")
    ver = json.load(open(path)) if os.path.exists(path) else {}
    summary = {}
    for job in JOBS:
        for _ in range(240):
            st = get(BASE + job)
            if st.get("job_status") in ("completed", "failed"):
                break
            time.sleep(15)
        if st.get("job_status") != "completed":
            raise SystemExit(f"job {job}: status {st.get('job_status')} (fail closed, nothing merged)")
        url = st.get("download_url") or (st.get("result") or {}).get("download_url")
        if not url:
            raise SystemExit(f"job {job}: completed but no download_url; keys {sorted(st)}")
        rows = list(csv.DictReader(io.StringIO(get(url, raw=True))))
        counts = {}
        for r in rows:
            e = (r.get("email") or "").strip().lower()
            if not e:
                continue
            rec = {"validity": (r.get("validity") or r.get("result") or "").strip().lower(),
                   "is_domain_catchall": truthy(r.get("is_domain_catchall")), "is_disposable": truthy(r.get("is_disposable")),
                   "is_consumer": truthy(r.get("is_consumer")), "validated_at": r.get("validated_at"), "job_id": job}
            ver[e] = rec
            k = rec["validity"] + ("+catchall" if rec["is_domain_catchall"] else "")
            counts[k] = counts.get(k, 0) + 1
        summary[job] = {"rows": len(rows), "counts": counts, "cost_usd": st.get("cost_usd"), "skipped_for_wallet": st.get("skipped_for_wallet")}
    json.dump(ver, open(path, "w"), indent=1)
    print(json.dumps({"jobs": summary, "verification_records": len(ver)}, indent=1))


if __name__ == "__main__":
    main()
