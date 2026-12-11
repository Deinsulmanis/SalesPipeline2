# PE buyers v1: ICP review and pilot stage 1 checkpoint, 2026-12-11

Owner instruction: 1,000 contact-ready leads, QuickEnrich for emails with a 2,000-credit cap, stay within the ICP, GetLeads
for verification. The task's spend rules still apply: first spend at most 100 credits, continue only within 25% of the
projected cost per contact-ready lead, auto-stop above 1.25x. Counts only; lead data is in `runs-private/pe-buyers-v1/`.

**Status: stopped at the stage 1 checkpoint (1.35 credits per contact-ready lead vs the 1.26 ceiling). Waiting on the
owner.**

## ICP review (free)

Each enrichable firm (an ICP-title contact with an email on file) was checked against its own website: a rules pass, then
a per-firm review of the site text by a fixed rubric. Firms the first pass could not decide had more pages fetched and got
a second look. Only "fit" firms are enriched.

| | firms |
|---|---|
| reviewed (all enrichable firms: T1 409, T2 148, T3 1,418) | 1,975 |
| fit | 823 |
| not fit (venture, growth/minority, real estate, credit, fund of funds, wealth, hedge, advisors, operating companies, large sponsors, non-US) | 712 |
| unsure (not enough evidence; not enriched) | 440 |

Fit by source: ADV 477, QuickEnrich 330, Form D 16. By segment: pe_fund 601, holdco_search 131, family_office 51,
indie_sponsor 40. By tier: T1 154, T2 84, T3 585. Contacts at fit firms (max 2 per firm): 1,388.

## Pilot stage 1 (paid)

Seeded random sample of the fit pool, stratified by segment: 33 ADV firms, 11 Form D firms (the whole Form D fit pool
is 16, so stage 1 is two thirds of it), 33 QuickEnrich firms. One contact per firm.

| | all | ADV | Form D | QuickEnrich |
|---|---|---|---|---|
| reveals | 77 | 33 | 11 | 33 |
| QuickEnrich credits | 77 | 33 | 11 | 33 |
| email found | 77 | 33 | 11 | 33 |
| personal email | 0 | 0 | 0 | 0 |
| work email at another company | 1 | 0 | 0 | 1 |
| GetLeads valid | 41 | 19 | 4 | 18 |
| GetLeads catch-all | 17 | 7 | 1 | 9 |
| GetLeads ambiguous (mostly Proofpoint gateways) | 11 | 3 | 3 | 5 |
| GetLeads greylisted (Mimecast; still greylisted on a re-check) | 8 | 4 | 3 | 1 |
| **contact-ready (valid or catch-all, firm email)** | **57** | 26 | 5 | 26 |
| **credits per contact-ready lead** | **1.35** | 1.27 | 2.20 | 1.27 |

Projection was 1.01 (ceiling 1.26). Found rate (100%) and personal-email rate (0%) beat the projection. The miss is
verification: 25% of addresses came back ambiguous or greylisted, against about 0.5% in the roofing run the projection
borrowed. Those rows stay in `leads.csv`, flagged, and are not counted.

Spend so far: 77 QuickEnrich credits (balance 22,025 → 21,948); GetLeads verification $0.0425 (wallet $8.681 →
$8.6385).

## Re-baselined projection (for the owner's decision)

At the stage 1 rate (74% of reveals contact-ready), revealing every remaining contact at fit firms (1,311 more):

| | credits | contact-ready | flagged (ambiguous/greylisted) | cost at $0.004/credit + $0.0005/verify |
|---|---|---|---|---|
| remaining | ~1,311 | ~970 | ~330 | ~$5.90 |
| total with stage 1 | ~1,388 | **~1,030** | ~350 | ~$6.25 |

That is about 1.35 credits per contact-ready lead, under the 2,000-credit cap, with a margin of only ~30 leads over
1,000. More margin, if needed: other ICP-title people at fit firms (charged only when an email is found), and the 440
unsure firms.
