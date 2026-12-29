-- Migration 043: add updated_at (unix seconds) to scout_saved_searches,
-- backfilled from created_at (PostgreSQL). Mirrors db/043_saved_search_updated_at.sql.

ALTER TABLE scout_saved_searches ADD COLUMN IF NOT EXISTS updated_at BIGINT;

UPDATE scout_saved_searches SET updated_at = created_at WHERE updated_at IS NULL;
