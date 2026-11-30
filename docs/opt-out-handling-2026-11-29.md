# Opt-out handling: rule, backfill and watchdog (2026-11-29)

Owner request 2026-11-29. Counts only; no addresses. Code map: `.claude/skills/salespipeline2-outreach-safety/references/code-map.md`
("Replies").

## What was wrong

Prospects who asked us to stop were left unsuppressed when they did not use a phrase the rule knew. The rule read
"unsubscribe", "opt out", "remove me / us" and "stop emailing". It did not read:

| What the prospect sent | Why it was missed |
|---|---|
| `unsuscribe` | a misspelling |
| `STOP` above a name and company | a bare word; only "unsubscribe"-style phrases were opt-outs |
| `stop` above "Regards" and a signature | the same |
| `Stop Sent from my iPhone` | iPhone Mail sends HTML only, so the word and the device signature arrive as one line |

Each was stored as "needs human", with no Suppression row.

## The rule now

`integrations/canonical-reply.js`, `explicitOptOutSignal`. Text only, read from the prospect's own words (the quoted
thread and our own footer are stripped first, as before), and decided before any model is asked.

1. **A phrase, anywhere in the message.** As before: unsubscribe, opt out, remove me, remove us, take me off,
   stop emailing, do not email me again. Added: un-subscribe, unsub, unsubscribed, opting out, opt me out,
   take my name off, remove my email, remove from your list, remove this email from your list,
   stop e-mailing / mailing / spamming, stop sending me (these / emails).
2. **A misspelled "unsubscribe".** A word that starts "un" or "us" and is within two edits of "unsubscribe":
   unsuscribe, unsubcribe, unsubscibe, unsubsribe. "subscribe" and "subscribed" never qualify.
3. **A bare command: "stop" or "remove".** Only when it is the message: the first line is just that word (with
   "please", "thanks" or a sign-off), after a device signature such as "Sent from my iPhone" is removed, and what
   follows is no longer than a signature (12 lines, 800 characters). A greeting line before it is ignored. The subject
   counts as a bare command only when the message has no body.

Not an opt-out: "stop" or "remove" inside a sentence ("stop by Tuesday", "we had to stop hiring", "remove the second
paragraph"). "Please stop contacting me" keeps its existing category, an explicit rejection, which is also suppressed
globally.

**Unsubscribe means, as before:** the lead is marked Unsub with `[REPLY: Unsubscribed]`, the address goes on the global
Suppression list, the sequence ends (every send purpose is refused at the final gate), and nothing is sent in reply.
No send path, gate, cap or copy changed.

One limit, by design and unchanged: on the ScaleLab reply route an **automatic reply** (Auto-Submitted header) is not
opted out by wording alone, because autoresponders carry their own list wording. It waits for a person.

## Backfill

Every stored inbound reply of every client and campaign was re-read with the rule, by the same function the agent's
replay uses.

| | Count |
|---|---|
| Stored inbound replies | 122 |
| With stored text (scanned) | 103 |
| Without stored text (cannot be re-read) | 19 |
| Opt-outs under the old rule | 17 |
| **Opt-outs under the new rule** | **22** |
| **Missed until now** | **5** |

The 19 replies without stored text are 17 from the July and August 2026 med-spa and dental campaigns and 2 calendar
notices. All 19 are on archived leads, which no send path can mail.

The 5 missed opt-outs:

| Shape | Lead | State before | Action |
|---|---|---|---|
| `unsuscribe` | client lead, archived | not suppressed | suppressed 2026-11-29 |
| `STOP` + signature | client lead, archived | not suppressed | suppressed 2026-11-29 |
| `stop` + regards + signature | ScaleLab, Staffing Outreach Campaign 2, archived | not suppressed | suppressed 2026-11-29 |
| "please remove this email from your list" (an automatic reply: the addressee had died) | ScaleLab, Industrial Campaign 3, **active**, waiting as an autoresponder | not suppressed | suppressed 2026-11-29 |
| `Stop Sent from my iPhone` | ScaleLab, Industrial Campaign 3, Done | already on the Suppression list (as Not Interested) | none needed |

Four addresses were added to the global Suppression list, each through the dashboard's manual unsubscribe
(`PATCH /api/coldemail/:id/stage`), one call, with a state check before and after. Result on production after the
deploy (`GET /api/ops/opt-out-scan`): 22 opt-out replies, 22 on the Suppression list, 0 left to suppress.

`GET /api/ops/opt-out-scan` is read only and can be run again at any time.

## Reply watchdog

`[ReplyWatchdog] URGENT: 7 human reply(s) lack a disposition` had been printing on every pass. Six were replies to
archived leads of an offboarded client; one was a reply a person had already re-classified. The watchdog counted
neither as a disposition.

Now a reply needs no further watching when any of these holds (`integrations/reply-watchdog.js`):

- a person answered on the thread, an automated answer was sent, or it is in human review (unchanged);
- **the lead is archived**;
- **a person corrected its classification** (an active override made after the reply arrived);
- **the lead is suppressed**: an Unsubscribed, Not Interested or Bounced tag, or the address is on the Suppression list.

A `[MANUAL HOLD]` alone is not a disposition: a held reply still waits for a person and still alerts.

An earlier alert whose reply now has a disposition is marked resolved once, with a `watchdog_alert_resolved` ledger
event that records why.

Result on production: the first pass after the deploy (2026-11-30 04:07 UTC) recorded one resolution for each of the
20 alerts ever raised. The 7 that were open: 6 `lead_archived`, 1 `classification_corrected`. The other 13 had been
answered long before: 12 `human_response`, 1 `later_thread_review`. The 04:15 UTC check-only pass printed no watchdog
alert, and the health check `reply.orphaned_human_inbound` passes.

## Deploy

| Check | Result |
|---|---|
| Commit | `9ab7468398649fd8d4415d342ec453ba9c288200` on `fix/send-throughput-20261020` (fast-forward from `40b7852`), service re-pinned to the SHA |
| When | 2026-11-30 03:47 UTC (Sunday 19:47 PT): outside every send window, no pass running |
| Railway | `SUCCESS`, commit hash matches |
| Boot | All crons scheduled, send lock enabled, send-quota migration verified, staffing shadow and agent v2 without authority, no error line |
| Caps, inbox limits, observers | Unchanged; all 8 active observers healthy |
| Send lock, reservations | Healthy; no new reservation |
| Insurance Campaign 1 | Unchanged: paused, 1,001 leads in Import, 0 queued, share 0 |
| Existing leads | All 3,702 ScaleLab rows identical before the deploy and after the first passes |
| Ledger since the deploy | Only the 20 resolution events; no lead row written |
| Check-only pass 04:15 UTC | Exit code 0, all sends skipped |

## Tests

`test/opt-out-handling.test.js` (20 tests): each rule, including `STOP`, `unsuscribe` and `Stop Sent from my iPhone`
from the production messages; sentences that must not opt out; no model call on either reply path; the observer
planning the suppression for an HTML-only iPhone message; the final gate refusing every send purpose; the replay of
stored replies; the scan; each watchdog disposition and the resolution record.

Full suite 3,787: 3,776 pass, 7 skipped, 4 fail (the known date / timezone tests, identical on the base). Campaign 3
and Campaign 4 renders (35) and split plans are byte-identical to the base; no campaign copy, share, gate or
write-path file changed.

One pin was narrowed (`test/scalelab-reply-routing.test.js`): it had asserted that a bare "stop" with no verified
ScaleLab history planned no suppression. It now asserts what it was for: that plan equals the baseline plan and holds
no ScaleLab-route suppression.
