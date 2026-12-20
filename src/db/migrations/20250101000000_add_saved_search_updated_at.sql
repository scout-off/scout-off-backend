-- Add updated_at to scout_saved_searches, backfilled from created_at.
-- SQLite variant (paired with the Postgres migration of the same name).

ALTER TABLE scout_saved_searches ADD COLUMN updated_at TEXT;

UPDATE scout_saved_searches
SET updated_at = created_at
WHERE updated_at IS NULL;