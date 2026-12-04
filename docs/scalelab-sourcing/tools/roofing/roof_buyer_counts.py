"""Commercial roofing pilot: fulfilment check (B6). How many buyers our roofing clients could be booked with, in the three
storm metros (roof_storm_metros.py). GetLeads free contact counts (0 credits, checked on every response).

Usage: python3 -I roof_buyer_counts.py <run> [metro ...]
Titles: facility / facilities manager, director of facilities, maintenance manager, building engineer, property manager.
Segments: keywords in the employer's LinkedIn About text (company_description): warehouses / distribution / logistics,
manufacturing plants, property management. The LinkedIn industry field is mostly empty on these contacts (Illinois:
13,894 contacts with these titles, only a few hundred with a matching industry), so industry filters undercount; they
are kept as "industry_only" for reference. "all_titles" is the upper bound: the titles in the metro, any employer.
Location: the contact's state plus the metro's main cities. Each cell is counted twice: all contacts and those with a
VALID work email. Segments can overlap (a firm can match two keyword sets). Writes <run>/buyer_counts.json (counts only).
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

RUN = sys.argv[1]
URL = "https://app.getleads.io/api/v1/contacts/search/count"
TITLES = ["Facility Manager", "Facilities Manager", "Director of Facilities", "Facilities Director", "Maintenance Manager",
          "Building Engineer", "Property Manager"]
EXCL = ["Assistant", "Intern", "Former", "Student"]
METROS = {
    "Denver": (["Colorado"], ["Denver", "Aurora", "Lakewood", "Littleton", "Englewood", "Arvada", "Westminster", "Thornton",
                              "Centennial", "Commerce City", "Broomfield", "Golden", "Brighton", "Parker", "Castle Rock",
                              "Boulder", "Greenwood Village", "Henderson", "Louisville", "Wheat Ridge"]),
    "Chicago": (["Illinois"], ["Chicago", "Elk Grove Village", "Schaumburg", "Naperville", "Aurora", "Joliet", "Bolingbrook",
                               "Itasca", "Des Plaines", "Oak Brook", "Rosemont", "Franklin Park", "Bedford Park", "Romeoville",
                               "Elgin", "Wood Dale", "Addison", "Northbrook", "Arlington Heights", "Downers Grove", "Lombard",
                               "Skokie", "Glenview", "Lisle", "Oak Lawn", "Hoffman Estates", "Bensenville", "Melrose Park",
                               "Cicero", "Evanston", "Lake Forest", "Wheeling", "Carol Stream", "University Park"]),
    "Minneapolis": (["Minnesota"], ["Minneapolis", "Saint Paul", "St. Paul", "Bloomington", "Eden Prairie", "Plymouth",
                                    "Brooklyn Park", "Maple Grove", "Eagan", "Edina", "Minnetonka", "Burnsville", "Shakopee",
                                    "Coon Rapids", "Blaine", "Fridley", "Roseville", "Golden Valley", "Lakeville", "Woodbury",
                                    "Chanhassen", "Rogers", "Savage", "Inver Grove Heights", "Saint Louis Park", "St. Louis Park"]),
}
MANUF = ["Manufacturing", "Food and Beverage Manufacturing", "Industrial Machinery Manufacturing", "Machinery Manufacturing",
         "Fabricated Metal Products", "Plastics Manufacturing", "Plastics and Rubber Product Manufacturing", "Chemical Manufacturing",
         "Packaging and Containers Manufacturing", "Motor Vehicle Parts Manufacturing", "Motor Vehicle Manufacturing",
         "Electrical Equipment Manufacturing", "Appliances; Electrical; and Electronics Manufacturing",
         "Computers and Electronics Manufacturing", "Medical Equipment Manufacturing", "Pharmaceutical Manufacturing",
         "Paper and Forest Product Manufacturing", "Primary Metal Manufacturing", "Wood Product Manufacturing",
         "Furniture and Home Furnishings Manufacturing", "Glass; Ceramics and Concrete Manufacturing", "Textile Manufacturing",
         "Beverage Manufacturing", "Meat Products Manufacturing", "Dairy Product Manufacturing", "Baked Goods Manufacturing",
         "Aviation and Aerospace Component Manufacturing", "Defense and Space Manufacturing", "Transportation Equipment Manufacturing",
         "Paint; Coating; and Adhesive Manufacturing", "Semiconductor Manufacturing", "Automation Machinery Manufacturing",
         "Architectural and Structural Metal Manufacturing", "HVAC and Refrigeration Equipment Manufacturing"]
DESC = {
    "warehouse_logistics": "warehouse,warehousing,distribution center,logistics,3pl,fulfillment",
    "manufacturing": "manufacturing,manufacturer,manufactures,plant,factory,fabrication",
    "property_management": "property management,property manager,commercial real estate,multifamily,apartment communities,hoa management",
}
SEGMENTS = {
    "warehouse_logistics": ["Warehousing and Storage", "Transportation; Logistics; Supply Chain and Storage", "Truck Transportation",
                            "Freight and Package Transportation", "Wholesale"],
    "manufacturing": MANUF,
    "property_management": ["Real Estate", "Commercial Real Estate", "Leasing Non-residential Real Estate",
                            "Leasing Residential Real Estate"],
}


def count(body):
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={"Content-Type": "application/json",
                                                                               "Authorization": "Bearer proxy-injected"})
    for attempt in range(4):
        try:
            d = json.load(urllib.request.urlopen(req, timeout=180))
            break
        except urllib.error.HTTPError as e:
            raise SystemExit(f"GetLeads count HTTP {e.code}: {e.read()[:200]!r}")
        except (urllib.error.URLError, TimeoutError):
            time.sleep(5 * (attempt + 1))
    else:
        raise SystemExit("GetLeads count failed (fail closed)")
    if d.get("credits_used"):
        raise SystemExit("GetLeads count charged credits: stopping")
    if d.get("status") == "counting":  # slow About-text scan: poll the same count
        for _ in range(30):
            time.sleep(max(5, int(d.get("retry_after_seconds") or 5)))
            req2 = urllib.request.Request(URL.replace("/search/count", "/search/count/" + d["count_id"]),
                                          headers={"Authorization": "Bearer proxy-injected"})
            try:
                d = json.load(urllib.request.urlopen(req2, timeout=120))
            except urllib.error.HTTPError as e:
                raise SystemExit(f"count poll HTTP {e.code} (fail closed)")
            if d.get("status") != "counting":
                break
        else:
            raise SystemExit("count did not finish (fail closed)")
    return d.get("total_matching") or 0


def main():
    want = sys.argv[2:] or list(METROS)
    out = {}
    for m in want:
        states, cities = METROS[m]
        loc = {"job_titles": TITLES, "exclude_job_titles": EXCL, "states": states, "cities": cities, "countries": ["United States"]}
        out[m] = {"all_titles": {"contacts": count(loc), "valid_email": count(dict(loc, email_status=["VALID"]))}}
        for seg in SEGMENTS:
            kw = dict(loc, company_description=DESC[seg])
            ind = dict(loc, industries=SEGMENTS[seg])
            out[m][seg] = {"contacts": count(kw), "valid_email": count(dict(kw, email_status=["VALID"])),
                           "industry_only_contacts": count(ind)}
            print(m, seg, out[m][seg], flush=True)
        out[m]["segments_sum"] = {k: sum(out[m][s][k] for s in SEGMENTS) for k in ("contacts", "valid_email")}
    json.dump(out, open(os.path.join(RUN, "buyer_counts.json"), "w"), indent=1)
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
