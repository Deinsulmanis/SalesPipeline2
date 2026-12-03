# Insurance Campaign 1 follow-up: data sources, the 48 held leads, agency name display (2026-12-02)

Counts only. Lead-level lists (the re-hooked leads, the names whose printed form changed, the endpoint requests and
responses) are in `runs-private/insurance-campaign-1-followup-2026-12-02/` (not in git).
Campaign doc: [`docs/insurance-campaign-1.md`](../../../insurance-campaign-1.md).
Earlier record of the same day: [`../insurance-campaign-1-copy-2026-12-02/run-report.md`](../insurance-campaign-1-copy-2026-12-02/run-report.md).

**Result: 715 leads carry copy v1 as REVIEW_READY and every one renders Emails 1 to 3. 286 leads are "Awaiting copy":
268 trucking and 17 California (their data sources are usable, so they were not re-hooked) and 1 lead with no US
state on file. Nothing was queued, routed, approved or sent. The campaign is still paused and its daily share is
still 0.**

## Part A: renewal data sources

An earlier report exists, so no new research was done:
`docs/scalelab-sourcing/segments/renewal-data-sources-2026-11-29.md` on branch `claude/insurance-pilot-2026-11-26`
(commit `497686e`; it is not on the production branch). Its samples are in
`runs-private/renewal-research-2026-11-29/`. It is a reading of published terms, not legal advice.

| Source | Leads | Verdict | Evidence in the report |
|---|---|---|---|
| FMCSA carrier insurance filings (DOT open data portal, `data.transportation.gov`) | trucking, 268 | **USABLE**, with conditions we can meet | Public bulk API and CSV, refreshed daily, free, no login. US federal government work, no licence restriction (17 U.S.C. § 105; catalogue access level "public"). No clause against commercial use found |
| California CSLB licence master and workers' comp file (`cslb.ca.gov` data portal) | California, 17 | **USABLE** | Public statewide CSV / XLS, refreshed daily, free, no login. State use policy: public domain unless otherwise indicated. About 100% of insured rows carry policy effective and expiration dates; 11.6% of the sample expire 60 to 120 days out |
| Florida DWC Proof of Coverage | none (no lead carries `renewal_list_fl`) | Online export **NOT USABLE** for bulk (reCAPTCHA, one date and one county per export). A public records request would be usable once delivered; none was sent | The 13 Florida-segment leads have been on `hiring_growth` since the import and are among the assigned leads |

What the FMCSA verdict does not cover, and the copy must respect:

- **It is not workers' comp data.** The filings are commercial auto liability, cargo and bonds for interstate for-hire
  carriers.
- **The renewal date is an estimate.** These filings run until cancelled, so the date on file is when the current
  policy was filed; the renewal month is taken from its anniversary.
- **Coverage is partial.** In the sample of 200 carriers, 69% had a liability filing with a date, 30% were in the
  current file and 40% only in the legacy file frozen in May 2026; 18% had an anniversary 60 to 120 days out.

Attribution and endorsement: neither source's published terms require an attribution line. Neither may be presented as
endorsing or being affiliated with ScaleLab or the agency: the copy can say where the data comes from ("public FMCSA
filings", "the CSLB licence file"), not that FMCSA, the DOT, CSLB or the State of California provides, approves or
recommends the list. Both publish the data as-is, current only as of the download date. CSLB publishes no email
addresses; carrier contact fields are personal data for owner-operators.

### The rule applied

Both sources are usable, so **no trucking or California lead was re-hooked and no copy was written**. All 285 stay in
"Awaiting copy" with their hooks.

### What a renewal-list hook would need

| | Trucking (`renewal_list_trucking`, 268) | California (`renewal_list_ca`, 17) |
|---|---|---|
| Data pipeline | Pull the FMCSA insurance, insurance-history and census files by state (current file first, legacy file as fallback); keep active interstate for-hire carriers with a liability filing; take the renewal month from the filing anniversary; keep those 60 to 120 days out; drop cancelled filings; re-pull before each use | Download the CSLB workers' comp file and licence master; keep current policies expiring 60 to 120 days out; join on licence number for business name, city, phone and classification; re-pull before each use |
| What a sample can show | Carrier name, city, fleet size, estimated renewal month | Contractor name, city, classification, policy expiry date. No email address |
| Copy slot | Empty. Needs its own wording: commercial auto, not workers' comp; timing stated as an estimate; no implied FMCSA or DOT endorsement | Empty. The Texas and Oregon wording fits in shape (real workers' comp expiry dates), about California contractors |
| Lead values | 266 of 268 have a usable first name, agency and state; 259 have a usable city (6 blank, 3 not a city). The leads are spread over 23 states, so copy that names the state fits better than copy that names the city | All 17 have a usable first name, agency, city and state |
| Code | A one-state rule is not needed | `HOOK_STATE` needs `renewal_list_ca: 'CA'` if the copy is about California employers |
| Also needed for both | A way to deliver the sample the copy offers: a reply asking for it is a manual hand-off today | same |

If the owner prefers not to build either: 266 of the 268 trucking leads and all 17 California leads can render the
`hiring_growth` copy as it stands.

## Part B: the 48 held leads

`POST /api/insurance/campaign-1/leads/assign`, one record per lead: `final_hook: hiring_growth`,
`copy_variant: hiring_growth`, `owner_approved_send_ready: false`.

| | Leads |
|---|---|
| Dry run | 47 planned, 1 refused (`cannot_render`: state is blank), 0 unchanged |
| Real run (16 s) | 47 written, 0 conflicts, 1 refused (the same lead) |
| The refused lead, `final_hook` only (dry run, then real) | 1 written: `hiring_growth`, still "Awaiting copy" |

| Held because | Hook before | Leads | Now |
|---|---|---|---|
| City is blank | renewal_list_tx | 27 | hiring_growth, v1, REVIEW_READY |
| City field is not a city name | renewal_list_tx | 12 | hiring_growth, v1, REVIEW_READY |
| City field is not a city name | renewal_list_or | 3 | hiring_growth, v1, REVIEW_READY |
| Lead is not in Texas | renewal_list_tx | 5 | hiring_growth, v1, REVIEW_READY |
| Lead is not in Texas | renewal_list_tx | 1 | hiring_growth, "Awaiting copy": **cannot render, no US state on file** |
| **Total** | | **48** | 47 assigned, 1 not |

The 47 render Emails 1 to 3 (the hiring copy names the state, not the city). The one that cannot has a city name where
the state should be and no US state code; the hiring copy needs the state. It looks like a lead outside the United
States and is a candidate for removal rather than for a corrected value.

## Part C: agency name display rule

At render time an agency name that carries a partner, division or tagline tail prints only the part before it; the
legal form stays; the stored name is not changed. The rule and its guards are in the campaign doc ("Agency name display
rule"); the code is `withoutNameTail` in `integrations/insurance-campaign-1-copy.js`.

| | Leads |
|---|---|
| Leads whose printed agency name changes | 25 of 1,001 |
| ...by tail: a hyphen or slash and a tagline, person or place | 17 |
| ...a trade mark sign | 4 |
| ...a partner or division phrase | 2 |
| ...words after a legal form and a comma | 2 |
| ...by copy state after Part B: assigned (Emails 1 and 3 change, Email 2 does not name the agency) | 17 (renewal_list_tx 13, hiring_growth 3, renewal_list_or 1) |
| ...awaiting copy (trucking) | 8 |
| Emails of every other assigned lead | byte-identical to the previous commit (698 of 715) |

One trucking lead's name was longer than 80 characters and could not be printed at all; without its tail it is 24
characters, so no lead has an agency name that cannot be printed.

Names with an oddity the rule deliberately leaves as stored (8 leads): three bracketed abbreviations, two names joined
by an unspaced slash, one abbreviation and its expansion around a spaced slash, one double-barrelled name with a spaced
hyphen, one place name with no separator.

## Part D: deploy

| Check | Result |
|---|---|
| Commit | `27927b162bde065330f1af402389fa8cc6d650e1` on `fix/send-throughput-20261020` (fast-forward from `f3bda07`), service re-pinned to the SHA |
| When | 2026-12-03 02:47 UTC (Wednesday 2026-12-02 18:47 PT), outside the 07:00 to 11:30 PT send window, after the 18:45 check pass had exited, no pass running |
| Railway | `SUCCESS`, commit hash matches; live 02:52 UTC |
| Boot | All crons scheduled, send lock enabled, send-quota migration verified, staffing-shadow authority unchanged, Node version unchanged, no error line |
| What changed in code | `mergeValue` for the agency name, its tests, the doc. No gate, share, cap, assignment or send-path file |
| Campaign 3 and HOLD Company Test | Renders (35) and the 100 / 70 split plans byte-identical to `f3bda07`; queued leads unchanged (219 and 636) |
| Caps | 170 a day and 25 a run, unchanged |
| Every non-insurance lead row | Unchanged: the revision fingerprint of all 6,132 rows is the same before the deploy and after the assignment |
| Send lock, reservations | Healthy; no new reservation (one old reconciliation row from October, as before) |
| First check-only pass on the new commit (19:14 PT) | Exit code 0, one corpus read (7,133 leads), the 17 active mailbox observers read incrementally and report healthy, 11 replies found of 4,606 checked (the same as before the deploy), all sends skipped. The insurance status reads the same afterwards. Nine archived mailboxes log "access not configured", as they did on the previous commit |

## After

| Check | Result |
|---|---|
| `GET /api/insurance/campaign-1/status` | 1,001 leads, all `Import`; "Copy assigned, awaiting approval" 715; "Awaiting copy" 286; `cannotRender` 1 (`hiring_growth: state is blank`), of them assigned 0; queued 0; with a sender 0; contacted 0; sendable 0; paused; share 0, allowance 0 |
| Database | 48 insurance rows changed, the 48 of Part B; 0 `SEND_READY`; 0 activity events for any insurance lead |

| Hook | REVIEW_READY (v1) | Awaiting copy | Total |
|---|---|---|---|
| renewal_list_tx | 475 | 0 | 475 |
| hiring_growth | 201 | 1 | 202 |
| renewal_list_or | 39 | 0 | 39 |
| renewal_list_trucking | 0 | 268 | 268 |
| renewal_list_ca | 0 | 17 | 17 |
| **Total** | **715** | **286** | **1,001** |

Queued 0. Routed (with a sender) 0. `SEND_READY` 0. Contacted 0.

## Tests

Full suite 3,939: 3,932 pass, 7 skipped, 0 fail (previous commit `f3bda07`: 3,938 / 3,931 / 7 / 0).
`test/insurance-campaign-1.test.js`: 27 of 27. I27 is new; two older assertions that pinned the previous printing of a
tail (in I23 and I24) moved with the rule.
