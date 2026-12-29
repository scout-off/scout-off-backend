import { Request, Response, NextFunction } from 'express';
import {
  getPlayerProfileHistory,
  getPlayerProfileHistoryVersion,
  getPlayerProfileHistoryVersionPair,
  countPlayerProfileHistory,
  getPlayerById,
  getPlayerByWallet,
} from '../db';
import { sanitizeInput } from '../utils/sanitizer';
import { z } from 'zod';
import { ApiResponse } from '../types';
import { ErrorCode } from '../utils/errorCodes';
import { playerIdSchema } from '../utils/playerIdValidator';
import { resolveMetadataUri } from '../services/ipfs';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PlayerProfileHistoryItem {
  version: number;
  metadataUri: string;
  changedAt: number;
  txHash: string;
}

/** A single field diff entry: the value it had before and after. */
export interface FieldDiff {
  from: unknown;
  to: unknown;
}

/** Map of field name → { from, to } for fields that changed between two versions. */
export type ProfileDiff = Record<string, FieldDiff>;

/** Result of resolving a metadata URI into a parsed profile document. */
export interface ResolvedMetadata {
  resolved: boolean;
  data?: Record<string, unknown>;
  reason?: string;
}

// ─── Schema ───────────────────────────────────────────────────────────────────

const versionParamSchema = z.coerce.number().int().min(1, 'version must be a positive integer');

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Fields that the player-facing API normally redacts and must never be diffed. */
const REDACTED_FIELDS = new Set<string>([
  'email',
  'phone',
  'wallet',
  'walletAddress',
  'privateKey',
  'secret',
  'password',
  'internalNotes',
]);

/** Maximum size (bytes) of a metadata document we are willing to parse. */
const MAX_METADATA_BYTES = 64 * 1024;

/** Timeout (ms) for resolving a metadata URI. */
const METADATA_FETCH_TIMEOUT_MS = 5_000;

/** In-memory cache keyed by CID/URI. IPFS content is immutable, so no TTL is needed. */
const metadataCache = new Map<string, ResolvedMetadata>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Recursively remove fields that the player-facing API redacts. */
function stripRedacted(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripRedacted);
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (REDACTED_FIELDS.has(key)) continue;
    out[key] = stripRedacted(val);
  }
  return out;
}

/**
 * Compute a field-level diff between two plain objects, including nested
 * paths (e.g. `stats.goals`). Returns only the paths whose values changed
 * (added, removed, or updated).
 * Format: { fieldPath: { from: oldValue, to: newValue } }
 */
function diffObjects(
  prev: Record<string, unknown>,
  curr: Record<string, unknown>,
  prefix = '',
): ProfileDiff {
  const allKeys = new Set([...Object.keys(prev), ...Object.keys(curr)]);
  const diff: ProfileDiff = {};

  for (const key of allKeys) {
    const path = prefix ? `${prefix}.${key}` : key;
    const hasFrom = Object.prototype.hasOwnProperty.call(prev, key);
    const hasTo = Object.prototype.hasOwnProperty.call(curr, key);
    const fromVal = hasFrom ? prev[key] : undefined;
    const toVal = hasTo ? curr[key] : undefined;

    // Recurse into nested plain objects when both sides are objects
    if (isPlainObject(fromVal) && isPlainObject(toVal)) {
      Object.assign(diff, diffObjects(fromVal, toVal, path));
      continue;
    }

    // Use JSON comparison so nested objects/arrays are compared by value
    if (JSON.stringify(fromVal) !== JSON.stringify(toVal)) {
      diff[path] = { from: fromVal ?? null, to: toVal ?? null };
    }
  }

  return diff;
}

/**
 * Resolve a metadata URI into a parsed, redaction-stripped profile document.
 * Results are cached by URI/CID. Never throws: on failure returns
 * `{ resolved: false, reason }` so callers can degrade gracefully.
 */
async function resolveMetadata(metadataUri: string): Promise<ResolvedMetadata> {
  const cached = metadataCache.get(metadataUri);
  if (cached) return cached;

  let result: ResolvedMetadata;
  try {
    const raw = await resolveMetadataUri(metadataUri, {
      maxBytes: MAX_METADATA_BYTES,
      timeoutMs: METADATA_FETCH_TIMEOUT_MS,
    });

    if (raw === null || raw === undefined) {
      result = { resolved: false, reason: 'metadata not found' };
    } else {
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
      if (Buffer.byteLength(text, 'utf8') > MAX_METADATA_BYTES) {
        result = { resolved: false, reason: 'metadata exceeds size limit' };
      } else {
        const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!isPlainObject(parsed)) {
          result = { resolved: false, reason: 'metadata is not a JSON object' };
        } else {
          result = { resolved: true, data: stripRedacted(parsed) as Record<string, unknown> };
        }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    result = { resolved: false, reason: `metadata fetch failed: ${message}` };
  }

  metadataCache.set(metadataUri, result);
  return result;
}

/**
 * Convert a history row's metadata_uri into a plain key-value object suitable
 * for diffing. When the metadata document can be resolved, the parsed (and
 * redacted) profile fields are used; otherwise we fall back to the URI-only
 * snapshot so the request still succeeds.
 */
function rowToSnapshot(metadataUri: string, resolved?: ResolvedMetadata): Record<string, unknown> {
  if (resolved?.resolved && resolved.data) {
    return resolved.data;
  }
  return { metadataUri };
}

/**
 * These history routes are owner-gated by requireOwner, which compares the
 * authenticated wallet directly against :playerId — so self-service callers
 * address their profile by wallet. Admin callers, however, typically arrive
 * with the profile's actual player_id (e.g. from an events/audit listing).
 * Try both so either caller's identifier resolves to the same profile.
 */
async function findPlayerByIdOrWallet(playerId: string) {
  return (await getPlayerById(playerId)) ?? (await getPlayerByWallet(playerId));
}

// ─── Controllers ──────────────────────────────────────────────────────────────

/**
 * GET /api/players/:playerId/history
 *
 * Returns all historical profile snapshots for a player, ordered newest-first.
 * Each entry includes a stable 1-based version number.
 *
 * @response 200 { success: true, data: PlayerProfileHistoryItem[] }
 * @response 404 player not found
 */
export async function getPlayerHistory(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const idResult = playerIdSchema.safeParse(req.params.playerId as string);
  if (!idResult.success) {
    res.status(400).json({
      success: false,
      error: idResult.error.issues[0]?.message ?? 'Invalid playerId',
      code: ErrorCode.VALIDATION_ERROR,
    });
    return;
  }

  const playerId = sanitizeInput(req.params.playerId as string);

  const player = await findPlayerByIdOrWallet(playerId);
  if (!player) {
    res.status(404).json({
      success: false,
      error: 'Player not found',
      code: ErrorCode.PLAYER_NOT_FOUND,
    });
    return;
  }

  // Newest-first for list view (DESC by changed_at)
  // Use the resolved player_id so wallet-addressed callers get their history.
  const rows = await getPlayerProfileHistory(player.player_id);

  // Build version numbers: version = total - index (so oldest = v1, newest = vN)
  const total = rows.length;
  const data: PlayerProfileHistoryItem[] = rows.map((r, idx) => ({
    version: total - idx, // newest row gets the highest version
    metadataUri: r.metadata_uri,
    changedAt: r.changed_at,
    txHash: r.tx_hash,
  }));

  const body: ApiResponse<PlayerProfileHistoryItem[]> = { success: true, data };
  res.json(body);
}

/**
 * GET /api/players/:playerId/history/:version
 *
 * Returns the full profile snapshot at the given 1-based version number.
 * Version 1 = the first (oldest) recorded snapshot.
 *
 * @response 200 { success: true, data: PlayerProfileHistoryItem }
 * @response 400 invalid version param
 * @response 404 player not found or version out of range
 */
export async function getPlayerHistoryVersion(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const idResult = playerIdSchema.safeParse(req.params.playerId as string);
  if (!idResult.success) {
    res.status(400).json({
      success: false,
      error: idResult.error.issues[0]?.message ?? 'Invalid playerId',
      code: ErrorCode.VALIDATION_ERROR,
    });
    return;
  }

  const versionResult = versionParamSchema.safeParse(req.params.version as string);
  if (!versionResult.success) {
    res.status(400).json({
      success: false,
      error: versionResult.error.issues[0]?.message ?? 'Invalid version',
      code: ErrorCode.VALIDATION_ERROR,
    });
    return;
  }

  const playerId = sanitizeInput(req.params.playerId as string);
  const version = versionResult.data;

  const player = await findPlayerByIdOrWallet(playerId);
  if (!player) {
    res.status(404).json({
      success: false,
      error: 'Player not found',
      code: ErrorCode.PLAYER_NOT_FOUND,
    });
    return;
  }

  // Fetch only the requested version (oldest-first ordering, id tie-break).
  // Use the resolved player_id so wallet-addressed callers get their history.
  const row = await getPlayerProfileHistoryVersion(player.player_id, version);

  if (!row) {
    const total = await countPlayerProfileHistory(player.player_id);
    res.status(404).json({
      success: false,
      error: `Version ${version} not found — player has ${total} history entry(s)`,
      code: ErrorCode.NOT_FOUND,
    });
    return;
  }

  const data: PlayerProfileHistoryItem = {
    version: row.version,
    metadataUri: row.metadata_uri,
    changedAt: row.changed_at,
    txHash: row.tx_hash,
  };

  res.json({ success: true, data });
}

/**
 * GET /api/players/:playerId/history/:version/diff
 *
 * Returns a field-level diff between version N and version N-1.
 * Version 1 has no predecessor — its diff is empty (initial snapshot).
 *
 * Diff format: { field: { from: oldValue, to: newValue } }
 *
 * @response 200 { success: true, data: { version, diff: ProfileDiff } }
 * @response 400 invalid params
 * @response 404 player not found or version out of range
 */
export async function getPlayerHistoryDiff(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const idResult = playerIdSchema.safeParse(req.params.playerId as string);
  if (!idResult.success) {
    res.status(400).json({
      success: false,
      error: idResult.error.issues[0]?.message ?? 'Invalid playerId',
      code: ErrorCode.VALIDATION_ERROR,
    });
    return;
  }

  const versionResult = versionParamSchema.safeParse(req.params.version as string);
  if (!versionResult.success) {
    res.status(400).json({
      success: false,
      error: versionResult.error.issues[0]?.message ?? 'Invalid version',
      code: ErrorCode.VALIDATION_ERROR,
    });
    return;
  }

  const playerId = sanitizeInput(req.params.playerId as string);
  const version = versionResult.data;

  const player = await findPlayerByIdOrWallet(playerId);
  if (!player) {
    res.status(404).json({
      success: false,
      error: 'Player not found',
      code: ErrorCode.PLAYER_NOT_FOUND,
    });
    return;
  }

  // Fetch oldest-first so index 0 = version 1
  // Use the resolved player_id so wallet-addressed callers get their history.
  const rows = await getPlayerProfileHistoryVersioned(player.player_id);
  const currRow = rows[version - 1];

  if (!currRow) {
    res.status(404).json({
      success: false,
      error: `Version ${version} not found — player has ${rows.length} history entry(s)`,
      code: ErrorCode.NOT_FOUND,
    });
    return;
  }

  const prevRow = version > 1 ? rows[version - 2] : null;

  // Resolve both metadata documents (cached per CID). Failures degrade to a
  // URI-only diff rather than failing the request.
  const currResolved = await resolveMetadata(currRow.metadata_uri);
  const prevResolved = prevRow ? await resolveMetadata(prevRow.metadata_uri) : undefined;

  const prevSnapshot = prevRow ? rowToSnapshot(prevRow.metadata_uri, prevResolved) : {};
  const currSnapshot = rowToSnapshot(currRow.metadata_uri, currResolved);

  const diff = diffObjects(prevSnapshot, currSnapshot);

  const resolved = currResolved.resolved && (!prevRow || Boolean(prevResolved?.resolved));
  const reason = !currResolved.resolved
    ? currResolved.reason
    : prevResolved && !prevResolved.resolved
      ? prevResolved.reason
      : undefined;

  res.json({
    success: true,
    data: {
      version,
      previousVersion: prevRow ? version - 1 : null,
      diff,
      resolved,
      ...(reason ? { reason } : {}),
    },
  });
}
