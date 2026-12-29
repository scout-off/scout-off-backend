-- Migration 049: permanent vs transient webhook failures (#2039) (PostgreSQL)
-- `permanent` rows are never auto-retried by the dead-letter job.

ALTER TABLE webhook_dead_letters ADD COLUMN IF NOT EXISTS permanent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS response_class TEXT; -- 'transient' | 'permanent'
