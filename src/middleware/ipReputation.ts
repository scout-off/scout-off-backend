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
import { extractClientIp } from '../utils/ipExtractor';
import { logger } from '../utils/logger';
import { ErrorCode } from '../utils/errorCodes';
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
const BLOCKED_RETRY_AFTER_SEC = 60;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Statuses that reflect normal client behaviour rather than abuse and must
 * therefore never add reputation points.
 */
const NON_ABUSE_STATUSES = new Set([304, 409, 412]);

/** Paths whose 401/403 responses are genuine authentication failures. */
function isAuthEndpoint(req: Request): boolean {
  const path = (req.originalUrl || req.url || '').split('?')[0];
  return /(^|\/)auth(\/|$)/.test(path);
}

/**
 * Extract the machine-readable error code from a response body, if the
 * handler attached one (e.g. `{ success: false, code: 'TOKEN_EXPIRED' }`).
 */
function responseErrorCode(res: Response): string | undefined {
  const body = (res as Response & { locals?: Record<string, unknown> }).locals?.errorCode;
  if (typeof body === 'string') return body;
  const payload = (res as Response & { body?: unknown }).body;
  if (payload && typeof payload === 'object') {
    const code = (payload as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/**
 * Decide how many reputation points a finished response is worth.
 * Returns 0 for non-abuse statuses (404 on GET, 304, 409, 412, and 401 with an
 * expired-token code) and for 401/403 outside auth endpoints.
 */
function pointsForResponse(req: Request, res: Response): number {
  const status = res.statusCode;
  const points = config.ipReputation.points;

  if (NON_ABUSE_STATUSES.has(status)) return 0;
  if (status === 404 && req.method === 'GET') return 0;

  if (status === 429) return points.rateLimitHit;

  if (status === 401 || status === 403) {
    if (status === 401 && responseErrorCode(res) === ErrorCode.TOKEN_EXPIRED) return 0;
    // Only auth endpoints are penalised for 401/403; elsewhere these are
    // ordinary client errors.
    return isAuthEndpoint(req) ? points.authFailure : 0;
  }

  if (status >= 500) return points.error5xx;
  if (status >= 400) return points.error4xx;
  return 0;
}

/**
 * Core IP reputation middleware.
 *
 * 1. Extracts the real client IP.
 * 2. Applies bad-UA points on first detection.
 * 3. Blocks, delays, or annotates based on the current score tier.
 * 4. Hooks into res.finish to record error-rate points after the response.
 */
export function ipReputationMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!config.ipReputation.enabled) {
    next();
    return;
  }
  const ip = extractClientIp(req);
  const ua = req.headers['user-agent'];

  // Penalise recognised scanner/attack user agents immediately.
  if (isBadUserAgent(ua)) {
    addPoints(ip, config.ipReputation.points.badUserAgent);
  }

  const score = getScore(ip);
  const tier = getTier(score);

  if (tier === 'blocked') {
    ipReputationCounters.blocked += 1;
    logger.warn(`[ipReputation] blocked ip=${ip} score=${score}`);
    // No finish hook is registered for blocked responses: a blocked IP must
    // not accumulate further points from its own 429s.
    res.setHeader('Retry-After', String(BLOCKED_RETRY_AFTER_SEC));
    res.status(429).json({
      success: false,
      error: 'Too many requests — your IP has been temporarily blocked.',
      code: ErrorCode.RATE_LIMITED,
    });
    return;
  }

  // Attach finish hook to score errors after the handler responds. Only
  // requests passed through to the router are scored.
  res.on('finish', () => {
    const points = pointsForResponse(req, res);
    if (points > 0) addPoints(ip, points);
  });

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
  addPoints(ip, POINTS.RATE_LIMIT_HIT);
}

// Re-export score constants so callers only need one import.
export { SCORE_DELAY_THRESHOLD, SCORE_RESTRICT_THRESHOLD, SCORE_BLOCK_THRESHOLD };
