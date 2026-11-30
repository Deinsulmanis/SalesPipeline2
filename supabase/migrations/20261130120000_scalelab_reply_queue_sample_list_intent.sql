-- Booking flow 2026-11-30: a Campaign 3 / Campaign 4 "yes, send the sample
-- list" reply (sample_list_request) gets the owner SMS alert and a reply-screen
-- row too. Widening only: every existing row stays valid, and code that does
-- not know the new intent never writes it.
ALTER TABLE public.scalelab_reply_queue DROP CONSTRAINT IF EXISTS scalelab_reply_queue_intent_check;
ALTER TABLE public.scalelab_reply_queue ADD CONSTRAINT scalelab_reply_queue_intent_check
  CHECK (intent IN ('interest', 'information_request', 'pricing_request', 'meeting_request', 'reschedule_request',
    'sample_list_request'));
