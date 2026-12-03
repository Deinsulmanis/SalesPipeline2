-- LinkedIn outreach through HeyReach, ScaleLab only (integrations/heyreach-*.js).
-- Additive: two new tables, no change to any existing table. Server-side
-- secret key only; RLS with no policy denies anon and authenticated.

-- Which lead a LinkedIn profile belongs to. Written when a lead is pushed to a
-- HeyReach campaign, and when a webhook event matched by email names a profile
-- that was not known yet. profile_key is the normalised profile URL
-- ("linkedin.com/in/<slug>"), so one profile maps to one lead.
CREATE TABLE IF NOT EXISTS public.heyreach_leads (
  profile_key text PRIMARY KEY CHECK (profile_key ~ '^linkedin\.com/in/[^/[:space:]]+$'),
  client_id text NOT NULL DEFAULT 'scalelab' CHECK (client_id = 'scalelab'),
  lead_id text NOT NULL,
  email text NOT NULL DEFAULT '',
  heyreach_campaign_id text NOT NULL DEFAULT '',
  heyreach_campaign_name text NOT NULL DEFAULT '',
  source text NOT NULL CHECK (source IN ('push', 'webhook_email_match')),
  batch_id text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS heyreach_leads_lead_id ON public.heyreach_leads (lead_id);
CREATE INDEX IF NOT EXISTS heyreach_leads_campaign ON public.heyreach_leads (heyreach_campaign_id);
ALTER TABLE public.heyreach_leads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.heyreach_leads FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.heyreach_leads TO service_role;

-- One row per real-world HeyReach event. event_key is a hash of the event's
-- identity (heyreach-events.js eventKey), so a repeated delivery lands on the
-- same row. An event whose lead is not known is kept with orphan = true and no
-- lead_id. A reply also carries its human task and its single owner alert;
-- every state change is a compare-and-set on the current value.
CREATE TABLE IF NOT EXISTS public.heyreach_events (
  event_key text PRIMARY KEY CHECK (event_key ~ '^[0-9a-f]{64}$'),
  client_id text NOT NULL DEFAULT 'scalelab' CHECK (client_id = 'scalelab'),
  event_type text NOT NULL CHECK (event_type IN ('connection_request_sent', 'connection_request_accepted',
    'message_reply_received', 'inmail_reply_received')),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  correlation_id text NOT NULL DEFAULT '',
  conversation_id text NOT NULL DEFAULT '',
  heyreach_campaign_id text NOT NULL DEFAULT '',
  heyreach_campaign_name text NOT NULL DEFAULT '',
  heyreach_sender text NOT NULL DEFAULT '',
  profile_key text NOT NULL DEFAULT '',
  profile_url text NOT NULL DEFAULT '',
  lead_emails jsonb NOT NULL DEFAULT '[]'::jsonb,
  lead_first_name text NOT NULL DEFAULT '',
  lead_name text NOT NULL DEFAULT '',
  lead_company text NOT NULL DEFAULT '',
  lead_id text,
  matched_by text CHECK (matched_by IN ('linkedin_url', 'email')),
  orphan boolean NOT NULL DEFAULT false,
  orphan_reason text,
  reply_text text,
  classification text,
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processing', 'processed', 'failed')),
  steps jsonb NOT NULL DEFAULT '{}'::jsonb,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  processed_at timestamptz,
  task_status text CHECK (task_status IN ('open', 'done')),
  task_done_at timestamptz,
  task_done_by text,
  alert_status text CHECK (alert_status IN ('pending', 'queued', 'sending', 'sent', 'failed', 'disabled')),
  alert_send_after timestamptz,
  alert_attempts integer NOT NULL DEFAULT 0 CHECK (alert_attempts BETWEEN 0 AND 2),
  alert_detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT orphan OR lead_id IS NULL)
);
CREATE INDEX IF NOT EXISTS heyreach_events_occurred_at ON public.heyreach_events (occurred_at DESC);
CREATE INDEX IF NOT EXISTS heyreach_events_lead_id ON public.heyreach_events (lead_id);
CREATE INDEX IF NOT EXISTS heyreach_events_status ON public.heyreach_events (status, received_at);
CREATE INDEX IF NOT EXISTS heyreach_events_alerts ON public.heyreach_events (alert_status, alert_send_after);
ALTER TABLE public.heyreach_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.heyreach_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.heyreach_events TO service_role;
