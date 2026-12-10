-- No silent replies (2026-12-02): a ScaleLab prospect reply that ends in human
-- review gets a reply-screen row and the owner SMS, labelled "needs you", with
-- intent 'needs_review' and no draft. Widening only: every existing row stays
-- valid, and code that does not know the new intent never writes it.
ALTER TABLE public.scalelab_reply_queue DROP CONSTRAINT IF EXISTS scalelab_reply_queue_intent_check;
ALTER TABLE public.scalelab_reply_queue ADD CONSTRAINT scalelab_reply_queue_intent_check
  CHECK (intent IN ('interest', 'information_request', 'pricing_request', 'meeting_request', 'reschedule_request',
    'sample_list_request', 'needs_review'));
