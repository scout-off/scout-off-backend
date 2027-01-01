// ─── Player ──────────────────────────────────────────────────────────────────

export type ProgressLevel = 0 | 1 | 2 | 3;

export interface Player {
  playerId: string;
  wallet: string;
  metadataUri: string; // IPFS CID pointing to off-chain profile JSON
  position: string;
  region: string;
  progressLevel: ProgressLevel;
  createdAt: number; // ledger timestamp
}

export interface PlayerMetadata {
  name: string;
  age: number;
  position: string;
  region: string;
  club?: string;
  highlightReels: string[]; // IPFS CIDs
  stats?: Record<string, string | number>;
}

// Detailed player profile stored off-chain (IPFS JSON). Example:
// {
//   "displayName": "John Doe",
//   "birthDate": "2004-05-10",
//   "positions": ["LW","ST"],
//   "bio": "Youth prospect",
//   "social": { "instagram": "@johndoe" },
//   "milestones": [{ "id": "m1", "type": "performance", "note": "Scored hat-trick" }]
// }
export interface PlayerProfile {
  displayName: string;
  birthDate?: string; // ISO date string
  positions: string[];
  bio?: string;
  social?: Record<string, string>;
  // Off-chain references to milestone summaries or documents
  milestones?: Array<{
    id: string;
    type: MilestoneType;
    note?: string;
    evidenceCid?: string; // IPFS CID
  }>;
}

// Subscription tier values coming from on-chain scout_subscribed events
export type SubscriptionTier = 'basic' | 'premium' | 'pro';

// Subscription state for scouts subscribing to player contact details
export interface Subscription {
  subscriptionId: string;
  scoutWallet: string;
  playerId: string;
  startedAt: number; // unix timestamp
  expiresAt?: number; // optional expiry timestamp
  tier?: SubscriptionTier;
}

// Return type of isSubscribed() — includes tier when subscription is active
export interface SubscriptionStatus {
  active: boolean;
  tier: SubscriptionTier | null;
  expiresAt: number | null;
  remainingDays: number;
}

// ─── Milestone ────────────────────────────────────────────────────────────────

export type MilestoneType = 'identity' | 'performance' | 'trial_offer';

export type MilestoneStatus = 'pending' | 'approved' | 'rejected';

export interface Milestone {
  milestoneId: string;
  playerId: string;
  milestoneType: MilestoneType;
  evidenceUri: string; // IPFS CID
  validator: string; // Stellar address
  approved: boolean;
  createdAt: number;
}

export interface PlayerMilestone {
  status: MilestoneStatus;
  approvedBy: string;
  submittedAt: number;
  evidenceUri: string;
}

// ─── Scout ────────────────────────────────────────────────────────────────────

export interface Scout {
  wallet: string;
  subscriptionExpiry?: number; // ledger timestamp; undefined = no active sub
}

export interface ContactUnlock {
  scout: string;
  playerId: string;
  unlockedAt: number;
}

/** A single entry in a scout's payment history. */
export interface PaymentHistoryItem {
  /** On-chain transaction hash, or null when unavailable. */
  transactionId: string | null;
  amount: string;
  token: string;
  timestamp: string;
}

// ─── Admin ────────────────────────────────────────────────────────────────────

export interface AdminEvent {
  type: ContractEventType;
  ledger: number;
  txHash: string;
  payload: Record<string, unknown>;
}

// ─── API shapes ───────────────────────────────────────────────────────────────

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
  correlationId?: string;
}

export interface PaginatedResponse<T> extends ApiResponse<T[]> {
  total: number;
  page: number;
  pageSize: number;
}

export interface FilterPlayersQuery {
  region?: string;
  position?: string;
  minTier?: ProgressLevel;
  page?: number;
  pageSize?: number;
}

// ─── Auth ──────────────────────────────────────────────────────────────────────

export interface JwtPayload {
  wallet: string;
  role: string;
  exp: number;
  permissions?: string[];
}

// ─── Express Request augmentation ─────────────────────────────────────────────
//
// Extends the Express Request interface so that req.account and req.role are
// properly typed throughout the codebase — no (req as any) casts needed.
// These fields are attached by requireAuth / requireRole middleware in
// src/middleware/auth.ts.

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Stellar public key of the authenticated user (set by auth middleware). */
      account?: string;
      /** Role of the authenticated user, e.g. 'admin', 'validator', 'scout'. */
      role?: string;
      /** JWT ID of the bearer token used for this request (set by auth middleware). */
      jti?: string;
      /** JWT expiry as a Unix timestamp in seconds (set by auth middleware). */
      tokenExpiresAt?: number;
      /** Wallet domain verified via SEP-10 client_domain at token issuance (#1514), if any. */
      clientDomain?: string;
      /**
       * Parsed API-key scopes when the request was authenticated via
       * X-API-Key. `null` = legacy/unrestricted key; `undefined` = the
       * request was not authenticated with an API key (e.g. JWT).
       */
      apiKeyScopes?: string[] | null;
      /** Database id of the API key used for this request, when authenticated via X-API-Key. */
      apiKeyId?: number;
      /** Expiry timestamp (Unix seconds) of the API key used for this request, if any. */
      apiKeyExpiresAt?: number;
      /** Sanitized route params produced by the validateParams middleware. */
      validatedParams?: Record<string, unknown>;
    }
  }
}

// ─── SEP-10 ───────────────────────────────────────────────────────────────────

export interface Sep10Challenge {
  challenge: string; // XDR
  networkPassphrase: string;
  expiresAt: number; // Unix timestamp in seconds
}

export interface Sep10Token {
  success: true;
  token: string;
  account: string;
  expiresAt: number; // Unix timestamp
}

/** Shape of a single fee withdrawal record from GET /api/admin/fees. */
export interface FeeHistoryItem {
  amount: string;
  recipient: string;
  ledger: number;
  txHash: string;
  timestamp: number;
}

// ─── Contract events (indexed) ────────────────────────────────────────────────

/**
 * Single source of truth for all indexed contract event types.
 *
 * Every consumer (SSE route, webhook subscription validator, indexer, etc.)
 * must derive its valid-event set from this list so the sets cannot drift.
 */
export const CONTRACT_EVENT_TYPES = [
  'role_granted',
  'role_revoked',
  'role_admin_changed',
  'player_registered',
  'profile_updated',
  'milestone_submitted',
  'milestone_approved',
  'milestone_rejected',
  'scout_subscribed',
  'subscription_cancelled',
  'contact_unlocked',
  'connection_created',
  'trial_offer_logged',
  'trial_offer_accepted',
  'trial_offer_rejected',
  'trial_offer_cancelled',
  'fees_withdrawn',
  'player_deactivated',
  'player_reactivated',
  'token_issued',
  'token_bought',
  'token_fee_distributed',
  'contract_paused',
  'contract_unpaused',
] as const;

export type ContractEventType = (typeof CONTRACT_EVENT_TYPES)[number];

// ─── Player token events (indexed) ────────────────────────────────────────────

/** Payload of a `tok_iss` / `token_issued` event emitted by player_token. */
export interface TokenIssuedPayload {
  playerId: string;
  totalSupply: string;
  issuedLedger?: number;
  [key: string]: unknown;
}

/** Payload of a `tok_buy` / `token_bought` event emitted by player_token. */
export interface TokenBoughtPayload {
  playerId: string;
  buyer: string;
  amount: string;
  [key: string]: unknown;
}

/** Payload of a `fee_dist` / `token_fee_distributed` event emitted by player_token. */
export interface TokenFeeDistributedPayload {
  playerId: string;
  recipient?: string;
  amount: string;
  [key: string]: unknown;
}

/** Off-chain projection of on-chain token supply for a player. */
export interface PlayerTokenSupply {
  playerId: string;
  totalSupply: string;
  issuedLedger: number | null;
}

/** Off-chain projection of a holder's token balance for a player. */
export interface PlayerTokenHolding {
  playerId: string;
  holder: string;
  balance: string;
}

/** Off-chain projection of a fee distribution payout for a player token. */
export interface PlayerTokenPayout {
  playerId: string;
  recipient: string;
  amount: string;
  ledger: number;
  txHash: string;
}

export interface ContractEvent {
  type: ContractEventType;
  ledger: number;
  txHash: string;
  payload: Record<string, unknown>;
}

export interface EventRecord {
  source: string;
  type: ContractEventType;
  payload: Record<string, unknown>;
  contractAddress: string;
  created_at?: number | null;
}
