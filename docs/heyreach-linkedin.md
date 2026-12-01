# HeyReach (LinkedIn) for ScaleLab

A minimal LinkedIn channel beside the email campaigns. ScaleLab only. It never sends email, and it changes no campaign, cap, window or copy.

- **Off by default.** `HEYREACH_ENABLED` must be exactly `true`. With it off: no request goes to HeyReach, webhooks answer 503, the push and the sweep refuse to run for real (their dry runs still work), and the scheduled jobs do nothing.
- **Two migrations.** `20261201120000_heyreach_linkedin.sql` (events and profile mapping) and `20261201130000_linkedin_outreach.sql` (the outreach queue, the ledger, and the two extra event types). Until the second is applied, the outreach routes answer `not_installed` and events are still handled as before.
- **Secrets live in Railway only:** `HEYREACH_API_KEY` and `HEYREACH_WEBHOOK_SECRET`. Neither is logged, returned by an endpoint or committed. The boot line reports only whether each is set: `[heyreach] init enabled=… apiKey=set|unset webhookSecret=set|unset`.
- Changing a Railway variable redeploys the service. Do it outside the send windows (ScaleLab 07:00 to 11:30 Pacific, Jole 07:00 to 11:59 Chicago, weekdays).

## What each event does

HeyReach calls `POST /api/webhooks/heyreach`. Six event types are handled: Connection Request Sent, Connection Request Accepted, Message Reply Received, InMail Reply Received, and (optional, for status only) Message Sent and InMail Sent. Any other type is acknowledged and not stored.

1. **Stored once.** Each real-world event is one row in `heyreach_events`, keyed by a hash of the event (lead, campaign, sender for a connection event; conversation, message time and text for a reply). A repeated delivery finds the row and does nothing again.
2. **Matched to a lead** by LinkedIn profile URL (the mapping stored when the lead was pushed), then by email (HeyReach sends back the address the lead was pushed with). The lead must be ScaleLab's.
3. **No match:** the event is kept as an orphan and shown under "Events with no matching lead". No lead is touched. If an orphan reply is an opt-out and names an address, that address still goes on the global Suppression list.
4. **Connection and sent events** are logged on the lead timeline with `channel: linkedin`.
5. **A reply**, in this order:
   1. `[MANUAL HOLD]` is written on the lead and read back. Every send gate refuses a held lead, so no ScaleLab campaign emails them. A scheduled resume (`[RESUME: …]`) on that lead is cancelled, so the hold lasts until you release it.
   2. The reply text is classified by the existing reply classifier. Only the prospect's own messages are read, never ours.
   3. Unsubscribe or not interested: the same sticky tag, stage and status as an email reply (`[REPLY: Unsubscribed]` / `Unsub`, or `[REPLY: Not Interested]` / `Done`), and the address goes on the global Suppression list. This is permanent, exactly as for an email opt-out.
   4. The reply is logged on the timeline and a reply task is created (`linkedin_reply_task`, shown in the LinkedIn workspace).
   5. One owner alert: the same SMS switch, wording and quiet hours as email reply alerts ("Anna at Acme replied (on LinkedIn: wants a meeting). Open: …/#linkedin"). It never contains the message or an address.
6. **Tracking**, last: the lead's row in `linkedin_outreach` moves to the status the event means (see Tracking below). It is last so that a tracking problem can never delay the hold.

If a step fails (Supabase or Sheets unavailable), the event is marked failed and retried every five minutes, resuming after the steps already done. An outage is never read as "no such lead".

**Releasing the hold** is your decision and uses the existing reactivation controls, which live in the Pipeline lead drawer (Reactivate: keep manual, or schedule a resume time). A lead that already has a Pipeline card is released there. A lead that is only in Outreach is first promoted to the Pipeline (Open lead in the LinkedIn workspace, then Promote), which gives it the same controls. This integration adds no release path of its own. "Mark handled" in the LinkedIn workspace closes the task only; it does not release the hold.

Limits to know:
- HeyReach sends Message Reply Received and InMail Reply Received for the **first** reply in a conversation only. Later messages (including a later "stop") do not arrive unless an Every Message Reply Received webhook is added, which this integration does not handle yet.
- A reply is answered in HeyReach or LinkedIn. Nothing here sends a LinkedIn message.
- A LinkedIn opt-out behaves like an email opt-out everywhere, including the Calendar gate: if that person later books a meeting, the booking cannot be applied to a suppressed lead and automation waits for a person, exactly as today. A lead that is only on hold (not opted out) books normally.
- The reply text is stored in `heyreach_events` (server-side key only) and on the lead timeline, like an email reply's text.

## Webhook setup

1. Generate a secret on your own machine (at least 16 characters; 64 hex is good):

   ```bash
   openssl rand -hex 32
   ```

2. Railway, project `modest-peace`, service `SalesPipeline2`, Variables:
   - `HEYREACH_WEBHOOK_SECRET` = the secret
   - `HEYREACH_ENABLED` = `true` (when you want events accepted)

3. HeyReach: Integrations, Webhooks, Create Webhook. One webhook per event type, each with the same URL:

   ```
   https://receptionist.scalelabai.ca/api/webhooks/heyreach?token=<the secret>
   ```

   Events: Connection Request Sent, Connection Request Accepted, Message Reply Received, InMail Reply Received. Add Message Sent and InMail Sent if you want the `messaged` and `inmail_sent` statuses filled automatically, and only after the second migration is applied (before it, those two types cannot be stored and HeyReach would see errors). Campaigns: all, or only the two campaigns you push from here.

4. Check it, without touching any lead:

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' -X POST 'https://receptionist.scalelabai.ca/api/webhooks/heyreach' -H 'Content-Type: application/json' -d '{}'
   ```

   That prints `401`. With `?token=<the secret>` it prints `200` and the body is `{"status":"ignored"}` (an empty event is not one of the handled types), or `503` while `HEYREACH_ENABLED` is not `true`.

HeyReach does not sign deliveries and offers only a URL, so the secret travels in the URL. It is visible in Railway's HTTP logs to people with access to the Railway project. To rotate it, change the variable and edit the webhook URLs. A relay that can add headers may send `X-HeyReach-Secret: <secret>` or `X-HeyReach-Signature: <hex HMAC-SHA256 of the raw body>` instead.

## The outreach queue

Leads reach HeyReach in two steps, and only the second one talks to HeyReach.

1. **Load** a reviewed list into `linkedin_outreach` with status `queued`. Loading pushes nobody.
2. **Push** the day's quota from the queue: caps first, then who and when (below).

The list is `runs-private/linkedin-reengage-<date>/linkedin_list.csv` (git-ignored; it never goes in the repo). Columns used: `linkedin_url`, `lead_id` or `email`, `arm` (`side_by_side` or `re_engage`), `score`, `title`. Name, company and email are taken from the CRM's own lead, not from the file. The file's `next_email_due` and `email_step` columns are ignored: both are worked out from live state at push time.

```bash
node scripts/heyreach-push-linkedin-list.js load runs-private/linkedin-reengage-<date>/linkedin_list.csv
```

That is a dry run. Add `--apply` to queue. A row is not queued, with its reason, when the lead has replied, opted out, bounced, been booked or held, is archived, is in HOLD Company Test or Insurance Campaign 1, is not a ScaleLab lead, has no member profile URL, repeats in the file, or is already loaded. The script holds no HeyReach key: it talks to this CRM's dashboard API (`DASHBOARD_USER` / `DASHBOARD_PASSWORD` in the environment or `.env`).

## Caps

Enforced here, before anything is pushed. HeyReach's own limits are a second fence, not the first.

| Variable | Default | Meaning |
|---|---|---|
| `LINKEDIN_WEEKLY_CAP` | 100 | Most leads pushed in any 7 consecutive days (today and the 6 before it) |
| `LINKEDIN_DAILY_CAP` | 20 | Most leads pushed in a day |
| `LINKEDIN_DAILY_CAP_WEEK1` | 15 | The daily cap during week 1 (never above the normal cap) |
| `LINKEDIN_START_DATE` | first push day | First day of week 1, `YYYY-MM-DD` Pacific. Week 1 is that day and the 6 after it |
| `INMAIL_MONTHLY_CREDITS` | 50 | InMail credits per calendar month |
| `LINKEDIN_NOTES_ENABLED` | false | Send each lead's connection note |
| `LINKEDIN_AUTO_PUSH_ENABLED` | false | The weekday 06:35 Pacific job pushes without a person |
| `HEYREACH_CAMPAIGN_ID_SIDE_BY_SIDE`, `HEYREACH_CAMPAIGN_ID_RE_ENGAGE` | none | The HeyReach campaign of each arm. An arm with no id is not pushed |
| `HEYREACH_LINKEDIN_ACCOUNT_ID` | none | Optional sender to assign leads to |

- Weekdays only. `SEND_BLACKOUT_DAYS` (the variable email uses, with the same built-in holidays) also blocks LinkedIn pushes.
- Only that day's quota is pushed: the smaller of what is left today and what is left in the 7-day window.
- A value that is not a whole number blocks every push and names the variable. It never falls back to a default.
- The quota is spent in `linkedin_ledger` by compare-and-set before a lead is sent, and each lead is claimed (`queued` to `pushed`) before it is sent. Two runs at once cannot exceed a cap or push a lead twice. If HeyReach definitely refuses a batch, those leads go back to the queue and their quota is returned. If the outcome is uncertain (a timeout), they stay `pushed` and the quota stays spent: never resent, never over the cap.

## Who is pushed, and when

Arm A first, then Arm B fills what is left of the day's quota. Within an arm: highest score first. Scores tie often, so the tie-break matters: in Arm A the lead whose email day is soonest, then the one whose email has been due longest (the order the sender itself works through follow-ups, so on a day with more follow-ups due than can be sent the request goes to the leads who are emailed first), then lead id.

**Arm A, `side_by_side`.** The lead is in an email sequence. It is pushed only when its next email is at most 2 business days away, so the request lands beside an email. The email day is worked out from what was really sent and the real send schedule:

- the shared cadence (`sequence-timing.js`) applied to the lead's actual sends: Email 2 is Email 1 + 3 days; Email 3 is the later of Email 1 + 7 days and Email 2 + 3 days;
- the first real send window at or after that time (weekdays 07:00 to 11:30 Pacific), so an email due after a day's last window counts as the next morning;
- moved past blackout days. Weekends and blackout days are not business days.

A lead still waiting for Email 1 is not pushed on a guess. Email 1 goes when its inbox has room, which the queue does not fix in advance; the lead waits (`email_1_not_sent_yet`) and is pushed the business day after Email 1 actually goes out, when Email 2 is 2 business days away.

**Arm B, `re_engage`.** The lead's sequence is finished. It waits (`active_sequence`) while email is still working it.

**Never pushed, and removed from the queue** (status `suppressed` with the reason): replied, opted out or on the Suppression list, bounced, booked or promoted, on a person's hold, archived, in HOLD Company Test or Insurance Campaign 1, or not a ScaleLab lead. An out-of-office autoresponder is not a reply.

```bash
node scripts/heyreach-push-linkedin-list.js push
```

A dry run: it prints the quota, who would be pushed and why the rest wait, and a digest. The real run is `push --apply --confirm <digest>` and is refused if the plan has changed. It needs `HEYREACH_ENABLED=true`. Nothing here starts, resumes or edits a HeyReach campaign; HeyReach refuses leads for a campaign that is not active.

## Notes

`integrations/linkedin-note-variants.json` holds two or three connection-note variants (300 characters at most, no pricing; both are checked when the file is read). Each lead gets one variant, chosen from its lead id so it never changes. The variant and the rendered text are stored on the lead's row (`note_variant`, `note_text`) and the text is sent to HeyReach as the lead's custom field `linkedin_note`.

- `LINKEDIN_NOTES_ENABLED=false`: leads are pushed with no note (`note_variant` = `no_note`) and the field is not sent.
- The committed copy is placeholder text and the file says so (`"placeholder": true`). While it does, `LINKEDIN_NOTES_ENABLED=true` pushes nobody. Replace the three texts and set `"placeholder": false`.
- With notes on, a lead with no first name, or whose rendered note is over 300 characters, waits instead of being sent a broken note.

## Tracking

| HeyReach event | Status | Also |
|---|---|---|
| Connection Request Sent | `request_sent` | counts one request sent for that day |
| Connection Request Accepted | `accepted` | |
| Message Sent | `messaged` | |
| Message Reply Received | `replied` | the reply path above: hold, classify, task, owner SMS |
| InMail Sent | `inmail_sent` | uses one InMail credit |
| InMail Reply Received | `inmail_replied` | refunds that credit, once; the reply path above |

A status never moves backwards, each time is set once, and a repeated or late event counts nothing twice. A request with no acceptance after 14 days becomes `not_accepted`; a later acceptance still moves it to `accepted`. HeyReach has no API call that withdraws one lead's request, so set "withdraw after 14 days" on the campaign's connection step (below). `withdrawn` exists as a status for a manual correction; nothing sets it automatically.

## Suppression in both directions

- **LinkedIn to email.** A LinkedIn or InMail reply puts `[MANUAL HOLD]` on the lead before anything else, which every email send gate refuses. See "What each event does".
- **Email to LinkedIn.** Every 30 minutes (06:07 to 20:37 Pacific) a sweep reads the canonical state of the leads that are in HeyReach. A lead that has replied by email, opted out, bounced, been booked or been put on hold becomes `suppressed` with the reason, and is stopped in its campaign (`POST /campaign/StopLeadInCampaign`). A lead that was only queued just leaves the queue.
- **If HeyReach cannot stop it.** A stop that fails for a passing reason is retried on the next sweeps, 5 tries in all. A stop HeyReach refuses outright, or that still fails after 5 tries, is handed to you: one SMS naming the lead ("Stop Anna Lee at Acme Staffing in HeyReach by hand (replied by email). HeyReach could not remove them."), through the same SMS switches and quiet hours as reply alerts. The lead is listed under "Stop in HeyReach by hand" in the LinkedIn workspace until you press Mark stopped. If the SMS is off or fails, the lead stays on that list and the alert is tried again.
- Stopping a lead ends its HeyReach sequence. It does not withdraw a connection request that was already sent.

## InMail recommendations

A flag only. Nothing here sends an InMail. A lead becomes `inmail_recommended` when its request has gone 7 days without acceptance (and fewer than 14), its score is in the top quarter of all leads loaded, email shows no reply or other stop, it is not suppressed, and InMail credits remain this month. Ranked by score, then the longest wait. The list, including leads already recommended, never exceeds the credits left.

Credits: `INMAIL_MONTHLY_CREDITS`, minus InMails sent this month, plus refunds (an InMail that got a reply). An InMail you send by hand is recorded with "Mark InMail sent" in the LinkedIn workspace; one sent by a HeyReach campaign is recorded by the InMail Sent webhook.

## Daily summary

The owner digest card (18:00 Pacific) carries a LinkedIn tile while HeyReach is on, and the LinkedIn workspace shows the same numbers live: leads pushed today and in the last 7 days against the caps, requests sent, acceptance rate, replies, InMail credits left, today's InMail candidates (name, company, title, LinkedIn URL, score, the emails they have had), and results by arm and by note variant.

```bash
node scripts/heyreach-push-linkedin-list.js summary
```

Counts are printed; the candidate list names people, so it is written to `runs-private/` and not printed.

## HeyReach settings to match

| Where in HeyReach | Set |
|---|---|
| Two campaigns, one per arm, both active (running) | Their ids in `HEYREACH_CAMPAIGN_ID_SIDE_BY_SIDE` and `HEYREACH_CAMPAIGN_ID_RE_ENGAGE` |
| LinkedIn account, daily connection request limit | 15 in week 1, then 20. HeyReach has a daily limit per account and no weekly one; the weekly 100 is enforced here |
| Connection request step, note | `{linkedin_note}` as the whole note, with an empty fallback message, while notes are on. A step with no note while notes are off |
| Connection request step, withdraw | Withdraw the request after 14 days |
| InMail steps | None. InMails are your decision from the candidate list |
| Webhooks | The four events above (plus Message Sent and InMail Sent if wanted), all to the URL in "Webhook setup" |

## Dashboard

Growth, LinkedIn (`#linkedin`): caps and results, leads to stop by hand, InMail candidates, replies with their text, classification, hold state and task, per-campaign counts, every lead's events, and orphan events. LinkedIn events also appear in each lead's own timeline, labelled LinkedIn.

## Code

| Piece | Where |
|---|---|
| API client (kill switch, rate limit, retries; list campaigns, add leads, stop a lead) | `integrations/heyreach-client.js` |
| Auth, payload normalisation, event key, own reply text, timeline rows | `integrations/heyreach-events.js` |
| Event processing, hold and opt-out actions, alert dispatch, tracking hook | `integrations/heyreach-webhook.js` |
| Event storage (`heyreach_events`, `heyreach_leads`) | `integrations/heyreach-store.js`, `supabase/migrations/20261201120000_heyreach_linkedin.sql` |
| Caps, week 1, push days, InMail credits | `integrations/linkedin-config.js` |
| Rules: who is pushed and when, event tracking, 14-day rule, InMail rule, summary | `integrations/linkedin-outreach.js` |
| Note variants | `integrations/linkedin-notes.js`, `integrations/linkedin-note-variants.json` |
| List parsing and the load plan | `integrations/linkedin-list.js` |
| Queue and ledger storage (`linkedin_outreach`, `linkedin_ledger`) | `integrations/linkedin-outreach-store.js`, `supabase/migrations/20261201130000_linkedin_outreach.sql` |
| Load, daily push, sweep, owner alert for a failed stop, summary | `integrations/linkedin-runner.js` |
| Routes | `integrations/heyreach-routes.js`, `integrations/linkedin-routes.js` |
| Operator script | `scripts/heyreach-push-linkedin-list.js` |
| Wiring (canonical lead reads and writes, Suppression list, classifier, SMS, crons) | `server.js`, block "HEYREACH (LinkedIn, ScaleLab only)" |
| Tests | `test/heyreach.test.js`, `test/linkedin-outreach.test.js` |

Read-only checks: `GET /api/linkedin/heyreach/status` (switches and unfinished-event counts), `GET /api/linkedin/overview`, `GET /api/linkedin/summary`, `GET /api/linkedin/heyreach/campaigns` (campaign ids). An event that keeps failing can be retried with `POST /api/linkedin/events/<key>/retry`.
