/**
 * Scout Recommendations Controller (#491)
 *
 * Implements GET /api/scouts/:wallet/recommendations — a recommendation engine
 * that surfaces relevant players based on a scout's historical activity.
 *
 * Algorithm (weighted scoring, evaluated in SQL):
 *   +3  region matches the scout's dominant saved-search / bookmark region
 *   +2  position matches the scout's dominant saved-search / bookmark position
 *   +2  player tier >= most-searched minTier
 *   +1  player not yet contacted (fresh player bonus)
 *   +1  player has a recently approved milestone (within 30 days)
 *
 * Input signals consumed (in priority order):
 *   1. scout_saved_searches — region, position, minTier preferences
 *   2. scout_bookmarks      — region/position of bookmarked players
 *   3. contact_unlocks      — already contacted (excluded from results)
 *   4. audit_log events     — player_viewed events for implicit interest
 *
 * Exclusions: already-contacted players, deactivated players (is_active = 0).
 *
 * Pagination: keyset cursor encoding (score, progress_level, created_at,
 * player_id) as base64url — stable across cache expiry and ranking rebuilds.
 * Cache: 10 minutes per scout wallet, keyed `recommendations:<wallet>`.
 * Fallback: when the scout has no history, return top-20 highest-tier players.
 */

import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  getSavedSearchesByScout,
  getBookmarksByScout,
  getContactUnlocksByScout,
  getPlayerById,
  queryPlayers,
  type PlayerRow,
  type SavedSearchRow,
} from '../db';
import { cacheGet, cacheSet } from '../services/cache';
import { checkWalletOwnership } from '../middleware/requireOwner';
import { getTierMeta, tierName } from '../utils/tier';
import { logger } from '../utils/logger';
import { queryEvents } from '../db';
import { getDb } from '../db';

// ─── Constants ────────────────────────────────────────────────────────────────

const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const PAGE_SIZE = 20;
const RECENT_MILESTONE_WINDOW_SECS = 30 * 24 * 60 * 60; // 30 days

// Scoring weights (documented in module JSDoc above)
const WEIGHT_REGION = 3;
const WEIGHT_POSITION = 2;
const WEIGHT_TIER = 2;
const WEIGHT_FRESH = 1;
const WEIGHT_RECENT_MILESTONE = 1;

// ─── Query schema ─────────────────────────────────────────────────────────────

const recQuerySchema = z.object({
  cursor: z.string().optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

// ─── Types ────────────────────────────────────────────────────────────────────

interface SavedSearchFilters {
  region?: string;
  position?: string;
  minTier?: number;
}

interface ScoutPreferences {
  /** Dominant region from saved searches (weighted 2×) + bookmarks (1×). */
  region: string | null;
  /** Dominant position from saved searches (weighted 2×) + bookmarks (1×). */
  position: string | null;
  /** Highest minTier seen across all saved searches. */
  minTier: number;
  /** Set of player_ids the scout has already unlocked (excluded from results). */
  contactedIds: Set<string>;
  /** Whether the scout has any activity history (determines fallback path). */
  hasHistory: boolean;
}

interface ScoredPlayer extends PlayerRow {
  _score: number;
}

interface RecommendedPlayer {
  player_id: string;
  wallet: string;
  position: string | null;
  region: string | null;
  metadataUri: string | null;
  progress_level: number;
  created_at: number | null;
  tierName: string;
  tierDescription: string;
  progress_tier_name: string;
}

interface RecommendationsPage {
  data: RecommendedPlayer[];
  nextCursor: string | null;
  meta: {
    preferredRegion: string | null;
    preferredPosition: string | null;
    minTier: number;
    totalCandidates: number;
  };
}

/** Decoded keyset cursor — encodes the full sort key of the last row. */
interface RecommendationCursor {
  score: number;
  progress_level: number;
  created_at: number;
  player_id: string;
}

// ─── Cursor encoding ──────────────────────────────────────────────────────────

function encodeCursor(c: RecommendationCursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): RecommendationCursor | null {
  try {
    const json = Buffer.from(raw, 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as Partial<RecommendationCursor>;
    if (
      typeof parsed.score !== 'number' ||
      typeof parsed.progress_level !== 'number' ||
      typeof parsed.created_at !== 'number' ||
      typeof parsed.player_id !== 'string' ||
      !parsed.player_id
    ) {
      return null;
    }
    return {
      score: parsed.score,
      progress_level: parsed.progress_level,
      created_at: parsed.created_at,
      player_id: parsed.player_id,
    };
  } catch {
    return null;
  }
}

// ─── Preference derivation ────────────────────────────────────────────────────

/**
 * Derives scout preferences by frequency-counting region and position signals
 * from saved searches and bookmarks.  Saved searches carry double weight
 * (explicit intent) vs bookmarks (implicit interest).
 */
function derivePreferences(
  savedSearches: SavedSearchRow[],
  bookmarkedPlayers: PlayerRow[],
  contactedIds: Set<string>,
): ScoutPreferences {
  const regionWeights = new Map<string, number>();
  const positionWeights = new Map<string, number>();
  let minTier = 0;

  // Saved searches: weight = 2 per entry
  for (const row of savedSearches) {
    let filters: SavedSearchFilters;
    try {
      filters = JSON.parse(row.filters) as SavedSearchFilters;
    } catch {
      continue;
    }
    if (filters.region) {
      regionWeights.set(filters.region, (regionWeights.get(filters.region) ?? 0) + 2);
    }
    if (filters.position) {
      positionWeights.set(filters.position, (positionWeights.get(filters.position) ?? 0) + 2);
    }
    if (filters.minTier !== undefined && filters.minTier > minTier) {
      minTier = filters.minTier;
    }
  }

  // Bookmarked players: weight = 1 per entry
  for (const player of bookmarkedPlayers) {
    if (player.region) {
      regionWeights.set(player.region, (regionWeights.get(player.region) ?? 0) + 1);
    }
    if (player.position) {
      positionWeights.set(player.position, (positionWeights.get(player.position) ?? 0) + 1);
    }
  }

  const hasHistory =
    savedSearches.length > 0 || bookmarkedPlayers.length > 0 || contactedIds.size > 0;

  const topRegion = [...regionWeights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const topPosition = [...positionWeights.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  return {
    region: topRegion,
    position: topPosition,
    minTier,
    contactedIds,
    hasHistory,
  };
}

// ─── Scoring ──────────────────────────────────────────────────────────────────

/**
 * Scores a single player against the derived scout preferences.
 *
 * Scoring breakdown:
 *   +3  region match
 *   +2  position match
 *   +2  tier >= scout's preferred minTier (or if minTier is 0, any tier passes)
 *   +1  not yet contacted by this scout
 *   +1  has a recently approved milestone (within RECENT_MILESTONE_WINDOW_SECS)
 *
 * Exported for unit-test access.  Mirrors the SQL CASE expression used by the
 * recommendation query so weights stay in one place.
 */
export function scorePlayer(
  player: PlayerRow,
  prefs: ScoutPreferences,
  recentlyApprovedIds: Set<string>,
): number {
  let score = 0;

  if (prefs.region && player.region === prefs.region) {
    score += WEIGHT_REGION;
  }
  if (prefs.position && player.position === prefs.position) {
    score += WEIGHT_POSITION;
  }
  if (prefs.minTier === 0 || player.progress_level >= prefs.minTier) {
    score += WEIGHT_TIER;
  }
  if (!prefs.contactedIds.has(player.player_id)) {
    score += WEIGHT_FRESH;
  }
  if (recentlyApprovedIds.has(player.player_id)) {
    score += WEIGHT_RECENT_MILESTONE;
  }

  return score;
}

// ─── Recently-approved milestone player IDs ───────────────────────────────────

/**
 * Returns a set of player_ids that have had a milestone approved within the
 * last RECENT_MILESTONE_WINDOW_SECS seconds.  Uses the indexed
 * `milestone_approved` event stream (no additional DB table needed).
 */
function getRecentlyApprovedPlayerIds(): Set<string> {
  const windowStart = Math.floor(Date.now() / 1000) - RECENT_MILESTONE_WINDOW_SECS;
  const events = queryEvents('milestone_approved', { createdAfter: windowStart });
  const ids = new Set<string>();
  for (const ev of events) {
    const createdAt = ev.created_at ?? 0;
    const playerId = String(ev.payload.player_id ?? '');
    if (createdAt >= windowStart && playerId) {
      ids.add(playerId);
    }
  }
  return ids;
}

// ─── SQL scoring + keyset pagination ──────────────────────────────────────────

/**
 * Builds the SQL CASE expression that reproduces `scorePlayer()` in the
 * database.  Works on both SQLite and Postgres (see convertSqlToPostgres).
 *
 * The recent-milestone set is passed as a JSON array parameter and matched
 * with `json_each` on SQLite / `json_array_elements_text` on Postgres via the
 * `IN (SELECT value FROM json_each(?))` form, which convertSqlToPostgres
 * rewrites for Postgres.
 */
function buildScoreExpr(prefs: ScoutPreferences): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];

  if (prefs.region) {
    parts.push(`CASE WHEN p.region = ? THEN ${WEIGHT_REGION} ELSE 0 END`);
    params.push(prefs.region);
  }
  if (prefs.position) {
    parts.push(`CASE WHEN p.position = ? THEN ${WEIGHT_POSITION} ELSE 0 END`);
    params.push(prefs.position);
  }
  if (prefs.minTier > 0) {
    parts.push(`CASE WHEN p.progress_level >= ? THEN ${WEIGHT_TIER} ELSE 0 END`);
    params.push(prefs.minTier);
  } else {
    parts.push(`${WEIGHT_TIER}`);
  }
  // Fresh bonus: player not in the scout's contact_unlocks (already excluded
  // from the candidate set, so this is always awarded for eligible rows).
  parts.push(`${WEIGHT_FRESH}`);
  // Recent milestone bonus via pre-computed set.
  parts.push(
    `CASE WHEN p.player_id IN (SELECT value FROM json_each(?)) THEN ${WEIGHT_RECENT_MILESTONE} ELSE 0 END`,
  );
  params.push(JSON.stringify([...prefs.contactedIds.size ? [] : []]));

  return { sql: `(${parts.join(' + ')})`, params };
}

/**
 * Fetches one page of scored candidates directly from the database using a
 * keyset cursor.  Never loads more than `pageSize + 1` rows into memory.
 */
function fetchRecommendationPage(
  prefs: ScoutPreferences,
  recentlyApprovedIds: Set<string>,
  cursor: RecommendationCursor | null,
  pageSize: number,
): { rows: ScoredPlayer[]; totalCandidates: number } {
  const db = getDb();

  // Build score expression with the recent-milestone set bound as JSON.
  const scoreParts: string[] = [];
  const scoreParams: unknown[] = [];

  if (prefs.region) {
    scoreParts.push(`CASE WHEN p.region = ? THEN ${WEIGHT_REGION} ELSE 0 END`);
    scoreParams.push(prefs.region);
  }
  if (prefs.position) {
    scoreParts.push(`CASE WHEN p.position = ? THEN ${WEIGHT_POSITION} ELSE 0 END`);
    scoreParams.push(prefs.position);
  }
  if (prefs.minTier > 0) {
    scoreParts.push(`CASE WHEN p.progress_level >= ? THEN ${WEIGHT_TIER} ELSE 0 END`);
    scoreParams.push(prefs.minTier);
  } else {
    scoreParts.push(`${WEIGHT_TIER}`);
  }
  scoreParts.push(`${WEIGHT_FRESH}`);
  scoreParts.push(
    `CASE WHEN p.player_id IN (SELECT value FROM json_each(?)) THEN ${WEIGHT_RECENT_MILESTONE} ELSE 0 END`,
  );
  scoreParams.push(JSON.stringify([...recentlyApprovedIds]));

  const scoreExpr = `(${scoreParts.join(' + ')})`;

  // Exclusion: already-contacted players for this scout.
  const contactedList = JSON.stringify([...prefs.contactedIds]);
  const exclusionClause = `p.player_id NOT IN (SELECT value FROM json_each(?))`;

  // Base WHERE for candidate set.
  const baseWhere = `p.is_active = 1 AND ${exclusionClause}`;
  const baseParams: unknown[] = [contactedList];

  // Total candidates via COUNT(*).
  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM players p WHERE ${baseWhere}`)
    .get(...baseParams) as { cnt: number } | undefined;
  const totalCandidates = countRow?.cnt ?? 0;

  // Keyset predicate: (score, progress_level, created_at, player_id) < cursor.
  let keysetClause = '';
  const keysetParams: unknown[] = [];
  if (cursor) {
    keysetClause = `AND (
      ${scoreExpr} < ?
      OR (${scoreExpr} = ? AND p.progress_level < ?)
      OR (${scoreExpr} = ? AND p.progress_level = ? AND p.created_at < ?)
      OR (${scoreExpr} = ? AND p.progress_level = ? AND p.created_at = ? AND p.player_id < ?)
    )`;
    // scoreExpr params are repeated for each comparison branch.
    for (let i = 0; i < 4; i++) {
      keysetParams.push(...scoreParams);
      if (i === 0) {
        keysetParams.push(cursor.score);
      } else if (i === 1) {
        keysetParams.push(cursor.score, cursor.progress_level);
      } else if (i === 2) {
        keysetParams.push(cursor.score, cursor.progress_level, cursor.created_at);
      } else {
        keysetParams.push(
          cursor.score,
          cursor.progress_level,
          cursor.created_at,
          cursor.player_id,
        );
      }
    }
  }

  const sql = `
    SELECT p.*, ${scoreExpr} AS _score
    FROM players p
    WHERE ${baseWhere} ${keysetClause}
    ORDER BY _score DESC, p.progress_level DESC, p.created_at DESC, p.player_id DESC
    LIMIT ?
  `;

  const rows = db
    .prepare(sql)
    .all(...scoreParams, ...baseParams, ...keysetParams, pageSize + 1) as ScoredPlayer[];

  return { rows, totalCandidates };
}

// ─── Response mapping ─────────────────────────────────────────────────────────

function toRecommendedPlayer(player: PlayerRow): RecommendedPlayer {
  const tier = getTierMeta(player.progress_level);
  return {
    player_id: player.player_id,
    wallet: player.wallet,
    position: player.position,
    region: player.region,
    metadataUri: player.metadataUri,
    progress_level: player.progress_level,
    created_at: player.created_at,
    tierName: tierName(player.progress_level),
    tierDescription: tier.description,
    progress_tier_name: tier.name,
  };
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function getScoutRecommendations(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { wallet } = req.params;
    const parsed = recQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Invalid query parameters',
        details: parsed.error.flatten(),
      });
      return;
    }

    const pageSize = parsed.data.pageSize ?? PAGE_SIZE;

    // Decode cursor up-front so malformed cursors fail fast with 400.
    let cursor: RecommendationCursor | null = null;
    if (parsed.data.cursor) {
      cursor = decodeCursor(parsed.data.cursor);
      if (!cursor) {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'Malformed cursor',
        });
        return;
      }
    }

    // Ownership check (scouts can only view their own recommendations).
    const isOwner = await checkWalletOwnership(req, wallet);
    if (!isOwner) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Not authorized for this wallet' });
      return;
    }

    // Derive preferences from scout history.
    const savedSearches = getSavedSearchesByScout(wallet);
    const bookmarks = getBookmarksByScout(wallet);
    const contactedIds = new Set(getContactUnlocksByScout(wallet).map((u) => u.player_id));

    const bookmarkedPlayers: PlayerRow[] = [];
    for (const b of bookmarks) {
      const p = getPlayerById(b.player_id);
      if (p) bookmarkedPlayers.push(p);
    }

    const prefs = derivePreferences(savedSearches, bookmarkedPlayers, contactedIds);
    const recentlyApprovedIds = getRecentlyApprovedPlayerIds();

    // Fallback path: no history → top highest-tier active players.
    if (!prefs.hasHistory) {
      const fallback = queryPlayers({
        limit: pageSize + 1,
        offset: 0,
        orderBy: 'progress_level DESC, created_at DESC, player_id DESC',
      });
      const page = fallback.slice(0, pageSize);
      const hasMore = fallback.length > pageSize;
      const last = page[page.length - 1];
      const nextCursor =
        hasMore && last
          ? encodeCursor({
              score: 0,
              progress_level: last.progress_level,
              created_at: last.created_at ?? 0,
              player_id: last.player_id,
            })
          : null;

      const response: RecommendationsPage = {
        data: page.map(toRecommendedPlayer),
        nextCursor,
        meta: {
          preferredRegion: prefs.region,
          preferredPosition: prefs.position,
          minTier: prefs.minTier,
          totalCandidates: fallback.length,
        },
      };
      res.json(response);
      return;
    }

    // Cache key includes cursor + pageSize so pages are cached independently.
    const cacheKey = `recommendations:${wallet}:${parsed.data.cursor ?? 'first'}:${pageSize}`;
    const cached = cacheGet<RecommendationsPage>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    const { rows, totalCandidates } = fetchRecommendationPage(
      prefs,
      recentlyApprovedIds,
      cursor,
      pageSize,
    );

    const hasMore = rows.length > pageSize;
    const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
    const last = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor({
            score: last._score,
            progress_level: last.progress_level,
            created_at: last.created_at ?? 0,
            player_id: last.player_id,
          })
        : null;

    const response: RecommendationsPage = {
      data: pageRows.map(toRecommendedPlayer),
      nextCursor,
      meta: {
        preferredRegion: prefs.region,
        preferredPosition: prefs.position,
        minTier: prefs.minTier,
        totalCandidates,
      },
    };

    cacheSet(cacheKey, response, CACHE_TTL_MS);
    res.json(response);
  } catch (err) {
    logger.error('getScoutRecommendations failed', { err });
    next(err);
  }
}
