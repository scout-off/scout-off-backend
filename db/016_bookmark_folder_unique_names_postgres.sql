-- Migration 016: unique bookmark-folder names per scout (PostgreSQL) (#2073)
-- Mirrors 016_bookmark_folder_unique_names.sql (SQLite).

UPDATE scout_bookmark_folders AS target
SET name = target.name || ' (' || (
  SELECT COUNT(*)
  FROM scout_bookmark_folders AS earlier
  WHERE earlier.scout_wallet = target.scout_wallet
    AND lower(earlier.name) = lower(target.name)
    AND (earlier.created_at < target.created_at
         OR (earlier.created_at = target.created_at
             AND earlier.id < target.id))
) || ')'
WHERE EXISTS (
  SELECT 1
  FROM scout_bookmark_folders AS earlier
  WHERE earlier.scout_wallet = target.scout_wallet
    AND lower(earlier.name) = lower(target.name)
    AND (earlier.created_at < target.created_at
         OR (earlier.created_at = target.created_at
             AND earlier.id < target.id))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_scout_bookmark_folders_scout_name
  ON scout_bookmark_folders (scout_wallet, lower(name));
