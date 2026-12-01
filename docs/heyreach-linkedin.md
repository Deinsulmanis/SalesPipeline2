# HeyReach (LinkedIn) for ScaleLab

A minimal LinkedIn channel beside the email campaigns. ScaleLab only. It never sends email, and it changes no campaign, cap, window or copy.

- **Off by default.** `HEYREACH_ENABLED` must be exactly `true`. With it off: no request goes to HeyReach, webhooks answer 503, the push refuses to run, and the maintenance tick does nothing.
- **Secrets live in Railway only:** `HEYREACH_API_KEY` and `HEYREACH_WEBHOOK_SECRET`. Neither is logged, returned by an endpoint or committed. The boot line reports only whether each is set: `[heyreach] init enabled=… apiKey=set|unset webhookSecret=set|unset`.
- Changing a Railway variable redeploys the service. Do it outside the send windows (ScaleLab 07:00 to 11:30 Pacific, Jole 07:00 to 11:59 Chicago, weekdays).

## What each event does

HeyReach calls `POST /api/webhooks/heyreach`. Four event types are handled: Connection Request Sent, Connection Request Accepted, Message Reply Received, InMail Reply Received. Any other type is acknowledged and not stored.

1. **Stored once.** Each real-world event is one row in `heyreach_events`, keyed by a hash of the event (lead, campaign, sender for a connection event; conversation, message time and text for a reply). A repeated delivery finds the row and does nothing again.
2. **Matched to a lead** by LinkedIn profile URL (the mapping stored when the lead was pushed), then by email (HeyReach sends back the address the lead was pushed with). The lead must be ScaleLab's.
3. **No match:** the event is kept as an orphan and shown under "Events with no matching lead". No lead is touched. If an orphan reply is an opt-out and names an address, that address still goes on the global Suppression list.
4. **Connection events** are logged on the lead timeline with `channel: linkedin`.
5. **A reply**, in this order:
   1. `[MANUAL HOLD]` is written on the lead and read back. Every send gate refuses a held lead, so no ScaleLab campaign emails them. A scheduled resume (`[RESUME: …]`) on that lead is cancelled, so the hold lasts until you release it.
   2. The reply text is classified by the existing reply classifier. Only the prospect's own messages are read, never ours.
   3. Unsubscribe or not interested: the same sticky tag, stage and status as an email reply (`[REPLY: Unsubscribed]` / `Unsub`, or `[REPLY: Not Interested]` / `Done`), and the address goes on the global Suppression list. This is permanent, exactly as for an email opt-out.
   4. The reply is logged on the timeline and a reply task is created (`linkedin_reply_task`, shown in the LinkedIn workspace).
   5. One owner alert: the same SMS switch, wording and quiet hours as email reply alerts ("Anna at Acme replied (on LinkedIn: wants a meeting). Open: …/#linkedin"). It never contains the message or an address.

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

3. HeyReach: Integrations, Webhooks, Create Webhook. One webhook per event type, four in all, each with the same URL:

   ```
   https://receptionist.scalelabai.ca/api/webhooks/heyreach?token=<the secret>
   ```

   Events: Connection Request Sent, Connection Request Accepted, Message Reply Received, InMail Reply Received. Campaigns: all, or only the campaigns you push from here.

4. Check it, without touching any lead:

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' -X POST 'https://receptionist.scalelabai.ca/api/webhooks/heyreach' -H 'Content-Type: application/json' -d '{}'
   ```

   That prints `401`. With `?token=<the secret>` it prints `200` and the body is `{"status":"ignored"}` (an empty event is not one of the four types), or `503` while `HEYREACH_ENABLED` is not `true`.

HeyReach does not sign deliveries and offers only a URL, so the secret travels in the URL. It is visible in Railway's HTTP logs to people with access to the Railway project. To rotate it, change the variable and edit the four webhook URLs. A relay that can add headers may send `X-HeyReach-Secret: <secret>` or `X-HeyReach-Signature: <hex HMAC-SHA256 of the raw body>` instead.

## Pushing a LinkedIn list

```bash
node scripts/heyreach-push-linkedin-list.js runs-private/linkedin-reengage-<date>/linkedin_list.csv --campaign "<HeyReach campaign name>"
```

That is a dry run: nothing is pushed. It prints the counts and writes the full plan to `heyreach_push_dry_run.json` beside the list. The real run adds `--apply --confirm <digest from the dry run>` and is refused if the plan has changed since. `--account-id <n>` assigns the leads to one HeyReach LinkedIn account; without it HeyReach assigns them.

The list needs a LinkedIn URL column and an email (or `lead_id`) column; first name, last name (or one name column) and company are optional. Each lead is sent with its LinkedIn URL, and name, company and email both as HeyReach's own fields and as custom fields (`first_name`, `last_name`, `company`, `email`).

A row is skipped, with the reason in the plan, when:

| Reason | Meaning |
|---|---|
| `suppressed_unsubscribed`, `suppressed_not_interested`, `suppressed_bounced`, `suppressed_list` | opt-out, rejection or bounce tag on the lead, or the address is on the Suppression list |
| `manual_hold`, `archived` | held by a person, or archived |
| `active_sequence` | queued or mid-sequence in an email campaign, or in an active stage sequence |
| `unknown_lead`, `not_scalelab` | no ScaleLab lead matches the row, so its state cannot be shown |
| `state_unknown` | the lead's email status is not one the system recognises |
| `no_linkedin_url`, `duplicate_in_file`, `already_pushed` | no member profile URL, repeated in the file, or already in that campaign |

The script holds no HeyReach key. It posts the list to this CRM (`POST /api/linkedin/heyreach/push`), which checks every row against canonical lead state at that moment (one corpus read, the Suppression list read strictly) and talks to HeyReach with the key in Railway. Run it with `DASHBOARD_USER` / `DASHBOARD_PASSWORD` in the environment or `.env`.

The push never starts, resumes or edits a HeyReach campaign. The campaign must already exist; HeyReach refuses leads for a campaign that is not active, and that refusal is shown as is. With `HEYREACH_ENABLED` off, the dry run still shows who would be skipped but cannot look the campaign up.

## Dashboard

Growth, LinkedIn (`#linkedin`): totals, replies with their text, classification, hold state and task, per-campaign counts (pushed, sent, accepted, replied; each counted once per lead), every lead's events, and orphan events. LinkedIn events also appear in each lead's own timeline, labelled LinkedIn.

## Code

| Piece | Where |
|---|---|
| API client (kill switch, rate limit, retries) | `integrations/heyreach-client.js` |
| Auth, payload normalisation, event key, own reply text, timeline rows | `integrations/heyreach-events.js` |
| Event processing, hold and opt-out actions, alert dispatch | `integrations/heyreach-webhook.js` |
| Storage (`heyreach_events`, `heyreach_leads`) | `integrations/heyreach-store.js`, `supabase/migrations/20261201120000_heyreach_linkedin.sql` |
| List plan and push | `integrations/heyreach-push.js`, `scripts/heyreach-push-linkedin-list.js` |
| Routes and the dashboard read model | `integrations/heyreach-routes.js` |
| Wiring (canonical lead read/write, ledger, Suppression list, classifier, SMS) | `server.js`, block "HEYREACH (LinkedIn, ScaleLab only)" |
| Tests | `test/heyreach.test.js` |

Read-only checks: `GET /api/linkedin/heyreach/status` (switches and unfinished-event counts), `GET /api/linkedin/overview`. An event that keeps failing can be retried with `POST /api/linkedin/events/<key>/retry`.
