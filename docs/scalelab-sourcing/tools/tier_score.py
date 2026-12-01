"""The one tier score for ScaleLab lists (owner decision 2026-12-01). Pure rule plus a small ranking CLI.

Score, 0 to 100:

  buyer            40 / 25 / 10   Tier 1 / 2 / 3 (buyer_pick.tier for staffing, ins_config.agency_tier for
                                  insurance). 0 when the tier is unknown.
  evidence         30             insurance: workers' comp focus, or contractors / manufacturing / trucking lines.
                                  staffing: the ICP gate passed the company (industrial line established).
  momentum         20             insurance: 12-month LinkedIn headcount growth above 0, or an open job posting.
                                  staffing: growth of 10% or more, or the own-sales-hiring signal. (A staffing
                                  agency's open postings are client job orders, so they do not count.)
  strong momentum  +10            growth of 10% or more, or growth and hiring together.

Momentum and strong momentum count ONLY when the company has 5 or more LinkedIn employees (owner rule: on a smaller
company one hire reads as +25% or more). Unknown growth, hiring or headcount scores nothing: a signal is never guessed.

Order of a ranked list: catch-all addresses last (deliverability rule, unchanged), then score high to low, then
growth rate, then the list's current order. The score does not change any send order in the pipeline.

Usage:
  python3 -I tier_score.py <insurance|staffing> <leads.json> <out.csv> [<signals.json>]

  leads.json    [{"id", "domain", "tier", "evidence": bool, "catch_all": bool, "order": int, ...}]; extra keys are
                copied to the CSV.
  signals.json  {"<domain>": {"growth": percent or null, "headcount": int or null, "headcount_5plus": bool or null,
                "hiring": bool}}. headcount_5plus is for a company whose exact headcount is unknown but known to be
                at or above the threshold (a free GetLeads count).
Prints counts only. The CSV may name companies: keep it in the git-ignored runs-private/ folder.
"""
import collections
import csv
import json
import sys

BUYER_POINTS = {1: 40, 2: 25, 3: 10}
EVIDENCE_POINTS = 30
MOMENTUM_POINTS = 20
STRONG_POINTS = 10
MIN_HEADCOUNT = 5            # momentum counts only at or above this many LinkedIn employees
STRONG_GROWTH = 10.0         # percent, 12 months
GROWTH_FLOOR = {"insurance": 0.0, "staffing": STRONG_GROWTH}   # growth must be ABOVE 0 (insurance) or AT LEAST 10 (staffing)
KINDS = tuple(GROWTH_FLOOR)


def _tier(value):
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return None


def insurance_evidence(wc_focus, writes_trucking="", writes_contractors="", writes_manufacturing=""):
    """Workers' comp focus, or one of the industrial lines, on the agency's own pages."""
    yes = lambda v: str(v or "").strip().lower() in ("y", "yes", "true")
    return yes(wc_focus) or yes(writes_trucking) or yes(writes_contractors) or yes(writes_manufacturing)


def staffing_evidence(company_icp):
    """Industrial evidence for a staffing agency: the latest ICP gate decision is PASS."""
    return str(company_icp or "").strip().upper() == "PASS"


def has_min_headcount(headcount=None, headcount_5plus=None):
    """True only when 5+ LinkedIn employees is known; unknown is False."""
    if headcount is not None:
        try:
            return float(headcount) >= MIN_HEADCOUNT
        except (TypeError, ValueError):
            return False
    return headcount_5plus is True


def grows(kind, growth):
    if growth is None:
        return False
    try:
        g = float(growth)
    except (TypeError, ValueError):
        return False
    return g > 0 if kind == "insurance" else g >= GROWTH_FLOOR[kind]


def score(kind, buyer_tier, evidence, growth=None, headcount=None, hiring=False, headcount_5plus=None):
    """The score and its parts. kind is 'insurance' or 'staffing'."""
    if kind not in KINDS:
        raise ValueError(f"unknown list kind {kind!r}")
    buyer = BUYER_POINTS.get(_tier(buyer_tier), 0)
    evid = EVIDENCE_POINTS if evidence else 0
    momentum = strong = 0
    if has_min_headcount(headcount, headcount_5plus):
        growing = grows(kind, growth)
        hire = hiring is True
        if growing or hire:
            momentum = MOMENTUM_POINTS
            if (growing and float(growth) >= STRONG_GROWTH) or (growing and hire):
                strong = STRONG_POINTS
    return {"score": buyer + evid + momentum + strong, "buyer": buyer, "evidence": evid, "momentum": momentum, "strong": strong}


def rank(rows):
    """rows: dicts with score, catch_all, growth, order. Returns a new list, best first, with new_rank set."""
    def key(row):
        try:
            growth = float(row.get("growth") or 0)
        except (TypeError, ValueError):
            growth = 0.0
        return (bool(row.get("catch_all")), -row["score"], -growth, row.get("order", 0))
    out = sorted(rows, key=key)
    for position, row in enumerate(out, 1):
        row["new_rank"] = position
    return out


def score_leads(kind, leads, signals=None):
    """Scores and ranks lead rows (see the module usage for the row shape)."""
    signals = signals or {}
    rows = []
    for lead in leads:
        sig = signals.get(str(lead.get("domain") or "").lower(), {})
        parts = score(kind, lead.get("tier"), bool(lead.get("evidence")), sig.get("growth"), sig.get("headcount"),
                      sig.get("hiring") is True, sig.get("headcount_5plus"))
        rows.append({**lead, **parts, "growth": sig.get("growth"), "headcount": sig.get("headcount"),
                     "hiring": sig.get("hiring") is True})
    return rank(rows)


def main():
    if len(sys.argv) not in (4, 5) or sys.argv[1] not in KINDS:
        raise SystemExit(__doc__)
    kind, leads_path, out_path = sys.argv[1:4]
    leads = json.load(open(leads_path))
    signals = json.load(open(sys.argv[4])) if len(sys.argv) == 5 else {}
    rows = score_leads(kind, leads, signals)
    lead_keys = [k for k in leads[0] if k not in ("score", "new_rank")] if leads else []
    cols = ["new_rank", "score", "buyer", "evidence", "momentum", "strong", "growth", "headcount", "hiring"]
    cols += [k for k in lead_keys if k not in cols]
    with open(out_path, "w", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=cols, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
    print(json.dumps({"kind": kind, "leads": len(rows), "with_momentum": sum(r["momentum"] > 0 for r in rows),
                      "catch_all_last": sum(bool(r.get("catch_all")) for r in rows),
                      "scores": dict(sorted(collections.Counter(r["score"] for r in rows).items(), reverse=True))}))


if __name__ == "__main__":
    main()
