-- Migration 047: indexed validator / player_id columns on events (#2059) (PostgreSQL)
-- Backfills existing rows from the JSON payload, normalising the
-- `validator` / `validator_wallet` key ambiguity.

ALTER TABLE events ADD COLUMN IF NOT EXISTS validator TEXT;
ALTER TABLE events ADD COLUMN IF NOT EXISTS player_id TEXT;

UPDATE events
SET validator = COALESCE(payload::jsonb ->> 'validator', payload::jsonb ->> 'validator_wallet'),
    player_id = payload::jsonb ->> 'player_id'
WHERE validator IS NULL AND player_id IS NULL;
