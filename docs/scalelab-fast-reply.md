# ScaleLab fast reply mode (foundations)

Fast detection, an owner alert, and a reply screen with an editable draft. Nothing is ever sent without the owner pressing Send. Both flags default off.

## Detection

- **Before:** replies are observed by the check-only pass at :15 and :45 every hour (up to 30 minutes), plus the weekday send-window passes at :00 and :30, 07:00 to 11:30 Pacific.
- **With `SCALELAB_FAST_REPLY_ENABLED=true`:** a read-only probe runs every 2 minutes from 06:00 to 21:00 Pacific (`integrations/gmail-reply-probe.js`). It calls `users.history.list` per ScaleLab inbox from its own in-memory position. Only when a new INBOX message has arrived does it start the normal check-only pass, so classification runs only on new messages. It never moves the observer's checkpoint; if a triggered pass fails, the :15 and :45 pass still sees the same messages.
- **Only mail that can be a reply starts a pass (2026-12-09):** for each new INBOX message the probe reads the headers only (`users.messages.get`, format `metadata`) and starts a pass only when the check-only pass could tie it to a lead: the sender is a lead's address, the Gmail thread holds one of our recorded sends, `In-Reply-To`/`References` names one of our recorded Message-IDs, or it is a delivery notice (`integrations/fast-reply-candidate.js`). Other mail (mostly warm-up on activated inboxes, which kept passes running back to back all day) waits for the :15 or :45 pass. The lead index comes from the outreach snapshot, rebuilt at most every 10 minutes and only when a new message needs a verdict. Any doubt counts the message: an unreadable message, no `From`, or no lead index.
- **Deleted mail (2026-12-10):** a message Gmail reports as gone (404) by the time the probe reads it starts a pass only if it was in one of our lead threads. The check-only pass cannot read it either; it records it as unavailable and re-reads only its thread. Warm-up tools delete their mail within minutes, and on Dec 10 four such messages started two passes. Any other failed read still counts the message.

## Alerts

- **When:** a routed ScaleLab reply classified `interest`, `information_request`, `pricing_request`, `meeting_request`, `reschedule_request` or `sample_list_request` (the Campaign 3 / Campaign 4 Email 2 "yes"; its list is drafted in Gmail and the reply screen points there), received in the last 48 hours.
- **No missed replies while a pass runs:** the probe keeps its Gmail position until the check-only pass it asked for has actually started. If another agent pass is running, the next probe (2 minutes) sees the same messages and retries.
- **No-show prompt:** 15 minutes after a booked call starts, one SMS asks whether they showed (time and dashboard link only). Marking No show on the Pipeline card offers the same-day rebook email (`no_show_recovery_v1`: step 1 same day, with the booking link; a person still enrolls it, and it sends in the next weekday send window).
- **What:** one Telnyx SMS per reply, plus the ntfy push when `OWNER_PUSH_URL` is set: `{first name} at {company} replied ({intent}). Open: {link}`. The text never includes the prospect's email body or address, and a leak check refuses any text that would.
- **Failures:** retried once, then marked failed. They never block reply processing.
- **Quiet hours:** 21:00 to 06:00 Pacific. The alert is queued and goes out with the first probe at 06:00.

## Reply screen

- **Where:** dashboard → Sales → **Replies**, behind the existing login. It shows pending replies newest first, with the live Gmail thread, the lead, company, state, intent, time received, and an editable draft.
- **Send:**
  - Refused while any `[FILL: ...]` remains, in the browser and on the server.
  - Then the final gate runs with purpose `human_reply`: opt-out, bounce, the Suppression list and archive still refuse; only the routing `[MANUAL HOLD]` does not.
  - It also checks that the prospect's message is still the newest in the thread.
  - The reply goes from the original inbox in the same Gmail thread, with `In-Reply-To` and `References`, under a durable reservation (`human-reply:<action id>`). An uncertain outcome is never resent.
  - Finally it logs `human_response_sent`, keeps the lead held, and closes the item.
- **Save to Gmail drafts:** creates the draft in the same thread and sends nothing.
- **Dismiss:** closes the item.

## Drafts

`integrations/scalelab-reply-drafter.js` is pluggable: the Claude engine on the existing budgets (feature `reply_question_answer`), with a template fallback. The wording rules live in `docs/skills/scalelab-reply-drafting/RULES.md` and are read at call time. Facts come only from `product-facts.js`; anything else becomes `[FILL: ...]`. Mixed, negative, unsubscribe and unclear replies get no draft.

- **Times and link (2026-11-30):** every draft ends with two specific times and the booking link (`integrations/meeting-times.js`): the next business days at 10:00 and 13:00 on the owner clock (`SCALELAB_MEETING_SLOT_HOURS_PT`; US Pacific today, see `docs/business-clock-decision.md`), skipping weekends, the holiday blackout days and anything busy on the booking calendar (read-only), shown in the prospect's time zone from the agency's state. If the calendar cannot be read, the link alone.
- **Pricing:** a fixed answer, never model text: the owner's offer wording verbatim (`guarantee.js` `OFFER_STATEMENT`), then "There is also a one-time setup fee, covered on the call." No amounts anywhere. A model draft that paraphrases the offer or names an amount is replaced by the template.
- **Sample list:** the reply screen row carries a `[FILL: ...]` note pointing to the Gmail draft, so Send stays blocked there.

## Railway variables

| Variable | Value |
|---|---|
| `SCALELAB_FAST_REPLY_ENABLED` | `true` turns on the probe, queue, drafts and reply screen |
| `SCALELAB_REPLY_SMS_ENABLED` | `true` turns on the SMS alert (also needs the line above) |
| `SCALELAB_FAST_REPLY_LEAD_FILTER` | optional; `false` makes every new inbox message start a pass again (default: only mail that can be a lead's reply) |
| `TELNYX_API_KEY` | Telnyx API key (v2) |
| `TELNYX_FROM_NUMBER` | Telnyx sending number, E.164 |
| `TELNYX_MESSAGING_PROFILE_ID` | optional |
| `OWNER_ALERT_SMS_TO` | owner's mobile, E.164; set only in Railway |
| `OWNER_PUSH_URL` | optional ntfy topic URL |
| `DASHBOARD_PUBLIC_URL` | optional; defaults to `https://receptionist.scalelabai.ca` |

Migrations: `supabase/migrations/20261125120000_scalelab_reply_queue.sql` (RLS on, no anon or public policies, `service_role` only); `20261130120000_scalelab_reply_queue_sample_list_intent.sql` (adds `sample_list_request` to the intent check).
