"""Step 1b gap fill: Form D filings newer than the latest quarterly SEC Form D data set (free, public EDGAR).

Usage: python3 -I pe_edgar_d.py <out.jsonl> <form.YYYYMMDD.idx> [...]

Reads EDGAR daily form indexes, fetches primary_doc.xml for every D and D/A filing (rate limited to 8 requests/second, SEC
fair-access limit is 10), and appends one JSON line per filing whose fund type is "Private Equity Fund":
{accession, filing_date, form, cik, issuer, state, city, phone, industry_group, fund_type, is_amendment,
 total_offering, total_sold, related:[{first, middle, last, rel:[...], clarification}]}.
Resumable: accessions already in out.jsonl (or in out.jsonl.seen) are skipped. Generic User-Agent; no contact details sent.
"""
import concurrent.futures as cf
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

OUT, IDX = sys.argv[1], sys.argv[2:]
UA = "SalesPipelineResearch research@example.org"
LOCK = threading.Lock()
RATE = 8.0
_next = [time.time()]


def throttle():
    with LOCK:
        now = time.time()
        wait = _next[0] - now
        _next[0] = max(now, _next[0]) + 1.0 / RATE
    if wait > 0:
        time.sleep(wait)


def fetch(url):
    for attempt in range(5):
        throttle()
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            time.sleep(3 * (attempt + 1))
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            time.sleep(3 * (attempt + 1))
    return None


def strip_ns(root):
    for el in root.iter():
        if "}" in el.tag:
            el.tag = el.tag.split("}", 1)[1]
    return root


def txt(el, path):
    x = el.find(path)
    return (x.text or "").strip() if x is not None and x.text else ""


def parse(xml_bytes):
    root = strip_ns(ET.fromstring(xml_bytes))
    pi = root.find("primaryIssuer")
    od = root.find("offeringData")
    if pi is None or od is None:
        return None
    rel = []
    for rp in root.findall("relatedPersonsList/relatedPersonInfo"):
        rel.append({"first": txt(rp, "relatedPersonName/firstName"), "middle": txt(rp, "relatedPersonName/middleName"),
                    "last": txt(rp, "relatedPersonName/lastName"),
                    "rel": [(r.text or "").strip() for r in rp.findall("relatedPersonRelationshipList/relationship")],
                    "clarification": txt(rp, "relationshipClarification")})
    return {"cik": txt(pi, "cik"), "issuer": txt(pi, "entityName"), "state": txt(pi, "issuerAddress/stateOrCountry"),
            "city": txt(pi, "issuerAddress/city"), "phone": txt(pi, "issuerPhoneNumber"),
            "industry_group": txt(od, "industryGroup/industryGroupType"),
            "fund_type": txt(od, "industryGroup/investmentFundInfo/investmentFundType"),
            "is_amendment": txt(od, "typeOfFiling/newOrAmendment/isAmendment"),
            "total_offering": txt(od, "offeringSalesAmounts/totalOfferingAmount"),
            "total_sold": txt(od, "offeringSalesAmounts/totalAmountSold"), "related": rel}


def rows():
    for p in IDX:
        for line in open(p, encoding="latin-1"):
            m = re.match(r"^(D|D/A)\s{2,}(.+?)\s{2,}(\d+)\s+(\d{8})\s+(edgar/data/\S+\.txt)", line)
            if m:
                form, _, cik, date, fn = m.groups()
                acc = os.path.basename(fn)[:-4]
                yield {"form": form, "cik": cik, "filing_date": f"{date[:4]}-{date[4:6]}-{date[6:]}", "accession": acc}


def work(r):
    url = f"https://www.sec.gov/Archives/edgar/data/{int(r['cik'])}/{r['accession'].replace('-', '')}/primary_doc.xml"
    b = fetch(url)
    if not b:
        return r, None, "missing"
    try:
        d = parse(b)
    except ET.ParseError:
        return r, None, "bad_xml"
    return r, d, "ok"


def main():
    seen = set()
    for p in (OUT, OUT + ".seen"):
        if os.path.exists(p):
            for line in open(p):
                line = line.strip()
                if line:
                    seen.add(json.loads(line)["accession"] if line.startswith("{") else line)
    todo = [r for r in rows() if r["accession"] not in seen]
    print(f"todo {len(todo)} (already seen {len(seen)})", flush=True)
    stats = {"ok": 0, "missing": 0, "bad_xml": 0, "pe": 0}
    with open(OUT, "a") as out, open(OUT + ".seen", "a") as sn, cf.ThreadPoolExecutor(6) as ex:
        for i, (r, d, st) in enumerate(ex.map(work, todo), 1):
            stats[st] += 1
            if d and d["fund_type"].lower() == "private equity fund":
                stats["pe"] += 1
                out.write(json.dumps(dict(r, **d)) + "\n")
            if st == "ok" or st == "bad_xml":
                sn.write(r["accession"] + "\n")
            if i % 500 == 0:
                out.flush()
                sn.flush()
                print(i, stats, flush=True)
    print("done", stats, flush=True)


if __name__ == "__main__":
    main()
