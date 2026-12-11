# Email verification outcomes

Owner brief 2026-12-09. After a verifier run (GetLeads), the result is written
onto each named lead so that invalid addresses can never be sent and the send
order can later prefer the strongest addresses.

## Route

`POST /api/email-verification/outcomes` (auth). Dry run unless `dry_run` is
`false`. A live run requires Supabase primary reads and canonical writes; each
lead is one compare-and-set through `applyLeadChanges` on the notes the plan
read, then the Sheets mirror.

```json
{
  "schema": "email_verification_outcomes_v1",
  "provider": "getleads",
  "verified_on": "2026-12-09",
  "job_ids": ["<verifier job id>"],
  "applied_by": "owner",
  "records": [
    { "lead_id": "<optional>", "email": "<address>", "campaign_id": "<campaign id>",
      "result": "valid | invalid | ambiguous | temp_error | greylisted",
      "catch_all": true, "action": "hold | send_last | record" }
  ],
  "dry_run": true
}
```

At most 1,000 records per request. Only these campaigns are accepted:
`commercial_roofing_campaign_1`, `security_firms_campaign_1`,
`insurance_campaign_1`, `industrial_staffing_campaign_3`,
`hold_company_test_campaign_4`, and (owner, 2026-12-11)
`reengagement_staffing_campaign_1`.

## What each action writes

Only the `notes` column changes.

| Action | Notes change | Effect |
|---|---|---|
| `hold` | `[MANUAL HOLD]` (once) + result tag ending `; excluded` | Excluded from sending: selection and the final gate both read `[MANUAL HOLD]` (`sendSuppressionReason`). Releasable only by the existing Resume path |
| `send_last` | result tag ending `; send last` | Still sendable; lowest send rank |
| `record` | result tag | Still sendable |

The result tag is one bracketed note, kept current (a newer one replaces the
older one):

```
[EMAIL VERIFY: getleads 2026-12-09 valid catch-all]
[EMAIL VERIFY: getleads 2026-12-09 ambiguous not catch-all; send last]
[EMAIL VERIFY: getleads 2026-12-09 invalid; excluded]
```

## Guards

- A record names its lead by email (exactly one lead), must name that lead's
  campaign, and an optional `lead_id` must match.
- An `invalid` result can only be held.
- A hold that a past `[RESUME: ...]` would release is refused for a person to
  decide; this path never removes a tag.
- Never touches `campaign_notes`. The sealed campaign profiles (including
  `review_status`) are read-only by design, so a held Campaign 3 or 4 lead keeps
  `review_status` `SEND_READY` in its profile; the hold is what stops it.
- Never releases a marker, never changes stage, status, step, sender or routing,
  never queues, routes or sends.

## Send rank

`emailVerificationRank(lead)`: 0 valid and not catch-all, 1 valid on a
catch-all domain, 2 send last, 3 excluded or invalid, `null` with no record.
Only the Re-engagement Staffing journey reads it (2026-12-11): its Email 1s go
in this order, a lead with no record or an excluded one is never sent, and an
Email 1 needs a record at most 14 days old
(`integrations/reengagement-staffing-send.js`). No other send path reads it.
