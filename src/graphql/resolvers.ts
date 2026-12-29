/**
 * GraphQL resolvers.
 *
 * All resolvers use the existing DB helpers from src/db/index.ts — no DB
 * logic is duplicated here.  Milestone data is batch-loaded via DataLoader
 * to eliminate N+1 queries.
 *
 * Authentication: resolvers that require auth throw a GraphQL error with
 * extensions.code = 'UNAUTHENTICATED' (scout/admin paths) or
 * 'UNAUTHORIZED' (wrong role).  Read-only public resolvers (player, players)
 * are intentionally unauthenticated — the REST endpoints are also public.
 */

import { GraphQLError } from 'graphql';
import config from '../config';
import {
  getPlayerById,
  queryPlayers,
  searchPlayers,
  countPlayers,
  getLatestSubscription,
  type PlayerRow,
} from '../db';
import {
  getBookmarkedPlayersWithDetails,
  getBookmarkFoldersWithCounts,
  getSavedSearchesForScout,
  getRecommendationsForScout,
} from '../services/scoutService';
import { getTierMeta, tierName } from '../utils/tier';
import { canAccessPlayer } from '../utils/playerAccess';
import { hasApiKeyScope } from '../utils/apiKeyScopes';
import { clampPageSize } from '../utils/pagination';
import { type GraphQLContext } from './context';
import { nowSeconds } from '../utils/time';

// ─── Auth helpers ──────────────────────────────────────────────────────────────

function assertAuthenticated(ctx: GraphQLContext): void {
  if (!ctx.account) {
    throw new GraphQLError('Authentication required', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
}

/**
 * Enforce the shared API-key scope contract (#1019).
 *
 * Only applies when the request was authenticated with an API key that
 * carries an explicit (restricted) scope list. JWT/legacy-key requests
 * (`apiKeyScopes === undefined/null`) always pass — identical semantics to
 * the REST requireApiKeyScope middleware.
 */
function assertApiKeyScope(ctx: GraphQLContext, scope: string): void {
  if (ctx.apiKeyScopes === undefined || ctx.apiKeyScopes === null) return;
  if (!hasApiKeyScope(ctx.apiKeyScopes, scope)) {
    throw new GraphQLError(`Missing required API key scope: ${scope}`, {
      extensions: { code: 'UNAUTHORIZED', requiredScope: scope },
    });
  }
}

/**
 * Shared milestone-access gate (same decision as REST getPlayerMilestones).
 * Throws a NOT_FOUND error when the player is hidden from the caller,
 * mirroring the REST 404 response for deactivated players.
 */
function assertPlayerMilestonesAccess(ctx: GraphQLContext, row: PlayerRow): void {
  if (!canAccessPlayer(row, { account: ctx.account, role: ctx.role })) {
    throw new GraphQLError('Player not found', {
      extensions: { code: 'NOT_FOUND' },
    });
  }
}

/**
 * Shared scout-ownership gate (same rule as scoutSubscription): the caller
 * must be authenticated and either the scout themselves or an admin.
 */
function assertScoutAccess(ctx: GraphQLContext, wallet: string): void {
  assertAuthenticated(ctx);
  if (ctx.role !== 'admin' && ctx.account !== wallet) {
    throw new GraphQLError('You can only query your own scout data', {
      extensions: { code: 'FORBIDDEN' },
    });
  }
}

/**
 * Cursor pagination helper for scout read models.  Cursors are opaque
 * base64-encoded offsets, matching the REST list endpoints.
 */
function decodeCursor(cursor?: string | null): number {
  if (!cursor) return 0;
  const parsed = Number.parseInt(Buffer.from(cursor, 'base64').toString('utf8'), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64');
}

function paginate<T>(items: T[], first?: number | null, after?: string | null) {
  const pageSize = clampPageSize(first ?? undefined);
  const offset = decodeCursor(after);
  const slice = items.slice(offset, offset + pageSize);
  const end = offset + slice.length;
  return {
    nodes: slice,
    pageInfo: {
      hasNextPage: end < items.length,
      endCursor: slice.length > 0 ? encodeCursor(end) : null,
    },
  };
}

// ─── Serialization ─────────────────────────────────────────────────────────────

function serializePlayer(row: PlayerRow) {
  const { tierName: tn, tierDescription } = getTierMeta(row.progress_level);
  return {
    player_id: row.player_id,
    wallet: row.wallet,
    position: row.position ?? null,
    region: row.region ?? null,
    metadataUri: row.metadata_uri ?? null,
    progress_level: row.progress_level,
    created_at: row.created_at ?? null,
    is_active: row.is_active ?? 1,
    tierName: tn,
    tierDescription,
    progress_tier_name: tierName(row.progress_level),
  };
}

/**
 * Normalize the stored evidence hash for GraphQL output.
 *
 * The hash is stored as a 64-char lowercase hex string (SHA-256 digest) in
 * `pending_milestones.evidence_hash` and on-chain `MilestoneData.evidence_hash`.
 * Legacy milestones submitted before #2028 have no hash, so the field is
 * nullable in the schema and resolves to null here.
 */
function serializeEvidenceHash(value: string | Uint8Array | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed.toLowerCase() : null;
  }
  if (value instanceof Uint8Array) {
    if (value.length === 0) return null;
    return Buffer.from(value).toString('hex');
  }
  return null;
}

/**
 * Serialize a milestone row (indexed DB row or on-chain milestone) so the
 * GraphQL `Milestone` type always exposes `evidenceHash` with the schema's
 * nullability (nullable String).
 */
function serializeMilestone(row: Record<string, unknown>) {
  const rawHash =
    (row.evidenceHash as string | Uint8Array | null | undefined) ??
    (row.evidence_hash as string | Uint8Array | null | undefined) ??
    null;

  return {
    ...row,
    evidenceHash: serializeEvidenceHash(rawHash),
  };
}

// ─── Query resolvers ───────────────────────────────────────────────────────────

const Query = {
  /**
   * player(id: ID!): Player
   *
   * Returns null for deactivated players for unauthorized callers (same
   * access decision as REST GET /players/:id via src/utils/playerAccess.ts).
   * Owner/admin callers can still fetch deactivated players, exactly like REST.
   * Public — no auth required for active players.
   */
  async player(_parent: unknown, args: { id: string }, ctx: GraphQLContext) {
    const row = await getPlayerById(args.id);
    if (!row) return null;
    if (!canAccessPlayer(row, { account: ctx.account, role: ctx.role })) return null;
    return serializePlayer(row);
  },

  /**
   * players(region, position, minTier, sortBy, sortOrder, first, after, page, pageSize)
   *
   * Mirrors GET /api/players filter endpoint.  Public — no auth required.
   */
  async players(
    _parent: unknown,
    args: {
      region?: string | null;
      position?: string | null;
      minTier?: number | null;
      sortBy?: 'relevance' | 'tier' | 'region' | 'created_at' | null;
      sortOrder?: 'asc' | 'desc' | null;
      first?: number | null;
      after?: string | null;
      page?: number | null;
      pageSize?: number | null;
    },
    _ctx: GraphQLContext,
  ) {
    // first/after take precedence over the deprecated page/pageSize.
    const pageSize = clampPageSize(args.first ?? args.pageSize ?? undefined);
    const offset = args.after
      ? decodeCursor(args.after)
      : (Math.max(1, args.page ?? 1) - 1) * pageSize;
    const page = Math.floor(offset / pageSize) + 1;

    const opts = {
      region: args.region ?? undefined,
      position: args.position ?? undefined,
      minTier: args.minTier ?? undefined,
    };

    const rows =
      args.sortBy || args.sortOrder
        ? (
            await searchPlayers({
              ...opts,
              sortBy: args.sortBy ?? undefined,
              sortOrder: args.sortOrder ?? undefined,
              limit: pageSize,
              offset,
            })
          ).data
        : await queryPlayers({ ...opts, limit: pageSize, offset });
    const total = await countPlayers(opts);
    const pages = Math.ceil(total / pageSize);

    return {
      nodes: rows.map(serializePlayer),
      pageInfo: {
        total,
        page,
        pageSize,
        pages,
        hasNextPage: offset + rows.length < total,
        hasPreviousPage: offset > 0,
        startCursor: rows.length > 0 ? encodeCursor(offset) : null,
        endCursor: rows.length > 0 ? encodeCursor(offset + rows.length) : null,
      },
    };
  },

  /**
   * milestones(playerId: ID!): [Milestone!]!
   *
   * Returns combined indexed + on-chain milestones. Public for active
   * players; deactivated players follow the shared access decision
   * (owner/admin only) — identical to REST getPlayerMilestones (#1019).
   * API-key authenticated requests must carry the read:milestones scope.
   * Uses DataLoader under the hood when called as a root query too.
   */
  async milestones(_parent: unknown, args: { playerId: string }, ctx: GraphQLContext) {
    assertApiKeyScope(ctx, 'read:milestones');
    const player = await getPlayerById(args.playerId);
    if (!player) {
      throw new GraphQLError('Player not found', {
        extensions: { code: 'NOT_FOUND' },
      });
    }
    assertPlayerMilestonesAccess(ctx, player);
    const rows = await ctx.loaders.milestones.load(args.playerId);
    return rows.map((row) => serializeMilestone(row as unknown as Record<string, unknown>));
  },

  /**
   * scoutSubscription(wallet: String!): ScoutSubscription
   *
   * Returns the active subscription status for a scout wallet.
   * Requires authentication; scout can only query their own wallet,
   * admins can query any wallet.
   */
  async scoutSubscription(_parent: unknown, args: { wallet: string }, ctx: GraphQLContext) {
    assertAuthenticated(ctx);
    // Restricted API keys need the read:subscription scope (REST's
    // GET /scouts/:wallet/subscription enforces the same scope).
    assertApiKeyScope(ctx, 'read:subscription');
    if (ctx.role !== 'admin' && ctx.account !== args.wallet) {
      throw new GraphQLError('You can only query your own subscription', {
        extensions: { code: 'UNAUTHORIZED' },
      });
    }

    const sub = await getLatestSubscription(args.wallet);
    const now = nowSeconds();

    if (!sub) {
      return {
        active: false,
        tier: null,
        expiresAt: null,
        remainingDays: 0,
        gracePeriodActive: false,
      };
    }

    const gracePeriodSecs = config.subscriptionGracePeriodHours * 3600;
    const inGrace = now > sub.expires_at && now <= sub.expires_at + gracePeriodSecs;
    const active = sub.expires_at > now || inGrace;
    const remainingDays = Math.max(0, Math.ceil((sub.expires_at - now) / 86400));

    return {
      active,
      tier: sub.tier,
      expiresAt: sub.expires_at,
      remainingDays,
      gracePeriodActive: inGrace,
    };
  },

  /**
   * scout(wallet: String!): Scout
   *
   * Root entry point for scout-owned read models (bookmarks, bookmark
   * folders, saved searches, recommendations).  Same authorization rule as
   * scoutSubscription: owner or admin only.
   */
  async scout(_parent: unknown, args: { wallet: string }, ctx: GraphQLContext) {
    assertScoutAccess(ctx, args.wallet);
    return { wallet: args.wallet };
  },
};

// ─── Field resolvers ───────────────────────────────────────────────────────────

const Player = {
  /**
   * Player.milestones — uses DataLoader so a single fetch batches all
   * milestone lookups into a single DB+RPC round-trip.
   *
   * Applies the same shared access decision as REST (via
   * src/utils/playerAccess.ts): when the parent player is deactivated and
   * the caller is neither owner nor admin, the field resolves to an empty
   * list — no milestone data is revealed. Active players are unaffected.
   */
  async milestones(
    parent: { player_id: string; wallet: string; is_active?: number | null },
    _args: unknown,
    ctx: GraphQLContext,
  ) {
    assertApiKeyScope(ctx, 'read:milestones');
    if (!canAccessPlayer(parent, { account: ctx.account, role: ctx.role })) {
      return [];
    }
    const rows = await ctx.loaders.milestones.load(parent.player_id);
    return rows.map((row) => serializeMilestone(row as unknown as Record<string, unknown>));
  },
};

const Scout = {
  /**
   * Scout.bookmarks(folderId, first, after) — delegates to the same service
   * used by REST GET /scouts/:wallet/bookmarks.  Player details are resolved
   * through the player DataLoader to avoid N+1 queries.
   */
  async bookmarks(
    parent: { wallet: string },
    args: { folderId?: string | null; first?: number | null; after?: string | null },
    ctx: GraphQLContext,
  ) {
    assertScoutAccess(ctx, parent.wallet);
    assertApiKeyScope(ctx, 'read:bookmarks');

    const rows = await getBookmarkedPlayersWithDetails(parent.wallet, {
      folderId: args.folderId ?? undefined,
    });
    const page = paginate(rows, args.first, args.after);
    const nodes = await Promise.all(
      page.nodes.map(async (row) => {
        const player = await ctx.loaders.player.load(row.player_id);
        return {
          ...row,
          player: player ? serializePlayer(player) : null,
        };
      }),
    );
    return { nodes, pageInfo: page.pageInfo };
  },

  /**
   * Scout.bookmarkFolders — delegates to the REST folder listing service.
   */
  async bookmarkFolders(parent: { wallet: string }, _args: unknown, ctx: GraphQLContext) {
    assertScoutAccess(ctx, parent.wallet);
    assertApiKeyScope(ctx, 'read:bookmarks');
    return getBookmarkFoldersWithCounts(parent.wallet);
  },

  /**
   * Scout.savedSearches — delegates to the REST saved-search listing service.
   */
  async savedSearches(parent: { wallet: string }, _args: unknown, ctx: GraphQLContext) {
    assertScoutAccess(ctx, parent.wallet);
    assertApiKeyScope(ctx, 'read:saved_searches');
    return getSavedSearchesForScout(parent.wallet);
  },

  /**
   * Scout.recommendations(first, after) — delegates to the REST
   * recommendation builder and batch-loads player details.
   */
  async recommendations(
    parent: { wallet: string },
    args: { first?: number | null; after?: string | null },
    ctx: GraphQLContext,
  ) {
    assertScoutAccess(ctx, parent.wallet);
    assertApiKeyScope(ctx, 'read:recommendations');

    const rows = await getRecommendationsForScout(parent.wallet);
    const page = paginate(rows, args.first, args.after);
    const nodes = await Promise.all(
      page.nodes.map(async (row) => {
        const player = await ctx.loaders.player.load(row.player_id);
        return {
          ...row,
          player: player ? serializePlayer(player) : null,
        };
      }),
    );
    return { nodes, pageInfo: page.pageInfo };
  },
};

export const resolvers = {
  Query,
  Player,
  Scout,
};
