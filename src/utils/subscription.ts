import { getLatestSubscription, queryEvents } from '../db';
import { getOnChainSubscription } from '../services/stellarCore';
import { SubscriptionTier } from '../types';
import { nowSeconds } from './time';

export interface ActiveSubscription {
  active: boolean;
  tier: SubscriptionTier | null;
  expiresAt: number | null;
  /**
   * Ledger sequence at which the subscription was started (formerly exposed
   * as `tx_hash`, which was a misnomer — Soroban contracts cannot observe
   * their own transaction hash). `null` when no subscription is active or
   * when the record predates the migration and has no ledger info.
   */
  startedLedger: number | null;
}

/**
 * Raw on-chain `SubscriptionRecord` shape as returned by the contract
 * bindings. The legacy layout exposed `tx_hash` (actually a ledger sequence);
 * the migrated layout exposes `started_ledger`.
 */
export interface RawSubscriptionRecord {
  tier?: string;
  expires_at?: number | string;
  started_ledger?: number | string;
  /** @deprecated Legacy field name; holds a ledger sequence, not a tx hash. */
  tx_hash?: number | string;
}

/**
 * Normalises a raw subscription record from either the legacy (`tx_hash`) or
 * migrated (`started_ledger`) layout into a ledger sequence number.
 */
export function extractStartedLedger(
  record: RawSubscriptionRecord | null | undefined,
): number | null {
  if (!record) return null;
  const raw = record.started_ledger ?? record.tx_hash;
  if (raw == null) return null;
  const ledger = Number(raw);
  return Number.isFinite(ledger) ? ledger : null;
}

export interface ResolvedSubscription {
  active: boolean;
  tier: SubscriptionTier | null;
  expiresAt: number | null;
  remainingDays: number | null;
  gracePeriodActive: boolean;
}

const EMPTY_SUBSCRIPTION: ResolvedSubscription = {
  active: false,
  tier: null,
  expiresAt: null,
  remainingDays: null,
  gracePeriodActive: false,
};

function toTier(value: unknown): SubscriptionTier {
  return ((value as string | undefined) ?? 'basic') as SubscriptionTier;
}

function toUnixSeconds(value: unknown): number | null {
  if (value == null) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function buildResolved(
  tier: SubscriptionTier | null,
  expiresAt: number | null,
  now: number = nowSeconds(),
): ResolvedSubscription {
  if (expiresAt === null) {
    return { ...EMPTY_SUBSCRIPTION, tier };
  }
  const active = expiresAt > now;
  const gracePeriodActive = !active && isActive(expiresAt);
  const remainingDays = active ? Math.ceil((expiresAt - now) / 86400) : 0;
  return {
    active,
    tier: active ? tier : null,
    expiresAt,
    remainingDays,
    gracePeriodActive,
  };
}

/**
 * Canonical subscription projection for a scout wallet.
 *
 * Reads the `subscriptions` table (populated both by the HTTP purchase path and
 * by the indexer when it applies `scout_subscribed` events) and falls back to
 * the decoded `scout_subscribed` event projection when no row exists yet.
 *
 * Consumers must not read `payload.subscription_expiry` from raw events
 * directly.
 */
export async function getSubscriptionProjection(scoutWallet: string): Promise<ActiveSubscription> {
  const now = nowSeconds();

  const row = await getLatestSubscription(scoutWallet);
  if (row) {
    const expiresAt = toUnixSeconds(row.expires_at);
    const active = expiresAt !== null && expiresAt > now;
    return {
      active,
      tier: active ? toTier(row.tier) : null,
      expiresAt,
      startedLedger: extractStartedLedger(row as RawSubscriptionRecord),
    };
  }

  // Fallback — decoded scout_subscribed event projection. The indexer stores
  // the canonical Unix `subscription_expiry` alongside the raw ledger values.
  const subs = queryEvents('scout_subscribed', {
    payloadFilter: { scout: scoutWallet },
  });
  const latest = subs.at(-1);
  if (!latest) {
    return { active: false, tier: null, expiresAt: null, startedLedger: null };
  }

  const expiresAt = toUnixSeconds(latest.payload.subscription_expiry);
  const active = expiresAt !== null && expiresAt > now;
  return {
    active,
    tier: active ? toTier(latest.payload.tier) : null,
    expiresAt,
    // Event payloads may carry either the legacy `tx_hash` or the migrated
    // `started_ledger`; both hold a ledger sequence.
    startedLedger: extractStartedLedger({
      started_ledger: latest.payload.started_ledger as number | string | undefined,
      tx_hash: latest.payload.tx_hash as number | string | undefined,
    }),
  };
}

/**
 * Resolves the current subscription state for a scout wallet:
 *
 * 1. Query the on-chain `get_subscription` view (simulation only, behind the
 *    circuit breaker). If it reports an active subscription, use its real tier
 *    and expiry.
 * 2. Fall back to the canonical projection (see `getSubscriptionProjection`).
 *
 * Returns `{ active: false, tier: null, expiresAt: null, startedLedger: null }`
 * when neither source knows of a subscription.
 */
export async function getActiveSubscription(scoutWallet: string): Promise<ActiveSubscription> {
  const onChain = await getOnChainSubscription(scoutWallet);
  if (onChain && onChain.active) {
    const expiresAt = toUnixSeconds(onChain.expiresAt);
    if (expiresAt !== null && expiresAt > nowSeconds()) {
      return {
        active: true,
        tier: toTier(onChain.tier),
        expiresAt,
        startedLedger: extractStartedLedger(onChain as RawSubscriptionRecord),
      };
    }
  }
  return getSubscriptionProjection(scoutWallet);
}

/**
 * Single resolver for a scout's subscription state in API shape (remaining
 * days and grace period included). Same source order as `getActiveSubscription`.
 */
export async function resolveSubscription(scoutWallet: string): Promise<ResolvedSubscription> {
  const { tier, expiresAt } = await getActiveSubscription(scoutWallet);
  return buildResolved(tier, expiresAt);
}

/** Default grace period in hours after subscription expiry before access is revoked. */
export const SUBSCRIPTION_GRACE_PERIOD_HOURS = 24;

/**
 * Determines if a subscription is still considered active, accounting for a
 * grace period after the nominal expiry timestamp.
 *
 * @param expiresAt - Unix-second expiry timestamp, or null for no subscription.
 * @param gracePeriodHours - Hours of grace period after expiry (default: SUBSCRIPTION_GRACE_PERIOD_HOURS).
 * @returns true if the subscription is active or within the grace period.
 */
export function isActive(
  expiresAt: number | null,
  gracePeriodHours: number = SUBSCRIPTION_GRACE_PERIOD_HOURS,
): boolean {
  if (expiresAt === null) return false;
  const now = nowSeconds();
  return now <= expiresAt + gracePeriodHours * 3600;
}

/** Unix-seconds expiry of a scout's latest known subscription, or null when there is none. */
export async function getSubscriptionExpiry(scoutWallet: string): Promise<number | null> {
  return (await getSubscriptionProjection(scoutWallet)).expiresAt;
}
