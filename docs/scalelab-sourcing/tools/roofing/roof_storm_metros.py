"""Commercial roofing pilot: pick the 3 US metros with the most recent hail / severe-wind reports (B6). Free.

Usage: python3 -I roof_storm_metros.py <run> [--days 180]
Downloads NOAA SPC daily storm-report CSVs (https://www.spc.noaa.gov/climo/reports/YYMMDD_rpts_hail.csv and _wind.csv)
for the last --days days before the run date, assigns each report to the nearest of 50 large metros within 60 miles,
and ranks metros by hail reports (wind as tie-break). Writes <run>/storm_metros.json (counts only).
"""
import csv
import datetime
import io
import json
import math
import os
import sys
import time
import urllib.error
import urllib.request

RUN = sys.argv[1]
DAYS = int(sys.argv[sys.argv.index("--days") + 1]) if "--days" in sys.argv else 180
RUN_DAY = datetime.date.fromisoformat(os.environ.get("V4_RUN_DATE") or datetime.date.today().isoformat())
METROS = {  # name: (lat, lon, GetLeads city filter terms)
    "New York": (40.71, -74.01), "Los Angeles": (34.05, -118.24), "Chicago": (41.88, -87.63), "Dallas-Fort Worth": (32.82, -97.05),
    "Houston": (29.76, -95.37), "Washington DC": (38.91, -77.04), "Philadelphia": (39.95, -75.17), "Miami": (25.76, -80.19),
    "Atlanta": (33.75, -84.39), "Boston": (42.36, -71.06), "Phoenix": (33.45, -112.07), "San Francisco": (37.77, -122.42),
    "Riverside": (33.95, -117.40), "Detroit": (42.33, -83.05), "Seattle": (47.61, -122.33), "Minneapolis": (44.98, -93.27),
    "San Diego": (32.72, -117.16), "Tampa": (27.95, -82.46), "Denver": (39.74, -104.99), "St. Louis": (38.63, -90.20),
    "Baltimore": (39.29, -76.61), "Orlando": (28.54, -81.38), "Charlotte": (35.23, -80.84), "San Antonio": (29.42, -98.49),
    "Portland": (45.52, -122.68), "Sacramento": (38.58, -121.49), "Pittsburgh": (40.44, -79.99), "Austin": (30.27, -97.74),
    "Las Vegas": (36.17, -115.14), "Cincinnati": (39.10, -84.51), "Kansas City": (39.10, -94.58), "Columbus": (39.96, -83.00),
    "Indianapolis": (39.77, -86.16), "Cleveland": (41.50, -81.69), "Nashville": (36.16, -86.78), "Virginia Beach": (36.85, -75.98),
    "Milwaukee": (43.04, -87.91), "Jacksonville": (30.33, -81.66), "Oklahoma City": (35.47, -97.52), "Raleigh": (35.78, -78.64),
    "Memphis": (35.15, -90.05), "Louisville": (38.25, -85.76), "Richmond": (37.54, -77.44), "New Orleans": (29.95, -90.07),
    "Salt Lake City": (40.76, -111.89), "Birmingham": (33.52, -86.80), "Omaha": (41.26, -95.93), "Tulsa": (36.15, -95.99),
    "Wichita": (37.69, -97.34), "Albuquerque": (35.08, -106.65),
}


def miles(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 3958.8 * 2 * math.asin(math.sqrt(h))


def get(url):
    for attempt in range(3):
        try:
            return urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "research-script"}), timeout=60).read().decode("utf-8", "ignore")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return ""
            time.sleep(3)
        except (urllib.error.URLError, TimeoutError):
            time.sleep(3)
    raise SystemExit(f"NOAA fetch failed: {url}")


def main():
    counts = {m: {"hail": 0, "hail_1in_plus": 0, "wind": 0, "last_report": None} for m in METROS}
    days_ok = 0
    for i in range(1, DAYS + 1):
        day = RUN_DAY - datetime.timedelta(days=i)
        ok = False
        for kind in ("hail", "wind"):
            txt = get(f"https://www.spc.noaa.gov/climo/reports/{day.strftime('%y%m%d')}_rpts_{kind}.csv")
            if not txt:
                continue
            ok = True
            for r in csv.DictReader(io.StringIO(txt)):
                try:
                    pt = (float(r["Lat"]), float(r["Lon"]))
                except (KeyError, ValueError):
                    continue
                m, d = min(((m, miles(pt, xy)) for m, xy in METROS.items()), key=lambda x: x[1])
                if d > 60:
                    continue
                c = counts[m]
                c[kind] += 1
                if kind == "hail":
                    try:
                        c["hail_1in_plus"] += int(r.get("Size") or 0) >= 100
                    except ValueError:
                        pass
                c["last_report"] = max(c["last_report"] or "", day.isoformat())
        days_ok += ok
    rank = sorted(counts.items(), key=lambda kv: (kv[1]["hail"], kv[1]["wind"]), reverse=True)
    out = {"window": f"{(RUN_DAY - datetime.timedelta(days=DAYS)).isoformat()}..{(RUN_DAY - datetime.timedelta(days=1)).isoformat()}",
           "days_with_files": days_ok, "top10": [dict(metro=m, **c) for m, c in rank[:10]], "picked": [m for m, _ in rank[:3]]}
    json.dump(out, open(os.path.join(RUN, "storm_metros.json"), "w"), indent=1)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
