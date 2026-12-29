-- SQLite migration: add indexed `validator` column to `events` and backfill from JSON payloads.
-- Normalizes the `validator` vs `validator_wallet` payload key ambiguity at migration time.

ALTER TABLE events ADD COLUMN validator TEXT;

UPDATE events
SET validator = COALESCE(
  json_extract(payload, '$.validator'),
  json_extract(payload, '$.validator_wallet')
)
WHERE validator IS NULL
  AND payload IS NOT NULL
  AND json_valid(payload);

CREATE INDEX IF NOT EXISTS idx_events_validator_created_at
  ON events (validator, created_at DESC);
</｜｜DSML｜｜ parameter>