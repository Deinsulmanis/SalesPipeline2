"""Tests for the one tier score in tier_score.py (owner decision 2026-12-01).

Run: python3 -I -m unittest docs/scalelab-sourcing/tools/test_tier_score.py   (or: python3 -I test_tier_score.py)
"""
import os
import sys
import unittest

TOOLS = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, TOOLS)
import tier_score as ts  # noqa: E402

S = lambda *a, **k: ts.score(*a, **k)["score"]


class Parts(unittest.TestCase):
    def test_buyer_and_evidence(self):
        self.assertEqual(S("insurance", 1, True), 70)
        self.assertEqual(S("insurance", 2, True), 55)
        self.assertEqual(S("insurance", 3, True), 40)
        self.assertEqual(S("insurance", 1, False), 40)
        self.assertEqual(S("staffing", "1", True), 70, "the tier may arrive as text")
        self.assertEqual(S("staffing", None, True), 30, "an unknown tier scores no buyer points")
        self.assertEqual(S("staffing", "", False), 0)

    def test_top_score_is_100(self):
        self.assertEqual(S("insurance", 1, True, growth=25, headcount=12), 100)
        self.assertEqual(S("insurance", 1, True, growth=3, headcount=12, hiring=True), 100, "growth and hiring together")
        parts = ts.score("insurance", 1, True, growth=25, headcount=12)
        self.assertEqual((parts["buyer"], parts["evidence"], parts["momentum"], parts["strong"]), (40, 30, 20, 10))

    def test_unknown_kind(self):
        with self.assertRaises(ValueError):
            ts.score("roofing", 1, True)


class MomentumNeedsFiveEmployees(unittest.TestCase):
    """Owner rule 2026-12-01: momentum and strong momentum count only with 5+ LinkedIn employees."""

    def test_small_company_gets_no_momentum(self):
        for headcount in (1, 2, 4):
            self.assertEqual(S("insurance", 1, True, growth=100, headcount=headcount), 70, headcount)
            self.assertEqual(S("insurance", 1, True, growth=100, headcount=headcount, hiring=True), 70, headcount)

    def test_five_is_enough(self):
        self.assertEqual(S("insurance", 1, True, growth=4, headcount=5), 90)
        self.assertEqual(S("insurance", 1, True, growth=20, headcount=5), 100)

    def test_unknown_headcount_is_never_guessed(self):
        self.assertEqual(S("insurance", 1, True, growth=50), 70)
        self.assertEqual(S("insurance", 1, True, hiring=True), 70)
        self.assertEqual(S("insurance", 1, True, growth=50, headcount="n/a"), 70)

    def test_threshold_flag_when_only_five_plus_is_known(self):
        self.assertEqual(S("insurance", 1, True, hiring=True, headcount_5plus=True), 90)
        self.assertEqual(S("insurance", 1, True, hiring=True, headcount_5plus=False), 70)
        self.assertEqual(S("insurance", 1, True, hiring=True, headcount=3, headcount_5plus=True), 70, "an exact count wins")


class Momentum(unittest.TestCase):
    def test_insurance_growth_must_be_above_zero(self):
        self.assertEqual(S("insurance", 1, True, growth=0, headcount=20), 70)
        self.assertEqual(S("insurance", 1, True, growth=-8, headcount=20), 70)
        self.assertEqual(S("insurance", 1, True, growth=0.5, headcount=20), 90)
        self.assertEqual(S("insurance", 1, True, growth=9.9, headcount=20), 90)
        self.assertEqual(S("insurance", 1, True, growth=10, headcount=20), 100)

    def test_hiring_alone_is_momentum_not_strong(self):
        self.assertEqual(S("insurance", 1, True, hiring=True, headcount=20), 90)
        self.assertEqual(S("insurance", 1, True, growth=-5, hiring=True, headcount=20), 90, "shrinking but hiring")
        self.assertEqual(S("insurance", 1, True, hiring="yes", headcount=20), 70, "only a real True counts")

    def test_staffing_needs_ten_percent(self):
        self.assertEqual(S("staffing", 1, True, growth=9, headcount=40), 70)
        self.assertEqual(S("staffing", 1, True, growth=10, headcount=40), 100)
        self.assertEqual(S("staffing", 1, True, hiring=True, headcount=40), 90, "own-sales hiring")
        self.assertEqual(S("staffing", 1, True, growth=30, headcount=4), 70)

    def test_momentum_without_evidence_or_buyer(self):
        self.assertEqual(S("insurance", 1, False, growth=25, headcount=12), 70)
        self.assertEqual(S("insurance", 2, True, growth=25, headcount=12), 85)


class Evidence(unittest.TestCase):
    def test_insurance(self):
        self.assertTrue(ts.insurance_evidence("yes"))
        self.assertTrue(ts.insurance_evidence("no", "N", "Y", "N"))
        self.assertTrue(ts.insurance_evidence("", "y", "", ""))
        self.assertFalse(ts.insurance_evidence("no", "N", "N", "N"))
        self.assertFalse(ts.insurance_evidence("", "", "", ""))

    def test_staffing(self):
        self.assertTrue(ts.staffing_evidence("PASS"))
        for other in ("HOLD", "REJECT", "", None, "not gated"):
            self.assertFalse(ts.staffing_evidence(other), other)


class Ranking(unittest.TestCase):
    def test_order(self):
        leads = [
            {"id": "plain", "domain": "a.com", "tier": 1, "evidence": True, "catch_all": False, "order": 1},
            {"id": "catchall-100", "domain": "b.com", "tier": 1, "evidence": True, "catch_all": True, "order": 2},
            {"id": "grower-30", "domain": "c.com", "tier": 1, "evidence": True, "catch_all": False, "order": 3},
            {"id": "grower-80", "domain": "d.com", "tier": 1, "evidence": True, "catch_all": False, "order": 4},
            {"id": "tiny-grower", "domain": "e.com", "tier": 1, "evidence": True, "catch_all": False, "order": 5},
            {"id": "tier2-grower", "domain": "f.com", "tier": 2, "evidence": True, "catch_all": False, "order": 6},
            {"id": "plain-later", "domain": "g.com", "tier": 1, "evidence": True, "catch_all": False, "order": 7},
        ]
        signals = {"b.com": {"growth": 90, "headcount": 30}, "c.com": {"growth": 30, "headcount": 9},
                   "d.com": {"growth": 80, "headcount": 9}, "e.com": {"growth": 200, "headcount": 3},
                   "f.com": {"growth": 50, "headcount": 9}}
        ranked = ts.score_leads("insurance", leads, signals)
        self.assertEqual([r["id"] for r in ranked],
                         ["grower-80", "grower-30", "tier2-grower", "tiny-grower", "plain", "plain-later", "catchall-100"])
        self.assertEqual([r["new_rank"] for r in ranked], list(range(1, 8)))
        by = {r["id"]: r["score"] for r in ranked}
        self.assertEqual((by["grower-80"], by["tier2-grower"], by["tiny-grower"], by["plain"], by["catchall-100"]), (100, 85, 70, 70, 100))

    def test_signals_are_optional(self):
        ranked = ts.score_leads("staffing", [{"id": "x", "domain": "a.com", "tier": 2, "evidence": False, "order": 1},
                                             {"id": "y", "domain": "b.com", "tier": 1, "evidence": True, "order": 2}])
        self.assertEqual([(r["id"], r["score"]) for r in ranked], [("y", 70), ("x", 25)])


if __name__ == "__main__":
    unittest.main()
