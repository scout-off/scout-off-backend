import { getSubscriptionRow, queryEvents } from '../db';
import { isSubscribed } from '../services/stellar';
import { SubscriptionTier } from '../types';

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
export function extractStartedLedger(record: RawSubscriptionRecord | null | undefined): number | null {
  if (!record) return null;
  const raw = record.started_ledger ?? record.tx_hash;
  if (raw == null) return null;
  const ledger = Number(raw);
  return Number.isFinite(ledger) ? ledger : null;
}

/**
 * Canonical subscription projection for a scout wallet.
 *
 * Reads the `subscriptions` table (populated both by the HTTP purchase path and
 * by the indexer when it applies `scout_subscribed` events) and falls back to
 * the decoded `scout_subscribed` event projection when no row exists yet.
 *
 * This is the single source of truth for subscription state; consumers must
 * not read `payload.subscription_expiry` from raw events directly.
 */
export async function getSubscriptionProjection(
  scoutWallet: string,
): Promise<ActiveSubscription> {
  const row = await getSubscriptionRow(scoutWallet);
  if (row) {
    const expiresAt = row.expires_at != null ? Number(row.expires_at) : null;
    const tier = (row.tier as SubscriptionTier | undefined) ?? 'basic';
    const now = Math.floor(Date.now() / 1000);
    const active = expiresAt !== null && expiresAt > now;
    return {
      active,
      tier: active ? tier : null,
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

  const expiresAt = latest.payload.subscription_expiry as number;
  const now = Math.floor(Date.now() / 1000);
  const active = expiresAt > now;
  const tier = ((latest.payload.tier as string | undefined) ?? 'basic') as SubscriptionTier;
  // Event payloads may carry either the legacy `tx_hash` or the migrated
  // `started_ledger`; both hold a ledger sequence.
  const startedLedger = extractStartedLedger({
    started_ledger: latest.payload.started_ledger as number | string | undefined,
    tx_hash: latest.payload.tx_hash as number | string | undefined,
  });

  return { active, tier: active ? tier : null, expiresAt, startedLedger };
}

/**
 * Resolves the current subscription state for a scout wallet using a two-step
 * fallback strategy:
 *
 * 1. Query the on-chain stub (`isSubscribed`). If the chain reports an active
 *    subscription, return it immediately.
 * 2. Fall back to the canonical subscription projection (see
 *    `getSubscriptionProjection`).
 *
 * Returns `{ active: false, tier: null, expiresAt: null }` when neither source
 * indicates an active subscription.
 */
export async function getActiveSubscription(scoutWallet: string): Promise<ActiveSubscription> {
  // Step 1 — on-chain check
  const onChain = await isSubscribed(scoutWallet);
  if (onChain.active) {
    return {
      active: true,
      // On-chain stub returns expiresAt as a string; coerce to a number if
      // present so callers always receive a consistent type.
      tier: 'basic',
      expiresAt: onChain.expiresAt != null ? Number(onChain.expiresAt) : null,
      startedLedger: extractStartedLedger(onChain as RawSubscriptionRecord),
    };
  }

  // Step 2 — canonical projection fallback
  return getSubscriptionProjection(scoutWallet);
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
  const now = Math.floor(Date.now() / 1000);
  return now <= expiresAt + gracePeriodHours * 3600;
}
