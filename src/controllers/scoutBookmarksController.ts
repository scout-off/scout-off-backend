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
import {
  getPlayerById,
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
  PlayerRow,
} from '../db';
import { getTierMeta } from '../utils/tier';
import { DEFAULT_PAGE_SIZE, clampPageSize } from '../utils/pagination';
import { logger } from '../utils/logger';
import { invalidateRecommendations } from '../services/cache';

// ─── Validation ───────────────────────────────────────────────────────────────

export const addBookmarkSchema = z
  .object({
    playerId: z.string(requiredError('playerId is required')).min(1, 'playerId is required'),
    folderId: z.number().int().optional().nullable(),
    note: z.string().max(2000).optional().nullable(),
  })
  .strict();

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
 * Bookmark a player with optional folder and note.  Idempotent — bookmarking an
 * already-bookmarked player returns 200 without creating a duplicate row.
 * Body: { playerId: string, folderId?: number, note?: string }
 * Returns 404 when the player does not exist in the local database.
 */
export async function addBookmark(req: Request, res: Response, _next: NextFunction): Promise<void> {
  const { playerId, folderId, note } = req.body;

  if (!playerId) {
    res.status(400).json({ success: false, error: 'playerId is required' });
    return;
  }

  // Verify the player exists
  const player = await getPlayerById(playerId);
  if (!player) {
    res.status(404).json({ success: false, error: 'Player not found' });
    return;
  }

  // If folderId is provided, verify it belongs to the scout
  if (folderId !== undefined && folderId !== null) {
    const folder = await getBookmarkFolderById(folderId, req.params.wallet as string);
    if (!folder) {
      res.status(404).json({ success: false, error: 'Folder not found' });
      return;
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const inserted = await insertBookmark({
    scout_wallet: req.params.wallet as string,
    player_id: playerId,
    folder_id: folderId,
    note: note || null,
    created_at: now,
  });

  if (inserted) {
    await invalidateRecommendations(req.params.wallet as string);
    logger.info({
      scout: req.params.wallet as string,
      playerId,
      folderId,
      action: 'bookmark_added',
    });
  }

  res.status(200).json({
    success: true,
    data: {
      scout_wallet: req.params.wallet as string,
      player_id: playerId,
      folder_id: folderId || null,
      note: note || null,
      created_at: now,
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
 * GET /api/scouts/:wallet/bookmarks
 *
 * List all bookmarked players for the authenticated scout.
 * Supports ?folderId= query parameter to filter by folder.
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
  const folderId = req.query.folderId ? parseInt(req.query.folderId as string, 10) : undefined;

  const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
  const pageSize = clampPageSize(req.query.pageSize ?? DEFAULT_PAGE_SIZE);
  const offset = (page - 1) * pageSize;

  // Single JOIN query — replaces the previous per-bookmark getPlayerById() loop.
  const rows = await getBookmarkedPlayersWithDetails(req.params.wallet as string, folderId, {
    limit: pageSize,
    offset,
  });
  const total = await countBookmarkedPlayers(req.params.wallet as string, folderId);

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

  const now = Math.floor(Date.now() / 1000);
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
