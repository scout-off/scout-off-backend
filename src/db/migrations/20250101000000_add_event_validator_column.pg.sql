-- Add an indexed `validator` column to `events` for validator-scoped lookups.
-- Backfills existing rows from the JSON payload, normalizing the
-- `validator` / `validator_wallet` key ambiguity at migration time.

ALTER TABLE events ADD COLUMN IF NOT EXISTS validator TEXT;

-- Backfill from payload. Prefer `validator`, fall back to `validator_wallet`.
UPDATE events
SET validator = COALESCE(
    NULLIF(payload->>'validator', ''),
    NULLIF(payload->>'validator_wallet', '')
)
WHERE validator IS NULL
  AND payload IS NOT NULL
  AND (
      NULLIF(payload->>'validator', '') IS NOT NULL
      OR NULLIF(payload->>'validator_wallet', '') IS NOT NULL
  );

CREATE INDEX IF NOT EXISTS idx_events_validator_created_at
    ON events (validator, created_at DESC);