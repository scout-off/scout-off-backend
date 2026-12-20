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
import { getDefaultRateLimitStore } from './rateLimit';
import type { RateLimitStore } from './rateLimitStore';
import { incRateLimitRejected, incRateLimitStoreError } from './metrics';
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
const RESTRICTED_WINDOW_MS = 60_000; // 1 minute
const RESTRICTED_LIMITER_NAMESPACE = 'ip-reputation-restricted';

/** Operational endpoints exempt from IP reputation rate restriction & blocking. */
const EXEMPT_PATHS = new Set([
  '/health',
  '/ready',
  '/metrics',
  '/api/health/dependencies',
  '/api/v1/health/dependencies',
  '/api/v2/health/dependencies',
]);

function isExemptPath(req: Request): boolean {
  const path = (req.originalUrl || req.path || '').split('?')[0];
  return EXEMPT_PATHS.has(path);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface IpReputationMiddlewareOptions {
  /** Optional rate-limit store override (defaults to the shared rateLimit store). */
  store?: RateLimitStore;
  /** Optional window override in ms (defaults to 60_000 ms / 1 minute). */
  restrictedWindowMs?: number;
}

/**
 * Factory returning the IP reputation middleware with an injectable rate-limit
 * store (for testing). The default `ipReputationMiddleware` export uses the
 * shared store from `src/middleware/rateLimit.ts`.
 */
export function createIpReputationMiddleware(
  options: IpReputationMiddlewareOptions = {},
): (req: Request, res: Response, next: NextFunction) => void {
  const store = options.store ?? getDefaultRateLimitStore();
  const windowMs = options.restrictedWindowMs ?? RESTRICTED_WINDOW_MS;

  return function ipReputationHandler(req: Request, res: Response, next: NextFunction): void {
    if (!config.ipReputation.enabled || isExemptPath(req)) {
      next();
      return;
    }

    const ip = extractClientIp(req);
    const ua = req.headers['user-agent'];

    // Penalise recognised scanner/attack user agents immediately.
    if (isBadUserAgent(ua)) {
      addPoints(ip, POINTS.BAD_USER_AGENT);
    }

    const score = getScore(ip);
    const tier = getTier(score);

    // Attach finish hook to score errors after the handler responds.
    res.on('finish', () => {
      const status = res.statusCode;
      if (status === 429) {
        addPoints(ip, POINTS.RATE_LIMIT_HIT);
      } else if (status === 401 || status === 403) {
        addPoints(ip, POINTS.AUTH_FAILURE);
      } else if (status >= 500) {
        addPoints(ip, POINTS.ERROR_5XX);
      } else if (status >= 400) {
        addPoints(ip, POINTS.ERROR_4XX);
      }
    });

    if (tier === 'blocked') {
      ipReputationCounters.blocked += 1;
      logger.warn(`[ipReputation] blocked ip=${ip} score=${score}`);
      res.status(429).json({
        success: false,
        error: 'Too many requests — your IP has been temporarily blocked.',
      });
      return;
    }

    if (tier === 'restricted') {
      const limit = config.ipReputation.restrictedRateLimit;
      ipReputationCounters.penalised += 1;
      // Preserve advisory header for backwards compatibility.
      res.setHeader('X-RateLimit-Reputation-Limit', String(limit));
      logger.debug(`[ipReputation] restricted ip=${ip} score=${score} limit=${limit}/min`);

      store
        .increment(`${RESTRICTED_LIMITER_NAMESPACE}:ip:${ip}`, windowMs)
        .then(({ count, resetAt }) => {
          const remaining = Math.max(0, limit - count);
          const resetEpochSec = Math.ceil(resetAt / 1000);
          res.setHeader('X-RateLimit-Limit', String(limit));
          res.setHeader('X-RateLimit-Remaining', String(remaining));
          res.setHeader('X-RateLimit-Reset', String(resetEpochSec));

          if (count > limit) {
            const retryAfterSec = Math.ceil(Math.max(0, resetAt - Date.now()) / 1000) || 1;
            res.setHeader('Retry-After', String(retryAfterSec));
            ipReputationCounters.restrictedRejected += 1;
            incRateLimitRejected(RESTRICTED_LIMITER_NAMESPACE);
            logger.warn(
              `[ipReputation] restricted_rate_limited ip=${ip} score=${score} count=${count} limit=${limit}`,
            );
            res.status(429).json({
              success: false,
              error: 'Too many requests — rate limit reduced due to IP reputation.',
              code: ErrorCode.RATE_LIMITED,
            });
            return;
          }
          next();
        })
        .catch((err: unknown) => {
          incRateLimitStoreError();
          logger.warn('[ipReputation] restricted rate-limit store error, failing open', {
            ip,
            err,
          });
          next();
        });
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
  };
}

/**
 * Core IP reputation middleware using the shared rate-limit store.
 */
export const ipReputationMiddleware = createIpReputationMiddleware();

/**
 * Convenience export so route handlers can manually signal a rate-limit hit
 * (e.g. from the existing rateLimit middleware) without importing the service
 * directly.
 */
export function recordRateLimitHit(ip: string): void {
  addPoints(ip, POINTS.RATE_LIMIT_HIT);
}

// Re-export score constants so callers only need one import.
export { SCORE_DELAY_THRESHOLD, SCORE_RESTRICT_THRESHOLD, SCORE_BLOCK_THRESHOLD };
