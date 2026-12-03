"""Fire protection pilot: platform / ownership detection and the buyer rule additions. Imported by fire_gate.py and
fire_pick.py (one copy of each rule). Seed list from the owner brief (2026-12-03) plus brands seen on job boards.

A platform name counts as a code REJECT only when it is (a) in the company name, the job-board company name or a final
redirect host, or (b) next to an ownership phrase on the site ("a Pye-Barker company", "part of Pavion", "member of the
Summit family"). A bare mention (e.g. "we service Siemens and Simplex panels", "switch from Cintas") is not a hit,
because independents list the manufacturer brands they service and the competitors they replace.
"""
import re

PLATFORMS = {
    "Pye-Barker": r"pye[- ]?barker",
    "APi Group": r"\bapi group\b|\bapi life safety\b|apigroupinc|\bchubb fire\b",
    "Summit Fire & Security / Summit Companies": r"summit fire (&|and) security|summit companies|summitcompanies|summitfiresecurity|summit fire consulting",
    "Fire & Life Safety America": r"fire (&|and) life safety america|\bflsa\b",
    "Cintas": r"\bcintas\b",
    "Johnson Controls / Tyco / SimplexGrinnell": r"johnson controls|simplexgrinnell|tyco (fire|integrated|simplex)",
    "Siemens": r"\bsiemens\b",
    "Impact Fire": r"impact fire",
    "Guardian Fire Services": r"guardian fire services|guardian fire holdings|guardianfireholdings",
    "Bluejack": r"bluejack",
    "Altus Fire & Life Safety": r"altus fire",
    "Pavion": r"\bpavion\b",
    "Veriguard": r"veriguard",
    "Sciens Building Solutions": r"\bsciens\b",
    "CertaSite": r"certasite",
    "Everon": r"\beveron\b",
    "Convergint": r"convergint",
    "EMCOR": r"\bemcor\b",
    "Encore Fire Protection": r"encore fire protection",
    "Fortis Fire & Safety": r"fortis fire",
    "SSI Fire & Safety Holdings": r"ssi fire (&|and) safety",
    "Kidde Fire Protection Services": r"kidde fire protection services",
    "Legence": r"\blegence\b",
    "Frontline Fire": r"frontline fire (&|and) safety",  # PE ties unverified; only via name/ownership context
}
_PLAT = {k: re.compile(v, re.I) for k, v in PLATFORMS.items()}
OWN_CTX = re.compile(r"(?i)(\ban?\s*$|part of( the)?\s*$|member of( the)?\s*$|division of\s*$|subsidiary of\s*$|owned by\s*$|acquired by\s*$|"
                     r"joined( the)?\s*$|now\s*$|formerly\s*$|family of\s*$|backed by\s*$|affiliate of\s*$|brand of\s*$)")
OWN_AFTER = re.compile(r"(?i)^\W{0,3}(company|family|brand|division|portfolio|subsidiary|affiliate|team member)")
_STOP = r"(family|veteran|woman|women|minority|locally|privately|employee|independent|small|full|licensed|leading|trusted|certified|local|growing|" \
        r"premier|reliable|dedicated|service|services|safety|fire|protection|professional|national|regional|texas|ohio|arizona|american|us|u\.s\.)"
_CAP = r"(?:[A-Z][\w&.'-]*|&)"
OWNERSHIP_RE = re.compile(r"\b(?:[Aa]n? (?!(?i:" + _STOP + r")\b)" + _CAP + r"(?: " + _CAP + r"){0,3} [Cc]ompany\b|[Aa]n? [A-Z]{2,}(?: [A-Z&]{1,}){0,3} COMPANY\b|"
                          r"(?i:proud (member|part) of the [\w&' -]{2,40} family|member of the [\w&' -]{2,40} family of companies|"
                          r"part of the [\w&' -]{2,40} family|a portfolio company|now part of [\w&' -]{2,40}|formerly known as [\w&' -]{2,40}|"
                          r"a division of [\w&' -]{2,40}|a subsidiary of [\w&' -]{2,40}))")
NOT_PARENT = re.compile(r"(?i)\b(ul listed|bbb|accredited|certified|licensed|insured|bonded|union|nicet|nfpa|preferred vendor)\b")


def ownership_phrases(text, company_name):
    """Ownership phrases that name a parent other than the company itself."""
    own = [w for w in re.findall(r"[a-z0-9]+", (company_name or "").lower()) if len(w) > 3 and w not in ("fire", "protection", "safety", "systems", "services", "company", "group")]
    out = []
    for m in OWNERSHIP_RE.finditer(text or ""):
        ph = m.group(0)[:120]
        low = ph.lower()
        if NOT_PARENT.search(ph) or (own and own[0] in low and re.match(r"(?i)an? ", ph)):
            continue
        if ph not in out:
            out.append(ph)
    return out[:5]


ACQ_RE = re.compile(r"(?i)\b(acquired by|has been acquired|was acquired|announces? (the )?acquisition|joins? forces with|has joined|is joining|"
                    r"now part of|merged with|strategic (investment|partnership|growth partnership) (from|with)|backed by [\w&.' -]{2,30}(capital|partners|equity))")


def platform_hits(name_text, site_text, hosts):
    """Platforms named in the company / job-board name or a redirect host, or next to an ownership phrase on the site."""
    hits = set()
    ident = " ".join([name_text or ""] + list(hosts or []))
    for k, rx in _PLAT.items():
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


# ---- Buyer rule additions (fire). Tier 1/2/3 come from buyer_pick.tier (the one staffing rule, unchanged); fire adds:
SERVICE_SALES = re.compile(r"(?i)\b(service|inspection|inspections|itm)\b.*\b(sales|business development|account)\b.*\b(manager|director|lead)\b|"
                           r"\b(sales|account)\s+manager\b.*\b(service|inspection)|\bservice (sales )?manager\b")
SERVICE_SALES_NOT = re.compile(r"(?i)customer service|assistant|coordinator|technician|inspector|customer service representative|\bcsr\b|dispatch|scheduler|parts")
DIRECTOR_SALES = re.compile(r"(?i)\bdirector\b.*\b(sales|business development)\b|\b(sales|business development) director\b|head of (sales|business development)")
GM_BRANCH = re.compile(r"(?i)\bgeneral manager\b|\bbranch manager\b")
