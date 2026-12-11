# Re-engagement Staffing Campaign: the pool, 2026-12-11 (lead ids only)

The lists behind [`docs/reengagement-staffing-campaign.md`](../../../reengagement-staffing-campaign.md), read from
Supabase on 2026-12-11 00:10 UTC. **This repository is public, so these files hold lead ids, reasons, dates and flags
only:** no email, name, company, domain or city. Look up anything else by `lead_id` in `outreach_leads` (read-only).
The full files with contact columns were in `runs-private/reengagement-staffing/` of the session that built them
(git-ignored, session-local; the owner keeps the download `reengagement-staffing-2026-12-11-private.tgz`).

| File | Rows | Columns |
|---|---:|---|
| `eligible-526.csv` | 526 | `lead_id`, `greeting_fallback` (Y = "hey there,"), `metro_fallback` (Y = "your area"), and the V1 row's `original_stage`, `original_email_step`, `original_last_touch_date`, `original_sender_inbox_id` |
| `hold-feb.csv` | 238 | `lead_id`, `domain_last_contacted` (last Campaign 3 / Campaign 4 send to the lead's email domain), `also_excluded_for` (set on the 19 excluded anyway: 17 archived, 2 replied) |
| `canada-97.csv` | 97 | `lead_id`, `signals` (`location_canada_or_province`, `email_tld_ca`, `website_tld_ca`) |
| `excluded-other.csv` | 123 | `lead_id`, `reason` (`not_sent` 27, `bounced` 12, `unsubscribed` 7, `replied` 16, `archived` 61), `last_touch` |
| `previews-5.txt` | 5 | Rendered previews (copy v1), first names masked as `[first name]` |

Every V1 lead is in exactly one of `eligible`, `hold-feb` (the 219 without `also_excluded_for`), `canada` or
`excluded-other`: 526 + 219 + 97 + 123 = 965.

## How it was built

Source: `outreach_leads` where `coalesce(intended_campaign_version, campaign) =
'industrial_staffing_employer_acquisition_v1'`, with `crm_events` joined by `lower(trim(email))`. The first matching
rule decides:

1. `not_sent`: no distinct non-empty `provider_message_id` on an `initial_email_sent` or `follow_up_sent` event.
2. `bounced`: more `email_bounced` than `email_bounce_retracted` events.
3. `unsubscribed`: any `unsubscribe_reply`.
4. `replied`: any `gmail_reply_evaluated`, `reply_decision_recorded`, `needs_human_reply`, `positive_reply`,
   `call_booked`, `closed_lost`, `sales_outcome_recorded`, `pipeline_promoted` or `stage_changed`.
5. `archived`: any `lead_archived`.
6. `domain_hold`: the lead's email domain had an `initial_email_sent` / `follow_up_sent` event with `campaign_version`
   `industrial_staffing_campaign_3` or `hold_company_test_campaign_4`.
7. `canada`: email domain ends `.ca`, website ends `.ca`, or the stored location names Canada or a province.
8. Otherwise `eligible`.

The app's own flags (`GET /api/coldemail`, which applies the Suppression list) were checked on the 526: 0 suppressed,
0 held, 0 bounced, 0 with a reply.

## Check before using

The pool changes as events arrive, and the domain HOLD grows while Campaigns 3 and 4 send. Re-run the rules above and
compare the MD5 of each bucket's ids, sorted and comma-joined (`md5(string_agg(lead_id, ',' order by lead_id))`),
with the values from 2026-12-11:

| Bucket | Count | MD5 of sorted ids |
|---|---:|---|
| eligible | 526 | `bc0198f921ed3294049d244b01c0286a` |
| domain_hold | 219 | `26e80e7fa303e6659ba1cafaedf9b8cf` |
| canada | 97 | `79c7bae67e9e6d92af6c415b081a85ef` |
| archived | 61 | `331d3d7a127b951384857796e25c6d81` |
| not_sent | 27 | `cd1ccff358a41c1f253efd1cbc854e22` |
| replied | 16 | `9929b416f88b381fdcfb50c194247ec9` |
| bounced | 12 | `bfade1fbd28daf72600990de2761a43a` |
| unsubscribed | 7 | `0c41c7f6a7f6723f12a620c8f806ba52` |
| all 238 HOLD leads | 238 | `ea063a39b888b3393c424b15da05eee0` |

A difference means the pool moved: report it to the owner before importing.

## The move (option A), 2026-12-11 06:55–06:58 UTC

The production move (`POST /api/reengagement-staffing/leads/move`, four batches) took the 526 eligible ids above. It
moved **524** and refused 2 as `replied`: both have a `pipeline_promoted` event in the app's activity log that the
`crm_events` mirror does not hold, so the SQL above could not see it.

| Bucket | Count | MD5 of sorted ids |
|---|---:|---|
| moved into `reengagement_staffing_campaign_1` | 524 | `ad9b10765b44dae809fc7c7829adc898` |
| refused at the move (`replied`) | 2 | `mu5sratzcfciood6bar`, `mu69dn6y9hdwmnpvzh6` |

Re-check with `GET /api/reengagement-staffing/status` (`leads`, `leadIdsMd5`) or in Supabase:
`md5(string_agg(lead_id, ',' order by lead_id))` over rows whose `campaign_notes` carry
`"schema":"reengagement_staffing_profile_v1"`.
