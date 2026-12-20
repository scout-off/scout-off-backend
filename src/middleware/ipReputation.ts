/**
 * IP Reputation Middleware
 *
 * An additional security layer on top of the existing rateLimit middleware.
 * Evaluates each request against the IP reputation score and applies
 * progressive penalties:
 *
 *   score 0–49   → normal (no-op)
 *   score 50–74  → degraded — 500 ms response delay before next()
 *   score 75–89  → restricted — rate-limit header injected (5 req/min hint)
 *   score 90–100 → blocked — immediate 429
 *
 * Score increments are applied via helper functions imported from
 * src/services/ipReputation.ts and must be called at the appropriate sites
 * (see the response-finish hook below for error-rate tracking).
 */
import { Request, Response, NextFunction } from 'express';
import config from '../config';
import { ErrorCode } from '../utils/errorCodes';
import { extractClientIp } from '../utils/ipExtractor';
import { logger } from '../utils/logger';
import {
  addPoints,
  getTier,
  getScore,
  isBadUserAgent,
  POINTS,
  SCORE_DELAY_THRESHOLD,
  SCORE_RESTRICT_THRESHOLD,
  SCORE_BLOCK_THRESHOLD,
  ipReputationCounters,
} from '../services/ipReputation';

const DELAY_MS = 500;
const RESTRICTED_RATE_LIMIT = 5; // req/min suggestion exposed via header
const BLOCKED_RETRY_AFTER_SECONDS = 3600; // one decay interval (10% / hour)

/** Status codes that represent normal client/API flows rather than abuse signals. */
const NON_ABUSE_STATUSES = new Set([304, 409, 412]);
/** Error codes on 401 responses that reflect routine token expiry rather than abuse. */
const BENIGN_UNAUTHORIZED_CODES = new Set<string>([ErrorCode.TOKEN_EXPIRED]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAuthEndpoint(req: Request): boolean {
  const target = (req.originalUrl || req.path || '').split('?')[0];
  return target === '/auth' || target.startsWith('/auth/');
}

function getConfiguredPoints() {
  return {
    rateLimitHit: config.ipReputation.points?.rateLimitHit ?? POINTS.RATE_LIMIT_HIT,
    error4xx: config.ipReputation.points?.error4xx ?? POINTS.ERROR_4XX,
    error5xx: config.ipReputation.points?.error5xx ?? POINTS.ERROR_5XX,
    authFailure: config.ipReputation.points?.authFailure ?? POINTS.AUTH_FAILURE,
    badUserAgent: config.ipReputation.points?.badUserAgent ?? POINTS.BAD_USER_AGENT,
  };
}

/**
 * Registers response-completion scoring ONLY for requests that actually proceed
 * to downstream middleware/routes (never for responses emitted directly by
 * ipReputationMiddleware itself).
 */
function attachResponseScoringHook(req: Request, res: Response, ip: string): void {
  let responseErrorCode: string | undefined;

  const originalJson = res.json.bind(res);
  res.json = function (body: unknown): Response {
    if (body && typeof body === 'object' && 'code' in body) {
      const code = (body as { code?: unknown }).code;
      if (typeof code === 'string') {
        responseErrorCode = code;
      }
    }
    return originalJson(body);
  };

  res.on('finish', () => {
    const status = res.statusCode;
    const weights = getConfiguredPoints();

    if (NON_ABUSE_STATUSES.has(status)) {
      return;
    }

    if (status === 404 && (req.method === 'GET' || req.method === 'HEAD')) {
      return;
    }

    if (status === 429) {
      addPoints(ip, weights.rateLimitHit);
      return;
    }

    if (status === 401 || status === 403) {
      const code = responseErrorCode ?? (res.locals?.errorCode as string | undefined);
      if (status === 401 && code && BENIGN_UNAUTHORIZED_CODES.has(code) && !isAuthEndpoint(req)) {
        return;
      }
      addPoints(ip, weights.authFailure);
      return;
    }

    if (status >= 500) {
      addPoints(ip, weights.error5xx);
    } else if (status >= 400) {
      addPoints(ip, weights.error4xx);
    }
  });
}

/**
 * Core IP reputation middleware.
 *
 * 1. Extracts the real client IP.
 * 2. Applies bad-UA points on first detection.
 * 3. Blocks, delays, or annotates based on the current score tier.
 * 4. Hooks into res.finish ONLY when passing the request to downstream routes
 *    so self-generated 429 block responses never feed back into the score.
 */
export function ipReputationMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!config.ipReputation.enabled) {
    next();
    return;
  }
  const ip = extractClientIp(req);
  const ua = req.headers['user-agent'];
  const weights = getConfiguredPoints();

  // Penalise recognised scanner/attack user agents immediately.
  if (isBadUserAgent(ua)) {
    addPoints(ip, weights.badUserAgent);
  }

  const score = getScore(ip);
  const tier = getTier(score);

  if (tier === 'blocked') {
    ipReputationCounters.blocked += 1;
    logger.warn(`[ipReputation] blocked ip=${ip} score=${score}`);
    res.setHeader('Retry-After', String(BLOCKED_RETRY_AFTER_SECONDS));
    res.status(429).json({
      success: false,
      error: 'Too many requests — your IP has been temporarily blocked.',
      code: ErrorCode.RATE_LIMITED,
    });
    return;
  }

  // Only register the response-scoring hook when forwarding to the router.
  attachResponseScoringHook(req, res, ip);

  if (tier === 'restricted') {
    ipReputationCounters.penalised += 1;
    // Surface the reduced limit as an advisory header so well-behaved clients
    // can back off. The actual enforcement is still the existing rateLimit
    // middleware — this is guidance only.
    res.setHeader('X-RateLimit-Reputation-Limit', String(RESTRICTED_RATE_LIMIT));
    logger.debug(`[ipReputation] restricted ip=${ip} score=${score}`);
    next();
    return;
  }

  if (tier === 'degraded') {
    ipReputationCounters.penalised += 1;
    logger.debug(`[ipReputation] degraded (delay=${DELAY_MS}ms) ip=${ip} score=${score}`);
    // Asynchronous delay — call next() after the sleep so we don't block
    // the Node.js event loop while waiting.
    sleep(DELAY_MS)
      .then(() => next())
      .catch(() => next());
    return;
  }

  next();
}

/**
 * Convenience export so route handlers can manually signal a rate-limit hit
 * (e.g. from the existing rateLimit middleware) without importing the service
 * directly.
 */
export function recordRateLimitHit(ip: string): void {
  addPoints(ip, getConfiguredPoints().rateLimitHit);
}

// Re-export score constants so callers only need one import.
export { SCORE_DELAY_THRESHOLD, SCORE_RESTRICT_THRESHOLD, SCORE_BLOCK_THRESHOLD };
