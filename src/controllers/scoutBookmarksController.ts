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
  deleteBookmarkFolder,
  moveBookmarksToRoot,
  PlayerRow,
} from '../db';
import { getTierMeta } from '../utils/tier';
import { DEFAULT_PAGE_SIZE, clampPageSize } from '../utils/pagination';
import { logger } from '../utils/logger';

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

  const now = Math.floor(Date.now() / 1000);
  const inserted = await insertBookmark({
    scout_wallet: scoutWallet,
    player_id: playerId,
    folder_id: normalizedFolderId,
    note: normalizedNote,
    created_at: now,
  });

  if (inserted) {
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
