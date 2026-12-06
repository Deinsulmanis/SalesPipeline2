#!/usr/bin/env python3
"""Firecrawl Alexandria connectivity test + CSLB workers' comp field check (2026-12-06).

Runs Alexandria capabilities over Firecrawl's REST API:
  POST https://api.firecrawl.dev/v2/scrape
  Authorization: Bearer <key>, x-request-id: <uuid>
  {"alexandria": {"provider": ..., "capability": ..., "options": {...}}}
Docs: https://docs.firecrawl.dev/features/alexandria and the v2 OpenAPI spec
(https://docs.firecrawl.dev/api-reference/v2-openapi.json, schema AlexandriaCall).

Steps:
  a) 1 call  cslb-ca-gov licenses/find_contractors_by_location (city, classification C-39)
  b) 10 calls cslb-ca-gov licenses/get_license on a seeded random sample of (a)

Credit guard: stops before any call that could take the running total past
CREDIT_CAP, assuming each call costs at least PRICE_PER_CALL. The total is the sum
of creditsCost from each response.

Raw responses (business names, addresses, phones, policy numbers) go to
runs-private/ only. stdout prints counts and yes/no field presence, nothing else.
The key is read from FIRECRAWL_API_KEY or FIRE_CRAWL_API_KEY and is never printed.
"""
import json
import os
import random
import sys
import time
import uuid

import requests

ENDPOINT = "https://api.firecrawl.dev/v2/scrape"
PROVIDER = "cslb-ca-gov"
CITY = "Sacramento"
CLASSIFICATION = "C-39"  # Roofing
SAMPLE_SIZE = 10
SEED = 20261206
PRICE_PER_CALL = 5
CREDIT_CAP = 55  # this test's plan; the run's hard cap is 60
OUT_DIR = os.path.join("runs-private", "firecrawl-test-2026-12-06")
RAW_PATH = os.path.join(OUT_DIR, "cslb_raw.json")


def api_key():
    for name in ("FIRECRAWL_API_KEY", "FIRE_CRAWL_API_KEY"):
        if os.environ.get(name):
            return name, os.environ[name]
    return None, None


class Runner:
    def __init__(self, key):
        self.key = key
        self.spent = 0  # sum of creditsCost reported
        self.guard = 0  # same, but counts PRICE_PER_CALL when a response reports no cost
        self.calls = []

    def call(self, capability, options):
        if self.guard + PRICE_PER_CALL > CREDIT_CAP:
            raise SystemExit(f"STOP: next call would pass the {CREDIT_CAP}-credit cap (counted {self.guard})")
        body = {"alexandria": {"provider": PROVIDER, "capability": capability, "options": options}}
        for attempt in (1, 2):
            request_id = str(uuid.uuid4())
            started = time.time()
            resp = self._post(body, request_id)
            # 429 = Firecrawl's per-minute request limit; nothing executes or is charged.
            # Wait the time it names and retry once.
            if resp.status_code == 429 and attempt == 1:
                try:
                    wait = int(resp.json().get("retry_after_seconds") or 60)
                except ValueError:
                    wait = 60
                self.calls.append({"request_id": request_id, "request": body, "http_status": 429,
                                   "creditsCost": None, "response": resp.text[:1000], "retried_after_s": wait + 2})
                time.sleep(wait + 2)
                continue
            break
        return self._record(body, request_id, started, resp)

    def _post(self, body, request_id):
        return requests.post(
            ENDPOINT,
            headers={
                "Authorization": f"Bearer {self.key}",
                "Content-Type": "application/json",
                "x-request-id": request_id,
            },
            json=body,
            timeout=120,
        )

    def _record(self, body, request_id, started, resp):
        try:
            payload = resp.json()
        except ValueError:
            payload = {"non_json_body": resp.text[:2000]}
        data = payload.get("data") if isinstance(payload, dict) else None
        cost = (data or {}).get("creditsCost") if isinstance(data, dict) else None
        self.spent += cost or 0
        self.guard += cost if cost is not None else PRICE_PER_CALL
        self.calls.append({
            "request_id": request_id,
            "request": body,
            "http_status": resp.status_code,
            "elapsed_s": round(time.time() - started, 2),
            "creditsCost": cost,
            "response": payload,
        })
        self.save()
        result = None
        if isinstance(data, dict) and data.get("alexandria"):
            result = data["alexandria"][0]
        return resp.status_code, cost, result, payload

    def save(self):
        os.makedirs(OUT_DIR, exist_ok=True)
        with open(RAW_PATH, "w") as f:
            json.dump({"endpoint": ENDPOINT, "credits_charged_total": self.spent, "calls": self.calls}, f, indent=1)


def filled(v):
    return v not in (None, "", [], {})


def license_fields(rec):
    wc = rec.get("workers_comp") or {}
    wc_text = (wc.get("text") or "").lower()
    bonds = rec.get("bonds") or []
    return {
        "license status": filled(rec.get("status_text")) or rec.get("status_is_active") is not None,
        "classifications": filled(rec.get("classifications")),
        "issue / expiry dates": filled(rec.get("issue_date")) and filled(rec.get("expire_date")),
        "bond info": any(filled(b.get("surety")) or filled(b.get("bond_number")) for b in bonds),
        "workers' comp carrier": filled(wc.get("carrier")),
        "workers' comp policy number": filled(wc.get("policy_number")),
        "workers' comp effective date": filled(wc.get("effective_date")),
        "workers' comp EXPIRATION date": filled(wc.get("expire_date")),
        "exemption flag": "exempt" in wc_text,
    }


def main():
    name, key = api_key()
    if not key:
        raise SystemExit("STOP: no Firecrawl API key in FIRECRAWL_API_KEY or FIRE_CRAWL_API_KEY")
    print(f"key variable: {name} (value not printed)")
    run = Runner(key)

    status, cost, res, payload = run.call(
        "licenses/find_contractors_by_location", {"city": CITY, "classification": CLASSIFICATION}
    )
    print(f"(a) find_contractors_by_location: HTTP {status}, creditsCost {cost}")
    if status != 200 or not res or res.get("error"):
        err = (res or {}).get("error") if res else (payload.get("error") if isinstance(payload, dict) else None)
        raise SystemExit(f"STOP: location search failed: {json.dumps(err)[:500]}")
    out = res.get("data") or {}
    rows = out.get("contractors") or []
    print(f"    board count={out.get('count')}, rows returned={len(rows)}")
    keys = sorted({k for r in rows for k in r})
    print(f"    fields per row: {keys}")
    print(f"    top-level fields: {sorted(out)}")

    licenses = sorted({str(r.get("license_number")) for r in rows if r.get("license_number")})
    sample = random.Random(SEED).sample(licenses, min(SAMPLE_SIZE, len(licenses)))

    table = []
    for i, lic in enumerate(sample, 1):
        status, cost, res, payload = run.call("licenses/get_license", {"license_number": lic})
        ok = status == 200 and res and not res.get("error")
        fields = license_fields(res.get("data") or {}) if ok else None
        table.append({"n": i, "http": status, "creditsCost": cost, "ok": bool(ok), "fields": fields,
                      "error_code": None if ok else ((res or {}).get("error") or {}).get("code")})
        print(f"(b{i}) get_license: HTTP {status}, creditsCost {cost}, ok={bool(ok)}")

    ok_rows = [t for t in table if t["ok"]]
    print("\nfield fill across successful get_license records:")
    summary = {}
    if ok_rows:
        for f in ok_rows[0]["fields"]:
            n = sum(1 for t in ok_rows if t["fields"][f])
            summary[f] = {"filled": n, "of": len(ok_rows), "pct": round(100 * n / len(ok_rows))}
            print(f"  {f}: {n}/{len(ok_rows)} ({summary[f]['pct']}%)")
    print(f"\ncredits charged: {run.spent} (projected {PRICE_PER_CALL * (1 + len(sample))})")

    with open(os.path.join(OUT_DIR, "summary.json"), "w") as f:
        json.dump({
            "location_search": {"board_count": out.get("count"), "rows_returned": len(rows), "row_fields": keys},
            "sample_seed": SEED, "sample_size": len(sample),
            "per_record": table, "fill": summary, "credits_charged": run.spent,
        }, f, indent=1)
    return 0


if __name__ == "__main__":
    sys.exit(main())
