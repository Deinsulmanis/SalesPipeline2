-- Insurance Campaign 1 sample lists (2026-12-03). One row per generated
-- sample: the company-level rows shown, the data freshness, the PDF itself
-- (base64, one page, typically under 15 KB) and, once drafted, the Gmail draft.
-- This is the private store behind the "file reference" on the lead timeline
-- and the dashboard download link. Employer data is company level only (no
-- employer staff names, emails or phones). Service role only.
CREATE TABLE IF NOT EXISTS public.insurance_sample_lists (
  sample_id text PRIMARY KEY CHECK (sample_id ~ '^[0-9a-f-]{36}$'),
  client_id text NOT NULL CHECK (client_id = 'scalelab'),
  lead_id text NOT NULL,
  action_id text,
  trigger text NOT NULL CHECK (trigger IN ('reply', 'button')),
  hook text NOT NULL,
  status text NOT NULL CHECK (status IN ('built', 'drafted', 'failed')),
  reason text,
  area text,
  scope text,
  row_count integer NOT NULL DEFAULT 0 CHECK (row_count BETWEEN 0 AND 15),
  data_source text,
  data_freshness date,
  pulled_on date,
  rows jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(rows) = 'array'),
  filename text,
  pdf_base64 text,
  pdf_sha256 text CHECK (pdf_sha256 IS NULL OR pdf_sha256 ~ '^[0-9a-f]{64}$'),
  gmail_draft_id text,
  mailbox_id text,
  thread_id text,
  credits_used integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'failed' OR (pdf_base64 IS NOT NULL AND pdf_sha256 IS NOT NULL AND row_count >= 8))
);
CREATE INDEX IF NOT EXISTS insurance_sample_lists_lead ON public.insurance_sample_lists (lead_id, created_at DESC);
ALTER TABLE public.insurance_sample_lists ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.insurance_sample_lists FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.insurance_sample_lists TO service_role;
