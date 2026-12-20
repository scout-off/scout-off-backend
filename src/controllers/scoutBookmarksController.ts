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
  deleteBookmarkFolder,
  moveBookmarksToRoot,
  updateBookmark,
  PlayerRow,
} from '../db';
import { getTierMeta } from '../utils/tier';
import { DEFAULT_PAGE_SIZE, clampPageSize } from '../utils/pagination';
import { logger } from '../utils/logger';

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

  const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
  const pageSize = clampPageSize(req.query.pageSize ?? DEFAULT_PAGE_SIZE);
  const offset = (page - 1) * pageSize;

  // Single JOIN query — replaces the previous per-bookmark getPlayerById() loop.
  const rows = await getBookmarkedPlayersWithDetails(
    req.params.wallet as string,
    folderId,
    { limit: pageSize, offset },
    unfiled,
  );
  const total = await countBookmarkedPlayers(req.params.wallet as string, folderId, unfiled);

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
 * Delete a bookmark folder. Bookmarks in the folder are moved to root (folder_id set to NULL).
 * Returns 404 when the folder does not exist or belongs to another scout.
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

  // Verify folder exists and belongs to scout
  const folder = await getBookmarkFolderById(folderIdNum, req.params.wallet as string);
  if (!folder) {
    res.status(404).json({ success: false, error: 'Folder not found' });
    return;
  }

  // Move bookmarks to root before deleting folder
  await moveBookmarksToRoot(folderIdNum, req.params.wallet as string);

  // Delete the folder
  const deleted = await deleteBookmarkFolder(folderIdNum, req.params.wallet as string);

  if (!deleted) {
    res.status(404).json({ success: false, error: 'Folder not found' });
    return;
  }

  logger.info({
    scout: req.params.wallet as string,
    folderId: folderIdNum,
    action: 'folder_deleted',
  });

  res.json({ success: true, data: { deleted: true, folder_id: folderIdNum } });
}
