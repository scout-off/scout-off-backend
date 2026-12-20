import express from 'express';
import request from 'supertest';
import config from '../../src/config';
import { ipReputationMiddleware } from '../../src/middleware/ipReputation';
import {
  addPoints,
  getScore,
  getTier,
  resetIpReputationCounters,
  resetReputationStore,
  startDecayTimer,
  stopDecayTimer,
} from '../../src/services/ipReputation';
import { ErrorCode } from '../../src/utils/errorCodes';

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(ipReputationMiddleware);

  app.get('/api/players/:id', (_req, res) => {
    res.status(404).json({ success: false, error: 'Not found', code: ErrorCode.NOT_FOUND });
  });
  app.post('/api/players/:id', (_req, res) => {
    res.status(404).json({ success: false, error: 'Not found', code: ErrorCode.NOT_FOUND });
  });
  app.get('/api/cached', (_req, res) => {
    res.status(304).end();
  });
  app.post('/api/conflict', (_req, res) => {
    res.status(409).json({ success: false, error: 'Conflict', code: ErrorCode.CONFLICT });
  });
  app.put('/api/precondition', (_req, res) => {
    res
      .status(412)
      .json({ success: false, error: 'Stale ETag', code: ErrorCode.PRECONDITION_FAILED });
  });
  app.get('/api/protected-expired', (_req, res) => {
    res.status(401).json({ success: false, error: 'Expired', code: ErrorCode.TOKEN_EXPIRED });
  });
  app.get('/api/protected-invalid', (_req, res) => {
    res.status(401).json({ success: false, error: 'Invalid', code: ErrorCode.TOKEN_INVALID });
  });
  app.post('/auth/token', (_req, res) => {
    res
      .status(401)
      .json({ success: false, error: 'Bad credentials', code: ErrorCode.UNAUTHORIZED });
  });
  app.post('/auth/refresh-expired', (_req, res) => {
    res.status(401).json({ success: false, error: 'Expired', code: ErrorCode.TOKEN_EXPIRED });
  });
  app.get('/api/ok', (_req, res) => {
    res.status(200).json({ success: true });
  });

  return app;
}

const originalEnabled = config.ipReputation.enabled;
const originalPoints = { ...config.ipReputation.points };

beforeEach(() => {
  config.ipReputation.enabled = true;
  config.ipReputation.points = { ...originalPoints };
  resetReputationStore();
  resetIpReputationCounters();
  stopDecayTimer();
});

afterEach(() => {
  stopDecayTimer();
  jest.useRealTimers();
  config.ipReputation.enabled = originalEnabled;
  config.ipReputation.points = { ...originalPoints };
});

describe('ipReputationMiddleware — no self-reinforcing 429s & benign status filtering (#2077)', () => {
  it('blocked responses include code RATE_LIMITED and Retry-After and do not increase the blocked IP score', async () => {
    const app = createTestApp();
    const clientIp = '127.0.0.1';

    // Seed an unpinned blocked score of 92 (above 90 threshold, below 100 cap).
    addPoints(clientIp, 92);
    expect(getScore(clientIp)).toBe(92);
    expect(getTier(getScore(clientIp))).toBe('blocked');

    // Repeated retries from the blocked IP must receive 429 RATE_LIMITED + Retry-After
    // and MUST NOT add RATE_LIMIT_HIT points.
    for (let i = 0; i < 5; i++) {
      const res = await request(app).get('/api/ok');
      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBeDefined();
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      expect(res.body).toMatchObject({
        success: false,
        code: ErrorCode.RATE_LIMITED,
      });
    }

    expect(getScore(clientIp)).toBe(92);
  });

  it('a blocked IP decays back to normal over time even while continuing to retry (fake timers)', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const app = createTestApp();
    const clientIp = '127.0.0.1';

    addPoints(clientIp, 90);
    expect(getTier(getScore(clientIp))).toBe('blocked');

    startDecayTimer();

    // Retry while blocked — score must stay at 90 and not refresh lastSeen.
    const blockedRes = await request(app).get('/api/ok');
    expect(blockedRes.status).toBe(429);
    expect(getScore(clientIp)).toBe(90);

    // Advance 7 hours (10% decay per hour: 90 * 0.9^7 ≈ 43 → normal < 50),
    // continuing to retry every hour while initially blocked.
    for (let hour = 0; hour < 7; hour++) {
      jest.advanceTimersByTime(60 * 60 * 1000);
      if (getTier(getScore(clientIp)) === 'blocked') {
        await request(app).get('/api/ok');
      }
    }

    expect(getScore(clientIp)).toBeLessThan(50);
    expect(getTier(getScore(clientIp))).toBe('normal');

    const okRes = await request(app).get('/api/ok');
    expect(okRes.status).toBe(200);
  });

  it('does not add points for GET 404, 304, 409, 412, or 401 TOKEN_EXPIRED on non-auth routes', async () => {
    const app = createTestApp();
    const clientIp = '127.0.0.1';

    for (let i = 0; i < 60; i++) {
      const r404 = await request(app).get('/api/players/missing');
      expect(r404.status).toBe(404);
    }
    expect(getScore(clientIp)).toBe(0);
    expect(getTier(getScore(clientIp))).toBe('normal');

    expect((await request(app).get('/api/cached')).status).toBe(304);
    expect((await request(app).post('/api/conflict')).status).toBe(409);
    expect((await request(app).put('/api/precondition')).status).toBe(412);
    expect((await request(app).get('/api/protected-expired')).status).toBe(401);

    expect(getScore(clientIp)).toBe(0);
  });

  it('keeps auth endpoint 401s, non-expired 401s, and non-GET 404s weighted using configured points', async () => {
    const app = createTestApp();
    const clientIp = '127.0.0.1';

    config.ipReputation.points.authFailure = 12;
    config.ipReputation.points.error4xx = 3;

    await request(app).post('/auth/token');
    expect(getScore(clientIp)).toBe(12);

    // Even TOKEN_EXPIRED on /auth/* stays weighted.
    await request(app).post('/auth/refresh-expired');
    expect(getScore(clientIp)).toBe(24);

    // Non-expired 401 (e.g. TOKEN_INVALID) is still penalised.
    await request(app).get('/api/protected-invalid');
    expect(getScore(clientIp)).toBe(36);

    // Non-GET 404 is still counted as 4xx.
    await request(app).post('/api/players/missing');
    expect(getScore(clientIp)).toBe(39);
  });
});
