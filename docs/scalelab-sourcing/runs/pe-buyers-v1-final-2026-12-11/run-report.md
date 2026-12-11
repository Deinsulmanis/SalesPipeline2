# PE buyers v1: final run, 2026-12-11

Owner instruction: 1,000 contact-ready leads, QuickEnrich for emails with a 2,000-credit cap, stay within the ICP, GetLeads
for verification; after the stage 1 checkpoint, the owner approved the re-baselined projection of 1.35 credits per
contact-ready lead (auto-stop at 1.69), emails first and one large verification batch after. Counts only; the lead data
is in `runs-private/pe-buyers-v1/` (session-local, gitignored). Nothing was written to Supabase, imported, queued or sent.

**Status: done. 1,000 contact-ready leads at 1.449 QuickEnrich credits each (1,449 credits of the 2,000 cap).**

## Spend

| | used | balance |
|---|---|---|
| QuickEnrich reveals | 1,449 credits (1 per email found; 0 for not found) | 22,025 → 20,576 |
| GetLeads verification | $0.7655 for 1,533 checks (1,396 addresses + 137 re-checks of greylisted), 9 bulk jobs | wallet $8.681 → $7.657 |
| QuickEnrich contact finder, ICP review, site checks | free (credits_used checked on every page) | |

Cost per contact-ready lead: **1.449 credits** (approved projection 1.35, ceiling 1.69; the running stop never tripped,
the cap was never reached). At $0.004 per credit plus verification that is about $6.56 in all, about $0.0066 per lead.

The wallet fell $1.024 over the day, $0.26 more than this run's nine jobs charged. Every movement since 18:29 UTC matches a
job exactly; the gap is earlier and is not from this run's jobs (worth a look on the GetLeads billing page).

## ICP review (free)

| | firms |
|---|---|
| reviewed | 1,989 |
| fit (only these were enriched) | 828 |
| not fit | 717 |
| unsure (not enriched) | 444 |

Fit by source: ADV 482, QuickEnrich 330, Form D 16. By segment: pe_fund 605, holdco_search 131, family_office 52,
indie_sponsor 40. By tier: T1 155, T2 85, T3 588. The 14 firms added at the end are kept firms the first review never saw
(their only buyer-role contact came from an every-title contact pull); 5 were fit.

## Reveals (paid)

| stage | attempts | credits | emails found | contact-ready | credits per contact-ready |
|---|---|---|---|---|---|
| pilot stage 1 | 77 | 77 | 77 | 56 | 1.38 |
| pilot stage 2 | 39 | 39 | 39 | 29 | 1.35 |
| T1 | 260 | 259 | 259 | 170 | 1.52 |
| T2 | 142 | 142 | 142 | 97 | 1.46 |
| T3 | 870 | 866 | 866 | 602 | 1.44 |
| fill (next buyer-role contact at fit firms short of 2) | 167 | 66 | 66 | 46 | 1.44 |
| **all** | **1,555** | **1,449** | **1,449** | **1,000** | **1.449** |

No personal emails; no credit charged without an email. In the fill stage QuickEnrich answered 100 contacts with a free
`<name>@n/a` placeholder (no address), counted as not found.

By source: ADV 627 contact-ready (1.48 credits each), Form D 19 (1.58), QuickEnrich 354 (1.40).

## Verification (GetLeads)

| status of the 1,396 addresses | |
|---|---|
| valid | 764 |
| catch-all | 279 |
| ambiguous (mostly Proofpoint gateways) | 223 |
| greylisted (Mimecast; a re-check of all 129 returned greylisted again) | 129 |
| temp error | 1 |
| invalid / disposable / consumer | 0 |

## Contact-ready rule and what it removed

Contact-ready: an ICP-fit firm; a work email of this person at the firm (the firm's domain, or a domain the firm's own
site or the email domain's site shows to be the same firm); the local part fits the person's name; a buyer-role title;
one row per address; max 2 per firm; GetLeads valid or catch-all.

| removed from the found emails | |
|---|---|
| same address returned for two people (kept for the one whose name fits) | 47 |
| over 2 per firm (one firm under two or three website/email domains) | 16 |
| title is not a buyer role (chief of staff or assistant to the CEO, "office of the founder", former roles, officers of a portfolio or other company) | 21 |
| email at another company (portfolio company, new employer) | 13 |
| email that is not this person's | 12 |
| shared mailbox | 1 |

Off-domain emails were checked against both websites (free): of 65 firm-domain/email-domain pairs, 52 were confirmed as the
same firm (either site redirects to the other, the firm's site uses that mail domain, a subdomain, or the email domain's
site links to or names the firm), 7 are other companies, and 6 could not be read (counted only when the two domain names
share a 6+ letter prefix).

## leads.csv

`runs-private/pe-buyers-v1/leads.csv`: 1,339 rows at 812 firms (611 firms with at least one contact-ready lead), columns
firm, domain, segment, tier, signals, fund_size_band, source, contact_name, title, email, verify_status, verify_date.

| verify_status | rows | counted |
|---|---|---|
| valid | 730 | yes |
| catch_all | 270 | yes (flagged: the server accepts any address) |
| ambiguous | 214 | no, flagged |
| greylisted | 125 | no, flagged |

Contact-ready by segment and tier:

| segment | T1 | T2 | T3 | total |
|---|---|---|---|---|
| pe_fund | 182 | 97 | 476 | 755 |
| holdco_search | 14 | 9 | 117 | 140 |
| family_office | 2 | 1 | 57 | 60 |
| indie_sponsor | 1 | 4 | 40 | 45 |
| **total** | **199** | **111** | **690** | **1,000** |

By fund size band: unknown 358, <$25M 46, $25–100M 165, $100–250M 195, $250–500M 126, $500M–1B 110.

## What looked off

- **A quarter of addresses could not be confirmed.** 25% came back ambiguous or greylisted (security gateways), against
  about 0.5% in the roofing run the dry run borrowed its rate from. This is why the cost per lead is 1.45 and not 1.01.
  Those 339 rows stay in `leads.csv`, flagged.
- **270 of the 1,000 are catch-all.** Deliverable in principle, but the server accepts any address, so bounces will
  not show a wrong address.
- **QuickEnrich data quirks:** the same address for two people (47), titles of people at portfolio companies listed
  under the PE firm, a title filter that misses "Founding Partner", and `<name>@n/a` placeholders instead of "not found".
  All are handled by the rules above.
- **One firm, several domains:** SEC records, websites and mail domains often differ (abbreviations, rebrands). The cap
  counts them as one firm; a few firms may still appear under two names in `leads.csv` if nothing linked them.
- **T3-heavy:** 69% of contact-ready leads are T3 (no extra signal); T1 has 199.
- **Coverage left on the table:** 444 "unsure" firms (not enough website evidence) and 543 kept firms with no buyer-role
  contact with an email on file were not enriched.

## Tools

`docs/scalelab-sourcing/tools/pe_buyers/` (README lists the steps). Added in this run: `pe_alias.py`, `pe_reveal.py --stage
fill` and `--pull-fill-contacts`, `pe_qe.py contacts-all` and `title_role_ok`, `pe_icp_review.py build --all-title`, and
in `pe_leads.py` the linked-domain firm cap, the buyer-role rule and placeholder handling.
