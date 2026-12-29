/**
 * Scout Bookmarks Controller (#487)
 *
 * Allows scouts to bookmark players for later follow-up.  Bookmark lists are
 * per-scout and return full player profile summaries (not bare ids) so the
 * response is consistent with the player list endpoint.
 */
import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requiredError } from '../validators/requiredError';
import { playerIdSchema } from '../validators/playerIdSchema';
import { validateBody } from '../validators/validateBody';
import {
  getPlayerById,
  getBookmarkByScoutAndPlayer,
  insertBookmark,
  deleteBookmark,
  getBookmarkedPlayersWithDetails,
  countBookmarkedPlayers,
  insertBookmarkFolder,
  getBookmarkFoldersByScout,
  getBookmarkFoldersWithCounts,
  getBookmarkFolderById,
  renameBookmarkFolder,
  deleteBookmarkFolderWithMode,
  BookmarkFolderDeleteMode,
  updateBookmark,
  PlayerRow,
} from '../db';
import { getTierMeta } from '../utils/tier';
import { DEFAULT_PAGE_SIZE, clampPageSize } from '../utils/pagination';
import { logger } from '../utils/logger';
import { nowSeconds } from '../utils/time';
import { invalidateRecommendations } from '../services/cache';

// ─── Validation ───────────────────────────────────────────────────────────────

/** Maximum length of a bookmark note. Overridable via BOOKMARK_NOTE_MAX_LENGTH. */
export const BOOKMARK_NOTE_MAX_LENGTH = (() => {
  const raw = Number(process.env.BOOKMARK_NOTE_MAX_LENGTH);
  return Number.isInteger(raw) && raw > 0 ? raw : 500;
})();

export const addBookmarkSchema = z
  .object({
    playerId: playerIdSchema,
    folderId: z
      .number({ error: 'folderId must be a positive integer or null' })
      .int('folderId must be a positive integer or null')
      .positive('folderId must be a positive integer or null')
      .nullable()
      .optional(),
    note: z
      .string({ error: 'note must be a string' })
      .trim()
      .max(
        BOOKMARK_NOTE_MAX_LENGTH,
        `note must be at most ${BOOKMARK_NOTE_MAX_LENGTH} characters`,
      )
      .nullable()
      .optional(),
  })
  .strict();

// ?folderId= accepts a positive integer string, or 'none'/'root' for unfiled bookmarks.
export const listBookmarksQuerySchema = z.object({
  folderId: z
    .union([
      z.literal('none'),
      z.literal('root'),
      z.string().regex(/^[1-9]\d*$/, 'folderId must be a positive integer, "none" or "root"'),
    ])
    .optional(),
});

export const createBookmarkFolderSchema = z
  .object({
    name: z
      .string(requiredError('name is required and must be a string'))
      .min(1, 'name is required and must be a string')
      .max(100),
  })
  .strict();

// Rename uses the same name rules as creation.
export const renameBookmarkFolderSchema = createBookmarkFolderSchema;

export const BOOKMARK_FOLDER_DELETE_MODES = [
  'move-to-root',
  'delete-bookmarks',
  'move-to',
] as const;

export const deleteBookmarkFolderQuerySchema = z
  .object({
    mode: z.enum(BOOKMARK_FOLDER_DELETE_MODES).optional(),
    targetFolderId: z
      .string()
      .regex(/^\d+$/, 'targetFolderId must be a positive integer')
      .optional(),
  })
  .strict();

export const updateBookmarkSchema = z
  .object({
    folderId: z.number().int().optional().nullable(),
    note: z.string().max(2000).optional().nullable(),
  })
  .strict();

// ─── Serialization (mirrors filterPlayers in playerController.ts) ─────────────

function serializePlayer(row: PlayerRow): Record<string, unknown> {
  const { tierName, tierDescription } = getTierMeta(row.progress_level as number);
  return {
    player_id: row.player_id,
    wallet: row.wallet,
    position: row.position,
    region: row.region,
    metadataUri: row.metadata_uri,
    progress_level: row.progress_level,
    created_at: row.created_at,
    tierName,
    tierDescription,
  };
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

/**
 * POST /api/scouts/:wallet/bookmarks
 *
 * Bookmark a player with optional folder and note.
 * Body: { playerId: string, folderId?: number | null, note?: string | null }
 *
 * Status codes:
 *  - 201: a new bookmark row was created.
 *  - 200: the player was already bookmarked. The stored row (folder_id, note,
 *         created_at) is returned as read back from the database. If the
 *         incoming folderId/note differ from the stored row, 409 is returned
 *         instead so the client can explicitly update or remove the bookmark.
 *  - 400: VALIDATION_ERROR (invalid body fields).
 *  - 404: the player does not exist, is deactivated, or the folder does not
 *         belong to the scout.
 */
export async function addBookmark(req: Request, res: Response, _next: NextFunction): Promise<void> {
  const parsed = validateBody(addBookmarkSchema, req, res);
  if (!parsed) return;

  const { playerId, folderId, note } = parsed;
  const scoutWallet = req.params.wallet as string;
  const normalizedFolderId = folderId ?? null;
  const normalizedNote = note ?? null;

  // Verify the player exists and is active
  const player = await getPlayerById(playerId);
  if (!player) {
    res.status(404).json({ success: false, error: 'Player not found' });
    return;
  }
  if (player.is_active === false) {
    res.status(404).json({ success: false, error: 'Player is deactivated' });
    return;
  }

  // If folderId is provided, verify it belongs to the scout
  if (normalizedFolderId !== null) {
    const folder = await getBookmarkFolderById(normalizedFolderId, scoutWallet);
    if (!folder) {
      res.status(404).json({ success: false, error: 'Folder not found' });
      return;
    }
  }

  const now = nowSeconds();
  const { inserted } = await insertBookmark({
    scout_wallet: scoutWallet,
    player_id: playerId,
    folder_id: normalizedFolderId,
    note: normalizedNote,
    created_at: now,
  });

  if (inserted) {
    await invalidateRecommendations(req.params.wallet as string);
    logger.info({
      scout: scoutWallet,
      playerId,
      folderId: normalizedFolderId,
      action: 'bookmark_added',
    });

    res.status(201).json({
      success: true,
      data: {
        scout_wallet: scoutWallet,
        player_id: playerId,
        folder_id: normalizedFolderId,
        note: normalizedNote,
        created_at: now,
      },
    });
    return;
  }

  // Duplicate: return the stored row as read back from the database.
  const existing = await getBookmarkByScoutAndPlayer(scoutWallet, playerId);
  if (!existing) {
    // Row disappeared between insert and read-back; treat as a conflict.
    res.status(409).json({ success: false, error: 'Bookmark state changed, please retry' });
    return;
  }

  const storedFolderId = existing.folder_id ?? null;
  const storedNote = existing.note ?? null;
  if (storedFolderId !== normalizedFolderId || storedNote !== normalizedNote) {
    res.status(409).json({
      success: false,
      error: 'Bookmark already exists with different folderId or note',
      data: {
        scout_wallet: scoutWallet,
        player_id: playerId,
        folder_id: storedFolderId,
        note: storedNote,
        created_at: existing.created_at,
      },
    });
    return;
  }

  res.status(200).json({
    success: true,
    data: {
      scout_wallet: scoutWallet,
      player_id: playerId,
      folder_id: storedFolderId,
      note: storedNote,
      created_at: existing.created_at,
    },
  });
}

/**
 * DELETE /api/scouts/:wallet/bookmarks/:playerId
 *
 * Remove a bookmark.  Returns 404 when the bookmark does not exist.
 */
export async function removeBookmark(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const { playerId } = req.params as { playerId: string };
  const removed = await deleteBookmark(req.params.wallet as string, playerId);

  if (!removed) {
    res.status(404).json({ success: false, error: 'Bookmark not found' });
    return;
  }

  await invalidateRecommendations(req.params.wallet as string);

  logger.info({ scout: req.params.wallet as string, playerId, action: 'bookmark_removed' });

  res.json({ success: true, data: { removed: true, player_id: playerId } });
}

/**
 * PATCH /api/scouts/:wallet/bookmarks/:playerId
 *
 * Move a bookmark between folders (or to root with folderId: null) and/or
 * edit its note (null clears the note).  created_at is preserved.
 * Returns 404 when the bookmark does not exist or the target folder belongs
 * to another scout.
 */
export async function updateBookmarkHandler(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const { playerId } = req.params as { playerId: string };
  const wallet = req.params.wallet as string;
  const { folderId, note } = req.body as { folderId?: number | null; note?: string | null };

  // If a folder is targeted, verify it belongs to this scout
  if (folderId !== undefined && folderId !== null) {
    const folder = await getBookmarkFolderById(folderId, wallet);
    if (!folder) {
      res.status(404).json({ success: false, error: 'Folder not found' });
      return;
    }
  }

  const updated = await updateBookmark(wallet, playerId, { folderId, note });
  if (!updated) {
    res.status(404).json({ success: false, error: 'Bookmark not found' });
    return;
  }

  logger.info({
    scout: wallet,
    playerId,
    folderId: updated.folder_id,
    action: 'bookmark_updated',
  });

  res.json({
    success: true,
    data: {
      scout_wallet: wallet,
      player_id: updated.player_id,
      folder_id: updated.folder_id,
      note: updated.note,
      created_at: updated.created_at,
    },
  });
}

/**
 * GET /api/scouts/:wallet/bookmarks
 *
 * List all bookmarked players for the authenticated scout.
 * Supports ?folderId= to filter by folder, ?folderId=none or ?unfiled=true
 * to list bookmarks not in any folder (folder_id IS NULL).
 * Returns full player profile summaries (same shape as the player list endpoint).
 *
 * Uses a single JOIN query (getBookmarkedPlayersWithDetails) instead of
 * N separate getPlayerById() calls, so query count stays O(1) regardless
 * of how many players the scout has bookmarked.
 */
export async function listBookmarks(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const rawFolderId = req.query.folderId;
  const rawUnfiled = req.query.unfiled;

  let unfiled = false;
  let folderId: number | undefined;

  if (rawUnfiled !== undefined) {
    const value = String(rawUnfiled).toLowerCase();
    if (value !== 'true' && value !== 'false') {
      res.status(400).json({ success: false, error: 'Invalid unfiled filter' });
      return;
    }
    unfiled = value === 'true';
  }

  if (rawFolderId !== undefined && rawFolderId !== '') {
    const value = String(rawFolderId);
    if (value.toLowerCase() === 'none') {
      unfiled = true;
    } else {
      if (!/^\d+$/.test(value)) {
        res.status(400).json({ success: false, error: 'Invalid folderId' });
        return;
      }
      folderId = parseInt(value, 10);
    }
  }

  if (folderId !== undefined) {
    const folder = await getBookmarkFolderById(folderId, req.params.wallet as string);
    if (!folder) {
      res.status(404).json({ success: false, error: 'Folder not found' });
      return;
    }
  }

  const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
  const pageSize = clampPageSize(req.query.pageSize ?? DEFAULT_PAGE_SIZE);
  const offset = (page - 1) * pageSize;

  // Single JOIN query — replaces the previous per-bookmark getPlayerById() loop.
  // folder_id IS NULL is requested by passing null as the folder filter.
  const folderFilter = unfiled ? null : folderId;
  const rows = await getBookmarkedPlayersWithDetails(req.params.wallet as string, folderFilter, {
    limit: pageSize,
    offset,
  });
  const total = await countBookmarkedPlayers(req.params.wallet as string, folderFilter);

  const enriched = rows.map((row) => ({
    ...serializePlayer(row),
    bookmarked_at: row.bookmarked_at,
    folder_id: row.bookmark_folder_id,
    note: row.bookmark_note,
  }));

  res.json({ success: true, data: enriched, meta: { page, pageSize, total } });
}

// ─── Bookmark folder handlers ─────────────────────────────────────────────────────

/**
 * POST /api/scouts/:wallet/bookmark-folders
 *
 * Create a new bookmark folder for the authenticated scout.
 * Body: { name: string }
 */
export async function createBookmarkFolder(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const { name } = req.body;

  if (!name || typeof name !== 'string') {
    res.status(400).json({ success: false, error: 'name is required and must be a string' });
    return;
  }

  const now = nowSeconds();
  const folderId = await insertBookmarkFolder({
    scout_wallet: req.params.wallet as string,
    name,
    created_at: now,
  });

  logger.info({ scout: req.params.wallet as string, folderId, name, action: 'folder_created' });

  res.status(201).json({
    success: true,
    data: {
      id: folderId,
      scout_wallet: req.params.wallet as string,
      name,
      created_at: now,
    },
  });
}

/**
 * GET /api/scouts/:wallet/bookmark-folders
 *
 * List all bookmark folders for the authenticated scout with bookmark counts.
 */
export async function listBookmarkFolders(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  // One grouped query for folders + counts (#1792).
  const folders = await getBookmarkFoldersWithCounts(req.params.wallet as string);

  res.json({ success: true, data: folders });
}

/**
 * PATCH /api/scouts/:wallet/bookmark-folders/:folderId
 *
 * Rename a bookmark folder owned by the authenticated scout.
 * Returns 404 when the folder does not exist or belongs to another scout,
 * 409 when another folder already uses the name.
 */
export async function renameBookmarkFolderHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const { folderId } = req.params as { folderId: string };
  const folderIdNum = parseInt(folderId, 10);

  if (isNaN(folderIdNum)) {
    res.status(400).json({ success: false, error: 'Invalid folderId' });
    return;
  }

  // Verify folder exists and belongs to scout
  const folder = await getBookmarkFolderById(folderIdNum, req.params.wallet as string);
  if (!folder) {
    res.status(404).json({ success: false, error: 'Folder not found' });
    return;
  }

  const { name } = req.body;

  // 409 when another folder of this scout already uses the name
  try {
    const folders = await getBookmarkFoldersByScout(req.params.wallet as string);
    if (folders.some((f) => f.id !== folderIdNum && f.name === name)) {
      res.status(409).json({ success: false, error: 'A folder with this name already exists' });
      return;
    }

    const updated = await renameBookmarkFolder(folderIdNum, req.params.wallet as string, name);
    if (!updated) {
      res.status(404).json({ success: false, error: 'Folder not found' });
      return;
    }

    logger.info({
      scout: req.params.wallet as string,
      folderId: folderIdNum,
      name,
      action: 'folder_renamed',
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    // Unique-conflict race between the pre-check and the UPDATE
    const message = err instanceof Error ? err.message : String(err);
    if (/unique|duplicate key/i.test(message)) {
      res.status(409).json({ success: false, error: 'A folder with this name already exists' });
      return;
    }
    throw err;
  }
}

/**
 * DELETE /api/scouts/:wallet/bookmark-folders/:folderId
 *
 * Delete a bookmark folder.  The `?mode=` query parameter controls what
 * happens to the folder's bookmarks:
 *   - `move-to-root` (default): bookmarks are moved to the root (folder_id = NULL)
 *   - `delete-bookmarks`: bookmarks in the folder are deleted
 *   - `move-to`: bookmarks are moved to `?targetFolderId=` (must be owned by the
 *     scout and differ from the folder being deleted)
 *
 * Folder deletion and bookmark changes happen in a single transaction.
 * Returns 400 for an invalid mode/targetFolderId, 404 when the folder (or the
 * target folder) does not exist or belongs to another scout.
 */
export async function deleteBookmarkFolderHandler(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const { folderId } = req.params as { folderId: string };
  const folderIdNum = parseInt(folderId, 10);

  if (isNaN(folderIdNum)) {
    res.status(400).json({ success: false, error: 'Invalid folderId' });
    return;
  }

  const parsedQuery = deleteBookmarkFolderQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    res.status(400).json({
      success: false,
      error: parsedQuery.error.issues[0]?.message ?? 'Invalid query parameters',
    });
    return;
  }

  const mode: BookmarkFolderDeleteMode = parsedQuery.data.mode ?? 'move-to-root';
  const wallet = req.params.wallet as string;

  let targetFolderId: number | null = null;
  if (mode === 'move-to') {
    if (!parsedQuery.data.targetFolderId) {
      res.status(400).json({
        success: false,
        error: 'targetFolderId is required when mode is move-to',
      });
      return;
    }
    targetFolderId = parseInt(parsedQuery.data.targetFolderId, 10);
    if (targetFolderId === folderIdNum) {
      res.status(400).json({
        success: false,
        error: 'targetFolderId must differ from the folder being deleted',
      });
      return;
    }
  }

  // Verify folder exists and belongs to scout
  const folder = await getBookmarkFolderById(folderIdNum, wallet);
  if (!folder) {
    res.status(404).json({ success: false, error: 'Folder not found' });
    return;
  }

  // Verify the target folder exists and belongs to the same scout
  if (mode === 'move-to' && targetFolderId !== null) {
    const targetFolder = await getBookmarkFolderById(targetFolderId, wallet);
    if (!targetFolder) {
      res.status(404).json({ success: false, error: 'Target folder not found' });
      return;
    }
  }

  // Delete the folder and apply the bookmark changes in one transaction
  const result = await deleteBookmarkFolderWithMode(folderIdNum, wallet, mode, targetFolderId);

  if (!result.removed) {
    res.status(404).json({ success: false, error: 'Folder not found' });
    return;
  }

  // Bookmarks were moved or deleted and the folder removed — refresh recommendations.
  await invalidateRecommendations(wallet);

  logger.info({
    scout: wallet,
    folderId: folderIdNum,
    mode,
    targetFolderId,
    bookmarksMoved: result.bookmarksMoved,
    bookmarksDeleted: result.bookmarksDeleted,
    action: 'folder_deleted',
  });

  res.json({
    success: true,
    data: {
      removed: true,
      folderId: folderIdNum,
      bookmarksMoved: result.bookmarksMoved,
      bookmarksDeleted: result.bookmarksDeleted,
    },
  });
}
