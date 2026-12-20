import express from 'express';
import request from 'supertest';
import config from '../../src/config';
import { createIpReputationMiddleware } from '../../src/middleware/ipReputation';
import { InMemoryRateLimitStore } from '../../src/middleware/inMemoryRateLimitStore';
import { serializeMetrics } from '../../src/middleware/metrics';
import {
  ipReputationCounters,
  resetIpReputationCounters,
  resetReputationStore,
  setIpScore,
} from '../../src/services/ipReputation';
import { ErrorCode } from '../../src/utils/errorCodes';

function buildApp(store: InMemoryRateLimitStore) {
  const app = express();
  app.use(createIpReputationMiddleware({ store, restrictedWindowMs: 60_000 }));
  app.get('/api/test', (_req, res) => res.status(200).json({ success: true }));
  app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));
  app.get('/ready', (_req, res) => res.status(200).json({ status: 'ready' }));
  app.get('/metrics', (_req, res) => res.status(200).send(serializeMetrics()));
  return app;
}

const originalEnabled = config.ipReputation.enabled;
const originalLimit = config.ipReputation.restrictedRateLimit;

beforeEach(() => {
  config.ipReputation.enabled = true;
  config.ipReputation.restrictedRateLimit = 3;
  resetReputationStore();
  resetIpReputationCounters();
});

afterEach(() => {
  config.ipReputation.enabled = originalEnabled;
  config.ipReputation.restrictedRateLimit = originalLimit;
});

describe('ipReputationMiddleware — restricted tier rate limit enforcement (#2078)', () => {
  it('enforces the configured per-minute limit for restricted IPs with 429 RATE_LIMITED, headers, and metric', async () => {
    const store = new InMemoryRateLimitStore();
    const app = buildApp(store);

    // Pin the client IP in the restricted tier (score 80, between 75 and 89)
    setIpScore('127.0.0.1', 80, true);

    for (let i = 1; i <= 3; i++) {
      const res = await request(app).get('/api/test');
      expect(res.status).toBe(200);
      expect(res.headers['x-ratelimit-reputation-limit']).toBe('3');
      expect(res.headers['x-ratelimit-limit']).toBe('3');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(3 - i));
      expect(res.headers['x-ratelimit-reset']).toBeDefined();
    }

    // 4th request within the minute must be rejected with 429 RATE_LIMITED
    const limited = await request(app).get('/api/test');
    expect(limited.status).toBe(429);
    expect(limited.headers['x-ratelimit-reputation-limit']).toBe('3');
    expect(limited.headers['x-ratelimit-limit']).toBe('3');
    expect(limited.headers['x-ratelimit-remaining']).toBe('0');
    expect(limited.headers['retry-after']).toBeDefined();
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.body).toMatchObject({
      success: false,
      code: ErrorCode.RATE_LIMITED,
    });

    expect(ipReputationCounters.restrictedRejected).toBe(1);
    expect(serializeMetrics()).toContain('ip_reputation_restricted_rejected_total 1');
  });

  it('does not rate-limit normal IPs', async () => {
    const store = new InMemoryRateLimitStore();
    const app = buildApp(store);

    for (let i = 0; i < 6; i++) {
      const res = await request(app).get('/api/test');
      expect(res.status).toBe(200);
      expect(res.headers['x-ratelimit-reputation-limit']).toBeUndefined();
    }
    expect(ipReputationCounters.restrictedRejected).toBe(0);
  });

  it('keeps /health, /ready, and /metrics exempt for restricted IPs', async () => {
    const store = new InMemoryRateLimitStore();
    const app = buildApp(store);
    setIpScore('127.0.0.1', 80, true);

    for (let i = 0; i < 5; i++) {
      expect((await request(app).get('/health')).status).toBe(200);
      expect((await request(app).get('/ready')).status).toBe(200);
      expect((await request(app).get('/metrics')).status).toBe(200);
    }
    expect(ipReputationCounters.restrictedRejected).toBe(0);
  });
});
