"""Contract security pilot: platform / franchise / ownership detection and buyer additions. Imported by sec_gate.py and
sec_pick.py. Seed list from the owner brief (2026-12-03). Ownership-phrase logic is reused from fire_config (one copy).

A platform name is a code REJECT only when it is in the company name, the job-board name or a redirect host, or next to
an ownership phrase on the site ("a GardaWorld company", "now part of Allied Universal"). A bare mention ("we replaced
Securitas at ...", "former Allied Universal supervisor") is not a hit.
"""
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "fire"))
from fire_config import ACQ_RE, OWN_AFTER, OWN_CTX  # noqa: E402,F401
from fire_config import ownership_phrases as _fire_ownership_phrases  # noqa: E402

_STATES = ("alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|"
           "iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|"
           "nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|"
           "rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming")
# "a ___ company" where the blank only describes the firm (trade, ownership type, place), not a parent brand
GENERIC_COMPANY = re.compile(r"(?i)^an? (.* )?(security|services?|guard|guarding|protection|protective|patrol|private|investigat\w*|"
                             r"veteran|owned|minority|women|woman|family|local|independent|national|american|us|usa|u\.s\.|"
                             r"cities|city|county|metro|valley|bay|area|state|region|global|[a-z]+-based|based|leading|premier|growing|full-service|trusted|" + _STATES + r")( .*)? company$")


def ownership_phrases(text, company_name):
    """fire_config.ownership_phrases minus generic "a Private Security Services company" / "a Twin Cities company" phrases."""
    return [p for p in _fire_ownership_phrases(text, company_name) if not GENERIC_COMPANY.match(p.strip())]

PLATFORMS = {
    "Allied Universal": r"allied universal|alliedbarton|universal protection service|\bg4s\b|us security associates|\bussa\b|aus\.com\b",
    "Securitas / Pinkerton": r"\bsecuritas\b|\bpinkerton\b",
    "GardaWorld": r"garda ?world|\bgarda\b",
    "Prosegur": r"\bprosegur\b|command security corp",
    "Inter-Con": r"inter-?con security",
    "Covenant": r"covenant security|covenant services (group|worldwide)",
    "Metropolitan Security Services / Walden": r"metropolitan security services|walden security",
    "Brosnan": r"\bbrosnan\b",
    "Admiral Security": r"admiral security",
    "Andy Frain": r"andy frain",
    # added after the 2026-12-03 pilot (news checks)
    "Regiment Security Partners": r"regiment security|elite investigations|helix security|allstate security services",
    "Marsden / American Security & Investigations": r"\bmarsden\b|american security (and|&) investigations|hudson ?services|\bhub enterprises",
    "Titan Security Group (Quad-C)": r"titan security group",
    "SecurAmerica (Allied Universal)": r"securamerica",
    "Allegiance Security Group (Allied Universal)": r"allegiance security group",
}
# Domains confirmed as platform-owned in the pilot (matched on the firm's own domain or redirect host)
PLATFORM_DOMAINS = {
    "waldensecurity.com": "Metropolitan Security Services / Walden",
    "eliteinvestigation.com": "Regiment Security Partners",
    "hudsonservices.com": "Marsden / American Security & Investigations",
}
# Independent acquirers held in the pilot; the owner decision (2026-12-03) is a news check, then PASS with
# acquirer_independent=true when no PE / platform owner is found, or REJECT PE_PLATFORM when one is.
KNOWN_ACQUIRERS = {"permarsecurity.com", "palamerican.com", "guardtexas.com", "magnosec.com"}
FRANCHISES = {
    "Signal 88": r"signal ?88",
}
_PLAT = {k: re.compile(v, re.I) for k, v in PLATFORMS.items()}
_FR = {k: re.compile(v, re.I) for k, v in FRANCHISES.items()}
_PLAT_HOST = {k: re.compile(v.replace(" ", "[ -]?"), re.I) for k, v in PLATFORMS.items()}
FRANCHISE_TXT = re.compile(r"(?i)independently owned and operated franchise|franchise opportunit|own a franchise|franchisee|franchisor|"
                           r"become a franchise|franchise owner")
ACQUIRER_TXT = re.compile(r"(?i)\b(we (have )?(recently )?acquired|has acquired|completed the acquisition of|announces? (the )?acquisition of|"
                          r"acquisitions? (page|program|criteria|strategy)|sell your (security )?(company|business)|partner(ing)? with owners|"
                          r"looking to sell your)\b")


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
            if OWN_CTX.search(before) or OWN_AFTER.search(after):
                hits.add(k)
                break
    return sorted(hits)


def platform_hits(name_text, site_text, hosts):
    h = set(_hits(_PLAT, name_text, site_text, hosts))
    for host in hosts or []:
        host = (host or "").lower().removeprefix("www.")
        if host in PLATFORM_DOMAINS:
            h.add(PLATFORM_DOMAINS[host])
        for k, rx in _PLAT_HOST.items():  # hosts have no spaces: "covenantsecurity.com"
            if rx.search(host):
                h.add(k)
    return sorted(h)


def franchise_hits(name_text, site_text, hosts):
    """Known franchise brand in the name / host or next to ownership context, or franchise wording on the site."""
    h = _hits(_FR, name_text, site_text, hosts)
    if FRANCHISE_TXT.search(site_text or ""):
        h.append("franchise wording on site")
    return h


def acquirer_mentions(site_text):
    return [re.sub(r"\s+", " ", site_text[max(0, m.start() - 120): m.end() + 120]).strip()[:260]
            for m in ACQUIRER_TXT.finditer(site_text or "")][:3]


# ---- Buyer rule additions (security). Tier 1/2 come from buyer_pick.tier (the staffing rule, unchanged); security adds:
DIRECTOR_SALES = re.compile(r"(?i)\bdirector\b.*\b(sales|business development)\b|\b(sales|business development) director\b|"
                            r"head of (sales|business development)|\bvp\b.*\b(sales|business development)\b|vice president.*\b(sales|business development)\b|"
                            r"chief revenue officer|\bcro\b")
REGIONAL = re.compile(r"(?i)\b(regional|branch|area|district) (manager|director|vice president|vp)\b|\b(regional|branch) operations manager\b")
OPS_MGR = re.compile(r"(?i)\b(operations manager|director of operations|operations director|vp of operations|vice president of operations|"
                     r"chief operating officer|\bcoo\b)")
NOT_BUYER = re.compile(r"(?i)assistant|former|site supervisor|shift supervisor|security officer|guard|patrol officer|recruit|human resources|\bhr\b|"
                       r"payroll|scheduler|scheduling|dispatcher|training|account manager|customer service|intern")
