-- Add not_before to webhook_dead_letters so long Retry-After values can be
-- persisted and honoured by the dead-letter retry job instead of being
-- waited on in-process.
ALTER TABLE webhook_dead_letters ADD COLUMN not_before TEXT;

CREATE INDEX IF NOT EXISTS idx_webhook_dead_letters_not_before
  ON webhook_dead_letters (not_before);
