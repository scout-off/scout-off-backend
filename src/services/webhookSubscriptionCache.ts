/**
 * In-process cache for active outbound webhook subscriptions (#2079).
 *
 * Eliminates the per-event full-table scan of `webhook_subscriptions` during
 * bursts and reindex/replay while keeping subscription changes and suspension
 * decisions fresh:
 *
 * - **Short TTL**: defaults to `config.webhook.subscriptionCacheTtlMs` (30s).
 *   Set `WEBHOOK_SUBSCRIPTION_CACHE_TTL_MS=0` to bypass caching.
 * - **Immediate local invalidation**: registered as a listener on the
 *   `webhookSubscriptions` repository so create, update, delete, secret
 *   rotation/clear, suspension, and reactivation invalidate immediately.
 *   Non-suspending health updates (failure streaks / recovery) patch the
 *   cached snapshot in-place so `status` and `consecutive_failures` stay fresh
 *   without causing a DB read on every delivery.
 * - **Cross-instance fan-out**: mirrors `src/services/cache.ts`, publishing
 *   invalidations on the Redis pub/sub channel
 *   `invalidate:webhook_subscriptions` so sibling instances clear their local
 *   cache without waiting for TTL expiry. Redis outages degrade gracefully to
 *   the short TTL.
 * - **Lazy secret decryption**: rows are loaded via
 *   `listActiveWebhookSubscriptionsEncrypted()`, keeping `secret` and
 *   `previous_secret` encrypted in memory. Plaintext secrets are decrypted only
 *   inside the delivery signing call stack (`decryptWebhookSubscriptionSecrets`)
 *   and are never stored back in the cache.
 * - **Event-type index (ready for #1309)**: snapshots pre-index active
 *   subscriptions into `wildcard` (no `event_types` filter) and `byEventType`
 *   so future per-event filtering is O(1) lookup with zero extra DB queries.
 */
import * as db from '../db';
import type { WebhookSubscription } from '../db';
import type { WebhookSubscriptionMutationEvent } from '../db/repositories/webhookSubscriptions';
import config from '../config';
import { getRedisClient, getRedisSubscriberClient } from './redis';
import { logger } from '../utils/logger';
import { decryptWebhookSecret } from '../utils/webhookSecretCipher';
import { encodeTracedMessage, consumeTracedMessage } from '../utils/traceContext';

/**
 * Redis Pub/Sub channel used to fan out webhook subscription cache
 * invalidations across backend instances.
 */
export const WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL = 'invalidate:webhook_subscriptions';

/** Stable payload published on `WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL`. */
export const WEBHOOK_SUBSCRIPTION_INVALIDATION_MESSAGE = JSON.stringify({
  type: 'webhook_subscriptions',
  action: 'invalidate',
});

export interface CachedWebhookSubscriptions {
  /** All active (non-suspended) subscriptions (secrets remain encrypted). */
  readonly all: readonly WebhookSubscription[];
  /** Active subscriptions with no `event_types` restriction (match all events). */
  readonly wildcard: readonly WebhookSubscription[];
  /** Active subscriptions indexed by individual event type (for #1309). */
  readonly byEventType: ReadonlyMap<string, readonly WebhookSubscription[]>;
  /** Epoch ms when this snapshot was loaded. */
  readonly loadedAt: number;
  /** Epoch ms when this snapshot expires. */
  readonly expiresAt: number;
}

let cachedSnapshot: CachedWebhookSubscriptions | null = null;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function getCacheTtlMs(): number {
  return config.webhook?.subscriptionCacheTtlMs ?? 30_000;
}

function parseEventTypes(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const valid = parsed.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
    return valid.length > 0 ? valid : null;
  } catch {
    return null;
  }
}

function buildSnapshot(
  rows: readonly WebhookSubscription[],
  now: number,
  ttlMs: number,
): CachedWebhookSubscriptions {
  const active: WebhookSubscription[] = [];
  const wildcard: WebhookSubscription[] = [];
  const byEventTypeMutable = new Map<string, WebhookSubscription[]>();

  for (const row of rows) {
    if (row.status === 'suspended') continue;
    // Clone so callers or in-place health patches never mutate an external ref.
    const copy: WebhookSubscription = { ...row };
    active.push(copy);

    const eventTypes = parseEventTypes(copy.event_types);
    if (!eventTypes) {
      wildcard.push(copy);
    } else {
      for (const eventType of eventTypes) {
        let bucket = byEventTypeMutable.get(eventType);
        if (!bucket) {
          bucket = [];
          byEventTypeMutable.set(eventType, bucket);
        }
        bucket.push(copy);
      }
    }
  }

  return {
    all: active,
    wildcard,
    byEventType: byEventTypeMutable,
    loadedAt: now,
    expiresAt: now + ttlMs,
  };
}

function loadActiveSubscriptionsFromDb(): WebhookSubscription[] {
  // Prefer the encrypted-at-rest query so plaintext secrets never enter the
  // cache. Fall back to listWebhookSubscriptions() if a unit test only mocks
  // the legacy repository export.
  if (typeof db.listActiveWebhookSubscriptionsEncrypted === 'function') {
    return db.listActiveWebhookSubscriptionsEncrypted();
  }
  return db.listWebhookSubscriptions();
}

function getOrLoadSnapshot(now = Date.now()): CachedWebhookSubscriptions {
  const ttlMs = getCacheTtlMs();
  if (ttlMs > 0 && cachedSnapshot && now < cachedSnapshot.expiresAt) {
    return cachedSnapshot;
  }

  const rows = loadActiveSubscriptionsFromDb();
  const snapshot = buildSnapshot(rows, now, ttlMs);
  if (ttlMs > 0) {
    cachedSnapshot = snapshot;
  } else {
    cachedSnapshot = null;
  }
  return snapshot;
}

/**
 * Return all active (non-suspended) webhook subscriptions from the in-process
 * cache (refreshing from the DB on miss or TTL expiry).
 *
 * Returned rows retain encrypted secrets; decrypt lazily via
 * {@link decryptWebhookSubscriptionSecrets} right before signing a delivery.
 */
export function getActiveWebhookSubscriptions(now = Date.now()): readonly WebhookSubscription[] {
  return getOrLoadSnapshot(now).all;
}

/**
 * Return active webhook subscriptions eligible for `eventType` using the
 * pre-built `wildcard` + `byEventType` index (ready for #1309 event filtering),
 * sorted stably by subscription id with duplicates removed.
 */
export function getActiveWebhookSubscriptionsForEvent(
  eventType: string,
  now = Date.now(),
): readonly WebhookSubscription[] {
  const snapshot = getOrLoadSnapshot(now);
  const specific = snapshot.byEventType.get(eventType);
  if (!specific || specific.length === 0) {
    return snapshot.wildcard;
  }
  if (snapshot.wildcard.length === 0) {
    return specific;
  }
  const seen = new Set<number>();
  const combined: WebhookSubscription[] = [];
  for (const sub of snapshot.wildcard) {
    if (!seen.has(sub.id)) {
      seen.add(sub.id);
      combined.push(sub);
    }
  }
  for (const sub of specific) {
    if (!seen.has(sub.id)) {
      seen.add(sub.id);
      combined.push(sub);
    }
  }
  combined.sort((a, b) => a.id - b.id);
  return combined;
}

/**
 * Read-only accessor for the currently cached snapshot (or `null` on cold/cleared
 * cache). Primarily intended for tests and diagnostics; secrets inside remain
 * encrypted.
 */
export function getWebhookSubscriptionCacheSnapshot(): CachedWebhookSubscriptions | null {
  return cachedSnapshot;
}

/**
 * Lazily decrypts a cached subscription's current and optional previous signing
 * secret for a single delivery attempt. Never mutates the cached subscription
 * object so plaintext secrets are not retained in cache memory.
 */
export function decryptWebhookSubscriptionSecrets(subscription: WebhookSubscription): {
  secret: string;
  previousSecret: string | null;
} {
  return {
    secret: decryptWebhookSecret(subscription.secret),
    previousSecret: subscription.previous_secret
      ? decryptWebhookSecret(subscription.previous_secret)
      : null,
  };
}

/**
 * Clear the in-process subscription cache immediately and (by default) fan out
 * an invalidation message over Redis pub/sub so sibling instances also reload.
 */
export function invalidateWebhookSubscriptionCache(options: { publish?: boolean } = {}): void {
  cachedSnapshot = null;
  if (options.publish !== false) {
    void publishWebhookSubscriptionInvalidation();
  }
}

/**
 * Patch a cached subscription's health metadata in-place when it remains active
 * (e.g. non-suspending failure streak increment or recovery to `active`).
 * Avoids triggering a DB full-table scan on every healthy delivery while
 * ensuring `status` and `consecutive_failures` stay accurate in memory.
 */
function patchCachedSubscriptionHealth(
  id: number,
  patch: Partial<
    Pick<
      WebhookSubscription,
      'status' | 'consecutive_failures' | 'failing_since' | 'last_failure_at' | 'last_success_at'
    >
  >,
): void {
  if (!cachedSnapshot) return;
  for (const sub of cachedSnapshot.all) {
    if (sub.id === id) {
      Object.assign(sub, patch);
      break;
    }
  }
}

function handleRepositoryMutation(event: WebhookSubscriptionMutationEvent): void {
  switch (event.kind) {
    case 'health_updated':
      patchCachedSubscriptionHealth(event.id, {
        status: event.row.status,
        consecutive_failures: event.row.consecutive_failures,
        failing_since: event.row.failing_since,
        last_failure_at: event.row.last_failure_at,
      });
      return;
    case 'health_recovered':
      patchCachedSubscriptionHealth(event.id, {
        status: 'active',
        consecutive_failures: 0,
        failing_since: null,
        last_success_at: event.lastSuccessAt,
      });
      return;
    case 'created':
    case 'updated':
    case 'deleted':
    case 'secret_rotated':
    case 'secret_cleared':
    case 'suspended':
    case 'reactivated':
      invalidateWebhookSubscriptionCache({ publish: true });
      return;
  }
}

// Register repository listener once on module load (guarded for mocked `../db` in unit tests).
if (typeof db.registerWebhookSubscriptionMutationListener === 'function') {
  db.registerWebhookSubscriptionMutationListener(handleRepositoryMutation);
}

// ─── Cross-instance Redis Pub/Sub invalidation ────────────────────────────────

async function publishWebhookSubscriptionInvalidation(): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  try {
    await client.publish(
      WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL,
      encodeTracedMessage(JSON.parse(WEBHOOK_SUBSCRIPTION_INVALIDATION_MESSAGE)),
    );
  } catch (err) {
    logger.warn(
      `[webhooks] failed to publish subscription cache invalidation on "${WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL}": ${errMessage(err)}`,
    );
  }
}

/**
 * Factory for the Redis pub/sub message handler (exported for unit tests).
 */
export function createWebhookSubscriptionInvalidationHandler(
  onInvalidate: () => void = () => invalidateWebhookSubscriptionCache({ publish: false }),
): (channel: string, message: string) => Promise<void> {
  return async (channel: string, message: string): Promise<void> => {
    if (channel !== WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL) return;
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
        'redis.webhook_subscriptions.invalidate',
        async () => {
          onInvalidate();
        },
        { 'messaging.destination.name': channel },
      );
    } catch (err) {
      logger.warn(
        `[webhooks] failed to clear local subscription cache after "${WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL}" message: ${errMessage(err)}`,
      );
    }
  };
}

const invalidationMessageHandler = createWebhookSubscriptionInvalidationHandler();

let subscriberInitialized = false;

/**
 * Start listening for `invalidate:webhook_subscriptions` messages on the
 * dedicated Redis subscriber connection so mutations on one instance
 * immediately clear cached subscriptions on all sibling instances.
 */
export async function initWebhookSubscriptionCacheInvalidationSubscriber(): Promise<void> {
  if (subscriberInitialized) return;
  subscriberInitialized = true;
  const client = getRedisSubscriberClient();
  if (!client) return;
  client.on('message', invalidationMessageHandler);
  client.subscribe(WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL).catch((err: unknown) => {
    logger.warn(
      `[webhooks] failed to subscribe to "${WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL}": ${errMessage(err)}`,
    );
  });
  logger.info(
    `[webhooks] listening on "${WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL}" for cross-instance subscription cache invalidation`,
  );
}

/**
 * Stop listening for `invalidate:webhook_subscriptions` messages (called during
 * graceful shutdown before closing Redis clients).
 */
export async function closeWebhookSubscriptionCacheInvalidationSubscriber(): Promise<void> {
  if (!subscriberInitialized) return;
  subscriberInitialized = false;
  const client = getRedisSubscriberClient();
  if (!client) return;
  client.removeListener('message', invalidationMessageHandler);
  try {
    await client.unsubscribe(WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL);
  } catch (err) {
    logger.warn(
      `[webhooks] failed to unsubscribe from "${WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL}": ${errMessage(err)}`,
    );
  }
}
