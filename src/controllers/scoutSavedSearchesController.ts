/**
 * Scout Saved-Search Controller (#486)
 *
 * Allows scouts to persist named filter presets so they can re-run frequent
 * region/position/tier queries without re-entering them on every visit.
 *
 * Filter payloads are validated against the same Zod schema used by the live
 * player-filter endpoint (region, position, minTier — pagination fields are
 * excluded because they are not meaningful for a stored preset).
 *
 * Ownership of the :wallet path parameter is enforced by the shared
 * requireWalletOwner() middleware at the route level (see src/routes/scout.ts).
 */
import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  insertSavedSearch,
  getSavedSearchesByScout,
  deleteSavedSearch,
  getSavedSearchById,
  updateSavedSearch,
  countSavedSearchesByScout,
} from '../db';
import { logger } from '../utils/logger';
import { clampPageSize } from '../utils/pagination';
import { MAX_SAVED_SEARCHES_PER_SCOUT } from '../utils/scoutResourceLimits';
import { normalizePositionOrFallback } from '../utils/positionAliases';
import {
  playerFilterSchema,
  buildPlayerListQuery,
  serializePlayer,
} from './playerController';
import { expensiveScoutRateLimit } from '../middleware/rateLimit';
import { invalidateRecommendations } from '../services/cache';
import { DbConstraintError } from '../db/driver';

const SAVED_SEARCH_NAME_CONFLICT_MESSAGE = 'A saved search with this name already exists';

/**
 * Returns true when the error is a unique-constraint violation on the
 * saved-search name index (scout_wallet, lower(name)).
 */
function isSavedSearchNameConflict(err: unknown): boolean {
  if (!(err instanceof DbConstraintError) || err.kind !== 'unique') {
    return false;
  }
  const constraint = (err.constraint ?? '').toLowerCase();
  return constraint === '' || constraint.includes('name') || constraint.includes('saved_search');
}

// ─── Validation ───────────────────────────────────────────────────────────────

/**
 * Schema for the filter payload of a saved search.
 * Deliberately omits pagination fields (page, pageSize, sortBy, sortOrder)
 * because those are not meaningful as a persistent preset.  They mirror the
 * filter fields from playerController's filterSchema.
 */
export const savedSearchFilterSchema = z.object({
  region: z.string().optional(),
  position: z.string().optional(),
  minTier: z.number().int().min(0).max(3).optional(),
});

export type SavedSearchFilters = z.infer<typeof savedSearchFilterSchema>;

/**
 * Schema for the POST body: name + optional filter fields.
 */
export const createSavedSearchSchema = z
  .object({
    name: z.string().min(1, 'name is required').max(100, 'name must be 100 characters or fewer'),
    filters: savedSearchFilterSchema,
    notifyEnabled: z.boolean().optional(),
  })
  .strict();

export type CreateSavedSearchRequest = z.infer<typeof createSavedSearchSchema>;

/**
 * Schema for the PUT body: optional name and/or filters.
 */
export const updateSavedSearchSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    filters: savedSearchFilterSchema.optional(),
    notifyEnabled: z.boolean().optional(),
  })
  .strict();

export type UpdateSavedSearchRequest = z.infer<typeof updateSavedSearchSchema>;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Normalize a filter payload so that position aliases are stored canonically.
 * Unknown aliases are left untouched (normalizePositionOrFallback falls back to
 * the original value) so legacy rows remain readable.
 */
function normalizeFilters(filters: SavedSearchFilters): SavedSearchFilters {
  if (filters.position === undefined) {
    return filters;
  }
  return {
    ...filters,
    position: normalizePositionOrFallback(filters.position),
  };
}

/**
 * Safely parse the JSON stored in a saved-search row.
 * Returns null when the stored value is not valid JSON or not an object.
 */
function safeParseFilters(raw: string): SavedSearchFilters | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as SavedSearchFilters;
  } catch {
    return null;
  }
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

/**
 * POST /api/scouts/:wallet/saved-searches
 *
 * Create a new named saved search for the authenticated scout.
 * The filter payload is validated against savedSearchFilterSchema so it can
 * always be safely passed to the player-filter query builder.
 *
 * @body { name: string, filters: { region?, position?, minTier? }, notifyEnabled?: boolean }
 * @response 201 { success: true, data: { id, scout_wallet, name, filters, notifyEnabled, created_at, updated_at } }
 * @response 400 Invalid request body
 * @response 403 Wallet mismatch or not the scout role
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function createSavedSearch(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const parsed = createSavedSearchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid request body',
    });
    return;
  }

  const { name, filters, notifyEnabled } = parsed.data;
  const wallet = req.params.wallet as string;

  // Enforce saved searches limit
  const currentCount = await countSavedSearchesByScout(wallet);
  if (currentCount >= MAX_SAVED_SEARCHES_PER_SCOUT) {
    res.status(422).json({
      success: false,
      error: `Maximum of ${MAX_SAVED_SEARCHES_PER_SCOUT} saved searches per scout`,
    });
    return;
  }

  const now = Math.floor(Date.now() / 1000);
  const canonicalFilters = normalizeFilters(filters);
  const filtersJson = JSON.stringify(canonicalFilters);
  const notifyFlag = notifyEnabled === undefined ? 1 : notifyEnabled ? 1 : 0;

  let id: number;
  try {
    id = await insertSavedSearch({
      scout_wallet: wallet,
      name,
      filters: filtersJson,
      notify_enabled: notifyFlag,
      created_at: now,
      updated_at: now,
    });
  } catch (err) {
    if (isSavedSearchNameConflict(err)) {
      res.status(409).json({
        success: false,
        code: 'CONFLICT',
        error: SAVED_SEARCH_NAME_CONFLICT_MESSAGE,
      });
      return;
    }
    throw err;
  }

  await invalidateRecommendations(wallet);

  logger.info({ scout: wallet, id, name, action: 'saved_search_created' });

  res.status(201).json({
    success: true,
    data: {
      id,
      scout_wallet: wallet,
      name,
      filters: canonicalFilters,
      notifyEnabled: notifyFlag === 1,
      created_at: now,
      updated_at: now,
    },
  });
}

/**
 * GET /api/scouts/:wallet/saved-searches
 *
 * List all saved searches for the authenticated scout, newest-first.
 * Filters are returned as parsed objects (not raw JSON strings) for
 * convenient client consumption.
 *
 * @response 200 { success: true, data: Array<{ id, scout_wallet, name, filters, notifyEnabled, created_at, updated_at }> }
 * @response 403 Wallet mismatch or not the scout role
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function listSavedSearches(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const rows = await getSavedSearchesByScout(req.params.wallet as string);

  const data = rows.map((row) => ({
    id: row.id,
    scout_wallet: row.scout_wallet,
    name: row.name,
    filters: safeParseFilters(row.filters) ?? {},
    notifyEnabled: row.notify_enabled === 1,
    created_at: row.created_at,
    updated_at: row.updated_at ?? row.created_at,
  }));

  res.json({ success: true, data });
}

/**
 * DELETE /api/scouts/:wallet/saved-searches/:id
 *
 * Delete a saved search by its row id.
 * Returns 404 when no matching saved search is found for this scout.
 * A scout cannot delete another scout's saved searches — the DB helper
 * scopes the DELETE to the scout's own wallet.
 *
 * @param id  {number} - Row id of the saved search to delete
 * @response 200 { success: true, data: { removed: true, id } }
 * @response 403 Wallet mismatch or not the scout role
 * @response 404 Saved search not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function deleteSavedSearchHandler(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) {
    res.status(400).json({ success: false, error: 'Invalid saved search id' });
    return;
  }

  const removed = await deleteSavedSearch(id, req.params.wallet as string);
  if (!removed) {
    res.status(404).json({ success: false, error: 'Saved search not found' });
    return;
  }

  await invalidateRecommendations(req.params.wallet as string);

  logger.info({ scout: req.params.wallet as string, id, action: 'saved_search_deleted' });

  res.json({ success: true, data: { removed: true, id } });
}

/**
 * PUT /api/scouts/:wallet/saved-searches/:id
 *
 * Update a saved search's name and/or filters.
 * Returns 404 when no matching saved search is found for this scout.
 *
 * @param id  {number} - Row id of the saved search to update
 * @body { name?: string, filters?: { region?, position?, minTier? }, notifyEnabled?: boolean }
 * @response 200 { success: true, data: { id, scout_wallet, name, filters, notifyEnabled, created_at, updated_at } }
 * @response 400 Invalid request body
 * @response 403 Wallet mismatch or not the scout role
 * @response 404 Saved search not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function updateSavedSearchHandler(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) {
    res.status(400).json({ success: false, error: 'Invalid saved search id' });
    return;
  }

  const parsed = updateSavedSearchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid request body',
    });
    return;
  }

  const { name, filters, notifyEnabled } = parsed.data;
  const wallet = req.params.wallet as string;

  // Build updates object
  const updates: { name?: string; filters?: string; notify_enabled?: number } = {};
  if (name !== undefined) {
    updates.name = name;
  }
  if (filters !== undefined) {
    updates.filters = JSON.stringify(normalizeFilters(filters));
  }
  if (notifyEnabled !== undefined) {
    updates.notify_enabled = notifyEnabled ? 1 : 0;
  }

  let updated: boolean;
  try {
    updated = await updateSavedSearch(id, wallet, updates);
  } catch (err) {
    if (isSavedSearchNameConflict(err)) {
      res.status(409).json({
        success: false,
        code: 'CONFLICT',
        error: SAVED_SEARCH_NAME_CONFLICT_MESSAGE,
      });
      return;
    }
    throw err;
  }
  if (!updated) {
    res.status(404).json({ success: false, error: 'Saved search not found' });
    return;
  }

  // Fetch the updated row to return
  const row = await getSavedSearchById(id, wallet);
  if (!row) {
    res.status(404).json({ success: false, error: 'Saved search not found' });
    return;
  }

  await invalidateRecommendations(wallet);

  logger.info({ scout: wallet, id, action: 'saved_search_updated' });

  res.json({
    success: true,
    data: {
      id: row.id,
      scout_wallet: row.scout_wallet,
      name: row.name,
      filters: safeParseFilters(row.filters) ?? {},
      notifyEnabled: row.notify_enabled === 1,
      created_at: row.created_at,
      updated_at: row.updated_at ?? row.created_at,
    },
  });
}

/**
 * GET /api/scouts/:wallet/saved-searches/:id/run
 *
 * Execute a saved search and return matching players (paginated).
 * Returns 404 when the saved search does not exist for this scout.
 *
 * @param id  {number} - Row id of the saved search to run
 * @query page {number} - Page number (default 1)
 * @query pageSize {number} - Page size (default 20, max 100)
 * @query sortBy {string} - Sort field (same options as GET /api/players)
 * @query sortOrder {string} - Sort direction (asc | desc)
 * @query cursor {string} - Optional cursor (same semantics as GET /api/players)
 * @response 200 { success: true, data: { players: SerializedPlayer[], total: number, page: number, pageSize: number } }
 * @response 403 Wallet mismatch or not the scout role
 * @response 404 Saved search not found
 * @response 422 Saved search filters are corrupt
 * @response 429 RATE_LIMITED Per-wallet expensive-endpoint budget exhausted
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function runSavedSearch(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  // Per-wallet rate limit for this expensive endpoint (two player queries).
  // Applied before any DB work so a throttled wallet cannot drive load.
  await new Promise<void>((resolve, reject) => {
    expensiveScoutRateLimit(req, res, (err?: unknown) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  }).catch(next);

  if (res.headersSent) {
    return;
  }

  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) {
    res.status(400).json({ success: false, error: 'Invalid saved search id' });
    return;
  }

  const wallet = req.params.wallet as string;
  const row = await getSavedSearchById(id, wallet);
  if (!row) {
    res.status(404).json({ success: false, error: 'Saved search not found' });
    return;
  }

  // Parse filters from saved search (guarded — corrupt rows must not 500)
  const storedFilters = safeParseFilters(row.filters);
  if (storedFilters === null) {
    logger.warn({ scout: wallet, id, action: 'saved_search_corrupt_filters' });
    res.status(422).json({
      success: false,
      error: 'Saved search filters are corrupt and cannot be executed',
    });
    return;
  }

  // Normalize legacy position aliases so results match GET /api/players
  const filters = normalizeFilters(storedFilters);

  // Validate the merged query params with the same schema as GET /api/players
  const queryParsed = playerFilterSchema.safeParse({
    ...filters,
    page: req.query.page,
    pageSize: req.query.pageSize,
    sortBy: req.query.sortBy,
    sortOrder: req.query.sortOrder,
    cursor: req.query.cursor,
  });
  if (!queryParsed.success) {
    res.status(400).json({
      success: false,
      error: queryParsed.error.issues[0]?.message ?? 'Invalid query parameters',
    });
    return;
  }

  const page = Math.max(1, queryParsed.data.page ?? 1);
  const pageSize = clampPageSize(queryParsed.data.pageSize);

  // Reuse the player-list query builder and serializer
  const { players, total } = await buildPlayerListQuery({
    ...queryParsed.data,
    page,
    pageSize,
  });

  res.json({
    success: true,
    data: {
      players: players.map(serializePlayer),
      total,
      page,
      pageSize,
    },
  });
}
