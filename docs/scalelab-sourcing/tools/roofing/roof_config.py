"""Commercial roofing pilot: shared settings, pool definitions, platform / franchise / ownership detection.

Seed platform list from the owner brief (2026-12-04, starts with CentiMark) extended by a free acquisition / ownership
news check (see segments/commercial-roofing-icp-draft.md for sources). A platform name is a code REJECT only when it is in
the company name or domain / redirect host, or next to an ownership phrase on the site ("a Tecta America company",
"now part of Roofed Right America"). A bare mention ("we replaced a CentiMark roof") is not a hit.
"""
import re

P1_TERMS = ["commercial roofing", "industrial roofing", "flat roof", "low-slope", "TPO", "EPDM", "PVC roofing",
            "modified bitumen", "roof coatings", "commercial roof repair"]
# LinkedIn's industry taxonomy has no "Roofing" label (checked with the free GET /api/lookups/industries, 452 labels).
# Roofing contractors (NAICS 238160) sit under "Building Structure and Exterior Contractors" (NAICS 2381).
P2_INDUSTRIES = ["Building Structure and Exterior Contractors"]
P3_INDUSTRIES = ["Construction", "Specialty Trade Contractors"]
P3_TERMS = ["roofing", "roofer", "roofers"]


def domain(u):
    d = re.sub(r"^https?://", "", (u or "").strip().lower()).split("/")[0].split("?")[0].split(":")[0]
    return re.sub(r"^www\.", "", d).strip(".")


# Parent platforms only. Add-ons with generic names ("Advantage Roofing", "Upstate Roofing") are caught by the ownership
# context rule ("a Tecta America company", "now part of Roofed Right America"), never by their own name.
# Sources (news check 2026-12-04): CT Acquisitions roofing PE tracker 2026; Roofing Contractor private-equity coverage
# and Top 100 2025/2026 ownership column; deal releases cited in segments/commercial-roofing-icp-draft.md.
PLATFORMS = {
    # owner seed: national platform (family-owned, 90+ offices)
    "CentiMark": r"centimark|questmark",
    # national scale (RC Top 10), not PE-backed. Matched on its domain only (PLATFORM_DOMAINS): "Baker Roofing" is also
    # how local firms describe roofing in Baker, Louisiana.
    "Flynn Group": r"flynn group|flynn (canada|america|roofing)",
    # PE-backed commercial platforms
    "Tecta America (Altas Partners)": r"tecta america|\btecta\b",
    "Nations Roof (AEA Investors)": r"nations roof",
    "Eskola Roofing (Eagle Merchant Partners)": r"\beskola\b",
    "Roofing Services Solutions (Dunes Point)": r"roofing services solutions",
    "Latite Roofing (Sun Capital)": r"\blatite\b",
    "Skybound Service Partners (Garnett Station)": r"skybound (service|services) partners",
    "Roofed Right America (Great Range Capital)": r"roofed right america",
    "Platform Partners / Champion Contractors": r"champion contractors (&|and) services",
    "Core Roofing Systems": r"core roofing systems",
    "North American Roofing (Silver Oak)": r"north american roofing",
    # PE-backed residential / exteriors platforms (residential-led anyway; listed so their brands never pass)
    "covR / United Roofing (Carousel)": r"\bcovr\b",
    "Vertex Service Partners (Alpine)": r"vertex service partners",
    "Skyline Roofing Partners (Imperial Capital)": r"skyline roofing partners",
    "Omnia Exterior Solutions (CCMP)": r"omnia exterior",
    "Infinity Home Services": r"infinity home services",
    "Best Choice Roofing (Brightstar)": r"best choice roofing",
    "Ridgeline Roofing & Restoration (Bertram)": r"ridgeline roofing",
    "Peak Roofing Partners (Exuma)": r"peak roofing partners",
    "Aligned Exteriors Group": r"aligned exteriors",
    "Leaf Home / Erie Home (Gridiron)": r"leaf ?home|leaf ?filter|erie home",
    "Valor Exterior Partners (Osceola)": r"valor exterior",
    "Stronghouse Solutions (O2)": r"stronghouse",
    "EM Exteriors (LB Capital)": r"\bem exteriors\b",
    "Canopy Services": r"canopy services",
    "Stonegrove Roofing Partners": r"stonegrove roofing",  # added 2026-12-05 (full run ownership review)
    "ReRoof Partners": r"reroof partners",  # added 2026-12-05 (full run ownership review)
}
PLATFORM_DOMAINS = {"centimark.com": "CentiMark", "tectaamerica.com": "Tecta America (Altas Partners)",
                    "nationsroof.com": "Nations Roof (AEA Investors)", "bakerroofing.com": "Baker Roofing"}
FRANCHISES = {
    "Roofing franchise brands": r"mighty dog roofing|roof maxx|storm ?guard",
    "Restoration franchises": r"servpro|servicemaster|paul davis|belfor|rainbow restoration|puroclean|911 restoration|\bdki\b",
}
_PLAT = {k: re.compile(v, re.I) for k, v in PLATFORMS.items()}
_FR = {k: re.compile(v, re.I) for k, v in FRANCHISES.items()}
OWN_CTX = re.compile(r"(?i)(\ban?\s*$|part of( the)?\s*$|member of( the)?\s*$|division of\s*$|subsidiary of\s*$|owned by\s*$|acquired by\s*$|"
                     r"joined( the)?\s*$|now\s*$|formerly\s*$|family of\s*$|backed by\s*$|affiliate of\s*$|brand of\s*$)")
OWN_AFTER = re.compile(r"(?i)^\W{0,3}(company|family|brand|division|portfolio|subsidiary|affiliate|team member)")
_STOP = (r"(family|veteran|woman|women|minority|locally|privately|employee|independent|small|full|licensed|leading|trusted|certified|"
         r"local|growing|premier|reliable|dedicated|service|services|roofing|roof|commercial|industrial|residential|construction|"
         r"contracting|professional|national|regional|texas|ohio|florida|american|us|u\.s\.|gaf|carlisle|firestone|duro-last|"
         r"johns manville|gaf master elite|owens corning|platinum|preferred|master)")
_CAP = r"(?:[A-Z][\w&.'-]*|&)"
OWNERSHIP_RE = re.compile(r"\b(?:[Aa]n? (?!(?i:" + _STOP + r")\b)" + _CAP + r"(?: " + _CAP + r"){0,3} [Cc]ompany\b|"
                          r"(?i:proud (member|part) of the [\w&' -]{2,40} family|member of the [\w&' -]{2,40} family of companies|"
                          r"part of the [\w&' -]{2,40} family|a portfolio company|now part of [\w&' -]{2,40}|formerly known as [\w&' -]{2,40}|"
                          r"a division of [\w&' -]{2,40}|a subsidiary of [\w&' -]{2,40}))")
NOT_PARENT = re.compile(r"(?i)\b(certified|licensed|insured|bonded|union|bbb|accredited|elite|approved|preferred|master|"
                        r"contractor|installer|applicator)\b")
ACQ_RE = re.compile(r"(?i)\b(acquired by|has been acquired|was acquired|announces? (the )?acquisition|joins? forces with|has joined|"
                    r"is joining|now part of|merged with|strategic (investment|partnership|growth partnership) (from|with)|"
                    r"backed by [\w&.' -]{2,30}(capital|partners|equity))")
FRANCHISE_TXT = re.compile(r"(?i)independently owned and operated franchise|franchise opportunit|own a franchise|franchisee|"
                           r"franchisor|become a franchise|franchise owner|each (office|location) is independently owned")
ACQUIRER_TXT = re.compile(r"(?i)\b(we (have )?(recently )?acquired|has acquired|completed the acquisition of|announces? (the )?"
                          r"acquisition of|sell your (roofing )?(company|business)|looking to sell your)\b")
GENERIC_COMPANY = re.compile(r"(?i)^an? (.* )?(roofing|roof|construction|contracting|services?|family|veteran|owned|local|"
                             r"independent|[a-z]+-based|based)( .*)? company$")


def ownership_phrases(text, company_name):
    own = [w for w in re.findall(r"[a-z0-9]+", (company_name or "").lower())
           if len(w) > 3 and w not in ("roofing", "roof", "commercial", "company", "group", "construction", "contracting")]
    out = []
    for m in OWNERSHIP_RE.finditer(text or ""):
        ph = m.group(0)[:120]
        if NOT_PARENT.search(ph) or GENERIC_COMPANY.match(ph.strip()) or (own and own[0] in ph.lower() and re.match(r"(?i)an? ", ph)):
            continue
        if ph not in out:
            out.append(ph)
    return out[:5]


def _hits(table, name_text, site_text, hosts):
    hits = set()
    ident = " ".join([name_text or ""] + list(hosts or []))
    for k, rx in table.items():
        if rx.search(ident):
            hits.add(k)
            continue
        for m in rx.finditer(site_text or ""):
            before = site_text[max(0, m.start() - 40): m.start()]
            after = site_text[m.end(): m.end() + 25]
            ctx = OWN_CTX.search(before)
            bare_article = ctx and re.fullmatch(r"(?i)an?\s*", ctx.group(0))
            # "a Tecta America company" counts; "we replaced a CentiMark roof" does not
            if (ctx and not bare_article) or OWN_AFTER.search(after):
                hits.add(k)
                break
    return sorted(hits)


def platform_hits(name_text, site_text, hosts):
    h = set(_hits(_PLAT, name_text, site_text, hosts))
    for host in hosts or []:
        host = (host or "").lower().removeprefix("www.")
        if host in PLATFORM_DOMAINS:
            h.add(PLATFORM_DOMAINS[host])
        for k, rx in _PLAT.items():
            if rx.search(host.replace("-", " ")) or re.sub(r"\\b|[^a-z]", "", rx.pattern.split("|")[0]) in host:
                h.add(k)
    return sorted(h)


def franchise_hits(name_text, site_text, hosts):
    h = _hits(_FR, name_text, site_text, hosts)
    for host in hosts or []:
        for k, rx in _FR.items():
            if rx.search(host or "") and k not in h:
                h.append(k)
    if FRANCHISE_TXT.search(site_text or ""):
        h.append("franchise wording on site")
    return h


def acquirer_mentions(site_text):
    return [re.sub(r"\s+", " ", site_text[max(0, m.start() - 120): m.end() + 120]).strip()[:260]
            for m in ACQUIRER_TXT.finditer(site_text or "")][:3]
