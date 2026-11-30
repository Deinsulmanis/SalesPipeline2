# Insurance Campaign 1: deploy and import record (2026-11-29)

Counts only. The lead rows, payloads and endpoint responses are in `runs-private/` (not in git).
Build notes and the turn-on steps: [`docs/insurance-campaign-1.md`](../../../insurance-campaign-1.md).

**Result: 1,001 leads imported into Insurance Campaign 1, all in `Import` / "Awaiting copy". Zero queued, zero
routed to a sender, zero contacted, zero sendable. No send, no queueing, no cap change.**

## Deploy

| Check | Result |
|---|---|
| Commit | `40b78521798bc1f30692ea6a6c402ed0c97903fd` on `fix/send-throughput-20261020` (fast-forward from `041e6d8`) |
| How | Service source re-pinned to the full SHA (a push alone does not deploy this service) |
| When | Deployment created 2026-11-30 00:19 UTC (Sunday 16:19 PT), outside every send window, no agent pass running |
| Railway status | `SUCCESS`, commit hash matches; the previous deployment (`041e6d8`) removed |
| Predeploy | `send quota migration verified on dedicated send-lock Postgres` |
| Crons at boot | All scheduled: outreach agent (:00 / :30, 07:00 to 11:30 PT, Mon to Fri), sender refill, Jole refill, check-only (:15 / :45), fast-reply probe, Calendar syncs, billing, sample restock, landing reconciler, Smartlead reconcile, daily digest, late-reply watcher |
| Send lock | `[send-lock] enabled`; `/api/send-lock/health` ok, enabled, postgres |
| Caps | Unchanged against the pre-deploy snapshot: ScaleLab 170 a day and 25 a run, ceiling 185, six active senders, every inbox limit and status identical |
| Staffing shadow / agent v2 | Unchanged: shadow mode, no send authority |
| Boot log | No `[FATAL]`, no 402, no error line |
| Insurance Campaign 1 | `paused: true`, `live: false`, daily share configured 0, allowance 0, all six copy slots `empty` |

### Campaign 3 and Campaign 4 unchanged

- Renders: 35 Campaign 3 and Campaign 4 renders give the same SHA-256 on the deployed commit and on `041e6d8`
  (`2030d1d7…be0cd4c`).
- Daily split plans (100 / 70 with rollover, follow-ups first): same SHA-256 on both (`824dcc84…d7c13126`).
- Both are pinned in `test/insurance-campaign-1.test.js` (I16).
- The live `[campaign-split]` and `[insurance-share]` log lines print only in a send run. The first one after this
  deploy is Monday 2026-11-30 07:00 PT.

## Tests (deployed commit)

3,767 tests: 3,756 pass, 7 skipped, 4 fail.

The 4 failures are the known date / timezone tests and fail identically on the base `041e6d8`:

1. `9. a Vancouver wall-clock time round-trips through UTC across DST`
2. `a contacted lead keeps its thread even if its id is on the list`
3. `live refill also respects the remaining normal windows for each client`
4. `Vancouver calendar days keep the wall-clock time across DST and midnight`

`test/insurance-campaign-1.test.js`: 19 of 19 pass, including: an insurance lead without copy cannot be queued
(queue route, write path, routing, final gate), Campaign 3 / 4 renders and shares unchanged, and the staffing
sample-list flow does not fire for an insurance lead.

## Import

Source: `approved_contacts_AB.csv` (1,004 rows), sent as three requests (350 / 350 / 304), each dry-run on
production first. Run 2026-11-30 00:23 UTC (Sunday 16:23 PT), no agent pass running.

| | Count |
|---|---|
| Received | 1,004 |
| **Imported** | **1,001** |
| Refused | 3 |
| Already imported (no-op) | 0 |

### Refused, by reason

| Reason | Count | What it was |
|---|---|---|
| `duplicate_in_batch` | 1 | A second contact at an agency already in the same request; the first contact was kept |
| `company_in_insurance_campaign_1` | 2 | A second contact at an agency whose first contact was imported in an earlier request |
| Already in Campaign 3, Campaign 4 or an earlier ScaleLab campaign | 0 | |
| Other client's lead (`cross_client_duplicate`) | 0 | |
| Suppressed | 0 | |
| Invalid address, personal mailbox, unverified, missing field | 0 | |

All three refused rows are Texas (Cohort A) contacts. One contact per agency is in the campaign.

### Imported, by cohort

| Cohort | Imported | In the list |
|---|---|---|
| A_TX (Texas) | 520 | 523 |
| A_OR (Oregon) | 42 | 42 |
| B (other states) | 439 | 439 |
| **Total** | **1,001** | 1,004 |

### Imported, by `final_hook`

| final_hook | Imported |
|---|---|
| renewal_list_tx | 520 |
| renewal_list_trucking | 268 |
| hiring_growth | 154 |
| renewal_list_or | 42 |
| renewal_list_ca | 17 |
| renewal_list_fl | 0 |

### Imported, by `hook_segment`

| hook_segment | Imported | final_hook today |
|---|---|---|
| (blank: Cohort A) | 562 | renewal_list_tx 520, renewal_list_or 42 |
| B_trucking | 268 | renewal_list_trucking |
| B_hiring | 141 | hiring_growth |
| B_CA_contractors | 17 | renewal_list_ca |
| B_FL | 13 | hiring_growth (no usable Florida renewal source yet) |

Catch-all addresses: 116 (they queue last when sending starts).

## Post-import checks

| Check | Result |
|---|---|
| `GET /api/insurance/campaign-1/status` | leads 1,001; `byStage` Import 1,001; `byCopyState` "Awaiting copy" 1,001; queued 0; withSender 0; contacted 0; sendable 0 |
| Database (`outreach_leads`, read only) | 1,001 rows, 1,001 distinct addresses, client `scalelab`, stage `Import`, no sender, no email status, no step, never emailed |
| Activity (`crm_events`, read only) | 0 events for any insurance lead; 0 events tagged `insurance_campaign_1` |
| ScaleLab `Queued` leads by campaign | Campaign 4 636, Campaign 3 219, earlier 1, Insurance Campaign 1 **0** |
| Leads that existed before the deploy | All 2,399 present, none changed (id, address, stage, email status, step, last emailed, campaign, lead type) |
| Send-lock reservations | No new row (one old `reconciliation_required` row from 2026-10-16 is unchanged) |
| First check-only pass after the import (00:45 UTC) | Exit code 0, `Detection complete, skipping all sends`; no insurance line, no error from the new code |
| Lead cache after the import | Rebuilt cleanly: 6,132 leads before, 7,133 after (+1,001) |

The check-only pass still prints `[ReplyWatchdog] URGENT: 7 human reply(s) lack a disposition`. That line has been
printing with the same count since before this deploy (seen from 21:15 UTC on `041e6d8`); it is not about insurance
leads.

Note: between the pre-deploy snapshot (23:46 UTC) and this deploy, another session imported and queued 302 Campaign 4
"HOLD Company Test" leads (created 23:47 UTC, on `041e6d8`). They are not part of this work; none shares an address
or a domain with an insurance lead.

## Not done (by design or out of scope)

- No copy exists. Every variant assignment is refused until a slot is filled.
- The agent has no insurance send path, and insurance reply drafts are placeholders. See "How to turn it on later".
- `CURRENT_PRODUCTION_BASELINE.md` was not refreshed, and `main` was not brought up to production.
