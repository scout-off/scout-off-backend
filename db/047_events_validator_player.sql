-- Migration 047: indexed validator / player_id columns on events (#2059)
-- Backfills existing rows from the JSON payload, normalising the
-- `validator` / `validator_wallet` key ambiguity.

ALTER TABLE events ADD COLUMN validator TEXT;
ALTER TABLE events ADD COLUMN player_id TEXT;

UPDATE events
SET validator = COALESCE(json_extract(payload, '$.validator'), json_extract(payload, '$.validator_wallet')),
    player_id = json_extract(payload, '$.player_id')
WHERE json_valid(payload);

CREATE INDEX IF NOT EXISTS idx_events_validator_created_at ON events (validator, created_at DESC);
