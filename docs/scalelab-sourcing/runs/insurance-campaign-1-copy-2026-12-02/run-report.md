# Insurance Campaign 1: final copy v1 and assignment record (2026-12-02)

Counts only. Lead-level lists (the flagged leads, the endpoint responses) are in
`runs-private/insurance-campaign-1-copy-2026-12-02/` (not in git).
Campaign doc: [`docs/insurance-campaign-1.md`](../../../insurance-campaign-1.md).

**Result: the owner's final copy is in three slots as v1, and 716 leads carry their variant as REVIEW_READY. Nothing
was queued, routed or sent. The campaign is still paused, its daily share is still 0, and no lead is SEND_READY.**

## Copy

| Slot | State |
|---|---|
| `renewal_list_tx` | v1, the owner's text exactly |
| `renewal_list_or` | v1, the same text with "Oregon employers" in Email 1 |
| `hiring_growth` | v1, the owner's text exactly |
| `renewal_list_trucking` | empty (waits on the FMCSA data-source research) |
| `renewal_list_ca` | empty (waits on the CSLB data-source research) |
| `renewal_list_fl` | empty (no leads) |

No copy rule rejected any wording, so no word was changed.

## Render check (every lead to be assigned, Emails 1 to 3)

Run before the deploy on the leads rebuilt from the import payloads with the production import code; the counts were
then confirmed against the production database.

| Hook | Leads | All three emails render | Cannot render |
|---|---|---|---|
| `renewal_list_tx` | 520 | 490 | 30 |
| `renewal_list_or` | 42 | 42 | 0 |
| `hiring_growth` | 154 | 154 | 0 |
| **Total** | **716** | **686** | **30** |

Why the 30 cannot render (all `renewal_list_tx`):

| Reason | Leads | Effect |
|---|---|---|
| City is blank | 28 | The Texas copy names the city in every email: none of the three renders |
| Agency name has a doubled space | 2 | Emails 1 and 3 name the agency: they do not render |

A lead that cannot render is refused at render time; there is no fallback wording. Nine hiring leads also have no city,
which does not matter: that copy does not name the city.

Leads that render but would read wrong or awkwardly (a lead can be in more than one row):

| Issue | Leads |
|---|---|
| Agency name ends with a period ("..., Inc."): Email 1 prints a double period | 81 |
| Hiring copy prints the two-letter state code as a word: "employers in OK" (17), "in LA" (14), "in IN" (8) | 39 |
| Agency name in capitals | 30 |
| City field is not a city name (an address fragment, or "Texas") | 15 |
| First name carries an initial ("William C.") | 7 |
| Texas copy on a lead whose listed state is not Texas | 6 (1 of them also has no city) |
| First name in lower case or capitals | 4 |

192 of the 716 leads carry at least one flag; 524 carry none. The hiring copy prints the two-letter code for all 154
of its leads.

## Deploy

| Check | Result |
|---|---|
| Daily share before the deploy | `INSURANCE_CAMPAIGN_1_DAILY_SENDS` is not set on the service; every send run of the day logged `[insurance-share] ... share=0 (default) allowance=0 ... paused` |
| Commit | `c28184ae47a3d93d56d655a01eb603ea89de3488` on `fix/send-throughput-20261020` (fast-forward from `7f01c62`), service re-pinned to the SHA |
| When | 2026-12-02 20:12 UTC (Wednesday 12:12 PT), after the 07:00 to 11:30 PT send window, no pass running |
| Railway | `SUCCESS`, commit hash matches |
| Boot | All crons scheduled, send lock enabled, send-quota migration verified, no error line |
| What changed in code | The copy module, one comment, the tests and the doc. No gate, share, cap or send-path file |
| First check-only pass (12:15 PT) | Exit code 0, all sends skipped |
| Later the same day | Another session deployed `5530b3e` (a reply-routing fix) on top of this commit at 20:22 UTC. This commit is included unchanged: the insurance files are identical |

## Assignment

`POST /api/insurance/campaign-1/leads/assign`, `assign_variant_from_final_hook: true`,
`only_final_hooks: [renewal_list_tx, renewal_list_or, hiring_growth]`, `owner_approved_send_ready: false`.

| | renewal_list_tx | hiring_growth | renewal_list_or | Total |
|---|---|---|---|---|
| Expected | 520 | 154 | 42 | 716 |
| Dry run (the rule as given) | 520 | 154 | 42 | 716 planned, 0 refused |
| Written | 520 | 154 | 42 | 716, 0 refused, 0 conflicts |

The real run was sent as three requests, one per hook (the same rule, scoped with `only_final_hooks`), so that no
request ran long: 15 s, 50 s and 152 s. A repeat of the rule as given, as a dry run afterwards: 0 planned, 716
unchanged.

## After

| Check | Result |
|---|---|
| `GET /api/insurance/campaign-1/status` | 1,001 leads, all `Import`; "Copy assigned, awaiting approval" 716; "Awaiting copy" 285; queued 0; with a sender 0; contacted 0; sendable 0; paused; share 0, allowance 0 |
| Database | 520 / 154 / 42 are `ASSIGNED`, `v1`, `REVIEW_READY`; 268 trucking and 17 California are `AWAITING_COPY` and untouched; 0 `SEND_READY`; 0 activity events for any insurance lead |
| Campaign 3 and HOLD Company Test | Renders (35) and split plans byte-identical to the previous commit; queued leads unchanged (219 and 636); caps and inbox limits unchanged (170 a day, 25 a run); all 2,703 other leads unchanged |
| Send lock, reservations, observers | Healthy; no new reservation; 17 observers healthy |
| Check-only pass after the assignment (12:45 PT, on `5530b3e`) | Exit code 0, one corpus read, 17 observers healthy, all sends skipped; the status endpoint reads the same afterwards |

The live `[campaign-split]` line prints only in a send run; the first one on this commit is Thursday 2026-12-03 07:00 PT.

## Tests

Full suite 3,914: 3,907 pass, 7 skipped, 0 fail (previous commit: 3,910 / 3,903 / 7 / 0).
`test/insurance-campaign-1.test.js`: 23 of 23.

## Follow-up the same day: merge rules, and the leads the copy cannot be rendered for

Owner decision after the render check above ("go ahead with the suggested fix"): fix the cosmetic merges at render
time, and take the leads with a missing or wrong city out of the assignment. The copy text (v1) is unchanged.

**Result: 668 leads stay assigned as REVIEW_READY and every one renders all three emails cleanly. 48 leads went back
to "Awaiting copy" and cannot be re-assigned until their problem is fixed. Nothing was queued, routed or sent.**

### What changed in code (`b70a1bb`)

| Change | Effect on the list |
|---|---|
| A value ending in a period, before the sentence's own period, prints one period | 77 assigned leads: "..., Inc. You'd know" instead of "Inc.." |
| The hiring copy prints the state's name, not its code | all 154 hiring leads: "employers in Oklahoma" |
| An agency name typed all in capitals gets proper case; `Llc` / `Pllc` / `Llp` in capitals; doubled spaces collapsed | 42 agency names |
| A first name loses a trailing initial; a one-case name gets a capital | 11 first names |
| A city value is never repaired: one that is not a city name is refused | 15 leads |
| A one-state hook is only for a lead in that state (`renewal_list_tx` Texas, `renewal_list_or` Oregon) | 6 leads |
| A lead the copy cannot be rendered for cannot be assigned, is refused by the send gate, and is counted by the status endpoint (`cannotRender`) | 48 leads |

One mixed-case agency name with a capitalised part is left as typed (mixed-case names are not altered).

### Deploy

`b70a1bb886b94f3721e1e153e43338bfc6ca4711` on `fix/send-throughput-20261020` (fast-forward from `5530b3e`), pinned,
2026-12-02 21:23 UTC (Wednesday 13:23 PT), outside the send window, no pass running (the first push attempt stopped
because a pass was running, and was repeated once it had finished). Railway `SUCCESS`; crons scheduled; send lock
enabled; no error line. Full suite 3,925: 3,918 pass, 7 skipped, 0 fail (previous commit: 3,922 / 3,915).
Campaign 3 and Campaign 4 renders (35) and split plans byte-identical to the previous commit.

### Cleanup

`POST /api/insurance/campaign-1/leads/assign` with `"rules": { "unassign_unrenderable": true }`.

| Reason | Hook | Leads |
|---|---|---|
| City is blank | renewal_list_tx | 27 |
| City field is not a city name | renewal_list_tx | 12 |
| City field is not a city name | renewal_list_or | 3 |
| Lead is not in Texas | renewal_list_tx | 6 |
| **Total** | | **48** |

Dry run: 48 planned, 953 unchanged, 0 refused, the same 48 leads as the local run. Real run: 48 written, 0 refused,
0 conflicts. (One of the 28 blank-city leads is also outside Texas and is counted there.)

### After

| Check | Result |
|---|---|
| `GET /api/insurance/campaign-1/status` | 1,001 leads, all `Import`; "Copy assigned, awaiting approval" 668; "Awaiting copy" 333; `cannotRender` 48, of them still assigned 0; queued 0; with a sender 0; contacted 0; sendable 0; paused; share 0 |
| Database | `ASSIGNED`, `v1`, `REVIEW_READY`: renewal_list_tx 475, hiring_growth 154, renewal_list_or 39. `AWAITING_COPY`: trucking 268, Texas 45, California 17, Oregon 3. 0 `SEND_READY`; 0 activity events for any insurance lead |
| The owner's assignment rule again (dry run) | 0 planned, 668 unchanged, 48 refused `cannot_render`: the 48 cannot be swept back in |
| Render of all 668 assigned leads, Emails 1 to 3 | 0 failures; 0 doubled periods; 0 state codes; 0 doubled spaces |
| Campaign 3 and HOLD Company Test | Queued leads unchanged (219 and 636); caps and inbox limits unchanged; all 2,703 other leads unchanged |
| Send lock, reservations, observers | Healthy; no new reservation; 17 observers healthy |

To use one of the 48: change its `final_hook` to a hook whose copy it can render (for example `hiring_growth`, which
needs a state but no city), or give it a corrected value. The imported fields are sealed, so a corrected city needs a
correction path that does not exist yet.
