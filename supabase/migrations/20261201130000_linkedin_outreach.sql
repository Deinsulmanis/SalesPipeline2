-- LinkedIn outreach tracking, caps and InMail recommendations (ScaleLab only).
-- Applied to production with the owner's approval (2026-12-01). Additive: two new tables, and one
-- widened CHECK on heyreach_events (every existing row stays valid).
-- Server-side secret key only; RLS with no policy denies anon and authenticated.

-- One row per lead in LinkedIn outreach. A lead enters as `queued` (loaded from
-- the reviewed list) and is pushed to HeyReach only inside the daily and weekly
-- caps. Every state change is a compare-and-set on the current value.
CREATE TABLE IF NOT EXISTS public.linkedin_outreach (
  lead_id text PRIMARY KEY,
  client_id text NOT NULL DEFAULT 'scalelab' CHECK (client_id = 'scalelab'),
  linkedin_url text NOT NULL CHECK (linkedin_url ~ '^https://www\.linkedin\.com/in/[^/[:space:]]+$'),
  profile_key text NOT NULL UNIQUE CHECK (profile_key ~ '^linkedin\.com/in/[^/[:space:]]+$'),
  -- The pool the lead is in now, and the arm it was loaded with. They differ only
  -- for a side_by_side lead whose email sequence ended before it was pushed: it
  -- moves to re_engage (arm_moved_at) and reporting still shows where it came from.
  arm text NOT NULL CHECK (arm IN ('side_by_side', 're_engage')),
  original_arm text NOT NULL CHECK (original_arm IN ('side_by_side', 're_engage')),
  arm_moved_at timestamptz,
  score numeric NOT NULL DEFAULT 0,
  title text NOT NULL DEFAULT '',
  heyreach_campaign_id text NOT NULL DEFAULT '',
  heyreach_member_id text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'pushed', 'request_sent', 'accepted', 'messaged',
    'replied', 'inmail_recommended', 'inmail_sent', 'inmail_replied', 'not_accepted', 'suppressed', 'withdrawn')),
  note_variant text NOT NULL DEFAULT '',
  note_text text NOT NULL DEFAULT '' CHECK (char_length(note_text) <= 300),
  pushed_at timestamptz,
  request_sent_at timestamptz,
  accepted_at timestamptz,
  message_sent_at timestamptz,
  inmail_recommended_at timestamptz,
  inmail_sent_at timestamptz,
  inmail_refunded_at timestamptz,
  replied_at timestamptz,
  not_accepted_at timestamptz,
  suppressed_at timestamptz,
  suppressed_reason text,
  -- Set when HeyReach confirmed the lead was stopped in its campaign. NULL on a
  -- suppressed row that was pushed means the stop is still owed and is retried.
  heyreach_stopped_at timestamptz,
  heyreach_stop_attempts integer NOT NULL DEFAULT 0 CHECK (heyreach_stop_attempts >= 0),
  heyreach_stop_error text,
  -- When the owner was told to stop the lead in HeyReach by hand (the API could not).
  manual_stop_alert_at timestamptz,
  source_batch text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS linkedin_outreach_status ON public.linkedin_outreach (status, arm, score DESC);
CREATE INDEX IF NOT EXISTS linkedin_outreach_request_sent ON public.linkedin_outreach (request_sent_at);
ALTER TABLE public.linkedin_outreach ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.linkedin_outreach FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.linkedin_outreach TO service_role;

-- One row per business-clock (US Pacific) day. requests_pushed is the cap ledger: it is
-- raised BEFORE leads go to HeyReach, so the daily and weekly caps hold even if
-- a run is repeated. requests_sent counts Connection Request Sent events.
-- InMail credits for a month are the sums over that month's days.
CREATE TABLE IF NOT EXISTS public.linkedin_ledger (
  day date PRIMARY KEY,
  client_id text NOT NULL DEFAULT 'scalelab' CHECK (client_id = 'scalelab'),
  requests_pushed integer NOT NULL DEFAULT 0 CHECK (requests_pushed >= 0),
  requests_sent integer NOT NULL DEFAULT 0 CHECK (requests_sent >= 0),
  inmail_credits_used integer NOT NULL DEFAULT 0 CHECK (inmail_credits_used >= 0),
  inmail_credits_refunded integer NOT NULL DEFAULT 0 CHECK (inmail_credits_refunded >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.linkedin_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.linkedin_ledger FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.linkedin_ledger TO service_role;

-- Two more HeyReach events are tracked: Message Sent and InMail Sent. Widening
-- only: every existing row stays valid, and code that does not know the new
-- types never writes them.
ALTER TABLE public.heyreach_events DROP CONSTRAINT IF EXISTS heyreach_events_event_type_check;
ALTER TABLE public.heyreach_events ADD CONSTRAINT heyreach_events_event_type_check
  CHECK (event_type IN ('connection_request_sent', 'connection_request_accepted', 'message_reply_received',
    'inmail_reply_received', 'message_sent', 'inmail_sent'));
