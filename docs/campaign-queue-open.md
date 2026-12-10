# Queueing open, sending paused: Commercial Roofing, Insurance Campaign 1, Security Firms Campaign

Owner go-ahead 2026-12-10: every lead in the three verticals gets its copy assigned and can be queued from the
pipeline UI. Sending stays off. This is the same state staffing V1 had before its launch ("Ready: queueing only").

## What changed

| Piece | Before | Now |
| --- | --- | --- |
| Campaign gate | One send block: no copy, not SEND_READY or paused → refused, for queueing and sending alike | Two blocks. The **queue block** checks identity, profile, VALID contact, copy assigned and renders, SEND_READY, then live **or queue open**. The **send block** is unchanged and still refuses every lead (`*_LIVE = false`; Roofing and Security also have no send path) |
| Flags | `COMMERCIAL_ROOFING_LIVE`, `INSURANCE_C1_LIVE`, `SECURITY_FIRMS_LIVE` = false | Unchanged, plus `COMMERCIAL_ROOFING_QUEUE_OPEN`, `INSURANCE_C1_QUEUE_OPEN`, `SECURITY_FIRMS_QUEUE_OPEN` = true |
| Registry | status `draft`; not offered for routing | status still `draft` (no send, analytics default or attribution treats it as live); new `queueOpen` lets routing offer it for queueing |
| Template | `ready: false` | still `ready: false`; new `queueReady: true`, accepted only by `validateRoute(... preparation: true)` (queueing and sender assignment) |
| Queue dialog | Commercial Roofing read as the retired "roofing" type; the three versions were never listed | Each campaign's own lead type; its copy shows "queueing only, sending paused" |
| SEND_READY | No route could set it (assign routes refuse `owner_approved_send_ready`) | `POST /api/outreach/campaigns/send-ready-approval` (below) |
| Send agent | One warning per queued lead per run | One `[campaign-hold]` line per campaign per run |
| Send Monitor | Would have counted these queued leads as expected sends | New column "Queued, sending paused"; they stay out of the forecast |

Paths that decide delivery are unchanged: `routedLeadReady` (agent selection, the balancer's movability, reporting),
the send blocks and the final gate (`send-safety-revalidate.js`). An approved, queued lead is refused by each of them
(`test/campaign-queue-open.test.js` QO4). It is never counted as an inbox's load or moved by the refill.

## SEND_READY approval

`POST /api/outreach/campaigns/send-ready-approval`, dry run unless `dry_run: false`:

```json
{ "schema": "campaign_send_ready_approval_v1", "campaign_id": "commercial_roofing_campaign_1",
  "approved_by": "owner", "all_review_ready": true, "dry_run": true }
```

`campaign_id` is one of `commercial_roofing_campaign_1`, `insurance_campaign_1`, `security_firms_campaign_1`. Give
`all_review_ready: true` or `lead_ids: [...]` (at most 2000). Only `campaign_notes` is written: the sealed profile is
re-sealed with `review_status` moved from REVIEW_READY to SEND_READY and nothing else changed. Each campaign's write
guard allows exactly that re-seal, on a never-contacted Import-stage lead whose copy renders. Every lead goes through
`applyLeadChanges`, one compare-and-set per lead.

Refused, with a code, and left as it is: a suppression tag or open `[MANUAL HOLD]`, or an address on the Suppression
list (`held_or_suppressed`); contacted or not at Import (`lead_not_editable`); contact status not VALID; awaiting copy;
an unreadable profile. An already approved lead is `unchanged`. The response has counts and lead ids only.

Re-running a copy assignment on an approved lead returns it to REVIEW_READY (the assign routes always seal
REVIEW_READY). Run the approval again afterwards.

## Queue readiness (read-only)

`GET /api/outreach/campaigns/:campaignId/queue-readiness` runs the queue route's own checks on every Import-stage lead of
the campaign, without writing or reserving anything:
1. the campaign queue gate;
2. queue eligibility;
3. automatic inbox assignment;
4. route;
5. campaign version;
6. cold sender pool.

It returns:
- `queueable`;
- refusals by reason, plus their lead ids;
- the automatic inbox preview;
- the recipient-provider policy. The policy is reported, not run.

## Inboxes

Owner decision 2026-12-10: a ScaleLab lead of any type may use any active ScaleLab inbox (`allowedForLead`). Before,
every type other than staffing and dental went to `primary` only. Still excluded: warming, paused and held inboxes, the
staffing-only inbox, and other clients' inboxes.

The automatic assignment spreads a queued batch over the active inboxes by daily limit. Queued leads of a paused
campaign are not send load, so the refill neither counts nor moves them, but admission counts them
(`parkedFirstTouch` in `sender-balance.js`). Each 100-lead batch from the UI is therefore spread on top of the earlier
ones, not as if they did not exist.

An inbox that turns active later (the warming inboxes) gets none of the leads already queued while the campaign is
paused. Once the campaign is live, its queued leads become movable and the 06:40/06:50 refill tops every active inbox
up to its daily target from them.

## Still to do before any of them sends (each an owner decision)

1. Send path in `outreach-agent.js` for Roofing and Security (render branch at step 1, the follow-ups and the body check).
   Insurance's is also not wired.
2. Which inboxes send each campaign: today every active ScaleLab inbox may (`allowedForLead`).
3. Daily share. ScaleLab's cap is 245 and 170 is protected for Campaigns 3 and 4. Insurance has
   `INSURANCE_CAMPAIGN_1_DAILY_SENDS`; Roofing and Security have no share yet.
4. Reply wording for each campaign.
5. Catch-all ordering for Roofing and Security. Insurance already sends catch-alls last.
6. Set the campaign's `*_LIVE = true`.

To close queueing again, set its `*_QUEUE_OPEN = false`. Leads already queued stay queued and still cannot send.
