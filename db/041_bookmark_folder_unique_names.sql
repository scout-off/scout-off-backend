-- Migration 041: unique bookmark folder names per scout case-insensitively (#2073)
-- Modelled on 015_saved_search_unique_names.sql (#1889).
-- De-duplicates existing case-insensitive duplicates per scout deterministically
-- (ordered by created_at, then id) by appending ' (2)', ' (3)', ... via a
-- snapshot CTE before creating the unique functional index on
-- (scout_wallet, lower(name)).
--
-- Limitation: SQLite's built-in lower() function folds ASCII characters (A-Z)
-- only; non-ASCII Unicode letters are not folded by SQLite lower(). The
-- application layer trims names before insert/rename and Postgres lower()
-- handles Unicode according to the database collation.

WITH ranked AS (
  SELECT
    id,
    trim(name) AS base_name,
    ROW_NUMBER() OVER (
      PARTITION BY scout_wallet, lower(trim(name))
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
