/**
 * GraphQL SDL schema for the read-heavy scout/player query paths.
 *
 * Mutations are intentionally out of scope (read-only queries only).
 * Types mirror the REST API shapes — any field that is nullable in the DB
 * is marked nullable here.
 */
export const typeDefs = /* GraphQL */ `
  type Player {
    player_id: ID!
    wallet: String!
    position: String
    region: String
    metadataUri: String
    progress_level: Int!
    created_at: Int
    is_active: Int!
    tierName: String!
    tierDescription: String!
    progress_tier_name: String!
    milestones: [Milestone!]!
  }

  """
  Sort field for the players list. Mirrors REST GET /api/players "sortBy".
  """
  enum PlayerSortBy {
    relevance
    tier
    region
    created_at
  }

  """
  Sort direction for the players list. Mirrors REST GET /api/players "sortOrder".
  """
  enum SortOrder {
    asc
    desc
  }

  type PageInfo {
    total: Int!
    page: Int!
    pageSize: Int!
    pages: Int!
    hasNextPage: Boolean!
    hasPreviousPage: Boolean!
    startCursor: String
    endCursor: String
  }

  type PlayerConnection {
    nodes: [Player!]!
    pageInfo: PageInfo!
  }

  type Milestone {
    milestoneId: String
    playerId: String!
    milestoneType: String
    evidenceUri: String
    evidenceHash: String
    approved: Boolean
    approvedBy: String
    submittedAt: Int
    approvedAt: Int
  }

  type ScoutSubscription {
    active: Boolean!
    tier: String
    expiresAt: Int
    remainingDays: Int!
    gracePeriodActive: Boolean!
  }

  type ContactUnlock {
    scout_wallet: String!
    player_id: String!
    tx_hash: String!
    unlocked_at: Int!
  }

  type TrialOffer {
    offer_id: String!
    scout_wallet: String!
    player_id: String!
    details_uri: String!
    status: String!
    reject_reason: String
    responded_at: Int
    created_at: Int!
  }

  type Bookmark {
    id: ID!
    scout_wallet: String!
    player_id: String!
    folder_id: String
    note: String
    created_at: Int!
    player: Player
  }

  type BookmarkFolder {
    id: ID!
    scout_wallet: String!
    name: String!
    description: String
    created_at: Int!
    updated_at: Int
    bookmarkCount: Int!
  }

  type SavedSearch {
    id: ID!
    scout_wallet: String!
    name: String!
    filters: String
    created_at: Int!
    updated_at: Int
  }

  type Recommendation {
    id: ID!
    scout_wallet: String!
    player_id: String!
    score: Float
    reason: String
    created_at: Int!
    player: Player
  }

  type CursorPageInfo {
    hasNextPage: Boolean!
    endCursor: String
  }

  type BookmarkConnection {
    nodes: [Bookmark!]!
    pageInfo: CursorPageInfo!
  }

  type RecommendationConnection {
    nodes: [Recommendation!]!
    pageInfo: CursorPageInfo!
  }

  type Scout {
    wallet: String!
    bookmarks(folderId: String, first: Int, after: String): BookmarkConnection!
    bookmarkFolders: [BookmarkFolder!]!
    savedSearches: [SavedSearch!]!
    recommendations(first: Int, after: String): RecommendationConnection!
  }

  type Query {
    """
    Fetch a single player by ID. Returns null if not found or deactivated.
    """
    player(id: ID!): Player

    """
    Paginated player list with optional region/position/minTier filters.
    Mirrors GET /api/players, including sortBy/sortOrder and Relay-style
    cursor pagination (first/after). "page"/"pageSize" are deprecated but
    still supported.
    """
    players(
      region: String
      position: String
      minTier: Int
      sortBy: PlayerSortBy
      sortOrder: SortOrder
      first: Int
      after: String
      page: Int @deprecated(reason: "Use first/after cursor pagination")
      pageSize: Int @deprecated(reason: "Use first/after cursor pagination")
    ): PlayerConnection!

    """
    All approved and pending milestones for a player.
    """
    milestones(playerId: ID!): [Milestone!]!

    """
    Active subscription status for a scout wallet.
    """
    scoutSubscription(wallet: String!): ScoutSubscription

    """
    Scout-owned read models (bookmarks, folders, saved searches, recommendations).
    Only accessible to the wallet owner or an admin.
    """
    scout(wallet: String!): Scout
  }
`;
