"""Shared helpers for the PE-buyers (ScaleLab) v1 sourcing run. No network, no secrets, no prospect data."""
import csv
import json
import os
import re
import unicodedata

csv.field_size_limit(10**9)

US_STATES = {
    "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME",
    "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI",
    "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "PR", "VI", "GU"}

SOCIAL = re.compile(r"(^|\.)(linkedin\.com|lnkd\.in|twitter\.com|x\.com|facebook\.com|fb\.com|instagram\.com|youtube\.com|"
                    r"youtu\.be|vimeo\.com|medium\.com|crunchbase\.com|bloomberg\.com|pitchbook\.com|google\.com|goo\.gl|"
                    r"wixsite\.com|squarespace\.com|godaddysites\.com|sec\.gov|adviserinfo\.sec\.gov|finra\.org|github\.com|"
                    r"tiktok\.com|threads\.net|substack\.com|wordpress\.com|blogspot\.com|bit\.ly|apple\.com|spotify\.com)$", re.I)

LEGAL = {"llc", "lp", "l", "p", "inc", "ltd", "corp", "corporation", "co", "company", "llp", "plc", "lllp", "pllc", "pc", "sa",
         "the", "incorporated", "limited", "gp", "ii", "iii"}
ADVISER_TAIL = {"management", "managers", "manager", "advisors", "advisers", "advisory", "adviser", "advisor", "mgmt", "gp",
                "investment", "investments", "asset", "assets", "services", "group", "general", "partner", "llc", "lp", "inc"}
FUND_STOP = re.compile(r"^(fund|funds|[ivxl]{1,5}|\d+[a-z]?|co-?invest(ment)?s?|coinvest(ment)?s?|aiv|feeder|offshore|parallel|"
                       r"spv|series|opportunit(y|ies)|investors?|blocker|holdings?|sidecar|continuation|annex|overage|"
                       r"lp|llc|l|p|a|b|c|scsp|ltd|master|onshore|cayman|delaware|vehicle|program|strategic)$")
GENERIC = {"capital", "partners", "equity", "group", "management", "advisors", "investments", "investment", "holdings", "ventures",
           "fund", "the", "and", "of", "private", "global", "american", "america", "us", "usa", "national", "first", "new", "growth",
           "strategic", "value", "opportunity", "opportunities", "advisers", "asset", "financial", "associates", "company",
           "north", "south", "east", "west", "atlantic", "pacific", "summit", "peak", "point", "bridge", "river", "stone", "oak"}


def norm(s):
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()
    s = s.replace("&", " and ")
    s = re.sub(r"[^a-z0-9\- ]+", " ", s)
    s = re.sub(r"(?<![a-z])l\s*p(?![a-z])", " lp ", s)
    return re.sub(r"\s+", " ", s).strip()


def tokens(s):
    return [t for t in norm(s).replace("-", " ").split() if t]


def strip_legal(toks):
    toks = list(toks)
    while toks and toks[-1] in LEGAL:
        toks.pop()
    while toks and toks[0] == "the":
        toks.pop(0)
    return toks


def adviser_core(name):
    """'Acme Capital Management, LLC' -> ['acme', 'capital']."""
    toks = strip_legal(tokens(name))
    while len(toks) > 1 and toks[-1] in ADVISER_TAIL | LEGAL:
        toks.pop()
    return toks


def fund_stem(name):
    """'Acme Growth Partners Fund II, L.P.' -> ['acme', 'growth', 'partners']. Tokens before the first fund signal."""
    toks = strip_legal(tokens(name))
    out = []
    for t in toks:
        if out and FUND_STOP.match(t):
            break
        out.append(t)
    while len(out) > 1 and out[-1] in LEGAL | {"and"}:
        out.pop()
    return out


def distinctive(toks):
    return [t for t in toks if t not in GENERIC and len(t) >= 3]


def domain(url):
    u = (url or "").strip().lower()
    if not u or "@" in u and "/" not in u:
        return u.split("@")[-1] if "@" in u else ""
    u = re.sub(r"^[a-z]+://", "", u)
    u = u.split("/")[0].split("?")[0].split("#")[0].split(":")[0].strip(". ")
    u = u.removeprefix("www.").removeprefix("www2.")
    if not re.match(r"^[a-z0-9.-]+\.[a-z]{2,}$", u) or SOCIAL.search(u):
        return ""
    return u


def first_domain(*urls):
    for chunk in urls:
        for u in re.split(r"[\s,;|]+", chunk or ""):
            d = domain(u)
            if d:
                return d
    return ""


def num(x):
    try:
        v = float(str(x).replace(",", "").replace("$", "").strip())
        return v
    except (TypeError, ValueError):
        return None


def load_json(path, default=None):
    return json.load(open(path)) if os.path.exists(path) else default


def dump_json(obj, path):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(obj, fh, indent=1, default=str)
    os.replace(tmp, path)


def band_gav(v):
    if v is None:
        return "unknown"
    for lim, lab in ((25e6, "<$25M"), (100e6, "$25-100M"), (250e6, "$100-250M"), (500e6, "$250-500M"), (1e9, "$500M-1B")):
        if v <= lim:
            return lab
    return ">$1B"


# Fund-name flags (Form D issuer names)
NAME_FLAGS = {
    "real_estate_name": re.compile(r"\b(real estate|realty|propert(y|ies)|reit|residential|multifamily|apartments?|housing|"
                                   r"self storage|hospitality|hotels?|land|homes|industrial outdoor)\b", re.I),
    "credit_name": re.compile(r"\b(credit|lending|lender|loans?|debt|mortgage|mezzanine|income fund|yield|bdc|notes)\b", re.I),
    "venture_name": re.compile(r"\b(ventures?|seed|vc|angels?|accelerator|incubator|early stage)\b", re.I),
    "vehicle_name": re.compile(r"(a series of|master series|\bfeeder\b|access fund|\baggregator\b|\baiv\b|\bblocker\b|"
                               r"\bpremier\b|\bonshore\b|\boffshore\b|\bscsp\b|\bsicav\b|\blux\b|\(cayman\)|\bparallel\b)", re.I),
    "fof_name": re.compile(r"\b(fund of funds|fof|secondar(y|ies)|access fund|feeder|portfolio fund|select access|"
                           r"private markets? (access|portfolio)|icapital|cais|alts? access)\b", re.I),
    # single-deal vehicles and immigrant-investor programs, not standing buyers of companies
    "spv_name": re.compile(r"(\bspv\b|(?<!w)eb-?5\b)", re.I),
}



# --- email / name check (pe_leads) -------------------------------------------------------------------------------
NICK = {"robert": ["bob", "rob", "bobby"], "william": ["bill", "will", "billy"], "richard": ["rick", "rich"],
        "james": ["jim", "jimmy", "jamie"], "michael": ["mike"], "christopher": ["chris"], "thomas": ["tom", "tommy"],
        "joseph": ["joe", "joey"], "edward": ["ed", "ted", "ned"], "charles": ["charlie", "chuck"], "daniel": ["dan", "danny"],
        "matthew": ["matt"], "anthony": ["tony"], "andrew": ["andy", "drew"], "benjamin": ["ben"], "jonathan": ["jon"],
        "nicholas": ["nick"], "alexander": ["alex"], "alejandro": ["alex"], "elizabeth": ["liz", "beth"],
        "katherine": ["kate", "kathy"], "timothy": ["tim"], "stephen": ["steve"], "steven": ["steve"], "gregory": ["greg"],
        "jeffrey": ["jeff"], "kenneth": ["ken"], "douglas": ["doug"], "patrick": ["pat"], "peter": ["pete"],
        "samuel": ["sam"], "frederick": ["fred"], "lawrence": ["larry"], "ronald": ["ron"], "donald": ["don"],
        "gerald": ["jerry"], "theodore": ["ted"], "zachary": ["zach"], "nathaniel": ["nate"], "jacob": ["jake"],
        "phillip": ["phil"], "philip": ["phil"], "david": ["dave"], "jennifer": ["jen", "jenny"], "joshua": ["josh"],
        "bradley": ["brad"], "geoffrey": ["geoff"], "raymond": ["ray"], "abraham": ["abe"], "chester": ["chet"],
        "lincoln": ["linc"]}
GENERIC_LOCAL = re.compile(r"^(info|contact|connect|invest(or|ors|ments)?|deals?|team|admin|hello|office|inquir\w*|ir|bd|"
                           r"sales|general|mail|partners?)$")


def _ascii(s):
    import unicodedata
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z ]", " ", s)


def email_name_check(first, last, email):
    """'match' when the email's local part fits the person's name (full name, nickname, initials, short forms);
    'generic' for shared mailboxes; 'mismatch' otherwise (likely someone else's address)."""
    local = (email or "").split("@")[0].lower()
    loc = re.sub(r"[^a-z]", "", local)
    if not loc or GENERIC_LOCAL.match(loc):
        return "generic"
    f = [x for x in _ascii(first).split() if x]
    l_ = [x for x in _ascii(last).split() if x]
    fn = f[0] if f else ""
    ln = l_[-1] if l_ else ""
    canon = [k for k, v in NICK.items() if fn in v]
    firsts = ({fn, *NICK.get(fn, []), *canon} | {n for c in canon for n in NICK.get(c, [])}) - {""}
    joined = "".join(f)  # "R.J." -> "rj", "Mary Ann" -> "maryann"
    if len(joined) >= 2:
        firsts.add(joined)
    if any(n == loc or (len(n) >= 3 and n in loc) or (len(n) == 2 and loc.startswith(n)) for n in firsts):
        return "match"
    if any(len(x) >= 3 and x in loc for x in l_):
        return "match"
    if fn and ln:
        if loc in (fn[0] + ln[0], fn[0] + ln, fn + ln[0], ln + fn[0]) or (len(loc) <= 3 and loc[0] == fn[0] and loc[-1] == ln[0]):
            return "match"
        if len(ln) == 1 and len(loc) >= 3 and loc[0] == fn[0] and loc[1] == ln:
            return "match"  # last name known only as an initial: first initial + surname
    if len(fn) >= 4 and loc.startswith(fn[:3]) or len(ln) >= 4 and loc.startswith(ln[:3]):
        return "match"  # short forms (myk for Mykityshyn)
    return "mismatch"
