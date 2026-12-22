-- Migration 043: add updated_at (unix seconds) to scout_saved_searches,
-- backfilled from created_at.

ALTER TABLE scout_saved_searches ADD COLUMN updated_at INTEGER;

UPDATE scout_saved_searches SET updated_at = created_at WHERE updated_at IS NULL;
