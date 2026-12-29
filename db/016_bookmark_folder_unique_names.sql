-- Migration 016: unique bookmark-folder names per scout (#2073)
-- De-duplicates existing rows case-insensitively per scout (appending (2), (3),
-- ... ordered by created_at, then id) before creating the unique index.

UPDATE scout_bookmark_folders
SET name = name || ' (' || (
  SELECT COUNT(*)
  FROM scout_bookmark_folders AS earlier
  WHERE earlier.scout_wallet = scout_bookmark_folders.scout_wallet
    AND lower(earlier.name) = lower(scout_bookmark_folders.name)
    AND (earlier.created_at < scout_bookmark_folders.created_at
         OR (earlier.created_at = scout_bookmark_folders.created_at
             AND earlier.id < scout_bookmark_folders.id))
) || ')'
WHERE (
  SELECT COUNT(*)
  FROM scout_bookmark_folders AS earlier
  WHERE earlier.scout_wallet = scout_bookmark_folders.scout_wallet
    AND lower(earlier.name) = lower(scout_bookmark_folders.name)
    AND (earlier.created_at < scout_bookmark_folders.created_at
         OR (earlier.created_at = scout_bookmark_folders.created_at
             AND earlier.id < scout_bookmark_folders.id))
) > 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_scout_bookmark_folders_scout_name
  ON scout_bookmark_folders (scout_wallet, lower(name));
