-- Add not_before to webhook_dead_letters so deliveries with a long Retry-After
-- can be deferred to the durable dead-letter retry path instead of sleeping
-- in-process.
ALTER TABLE webhook_dead_letters
  ADD COLUMN IF NOT EXISTS not_before TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_webhook_dead_letters_not_before
  ON webhook_dead_letters (not_before)
  WHERE not_before IS NOT NULL;
