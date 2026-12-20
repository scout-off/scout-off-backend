import fetch from 'node-fetch';
import crypto from 'crypto';
import * as db from '../../src/db';
import config from '../../src/config';
import { dispatchEventWebhook } from '../../src/services/webhooks';
import {
  WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL,
  createWebhookSubscriptionInvalidationHandler,
  getActiveWebhookSubscriptions,
  getActiveWebhookSubscriptionsForEvent,
  getWebhookSubscriptionCacheSnapshot,
  invalidateWebhookSubscriptionCache,
} from '../../src/services/webhookSubscriptionCache';
import { resetWebhookBreakers } from '../../src/services/webhookHealth';
import { isEncryptedWebhookSecret } from '../../src/utils/webhookSecretCipher';
import * as redisService from '../../src/services/redis';

jest.mock('node-fetch', () => jest.fn());

const mockedFetch = fetch as jest.MockedFunction<typeof fetch>;

function uniqueUrl(label: string): string {
  return `https://example.com/cache-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

describe('webhookSubscriptionCache (#2079)', () => {
  const originalWebhook = { ...config.webhook };
  const originalBreaker = { ...config.circuitBreaker.webhook };

  beforeEach(() => {
    jest.clearAllMocks();
    resetWebhookBreakers();
    invalidateWebhookSubscriptionCache({ publish: false });
    config.webhook.subscriptionCacheTtlMs = 30_000;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockedFetch.mockResolvedValue({ ok: true, status: 200 } as any);
  });

  afterEach(() => {
    Object.assign(config.webhook, originalWebhook);
    Object.assign(config.circuitBreaker.webhook, originalBreaker);
    invalidateWebhookSubscriptionCache({ publish: false });
    jest.restoreAllMocks();
  });

  it('causes at most one DB read across N dispatched events within the TTL', async () => {
    const url = uniqueUrl('burst');
    const sub = db.createWebhookSubscription(url, 'burst-secret');
    invalidateWebhookSubscriptionCache({ publish: false });

    const dbReadSpy = jest.spyOn(db, 'listActiveWebhookSubscriptionsEncrypted');

    const eventCount = 15;
    for (let i = 0; i < eventCount; i += 1) {
      await dispatchEventWebhook('player_registered', { seq: i });
    }

    expect(dbReadSpy).toHaveBeenCalledTimes(1);
    const deliveriesToSub = mockedFetch.mock.calls.filter(([u]) => u === url);
    expect(deliveriesToSub).toHaveLength(eventCount);

    db.deleteWebhookSubscription(sub.id, sub.scout_wallet ?? '');
  });

  it('keeps secrets encrypted in the cache and decrypts them lazily only when signing', async () => {
    const plaintextSecret = 'super-sensitive-signing-secret-2079';
    const url = uniqueUrl('lazy-decrypt');
    const created = db.createWebhookSubscription(url, plaintextSecret);
    invalidateWebhookSubscriptionCache({ publish: false });

    const active = getActiveWebhookSubscriptions();
    const cached = active.find((s) => s.id === created.id);
    expect(cached).toBeDefined();
    expect(cached!.secret).not.toBe(plaintextSecret);
    expect(isEncryptedWebhookSecret(cached!.secret)).toBe(true);

    // Dispatch and verify HMAC signature uses the decrypted plaintext secret,
    // while the cached subscription object still holds ciphertext afterwards.
    await dispatchEventWebhook('player_registered', { hello: 'world' });

    const call = mockedFetch.mock.calls.find(([u]) => u === url);
    expect(call).toBeDefined();
    const init = call![1] as { body: string; headers: Record<string, string> };
    const timestamp = init.headers['X-Webhook-Timestamp'];
    const expectedDigest = crypto
      .createHmac('sha256', plaintextSecret)
      .update(`${timestamp}.${init.body}`)
      .digest('hex');
    expect(init.headers['X-Webhook-Signature']).toBe(`sha256=${expectedDigest}`);
    expect(init.headers['X-Webhook-Signature-V1']).toBe(`t=${timestamp},v1=${expectedDigest}`);

    const snapshotAfter = getWebhookSubscriptionCacheSnapshot();
    const stillCached = snapshotAfter?.all.find((s) => s.id === created.id);
    expect(stillCached).toBeDefined();
    expect(stillCached!.secret).not.toBe(plaintextSecret);
    expect(isEncryptedWebhookSecret(stillCached!.secret)).toBe(true);
  });

  it('invalidates immediately on create, update, secret rotation, delete, suspend, and reactivate', async () => {
    const scoutWallet = 'G' + 'A'.repeat(55);
    const url1 = uniqueUrl('mut-1');
    const url2 = uniqueUrl('mut-2');

    // Warm cache before creating our subscription.
    getActiveWebhookSubscriptions();
    expect(getWebhookSubscriptionCacheSnapshot()).not.toBeNull();

    // 1. Create -> immediate invalidation & visible on next dispatch
    const created = db.createWebhookSubscription(url1, 'secret-v1', scoutWallet);
    expect(getWebhookSubscriptionCacheSnapshot()).toBeNull();

    await dispatchEventWebhook('player_registered', { step: 'create' });
    expect(mockedFetch.mock.calls.some(([u]) => u === url1)).toBe(true);

    // 2. Update URL + rotate secret -> immediate invalidation & new URL/secret used
    const rotated = db.updateWebhookSubscription(created.id, scoutWallet, {
      url: url2,
      rotateSecret: true,
      previousSecretExpiresAt: String(Date.now() + 60_000),
    });
    expect(rotated).toBeDefined();
    expect(getWebhookSubscriptionCacheSnapshot()).toBeNull();

    mockedFetch.mockClear();
    await dispatchEventWebhook('player_registered', { step: 'update' });
    expect(mockedFetch.mock.calls.some(([u]) => u === url1)).toBe(false);
    const rotatedCall = mockedFetch.mock.calls.find(([u]) => u === url2);
    expect(rotatedCall).toBeDefined();
    const rotatedInit = rotatedCall![1] as { body: string; headers: Record<string, string> };
    const ts = rotatedInit.headers['X-Webhook-Timestamp'];
    const newSig = crypto
      .createHmac('sha256', rotated!.plaintextSecret!)
      .update(`${ts}.${rotatedInit.body}`)
      .digest('hex');
    const oldSig = crypto
      .createHmac('sha256', 'secret-v1')
      .update(`${ts}.${rotatedInit.body}`)
      .digest('hex');
    expect(rotatedInit.headers['X-Webhook-Signature-V1']).toBe(`t=${ts},v1=${newSig},v1=${oldSig}`);

    // Cached previous_secret must also remain encrypted
    const cachedAfterRotate = getWebhookSubscriptionCacheSnapshot()?.all.find(
      (s) => s.id === created.id,
    );
    expect(cachedAfterRotate?.previous_secret).toBeTruthy();
    expect(cachedAfterRotate?.previous_secret).not.toBe('secret-v1');
    expect(isEncryptedWebhookSecret(cachedAfterRotate!.previous_secret!)).toBe(true);

    // 3. Suspend -> immediately excluded from next dispatch
    db.recordWebhookSubscriptionFailure(created.id, {
      maxFailures: 1,
      maxSpanMs: 60_000,
      minFailuresForSpan: 5,
    });
    expect(getWebhookSubscriptionCacheSnapshot()).toBeNull();

    mockedFetch.mockClear();
    await dispatchEventWebhook('player_registered', { step: 'suspended' });
    expect(mockedFetch.mock.calls.some(([u]) => u === url2)).toBe(false);

    // 4. Reactivate -> immediately included in next dispatch
    db.reactivateWebhookSubscription(created.id);
    expect(getWebhookSubscriptionCacheSnapshot()).toBeNull();

    mockedFetch.mockClear();
    await dispatchEventWebhook('player_registered', { step: 'reactivated' });
    expect(mockedFetch.mock.calls.some(([u]) => u === url2)).toBe(true);

    // 5. Delete -> immediately removed from next dispatch
    db.deleteWebhookSubscription(created.id, scoutWallet);
    expect(getWebhookSubscriptionCacheSnapshot()).toBeNull();

    mockedFetch.mockClear();
    await dispatchEventWebhook('player_registered', { step: 'deleted' });
    expect(mockedFetch.mock.calls.some(([u]) => u === url2)).toBe(false);
  });

  it('refreshes from the database once the TTL expires', () => {
    const dbReadSpy = jest.spyOn(db, 'listActiveWebhookSubscriptionsEncrypted');
    config.webhook.subscriptionCacheTtlMs = 5_000;

    const t0 = 1_700_000_000_000;
    getActiveWebhookSubscriptions(t0);
    getActiveWebhookSubscriptions(t0 + 4_999);
    expect(dbReadSpy).toHaveBeenCalledTimes(1);

    // At or past expiresAt -> reloads from DB
    getActiveWebhookSubscriptions(t0 + 5_000);
    expect(dbReadSpy).toHaveBeenCalledTimes(2);
  });

  it('publishes invalidations to Redis and clears local cache when receiving pub/sub messages', async () => {
    const publishMock = jest.fn().mockResolvedValue(1);
    jest.spyOn(redisService, 'getRedisClient').mockReturnValue({
      publish: publishMock,
    } as unknown as ReturnType<typeof redisService.getRedisClient>);

    const url = uniqueUrl('pubsub');
    const scoutWallet = 'G' + 'B'.repeat(55);
    const created = db.createWebhookSubscription(url, 'secret-pubsub', scoutWallet);

    expect(publishMock).toHaveBeenCalledWith(
      WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL,
      expect.any(String),
    );

    // Warm cache, then simulate a sibling instance receiving the Redis message
    getActiveWebhookSubscriptions();
    expect(getWebhookSubscriptionCacheSnapshot()).not.toBeNull();

    const handler = createWebhookSubscriptionInvalidationHandler();
    await handler(
      WEBHOOK_SUBSCRIPTION_INVALIDATION_CHANNEL,
      JSON.stringify({ type: 'webhook_subscriptions', action: 'invalidate' }),
    );
    expect(getWebhookSubscriptionCacheSnapshot()).toBeNull();

    // Unrelated channels are ignored
    getActiveWebhookSubscriptions();
    await handler('invalidate:players', '{}');
    expect(getWebhookSubscriptionCacheSnapshot()).not.toBeNull();

    db.deleteWebhookSubscription(created.id, scoutWallet);
  });

  it('indexes active subscriptions by event type for future #1309 filtering', () => {
    const scoutWallet = 'G' + 'C'.repeat(55);
    const wildcardSub = db.createWebhookSubscription(uniqueUrl('ev-wild'), 's1', scoutWallet);
    const regOnlySub = db.createWebhookSubscription(uniqueUrl('ev-reg'), 's2', scoutWallet, [
      'player_registered',
    ]);
    const milestoneSub = db.createWebhookSubscription(uniqueUrl('ev-ms'), 's3', scoutWallet, [
      'milestone_approved',
    ]);

    const forReg = getActiveWebhookSubscriptionsForEvent('player_registered');
    const forRegIds = forReg.map((s) => s.id);
    expect(forRegIds).toContain(wildcardSub.id);
    expect(forRegIds).toContain(regOnlySub.id);
    expect(forRegIds).not.toContain(milestoneSub.id);

    const forMilestone = getActiveWebhookSubscriptionsForEvent('milestone_approved');
    const forMilestoneIds = forMilestone.map((s) => s.id);
    expect(forMilestoneIds).toContain(wildcardSub.id);
    expect(forMilestoneIds).toContain(milestoneSub.id);
    expect(forMilestoneIds).not.toContain(regOnlySub.id);

    db.deleteWebhookSubscription(wildcardSub.id, scoutWallet);
    db.deleteWebhookSubscription(regOnlySub.id, scoutWallet);
    db.deleteWebhookSubscription(milestoneSub.id, scoutWallet);
  });
});
