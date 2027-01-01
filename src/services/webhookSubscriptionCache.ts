/**
 * In-process cache of the active webhook subscription set (#2079).
 *
 * `dispatchEventWebhook` used to call `listWebhookSubscriptions()` (a full
 * table scan + per-row secret decryption) for every single event. This module
 * keeps the active set in memory with a short TTL so DB reads no longer scale
 * with event count.
 *
 * Design notes:
 *  - The cached set is keyed by event type (`byEventType`) so a future
 *    per-event-type index (#1309) can be served from the same structure
 *    without changing callers.
 *  - Plaintext secrets are never stored here. Entries hold the *encrypted*
 *    rows; the secret is decrypted per delivery in `webhooks.ts` and dropped
 *    as soon as the request is signed, so no plaintext secret outlives a
 *    single delivery.
 *  - Suspension decisions are not baked into the cached set: `isSuspended` is
 *    evaluated against fresh health data by the caller, and `webhookHealth`
 *    invalidates this cache whenever a subscription's status changes.
 *  - Invalidation is immediate on the local instance and propagated to
 *    siblings over the existing Redis pub/sub channel (`invalidate:webhooks`).
 */
import { getRedisClient } from './redis';
import { logger } from '../utils/logger';
import { encodeTracedMessage, consumeTracedMessage } from '../utils/traceContext';

/** Redis Pub/Sub channel used to fan out webhook-subscription invalidations. */
export const WEBHOOK_INVALIDATION_CHANNEL = 'invalidate:webhooks';

/** Default TTL for the cached active subscription set. */
export const WEBHOOK_SUBSCRIPTION_CACHE_TTL_MS = 30_000;

export interface CachedWebhookSubscription {
  id: number;
  url: string;
  /** Encrypted at rest — decrypted per delivery, never kept in plaintext here. */
  secret: string;
  scout_wallet: string | null;
  event_types: string | null;
  created_at: string;
  previous_secret?: string | null;
  previous_secret_expires_at?: string | null;
  consecutive_failures?: number;
  failing_since?: number | null;
  last_failure_at?: number | null;
  last_success_at?: number | null;
  status?: 'active' | 'degraded' | 'suspended';
  suspended_at?: number | null;
  suspended_reason?: string | null;
}

interface CacheEntry {
  all: CachedWebhookSubscription[];
  byEventType: Map<string, CachedWebhookSubscription[]>;
  expiresAt: number;
}

let entry: CacheEntry | null = null;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True when a subscription's `event_types` filter matches `eventType`. */
function matchesEventType(sub: CachedWebhookSubscription, eventType: string): boolean {
  if (!sub.event_types) return true;
  try {
    const parsed = JSON.parse(sub.event_types) as unknown;
    if (!Array.isArray(parsed)) return true;
    return parsed.includes(eventType);
  } catch {
    return true;
  }
}

function buildEntry(rows: CachedWebhookSubscription[]): CacheEntry {
  const byEventType = new Map<string, CachedWebhookSubscription[]>();
  for (const sub of rows) {
    if (!sub.event_types) continue;
    try {
      const parsed = JSON.parse(sub.event_types) as unknown;
      if (!Array.isArray(parsed)) continue;
      for (const type of parsed) {
        if (typeof type !== 'string') continue;
        const bucket = byEventType.get(type);
        if (bucket) bucket.push(sub);
        else byEventType.set(type, [sub]);
      }
    } catch {
      // Malformed filter — treated as "all events" by matchesEventType.
    }
  }
  return { all: rows, byEventType, expiresAt: Date.now() + WEBHOOK_SUBSCRIPTION_CACHE_TTL_MS };
}

/**
 * Return the cached active subscription set, loading it via `loader` on a
 * miss or expiry. `loader` must return rows with *encrypted* secrets.
 */
export async function getCachedWebhookSubscriptions(
  loader: () => CachedWebhookSubscription[],
): Promise<CachedWebhookSubscription[]> {
  if (entry && entry.expiresAt > Date.now()) {
    return entry.all;
  }
  const rows = loader();
  entry = buildEntry(rows);
  return entry.all;
}

/**
 * Return the cached subscriptions that should receive `eventType`, using the
 * per-event-type index when available. Falls back to the full set for
 * subscriptions with no filter (they receive every event).
 */
export async function getCachedWebhookSubscriptionsForEvent(
  eventType: string,
  loader: () => CachedWebhookSubscription[],
): Promise<CachedWebhookSubscription[]> {
  const all = await getCachedWebhookSubscriptions(loader);
  if (!entry) return all;
  const indexed = entry.byEventType.get(eventType) ?? [];
  const unfiltered = all.filter((s) => !s.event_types);
  if (indexed.length === 0) return unfiltered;
  const seen = new Set<number>();
  const result: CachedWebhookSubscription[] = [];
  for (const sub of [...unfiltered, ...indexed]) {
    if (seen.has(sub.id)) continue;
    seen.add(sub.id);
    if (matchesEventType(sub, eventType)) result.push(sub);
  }
  return result;
}

/** Drop the local cache entry immediately. */
export function clearWebhookSubscriptionCache(): void {
  entry = null;
}

/**
 * Invalidate the local cache and notify sibling instances over Redis pub/sub.
 * Best-effort: a Redis failure is logged and swallowed.
 */
export async function invalidateWebhookSubscriptionCache(): Promise<void> {
  clearWebhookSubscriptionCache();
  const client = getRedisClient();
  if (!client) return;
  try {
    await client.publish(
      WEBHOOK_INVALIDATION_CHANNEL,
      encodeTracedMessage({ type: 'webhook_subscriptions', action: 'invalidate' }),
    );
  } catch (err) {
    logger.warn(`[cache] webhook subscription invalidation publish failed: ${errMessage(err)}`);
  }
}

/** Handler applied when an `invalidate:webhooks` message arrives. */
export function createWebhookInvalidationHandler(): (
  channel: string,
  message: string,
) => Promise<void> {
  return async (channel: string, message: string): Promise<void> => {
    if (channel !== WEBHOOK_INVALIDATION_CHANNEL) return;
    try {
      const validJson = (() => {
        try {
          JSON.parse(message);
          return message;
        } catch {
          return 'null';
        }
      })();
      await consumeTracedMessage(
        validJson,
        'redis.cache.invalidate.webhooks',
        async () => {
          clearWebhookSubscriptionCache();
        },
        { 'messaging.destination.name': channel },
      );
    } catch (err) {
      logger.warn(
        `[cache] failed to clear local webhook subscription cache after "${WEBHOOK_INVALIDATION_CHANNEL}" message: ${errMessage(err)}`,
      );
    }
  };
}

/** Test helper — reset the cache without touching Redis. */
export function __resetWebhookSubscriptionCacheForTests(): void {
  entry = null;
}
