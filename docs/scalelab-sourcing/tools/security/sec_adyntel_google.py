"""Security final pass: Google ad lookups with text extraction for current advertisers. USES ADYNTEL CREDITS.

Usage: python3 -I sec_adyntel_google.py <run> --floor-balance N --order @domains.json [--window-days 30] [--run-date YYYY-MM-DD]

Why: on the 2026-12-05 checkpoint (67 firms, Google + Meta) Adyntel charged every Google request (empty or not) and only
Meta's 204 "no content" answers were free: 99 credits for 67 firms. Google held 21 of the 23 firms with ads; Meta 2.
Google ads only carry their text with extract-text (2 credits per call), and the scorer needs the text to classify an ad.
So, per domain in --order:
  1. Google lookup (1 credit) unless <run>/ads/<domain>.google.json exists;
  2. if any ad was seen within --window-days of the run date, a Google extract-text call (2 credits) unless
     <run>/ads/<domain>.google.text.json exists. Stale advertisers are not extracted (they cannot earn ad points).
Hard cap: stops before any request that could take the Adyntel balance below --floor-balance. The real balance is read
at the start and every 20 requests; between reads the script assumes every request costs its full price.
Credentials: ADYNTEL_EMAIL / ADYNTEL_API_KEY, sent in the JSON body, never printed. Appends to <run>/adyntel_ledger.jsonl.
"""
import datetime
import json
import os
import sys
import time
import urllib.error
import urllib.request

RUN, args = sys.argv[1], sys.argv[2:]
FLOOR = int(args[args.index("--floor-balance") + 1])
ORDER = json.load(open(args[args.index("--order") + 1].lstrip("@")))
WIN = int(args[args.index("--window-days") + 1]) if "--window-days" in args else 30
TODAY = datetime.date.fromisoformat(args[args.index("--run-date") + 1]) if "--run-date" in args else datetime.date.today()
E, K = os.environ.get("ADYNTEL_EMAIL"), os.environ.get("ADYNTEL_API_KEY")
if not E or not K:
    raise SystemExit("Adyntel credentials missing - fail closed")
ADS = os.path.join(RUN, "ads")
LEDGER = os.path.join(RUN, "adyntel_ledger.jsonl")
os.makedirs(ADS, exist_ok=True)


def post(path, extra, timeout=150):
    req = urllib.request.Request("https://api.adyntel.com/" + path, data=json.dumps({"email": E, "api_key": K, **extra}).encode(),
                                 method="POST", headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        txt = e.read()[:500]
        try:
            return e.code, json.loads(txt)
        except ValueError:
            return e.code, {"error_text": txt.decode(errors="ignore")}
    except (urllib.error.URLError, TimeoutError) as e:
        return 0, {"error_text": str(e)[:200]}


def balance():
    st, b = post("credits_check", {}, timeout=30)
    if st != 200:
        raise SystemExit(f"credits_check HTTP {st} - fail closed")
    return b["current_credits"]


def current(ads):
    for a in ads or []:
        try:
            if (TODAY - datetime.date.fromisoformat(str(a.get("last_seen"))[:10])).days <= WIN:
                return True
        except ValueError:
            continue
    return False


def main():
    bal = start = balance()
    since_check, n_req = 0, 0
    print("balance_start", start, "floor", FLOOR, "domains", len(ORDER), flush=True)
    for d in ORDER:
        for kind in ("google", "google.text"):
            out = os.path.join(ADS, f"{d}.{kind}.json")
            if os.path.exists(out):
                continue
            if kind == "google.text":
                g = json.load(open(os.path.join(ADS, f"{d}.google.json"))).get("response") or {}
                if not current(g.get("ads")):
                    break
            cost = 2 if kind == "google.text" else 1
            if since_check >= 20:
                bal, since_check = balance(), 0
            if bal - cost < FLOOR:
                end = balance()
                print("FLOOR REACHED - stopping; balance", end, "spent_this_run", start - end, flush=True)
                return
            extra = {"company_domain": d, "country_code": "US"}
            if kind == "google.text":
                extra["extract-text"] = True
            t0 = time.time()
            st, res = post("google", extra)
            if st == 0 or st >= 500:  # transport or server error: one retry, then record and move on
                time.sleep(5)
                st, res = post("google", extra)
            bal -= cost if st not in (204, 400, 401, 402, 422) else 0
            since_check += 1
            n_req += 1
            json.dump({"status": st, "request": extra, "observed_at": TODAY.isoformat(), "response": res}, open(out, "w"))
            ads = (res or {}).get("processed_ads" if kind == "google.text" else "ads") if isinstance(res, dict) else None
            with open(LEDGER, "a") as f:
                f.write(json.dumps({"domain": d, "platform": kind, "status": st, "credits_charged_est": cost if st == 200 else 0,
                                    "ads_returned": len(ads) if isinstance(ads, list) else None,
                                    "secs": round(time.time() - t0, 1)}) + "\n")
            if st != 200:
                break
    end = balance()
    print("done; requests", n_req, "balance", end, "spent_this_run", start - end, flush=True)


if __name__ == "__main__":
    main()
