/**
 * Repository: bookmarks and bookmark folders.
 *
 * Moved verbatim out of the 3,500-line `src/db/index.ts` barrel (#1535);
 * behaviour is unchanged. `src/db/index.ts` re-exports every symbol below.
 *
 * Driver status: fully on `getDriver()` (async) — works on both SQLite and PostgreSQL.
 */
import { getDriver, timedQueryAsync } from '../query';
import { getPlayerById } from './players';
import type { PlayerRow } from './players';
import type { UnixSeconds } from '../../utils/time';

// ─── Scout bookmarks helpers (#487) ──────────────────────────────────────────

export interface ScoutBookmarkRow {
  id: number;
  scout_wallet: string;
  player_id: string;
  folder_id: number | null;
  note: string | null;
  /** Unix timestamp in **seconds**. */
  created_at: UnixSeconds;
}

export interface ScoutBookmarkFolderRow {
  id: number;
  scout_wallet: string;
  name: string;
  /** Unix timestamp in **seconds**. */
  created_at: UnixSeconds;
}

export interface InsertBookmarkResult {
  /** True when a new row was inserted, false when the bookmark already existed. */
  inserted: boolean;
  /** The stored bookmark row (the new row, or the pre-existing one on conflict). */
  bookmark: ScoutBookmarkRow;
}

/**
 * Fetch a single bookmark by scout wallet and player id.
 * Returns null when the scout has not bookmarked the player.
 */
export async function getBookmark(
  scoutWallet: string,
  playerId: string,
): Promise<ScoutBookmarkRow | null> {
  const sql = `SELECT * FROM scout_bookmarks WHERE scout_wallet = ? AND player_id = ?`;
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get<ScoutBookmarkRow>(sql, [scoutWallet, playerId])) ?? null,
  );
}

/**
 * Insert a bookmark.  Uses ON CONFLICT DO NOTHING so re-bookmarking is idempotent.
 * Returns whether a new row was inserted plus the stored row read back from the
 * database (the newly inserted row, or the existing row on conflict) so callers
 * can report the real stored `folder_id`, `note` and `created_at`.
 */
export async function insertBookmark(p: {
  scout_wallet: string;
  player_id: string;
  folder_id?: number | null;
  note?: string | null;
  /** Unix timestamp in **seconds** (use `nowSeconds()`). */
  created_at: UnixSeconds;
}): Promise<InsertBookmarkResult> {
  const sql = `
    INSERT INTO scout_bookmarks (scout_wallet, player_id, folder_id, note, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (scout_wallet, player_id) DO NOTHING
  `;
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [
      p.scout_wallet,
      p.player_id,
      p.folder_id ?? null,
      p.note ?? null,
      p.created_at,
    ]);
    const inserted = info.changes > 0;
    const bookmark = await getBookmark(p.scout_wallet, p.player_id);
    if (!bookmark) {
      // Should be unreachable: the row either existed or was just inserted.
      throw new Error(
        `insertBookmark: bookmark row missing after insert for ${p.scout_wallet}/${p.player_id}`,
      );
    }
    return { inserted, bookmark };
  });
}

/**
 * Delete a bookmark.
 * Returns true when a row was deleted, false when it did not exist.
 */
export async function deleteBookmark(scoutWallet: string, playerId: string): Promise<boolean> {
  const sql = `DELETE FROM scout_bookmarks WHERE scout_wallet = ? AND player_id = ?`;
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [scoutWallet, playerId]);
    return info.changes > 0;
  });
}

/**
 * Update a bookmark's folder and/or note (#2046). `created_at` is preserved.
 * Only the provided fields are changed; pass `folderId: null` to move the
 * bookmark to root, or `note: null` to clear the note.
 * Returns the updated bookmark, or null when it does not exist.
 */
export async function updateBookmark(
  scoutWallet: string,
  playerId: string,
  patch: { folderId?: number | null; note?: string | null },
): Promise<ScoutBookmarkRow | null> {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];

  if (patch.folderId !== undefined) {
    sets.push('folder_id = ?');
    params.push(patch.folderId);
  }
  if (patch.note !== undefined) {
    sets.push('note = ?');
    params.push(patch.note);
  }
  if (sets.length === 0) {
    const sql = `SELECT * FROM scout_bookmarks WHERE scout_wallet = ? AND player_id = ?`;
    return timedQueryAsync(
      sql,
      async () => (await getDriver().get<ScoutBookmarkRow>(sql, [scoutWallet, playerId])) ?? null,
    );
  }

  // sql-injection-check-ignore: `sets` holds hardcoded `col = ?` fragments; values are bound via params.
  const sql = `
    UPDATE scout_bookmarks
    SET ${sets.join(', ')}
    WHERE scout_wallet = ? AND player_id = ?
  `;
  params.push(scoutWallet, playerId);

  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, params);
    if (info.changes === 0) return null;
    const selectSql = `SELECT * FROM scout_bookmarks WHERE scout_wallet = ? AND player_id = ?`;
    return (await getDriver().get<ScoutBookmarkRow>(selectSql, [scoutWallet, playerId])) ?? null;
  });
}

/**
 * List bookmarks for a scout, ordered by creation time (newest first).
 * Optionally filter by folder_id and paginate with limit/offset. Pass `null` to
 * list only unfiled bookmarks (`folder_id IS NULL`); pass `undefined` to list
 * all bookmarks.
 */
export async function getBookmarksByScout(
  scoutWallet: string,
  folderId?: number | null,
  opts?: { limit?: number; offset?: number },
): Promise<ScoutBookmarkRow[]> {
  let sql: string;
  let params: (string | number | null)[];

  if (folderId === null) {
    sql = `
      SELECT * FROM scout_bookmarks
      WHERE scout_wallet = ? AND folder_id IS NULL
      ORDER BY created_at DESC
    `;
    params = [scoutWallet];
  } else if (folderId !== undefined) {
    sql = `
      SELECT * FROM scout_bookmarks
      WHERE scout_wallet = ? AND folder_id = ?
      ORDER BY created_at DESC, id DESC
    `;
    params = [scoutWallet, folderId];
  } else {
    sql = `
      SELECT * FROM scout_bookmarks
      WHERE scout_wallet = ?
      ORDER BY created_at DESC, id DESC
    `;
    params = [scoutWallet];
  }

  if (opts?.limit !== undefined) {
    sql += ` LIMIT ? OFFSET ?`;
    params.push(opts.limit, opts.offset ?? 0);
  }

  return timedQueryAsync(sql, () => getDriver().all<ScoutBookmarkRow>(sql, params));
}

/**
 * Count bookmarks for a scout, optionally filtered by folder_id.
 * Used for pagination metadata without transferring rows.
 */
export async function countBookmarksByScout(
  scoutWallet: string,
  folderId?: number | null,
): Promise<number> {
  let sql: string;
  let params: (string | number | null)[];

  if (folderId === null) {
    sql = `SELECT COUNT(*) AS cnt FROM scout_bookmarks WHERE scout_wallet = ? AND folder_id IS NULL`;
    params = [scoutWallet];
  } else if (folderId !== undefined) {
    sql = `SELECT COUNT(*) AS cnt FROM scout_bookmarks WHERE scout_wallet = ? AND folder_id = ?`;
    params = [scoutWallet, folderId];
  } else {
    sql = `SELECT COUNT(*) AS cnt FROM scout_bookmarks WHERE scout_wallet = ?`;
    params = [scoutWallet];
  }

  return timedQueryAsync(sql, async () => {
    const row = await getDriver().get<{ cnt: number | string }>(sql, params);
    return Number(row?.cnt ?? 0);
  });
}

/**
 * Insert a bookmark folder. Returns the new folder id.
 */
export async function insertBookmarkFolder(p: {
  scout_wallet: string;
  name: string;
  /** Unix timestamp in **seconds** (use `nowSeconds()`). */
  created_at: UnixSeconds;
}): Promise<number> {
  const sql = `
    INSERT INTO scout_bookmark_folders (scout_wallet, name, created_at)
    VALUES (?, ?, ?)
    RETURNING id
  `;
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [p.scout_wallet, p.name, p.created_at]);
    return info.lastId;
  });
}

/**
 * List all bookmark folders for a scout, ordered by creation time (newest first).
 */
export async function getBookmarkFoldersByScout(
  scoutWallet: string,
): Promise<ScoutBookmarkFolderRow[]> {
  const sql = `
    SELECT * FROM scout_bookmark_folders
    WHERE scout_wallet = ?
    ORDER BY created_at DESC
  `;
  return timedQueryAsync(sql, () => getDriver().all<ScoutBookmarkFolderRow>(sql, [scoutWallet]));
}

/**
 * List a scout's bookmark folders with their bookmark counts in a single
 * grouped query (#1792), instead of one COUNT query per folder. Empty folders
 * are included with a count of 0.
 */
export async function getBookmarkFoldersWithCounts(
  scoutWallet: string,
): Promise<Array<ScoutBookmarkFolderRow & { bookmark_count: number }>> {
  const sql = `
    SELECT f.id, f.scout_wallet, f.name, f.created_at, COUNT(b.folder_id) AS bookmark_count
    FROM scout_bookmark_folders f
    LEFT JOIN scout_bookmarks b ON b.folder_id = f.id
    WHERE f.scout_wallet = ?
    GROUP BY f.id, f.scout_wallet, f.name, f.created_at
    ORDER BY f.created_at DESC
  `;
  return timedQueryAsync(sql, async () => {
    const rows = await getDriver().all<
      ScoutBookmarkFolderRow & { bookmark_count: number | string }
    >(sql, [scoutWallet]);
    // Postgres returns COUNT(*) as a string (bigint); normalise to a number.
    return rows.map((row) => ({ ...row, bookmark_count: Number(row.bookmark_count) }));
  });
}

/**
 * Get a bookmark folder by id, ensuring it belongs to the scout.
 */
export async function getBookmarkFolderById(
  folderId: number,
  scoutWallet: string,
): Promise<ScoutBookmarkFolderRow | null> {
  const sql = `
    SELECT * FROM scout_bookmark_folders
    WHERE id = ? AND scout_wallet = ?
  `;
  return timedQueryAsync(
    sql,
    async () =>
      (await getDriver().get<ScoutBookmarkFolderRow>(sql, [folderId, scoutWallet])) ?? null,
  );
}

/**
 * Rename a bookmark folder, ensuring it belongs to the scout.
 * Returns the updated folder, or null when it does not exist.
 * Throws on unique-conflict when another folder already uses the name.
 */
export async function renameBookmarkFolder(
  folderId: number,
  scoutWallet: string,
  name: string,
): Promise<ScoutBookmarkFolderRow | null> {
  const sql = `UPDATE scout_bookmark_folders SET name = ? WHERE id = ? AND scout_wallet = ?`;
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [name, folderId, scoutWallet]);
    if (info.changes === 0) return null;
    return (
      (await getDriver().get<ScoutBookmarkFolderRow>(
        `SELECT * FROM scout_bookmark_folders WHERE id = ? AND scout_wallet = ?`,
        [folderId, scoutWallet],
      )) ?? null
    );
  });
}

/**
 * Delete a bookmark folder by id, ensuring it belongs to the scout.
 * Returns true when a row was deleted, false when it did not exist.
 */
export async function deleteBookmarkFolder(
  folderId: number,
  scoutWallet: string,
): Promise<boolean> {
  const sql = `DELETE FROM scout_bookmark_folders WHERE id = ? AND scout_wallet = ?`;
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [folderId, scoutWallet]);
    return info.changes > 0;
  });
}

/**
 * Move bookmarks from a folder to root (set folder_id to NULL) when folder is deleted.
 */
export async function moveBookmarksToRoot(folderId: number, scoutWallet: string): Promise<void> {
  const sql = `UPDATE scout_bookmarks SET folder_id = NULL WHERE folder_id = ? AND scout_wallet = ?`;
  await timedQueryAsync(sql, () => getDriver().run(sql, [folderId, scoutWallet]));
}

/** Explicit deletion modes for bookmark folders (#2080). */
export type BookmarkFolderDeleteMode = 'move-to-root' | 'delete-bookmarks' | 'move-to';

export interface BookmarkFolderDeleteResult {
  removed: boolean;
  bookmarksMoved: number;
  bookmarksDeleted: number;
}

/**
 * Delete a bookmark folder together with an explicit disposition of its
 * bookmarks (#2080).  All steps run inside a single transaction so a failure
 * at any point rolls back the folder deletion and bookmark changes.
 *
 * - `move-to-root` (default): bookmarks are detached from the folder
 *   (`folder_id = NULL`).
 * - `delete-bookmarks`: the folder's bookmarks are deleted.
 * - `move-to`: bookmarks are reassigned to `targetFolderId`, which must belong
 *   to the same scout and differ from the folder being deleted.
 *
 * Returns `{ removed: false, bookmarksMoved: 0, bookmarksDeleted: 0 }` when the
 * folder does not exist for this scout.  Throws when `targetFolderId` is
 * missing/invalid for `move-to` mode.
 */
export async function deleteBookmarkFolderWithMode(
  folderId: number,
  scoutWallet: string,
  mode: BookmarkFolderDeleteMode = 'move-to-root',
  targetFolderId?: number | null,
): Promise<BookmarkFolderDeleteResult> {
  const sql = `DELETE FROM scout_bookmark_folders WHERE id = ? AND scout_wallet = ?`;
  return timedQueryAsync(sql, async () => {
    const driver = getDriver();
    return driver.transaction(async (tx) => {
      const folder = await tx.get<ScoutBookmarkFolderRow>(
        `SELECT * FROM scout_bookmark_folders WHERE id = ? AND scout_wallet = ?`,
        [folderId, scoutWallet],
      );
      if (!folder) {
        return { removed: false, bookmarksMoved: 0, bookmarksDeleted: 0 };
      }

      let bookmarksMoved = 0;
      let bookmarksDeleted = 0;

      if (mode === 'move-to') {
        if (targetFolderId === undefined || targetFolderId === null) {
          throw new Error('targetFolderId is required for move-to mode');
        }
        if (targetFolderId === folderId) {
          throw new Error('targetFolderId must differ from the folder being deleted');
        }
        const target = await tx.get<ScoutBookmarkFolderRow>(
          `SELECT * FROM scout_bookmark_folders WHERE id = ? AND scout_wallet = ?`,
          [targetFolderId, scoutWallet],
        );
        if (!target) {
          throw new Error('Target folder not found for this scout');
        }
        const info = await tx.run(
          `UPDATE scout_bookmarks SET folder_id = ? WHERE folder_id = ? AND scout_wallet = ?`,
          [targetFolderId, folderId, scoutWallet],
        );
        bookmarksMoved = info.changes;
      } else if (mode === 'delete-bookmarks') {
        const info = await tx.run(
          `DELETE FROM scout_bookmarks WHERE folder_id = ? AND scout_wallet = ?`,
          [folderId, scoutWallet],
        );
        bookmarksDeleted = info.changes;
      } else {
        const info = await tx.run(
          `UPDATE scout_bookmarks SET folder_id = NULL WHERE folder_id = ? AND scout_wallet = ?`,
          [folderId, scoutWallet],
        );
        bookmarksMoved = info.changes;
      }

      const del = await tx.run(sql, [folderId, scoutWallet]);
      if (del.changes === 0) {
        return { removed: false, bookmarksMoved: 0, bookmarksDeleted: 0 };
      }

      return { removed: true, bookmarksMoved, bookmarksDeleted };
    });
  });
}

/**
 * Count bookmarks in a folder.
 */
export async function countBookmarksInFolder(folderId: number): Promise<number> {
  const sql = `SELECT COUNT(*) as count FROM scout_bookmarks WHERE folder_id = ?`;
  return timedQueryAsync(sql, async () => {
    const row = await getDriver().get<{ count: number | string }>(sql, [folderId]);
    return Number(row?.count ?? 0);
  });
}

/**
 * Joined row returned by getBookmarkedPlayersWithDetails().
 * Combines bookmark metadata with the bookmarked player's full profile.
 */
export interface BookmarkedPlayerRow extends PlayerRow {
  /** Unix timestamp in **seconds** (alias of `scout_bookmarks.created_at`). */
  bookmarked_at: UnixSeconds;
  bookmark_folder_id: number | null;
  bookmark_note: string | null;
}

/**
 * Fetch all bookmarked players for a scout in a single JOIN query, eliminating
 * the N+1 pattern of calling getPlayerById() once per bookmark row.
 *
 * Returns rows ordered by bookmark creation time (newest first), matching the
 * ordering of getBookmarksByScout(). Bookmarks whose player_id no longer
 * exists in the players table are silently dropped (INNER JOIN semantics).
 *
 * @param scoutWallet  The scout's Stellar wallet address.
 * @param folderId     Optional folder filter. When provided, only bookmarks in
 *                     that folder are returned. Pass `null` to list only
 *                     unfiled bookmarks (`folder_id IS NULL`).
 */
export async function getBookmarkedPlayersWithDetails(
  scoutWallet: string,
  folderId?: number | null,
  opts?: { limit?: number; offset?: number },
): Promise<BookmarkedPlayerRow[]> {
  const limit = opts?.limit;
  const offset = opts?.offset;
  let sql: string;
  let params: (string | number | null)[];

  if (folderId === null) {
    sql = `
      SELECT
        p.*,
        b.created_at AS bookmarked_at,
        b.folder_id  AS bookmark_folder_id,
        b.note       AS bookmark_note
      FROM scout_bookmarks b
      INNER JOIN players p ON p.player_id = b.player_id
      WHERE b.scout_wallet = ? AND b.folder_id IS NULL
      ORDER BY b.created_at DESC
    `;
    params = [scoutWallet];
  } else if (folderId !== undefined) {
    sql = `
      SELECT
        p.*,
        b.created_at AS bookmarked_at,
        b.folder_id  AS bookmark_folder_id,
        b.note       AS bookmark_note
      FROM scout_bookmarks b
      INNER JOIN players p ON p.player_id = b.player_id
      WHERE b.scout_wallet = ? AND b.folder_id = ?
      ORDER BY b.created_at DESC
    `;
    params = [scoutWallet, folderId];
  } else {
    sql = `
      SELECT
        p.*,
        b.created_at AS bookmarked_at,
        b.folder_id  AS bookmark_folder_id,
        b.note       AS bookmark_note
      FROM scout_bookmarks b
      INNER JOIN players p ON p.player_id = b.player_id
      WHERE b.scout_wallet = ?
      ORDER BY b.created_at DESC
    `;
    params = [scoutWallet];
  }

  if (limit !== undefined) {
    sql += ` LIMIT ? OFFSET ?`;
    params.push(limit, offset ?? 0);
  }

  return timedQueryAsync(sql, () => getDriver().all<BookmarkedPlayerRow>(sql, params));
}

/**
 * Count bookmarked players for a scout (JOIN variant so orphans excluded,
 * matching getBookmarkedPlayersWithDetails). Used for pagination metadata.
 */
export async function countBookmarkedPlayers(
  scoutWallet: string,
  folderId?: number | null,
): Promise<number> {
  let sql: string;
  let params: (string | number | null)[];

  if (folderId === null) {
    sql = `
      SELECT COUNT(*) AS cnt
      FROM scout_bookmarks b
      INNER JOIN players p ON p.player_id = b.player_id
      WHERE b.scout_wallet = ? AND b.folder_id IS NULL
    `;
    params = [scoutWallet];
  } else if (folderId !== undefined) {
    sql = `
      SELECT COUNT(*) AS cnt
      FROM scout_bookmarks b
      INNER JOIN players p ON p.player_id = b.player_id
      WHERE b.scout_wallet = ? AND b.folder_id = ?
    `;
    params = [scoutWallet, folderId];
  } else {
    sql = `
      SELECT COUNT(*) AS cnt
      FROM scout_bookmarks b
      INNER JOIN players p ON p.player_id = b.player_id
      WHERE b.scout_wallet = ?
    `;
    params = [scoutWallet];
  }

  const rows = await timedQueryAsync(sql, () => getDriver().all<{ cnt: number }>(sql, params));
  return Number(rows[0]?.cnt ?? 0);
}

/**
 * Lightweight attribute row returned by getBookmarkedPlayerAttributes().
 * Carries only the fields needed for preference derivation (region/position)
 * plus the player's active flag.
 */
export interface BookmarkedPlayerAttributesRow {
  player_id: string;
  region: string | null;
  position: string | null;
  is_active: number | boolean | null;
}

/**
 * Fetch only the preference-relevant attributes (region, position) of a
 * scout's bookmarked players in a single JOIN query (#2069). Replaces the
 * N+1 pattern of calling getPlayerById() once per bookmark row inside
 * buildRecommendations().
 *
 * Semantics:
 * - INNER JOIN on players, matching getBookmarkedPlayersWithDetails(): bookmarks
 *   whose player_id no longer exists in the players table are silently dropped.
 * - Deactivated bookmarked players ARE included. Preference derivation is
 *   based on the scout's historical interest in a player's region/position,
 *   which remains meaningful even if the player is no longer active; excluding
 *   them would make recommendations change whenever a bookmarked player is
 *   deactivated. Callers that want to exclude inactive players can filter on
 *   the returned `is_active` flag.
 *
 * @param scoutWallet  The scout's Stellar wallet address.
 */
export async function getBookmarkedPlayerAttributes(
  scoutWallet: string,
): Promise<BookmarkedPlayerAttributesRow[]> {
  const sql = `
    SELECT
      p.player_id AS player_id,
      p.region    AS region,
      p.position  AS position,
      p.is_active AS is_active
    FROM scout_bookmarks b
    INNER JOIN players p ON p.player_id = b.player_id
    WHERE b.scout_wallet = ?
    ORDER BY b.created_at DESC
  `;
  return timedQueryAsync(sql, () =>
    getDriver().all<BookmarkedPlayerAttributesRow>(sql, [scoutWallet]),
  );
}
