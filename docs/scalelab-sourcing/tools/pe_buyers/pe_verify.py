"""GetLeads email verification for revealed emails. PAID: $0.0005 per address from the GetLeads wallet (owner approval only).

Usage:
  python3 -I pe_verify.py <run> quote  <csv>           free quote (POST /api/v1/email/validate/bulk/quote)
  python3 -I pe_verify.py <run> submit <csv> --max-usd <usd>
                                                       uploads the CSV (POST /api/v1/email/validate/bulk) only when the free
                                                       quote is within --max-usd; polls to completion; merges the results
  python3 -I pe_verify.py <run> ingest <job_id> [...]  re-reads finished jobs (free)

Auth for app.getleads.io is injected by the proxy. Emails already in <run>/verification.json are skipped before upload, so an
address is never paid for twice. Merges one record per email into <run>/verification.json:
{validity, is_domain_catchall, is_disposable, is_consumer, validated_at, job_id, status} where status is one of
valid | catch_all | ambiguous | greylisted | invalid | temp_error | disposable | consumer. Prints counts only, never emails.
  python3 -I pe_verify.py <run> recheck --max-usd <usd>   re-verifies greylisted / temp_error addresses (paid)
"""
import csv
import io
import json
import os
import sys
import time
import urllib.request
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pe_lib import dump_json, load_json  # noqa: E402

RUN, CMD = sys.argv[1], sys.argv[2]
A = sys.argv[3:]
BASE = "https://app.getleads.io/api/v1/email/validate/bulk"
HDR = {"Authorization": "Bearer proxy-injected", "Accept": "application/json"}
VPATH = os.path.join(RUN, "verification.json")


def truthy(v):
    return str(v).strip().lower() in ("true", "1", "yes", "t")


def request(url, data=None, ctype=None, raw=False):
    h = dict(HDR)
    if ctype:
        h["Content-Type"] = ctype
    req = urllib.request.Request(url, data=data, headers=h, method="POST" if data is not None else "GET")
    with urllib.request.urlopen(req, timeout=180) as r:
        b = r.read()
    return b.decode("utf-8", "ignore") if raw else json.loads(b)


def multipart(emails):
    boundary = uuid.uuid4().hex
    body = "email\n" + "\n".join(emails) + "\n"
    payload = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"emails.csv\"\r\n"
               f"Content-Type: text/csv\r\n\r\n{body}\r\n--{boundary}--\r\n").encode()
    return payload, f"multipart/form-data; boundary={boundary}"


def new_emails(path):
    ver = load_json(VPATH, {})
    rows = [r["email"].strip().lower() for r in csv.DictReader(open(path)) if (r.get("email") or "").strip()]
    return sorted({e for e in rows if e not in ver})


def status_of(rec):
    if rec["is_disposable"]:
        return "disposable"
    if rec["is_consumer"]:
        return "consumer"
    v = rec["validity"]
    if v == "invalid":
        return "invalid"
    if v in ("temp_error", "unknown", ""):
        return "temp_error"
    if v == "greylisted":
        return "greylisted"  # the server deferred the check: temporary, re-check with `recheck`
    if rec["is_domain_catchall"]:
        return "catch_all"
    return "valid" if v == "valid" else "ambiguous"


def ingest(jobs):
    ver = load_json(VPATH, {})
    summary = {}
    for job in jobs:
        st = {}
        for _ in range(240):
            st = request(f"{BASE}/{job}")
            if st.get("job_status") in ("completed", "failed"):
                break
            time.sleep(15)
        if st.get("job_status") != "completed":
            raise SystemExit(f"job {job}: status {st.get('job_status')} (fail closed, nothing merged)")
        url = st.get("download_url")
        if not url:
            raise SystemExit(f"job {job}: completed but no download_url; keys {sorted(st)}")
        with urllib.request.urlopen(urllib.request.Request(url, headers={"Accept": "*/*"}), timeout=180) as r:
            rows = list(csv.DictReader(io.StringIO(r.read().decode("utf-8", "ignore"))))
        counts = {}
        for r in rows:
            e = (r.get("email") or "").strip().lower()
            if not e:
                continue
            rec = {"validity": (r.get("validity") or r.get("result") or "").strip().lower(),
                   "is_domain_catchall": truthy(r.get("is_domain_catchall")), "is_disposable": truthy(r.get("is_disposable")),
                   "is_consumer": truthy(r.get("is_consumer")), "validated_at": r.get("validated_at"), "job_id": job}
            rec["status"] = status_of(rec)
            ver[e] = rec
            counts[rec["status"]] = counts.get(rec["status"], 0) + 1
        summary[job] = {"rows": len(rows), "status_counts": counts, "charged_usd": st.get("charged_usd"),
                        "rows_billed": st.get("rows_billed"), "rows_temp_error": st.get("rows_temp_error"),
                        "skipped_for_wallet": st.get("skipped_for_wallet")}
    dump_json(ver, VPATH)
    print(json.dumps({"jobs": summary, "verification_records": len(ver)}, indent=1))


def main():
    if CMD == "ingest":
        return ingest(A)
    if CMD == "recheck":
        # re-verify only addresses whose last result was temporary (greylisted / temp_error); results override
        ver = load_json(VPATH, {})
        emails = sorted(e for e, r in ver.items() if r.get("status") in ("greylisted", "temp_error"))
        A[:0] = ["(recheck)"]
    else:
        emails = new_emails(A[0])
    if not emails:
        print(json.dumps({"new_emails": 0}))
        return
    data, ctype = multipart(emails)
    q = request(f"{BASE}/quote", data, ctype)
    print(json.dumps({"new_emails": len(emails), "quote": {k: q.get(k) for k in ("email_count", "will_verify",
                      "skipped_for_wallet", "cost_usd", "wallet_balance_usd", "rate_usd")}}))
    if CMD == "quote":
        return
    if not emails:
        return
    max_usd = float(A[A.index("--max-usd") + 1])
    if float(q.get("cost_usd") or 0) > max_usd or (q.get("skipped_for_wallet") or 0) > 0:
        raise SystemExit(f"quote {q.get('cost_usd')} over --max-usd {max_usd} or wallet short: not submitted")
    data, ctype = multipart(emails)
    job = request(BASE, data, ctype)
    print(json.dumps({k: job.get(k) for k in ("job_id", "job_status", "email_count", "will_verify", "cost_usd",
                                               "wallet_balance_usd", "skipped_for_wallet")}))
    if not job.get("job_id"):
        raise SystemExit("no job_id returned (fail closed)")
    with open(os.path.join(RUN, "reveal", "verify_jobs.txt"), "a") as fh:
        fh.write(job["job_id"] + "\n")
    ingest([job["job_id"]])


if __name__ == "__main__":
    main()
