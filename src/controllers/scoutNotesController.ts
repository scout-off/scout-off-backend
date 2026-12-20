import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import * as db from '../db';
import config from '../config';
import { ErrorCode } from '../utils/errorCodes';
import { sanitizeInput } from '../utils/sanitizer';
import { logger } from '../utils/logger';

// ─── Strong ETag helpers (#2072) ──────────────────────────────────────────────
//
// Notes are encrypted at rest; ETags are derived exclusively from immutable
// metadata (identifier + updated_at), never from plaintext note content.

/**
 * Compute a strong quoted ETag for a v1 scout note from `(scout_wallet, player_id, updated_at)`.
 */
export function buildScoutNoteEtag(
  scoutWallet: string,
  playerId: string,
  updatedAt: number,
): string {
  const sig = crypto
    .createHash('sha256')
    .update(`v1:${scoutWallet}:${playerId}:${updatedAt}`)
    .digest('hex')
    .slice(0, 16);
  return `"v1-${updatedAt}-${sig}"`;
}

/**
 * Compute a strong quoted ETag for a v2 player note from `(id, updated_at)`.
 */
export function buildPlayerNoteEtag(id: number, updatedAt: number): string {
  const sig = crypto
    .createHash('sha256')
    .update(`v2:${id}:${updatedAt}`)
    .digest('hex')
    .slice(0, 12);
  return `"v2-${id}-${updatedAt}-${sig}"`;
}

type ParsedIfMatch = { kind: 'missing' } | { kind: 'wildcard' } | { kind: 'tags'; tags: string[] };

/**
 * Parse an HTTP `If-Match` header per RFC 9110 Section 13.1.1.
 * Only strong entity-tags (quoted, no `W/` prefix) or `*` can match.
 */
function parseIfMatchHeader(raw: string | string[] | undefined): ParsedIfMatch {
  const header = Array.isArray(raw) ? raw.join(',') : raw;
  if (header === undefined) return { kind: 'missing' };
  const trimmed = header.trim();
  if (!trimmed) return { kind: 'missing' };
  if (trimmed === '*') return { kind: 'wildcard' };

  const tags = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith('W/') && !part.startsWith('w/'));

  return { kind: 'tags', tags };
}

function extractMatchingV1UpdatedAt(
  tags: string[],
  scoutWallet: string,
  playerId: string,
): number[] {
  const candidates: number[] = [];
  for (const tag of tags) {
    const match = /^"v1-(\d+)-([0-9a-f]{16})"$/.exec(tag);
    if (!match) continue;
    const updatedAt = Number(match[1]);
    if (!Number.isSafeInteger(updatedAt)) continue;
    if (buildScoutNoteEtag(scoutWallet, playerId, updatedAt) === tag) {
      candidates.push(updatedAt);
    }
  }
  return candidates;
}

function extractMatchingV2UpdatedAt(tags: string[], noteId: number): number[] {
  const candidates: number[] = [];
  for (const tag of tags) {
    const match = /^"v2-(\d+)-(\d+)-([0-9a-f]{12})"$/.exec(tag);
    if (!match) continue;
    const tagId = Number(match[1]);
    const updatedAt = Number(match[2]);
    if (tagId !== noteId || !Number.isSafeInteger(updatedAt)) continue;
    if (buildPlayerNoteEtag(noteId, updatedAt) === tag) {
      candidates.push(updatedAt);
    }
  }
  return candidates;
}

function sendPreconditionRequired(res: Response): void {
  res.status(428).json({
    success: false,
    error: 'If-Match header required — echo the note ETag (or send "*" to override)',
    code: ErrorCode.PRECONDITION_REQUIRED,
  });
}

function sendPreconditionFailed(res: Response): void {
  res.status(412).json({
    success: false,
    error: 'Precondition Failed — the note changed since it was last fetched; re-fetch and retry',
    code: ErrorCode.PRECONDITION_FAILED,
  });
}

// ─── Validation ────────────────────────────────────────────────────────────────

export const upsertNoteSchema = z
  .object({
    note: z
      .string()
      .min(1, 'Note text is required')
      .max(10_000, 'Note must be 10 000 characters or fewer'),
  })
  .strict();

// ─── Handlers ─────────────────────────────────────────────────────────────────

/**
 * PUT /api/scouts/:wallet/notes/:playerId
 *
 * Create or update a private note for the authenticated scout on the given player.
 * Uses upsert semantics — upserting twice for the same player updates in place.
 * Supports optimistic concurrency via `If-Match` / `ETag` (#2072).
 *
 * @auth Bearer (scout role, wallet must match authenticated account)
 */
export async function putScoutNote(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const wallet = req.params.wallet as string;
  const { playerId } = req.params as { playerId: string };
  const parsed = upsertNoteSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid request body',
    });
    return;
  }

  const sanitizedNote = sanitizeInput(parsed.data.note);
  const now = Math.floor(Date.now() / 1000);
  const ifMatch = parseIfMatchHeader(req.headers['if-match']);

  if (ifMatch.kind === 'missing' && config.notes.requireIfMatch) {
    const existing =
      typeof db.getScoutNoteMetadata === 'function'
        ? await db.getScoutNoteMetadata(wallet, playerId)
        : await db.getScoutNote(wallet, playerId);
    if (existing) {
      sendPreconditionRequired(res);
      return;
    }
  }

  let persistedUpdatedAt = now;

  if (ifMatch.kind === 'wildcard') {
    const result = await db.updateScoutNoteConditional({
      scout_wallet: wallet,
      player_id: playerId,
      note_text: sanitizedNote,
      updated_at: now,
      expected_updated_at: '*',
    });
    if (result.status === 'conflict') {
      sendPreconditionFailed(res);
      return;
    }
    persistedUpdatedAt = result.updated_at;
  } else if (ifMatch.kind === 'tags') {
    const candidates = extractMatchingV1UpdatedAt(ifMatch.tags, wallet, playerId);
    let matchedUpdatedAt: number | null = null;
    for (const expectedUpdatedAt of candidates) {
      const result = await db.updateScoutNoteConditional({
        scout_wallet: wallet,
        player_id: playerId,
        note_text: sanitizedNote,
        updated_at: now,
        expected_updated_at: expectedUpdatedAt,
      });
      if (result.status === 'updated') {
        matchedUpdatedAt = result.updated_at;
        break;
      }
    }
    if (matchedUpdatedAt === null) {
      sendPreconditionFailed(res);
      return;
    }
    persistedUpdatedAt = matchedUpdatedAt;
  } else {
    await db.upsertScoutNote({
      scout_wallet: wallet,
      player_id: playerId,
      note_text: sanitizedNote,
      updated_at: now,
    });
    if (typeof db.getScoutNoteMetadata === 'function') {
      const meta = await db.getScoutNoteMetadata(wallet, playerId);
      if (meta) persistedUpdatedAt = meta.updated_at;
    }
  }

  const etag = buildScoutNoteEtag(wallet, playerId, persistedUpdatedAt);
  res.setHeader('ETag', etag);

  logger.info({ scout: wallet, playerId, action: 'scout_note_upserted' });

  res.status(200).json({
    success: true,
    data: {
      scout_wallet: wallet,
      player_id: playerId,
      note: sanitizedNote,
      updated_at: persistedUpdatedAt,
      etag,
    },
  });
}

/**
 * GET /api/scouts/:wallet/notes/:playerId
 *
 * Retrieve the authenticated scout's private note for a specific player.
 * Returns 404 when no note exists yet. Sets strong `ETag` header derived from
 * note metadata (never plaintext).
 *
 * @auth Bearer (scout role, wallet must match authenticated account)
 */
export async function getScoutNoteHandler(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const { playerId } = req.params as { playerId: string };
  const row = await db.getScoutNote(req.params.wallet as string, playerId);

  if (!row) {
    res.status(404).json({ success: false, error: 'Note not found' });
    return;
  }

  const etag = buildScoutNoteEtag(row.scout_wallet, row.player_id, row.updated_at);
  res.setHeader('ETag', etag);

  res.json({
    success: true,
    data: {
      scout_wallet: row.scout_wallet,
      player_id: row.player_id,
      note: row.note_text,
      updated_at: row.updated_at,
      etag,
    },
  });
}

/**
 * GET /api/scouts/:wallet/notes
 *
 * List all private notes for the authenticated scout, newest-first.
 * Each item includes its strong `etag` for optimistic concurrency on updates.
 *
 * @auth Bearer (scout role, wallet must match authenticated account)
 */
export async function listScoutNotesHandler(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const rows = await db.getScoutNotes(req.params.wallet as string);

  res.json({
    success: true,
    data: rows.map((r) => ({
      scout_wallet: r.scout_wallet,
      player_id: r.player_id,
      note: r.note_text,
      updated_at: r.updated_at,
      etag: buildScoutNoteEtag(r.scout_wallet, r.player_id, r.updated_at),
    })),
  });
}

// ─── Multi-note CRUD (#488 v2) ────────────────────────────────────────────────

const MAX_NOTE_CONTENT_LENGTH = 2_000;

/**
 * Zod schema for the note content field used by POST, PUT, and PATCH.
 */
export const noteContentSchema = z
  .object({
    content: z
      .string()
      .min(1, 'content is required')
      .max(
        MAX_NOTE_CONTENT_LENGTH,
        `content must be ${MAX_NOTE_CONTENT_LENGTH} characters or fewer`,
      ),
  })
  .strict();

/**
 * POST /api/scouts/:wallet/players/:playerId/notes
 *
 * Create a new private note for the authenticated scout on the given player.
 * Content is sanitised (HTML stripped, whitespace trimmed) before storage.
 *
 * @body { content: string } – max 2 000 characters
 * @response 201 { success: true, data: { id, scout_wallet, player_id, content, created_at, updated_at, etag } }
 * @response 400 Invalid or missing content / content too long
 * @response 403 Wallet mismatch
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function createPlayerNote(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const parsed = noteContentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid request body',
    });
    return;
  }

  const wallet = req.params.wallet as string;
  const { playerId } = req.params as { playerId: string };
  const sanitized = sanitizeInput(parsed.data.content);
  const now = Math.floor(Date.now() / 1000);

  const id = await db.insertScoutPlayerNote({
    scout_wallet: wallet,
    player_id: playerId,
    content: sanitized,
    created_at: now,
    updated_at: now,
  });

  const etag = buildPlayerNoteEtag(id, now);
  res.setHeader('ETag', etag);

  logger.info({
    scout: wallet,
    playerId,
    noteId: id,
    action: 'player_note_created',
  });

  res.status(201).json({
    success: true,
    data: {
      id,
      scout_wallet: wallet,
      player_id: playerId,
      content: sanitized,
      created_at: now,
      updated_at: now,
      etag,
    },
  });
}

/**
 * GET /api/scouts/:wallet/players/:playerId/notes
 *
 * List all private notes for the authenticated scout on the given player,
 * ordered newest-first. Each item includes a strong `etag`.
 *
 * @response 200 { success: true, data: Array<{ id, scout_wallet, player_id, content, created_at, updated_at, etag }> }
 * @response 403 Wallet mismatch
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function listPlayerNotes(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const { playerId } = req.params as { playerId: string };
  const rows = await db.getScoutPlayerNotes(req.params.wallet as string, playerId);

  res.json({
    success: true,
    data: rows.map((r) => ({
      id: r.id,
      scout_wallet: r.scout_wallet,
      player_id: r.player_id,
      content: r.content,
      created_at: r.created_at,
      updated_at: r.updated_at,
      etag: buildPlayerNoteEtag(r.id, r.updated_at),
    })),
  });
}

/**
 * PUT/PATCH /api/scouts/:wallet/players/:playerId/notes/:noteId
 *
 * Update an existing note's content with optional optimistic concurrency via
 * `If-Match` / `ETag` (#2072). Returns 404 when the note doesn't exist or
 * belongs to another scout, 412 when `If-Match` does not match the current
 * version, and 428 when `NOTES_REQUIRE_IF_MATCH=true` and `If-Match` is omitted.
 *
 * @body { content: string } – max 2 000 characters
 * @response 200 { success: true, data: { id, scout_wallet, player_id, content, updated_at, etag } }
 * @response 400 Invalid or missing content / content too long
 * @response 403 Wallet mismatch
 * @response 404 Note not found
 * @response 412 Precondition Failed (stale If-Match)
 * @response 428 Precondition Required (If-Match required by config)
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function updatePlayerNote(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const wallet = req.params.wallet as string;
  const { playerId, noteId } = req.params as { playerId: string; noteId: string };
  const id = parseInt(noteId, 10);
  if (isNaN(id)) {
    res.status(400).json({ success: false, error: 'Invalid note id' });
    return;
  }

  const parsed = noteContentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid request body',
    });
    return;
  }

  const ifMatch = parseIfMatchHeader(req.headers['if-match']);
  if (ifMatch.kind === 'missing' && config.notes.requireIfMatch) {
    sendPreconditionRequired(res);
    return;
  }

  const sanitized = sanitizeInput(parsed.data.content);
  const now = Math.floor(Date.now() / 1000);
  let persistedUpdatedAt = now;

  if (ifMatch.kind === 'wildcard') {
    const result = await db.updateScoutPlayerNoteConditional({
      id,
      scout_wallet: wallet,
      content: sanitized,
      updated_at: now,
      expected_updated_at: '*',
    });
    if (result.status === 'not_found') {
      res.status(404).json({ success: false, error: 'Note not found' });
      return;
    }
    if (result.status === 'conflict') {
      sendPreconditionFailed(res);
      return;
    }
    persistedUpdatedAt = result.updated_at;
  } else if (ifMatch.kind === 'tags') {
    const candidates = extractMatchingV2UpdatedAt(ifMatch.tags, id);
    if (candidates.length === 0) {
      const existing = await db.getScoutPlayerNoteMetadata(id, wallet);
      if (!existing) {
        res.status(404).json({ success: false, error: 'Note not found' });
        return;
      }
      sendPreconditionFailed(res);
      return;
    }

    let finalResult:
      { status: 'updated'; updated_at: number } | { status: 'not_found' } | { status: 'conflict' } =
      { status: 'conflict' };

    for (const expectedUpdatedAt of candidates) {
      const attempt = await db.updateScoutPlayerNoteConditional({
        id,
        scout_wallet: wallet,
        content: sanitized,
        updated_at: now,
        expected_updated_at: expectedUpdatedAt,
      });
      finalResult = attempt;
      if (attempt.status === 'updated' || attempt.status === 'not_found') {
        break;
      }
    }

    if (finalResult.status === 'not_found') {
      res.status(404).json({ success: false, error: 'Note not found' });
      return;
    }
    if (finalResult.status === 'conflict') {
      sendPreconditionFailed(res);
      return;
    }
    persistedUpdatedAt = finalResult.updated_at;
  } else {
    const updated = await db.updateScoutPlayerNote({
      id,
      scout_wallet: wallet,
      content: sanitized,
      updated_at: now,
    });
    if (!updated) {
      res.status(404).json({ success: false, error: 'Note not found' });
      return;
    }
    if (typeof db.getScoutPlayerNoteMetadata === 'function') {
      const meta = await db.getScoutPlayerNoteMetadata(id, wallet);
      if (meta) persistedUpdatedAt = meta.updated_at;
    }
  }

  const etag = buildPlayerNoteEtag(id, persistedUpdatedAt);
  res.setHeader('ETag', etag);

  logger.info({
    scout: wallet,
    playerId,
    noteId: id,
    action: 'player_note_updated',
  });

  res.json({
    success: true,
    data: {
      id,
      scout_wallet: wallet,
      player_id: playerId,
      content: sanitized,
      updated_at: persistedUpdatedAt,
      etag,
    },
  });
}

/**
 * DELETE /api/scouts/:wallet/players/:playerId/notes/:noteId
 *
 * Delete a note by id, with optional optimistic concurrency via `If-Match` (#2072).
 * Returns 404 when the note doesn't exist or belongs to another scout, 412 when
 * `If-Match` is stale, and 428 when `NOTES_REQUIRE_IF_MATCH=true` and `If-Match`
 * is omitted.
 *
 * @response 200 { success: true, data: { removed: true, id } }
 * @response 403 Wallet mismatch
 * @response 404 Note not found
 * @response 412 Precondition Failed (stale If-Match)
 * @response 428 Precondition Required (If-Match required by config)
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function deletePlayerNote(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const wallet = req.params.wallet as string;
  const { playerId, noteId } = req.params as { playerId: string; noteId: string };
  const id = parseInt(noteId, 10);
  if (isNaN(id)) {
    res.status(400).json({ success: false, error: 'Invalid note id' });
    return;
  }

  const ifMatch = parseIfMatchHeader(req.headers['if-match']);
  if (ifMatch.kind === 'missing' && config.notes.requireIfMatch) {
    sendPreconditionRequired(res);
    return;
  }

  if (ifMatch.kind === 'wildcard') {
    const outcome = await db.deleteScoutPlayerNoteConditional(id, wallet, '*');
    if (outcome === 'not_found') {
      res.status(404).json({ success: false, error: 'Note not found' });
      return;
    }
    if (outcome === 'conflict') {
      sendPreconditionFailed(res);
      return;
    }
  } else if (ifMatch.kind === 'tags') {
    const candidates = extractMatchingV2UpdatedAt(ifMatch.tags, id);
    if (candidates.length === 0) {
      const existing = await db.getScoutPlayerNoteMetadata(id, wallet);
      if (!existing) {
        res.status(404).json({ success: false, error: 'Note not found' });
        return;
      }
      sendPreconditionFailed(res);
      return;
    }

    let finalOutcome: 'deleted' | 'not_found' | 'conflict' = 'conflict';
    for (const expectedUpdatedAt of candidates) {
      const outcome = await db.deleteScoutPlayerNoteConditional(id, wallet, expectedUpdatedAt);
      finalOutcome = outcome;
      if (outcome === 'deleted' || outcome === 'not_found') {
        break;
      }
    }

    if (finalOutcome === 'not_found') {
      res.status(404).json({ success: false, error: 'Note not found' });
      return;
    }
    if (finalOutcome === 'conflict') {
      sendPreconditionFailed(res);
      return;
    }
  } else {
    const removed = await db.deleteScoutPlayerNote(id, wallet);
    if (!removed) {
      res.status(404).json({ success: false, error: 'Note not found' });
      return;
    }
  }

  logger.info({
    scout: wallet,
    playerId,
    noteId: id,
    action: 'player_note_deleted',
  });

  res.json({ success: true, data: { removed: true, id } });
}
