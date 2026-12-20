-- Migration 041: unique bookmark folder names per scout case-insensitively (PostgreSQL) (#2073)
-- Mirrors 041_bookmark_folder_unique_names.sql (SQLite).
-- De-duplicates existing case-insensitive duplicates per scout deterministically
-- (ordered by created_at, then id) by appending ' (2)', ' (3)', ... via a
-- snapshot CTE before creating the functional unique index on
-- (scout_wallet, lower(name)).
--
-- Note: PostgreSQL lower() follows the database collation (Unicode-aware),
-- whereas SQLite's built-in lower() in the twin migration is ASCII-only.

WITH ranked AS (
  SELECT
    id,
    btrim(name) AS base_name,
    ROW_NUMBER() OVER (
      PARTITION BY scout_wallet, lower(btrim(name))
      ORDER BY created_at ASC, id ASC
    ) AS rn
  FROM scout_bookmark_folders
)
UPDATE scout_bookmark_folders
SET name = CASE
  WHEN ranked.rn > 1 THEN ranked.base_name || ' (' || ranked.rn || ')'
  ELSE ranked.base_name
END
FROM ranked
WHERE scout_bookmark_folders.id = ranked.id
  AND (ranked.rn > 1 OR scout_bookmark_folders.name != ranked.base_name);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bookmark_folders_scout_name_ci
  ON scout_bookmark_folders (scout_wallet, lower(name));
