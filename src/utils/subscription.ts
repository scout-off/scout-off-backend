import { queryEvents } from '../db';
import { getOnChainSubscription } from '../services/stellarCore';
import { SubscriptionTier } from '../types';

export interface ActiveSubscription {
  active: boolean;
  tier: SubscriptionTier | null;
  expiresAt: number | null;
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
  now: number = Math.floor(Date.now() / 1000),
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
 * Single resolver for a scout's subscription state, shared by the dashboard
 * and the subscription endpoint so both return the same shape.
 *
 * 1. Query the on-chain `get_subscription` view (simulation only, behind the
 *    circuit breaker). If it reports an active subscription, use its real tier
 *    and expiry.
 * 2. Fall back to indexed `scout_subscribed` events and check the most recent
 *    one against the current wall-clock time.
 *
 * Returns `{ active: false, tier: null, expiresAt: null, remainingDays: null,
 * gracePeriodActive: false }` when neither source indicates a subscription.
 */
export async function resolveSubscription(scoutWallet: string): Promise<ResolvedSubscription> {
  // Step 1 — on-chain view
  const onChain = await getOnChainSubscription(scoutWallet);
  if (onChain && onChain.active) {
    const expiresAt = toUnixSeconds(onChain.expiresAt);
    const resolved = buildResolved(toTier(onChain.tier), expiresAt);
    if (resolved.active) {
      return resolved;
    }
  }

  // Step 2 — indexed events fallback
  const subs = queryEvents('scout_subscribed', {
    payloadFilter: { scout: scoutWallet },
  });
  const latest = subs.at(-1);
  if (!latest) {
    return { ...EMPTY_SUBSCRIPTION };
  }

  const expiresAt = toUnixSeconds(latest.payload.subscription_expiry);
  const tier = toTier(latest.payload.tier);
  return buildResolved(tier, expiresAt);
}

/**
 * Resolves the current subscription state for a scout wallet.
 *
 * Delegates to {@link resolveSubscription} and projects the result onto the
 * legacy `ActiveSubscription` shape.
 */
export async function getActiveSubscription(scoutWallet: string): Promise<ActiveSubscription> {
  const resolved = await resolveSubscription(scoutWallet);
  return {
    active: resolved.active,
    tier: resolved.tier,
    expiresAt: resolved.expiresAt,
  };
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
