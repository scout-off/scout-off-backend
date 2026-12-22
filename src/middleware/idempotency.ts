import { Request, Response, NextFunction } from 'express';
import {
  getIdempotencyRecord,
  claimIdempotencyKey,
  updateIdempotencyRecord,
  releaseIdempotencyKey,
} from '../db';
import { inFlightLock } from '../utils/inflightLock';
import { logger } from '../utils/logger';
import { config } from '../config';

/**
 * How long (ms) to wait for an in-progress duplicate to complete before
 * giving up and returning a 409 to the second caller.
 *
 * Configurable via IDEMPOTENCY_IN_PROGRESS_WAIT_MS (default 5_000 ms).
 */
const IN_PROGRESS_WAIT_MS = config.IDEMPOTENCY_IN_PROGRESS_WAIT_MS;
const MAX_IDEMPOTENCY_KEY_BYTES = 255;
/**
 * Set to `true` on responses served from the idempotency store instead of a
 * fresh handler run (Stripe convention). First executions do not carry it.
 */
export const REPLAYED_HEADER = 'Idempotent-Replayed';

/**
 * Options for the idempotency middleware.
 */
export interface IdempotencyOptions {
  /**
   * Computes a fingerprint of the logical request (e.g. the wallet + playerId
   * path params for the contact-unlock endpoint). When set, replaying the
   * same idempotency key with a materially different request is rejected with
   * 409 instead of serving the cached response of the unrelated request.
   * Return null to opt a particular request out of fingerprint checks.
   */
  requestFingerprint?: (req: Request) => string | null;
  /**
   * Behaviour when the idempotency store is unavailable (DB read/claim/update
   * errors). `'closed'` (default) refuses the request with a 503 so a
   * money-moving / on-chain handler is never re-executed without idempotency
   * protection. `'open'` preserves the legacy best-effort behaviour and lets
   * the request through.
   */
  failureMode?: 'open' | 'closed';
}

/**
 * Idempotency middleware for mutating endpoints — claim-first design.
 *
 * Dual API:
 *  - Plain middleware: `router.post(path, idempotency, handler)` (no options).
 *  - Factory: `router.post(path, idempotency({ requestFingerprint }), handler)`
 *    to enable request-fingerprint conflict detection (Issue #761).
 *
 * Flow:
 *  1. No `Idempotency-Key` header → pass through unchanged.
 *  2. Key exists as a *complete* record → return cached response (no handler call)
 *       with `Idempotent-Replayed: true`,
 *       unless a fingerprint is configured and the stored fingerprint differs
 *       from the current request's → 409 Conflict.
 *  3. Key exists as a *pending* record (another request is in-flight) →
 *       use inFlightLock to coalesce: wait up to IN_PROGRESS_WAIT_MS for the
 *       original to finish, then return its cached response.
 *       If it never completes within the window → 409 Conflict.
 *  4. No record yet → atomically INSERT a 'pending' marker via
 *       claimIdempotencyKey (INSERT OR IGNORE or lease-based re-claim).
 *       • Claim wins  → intercept res.json to persist the response
 *                        then call next().
 *       • Claim loses → treat the same as case 3 (concurrent duplicate).
 *
 * Keys expire after 24 hours (controlled by IDEMPOTENCY_TTL_MS in db/index.ts).
 * A pending record whose lease expires (default 35 s) can be re-claimed by a
 * new request after a crash or hang.
 */
export function idempotency(req: Request, res: Response, next: NextFunction): void;
export function idempotency(
  options?: IdempotencyOptions,
): (req: Request, res: Response, next: NextFunction) => void;
export function idempotency(
  reqOrOptions?: Request | IdempotencyOptions,
  res?: Response,
  next?: NextFunction,
): void | ((req: Request, res: Response, next: NextFunction) => void) {
  // Plain middleware usage: idempotency(req, res, next).
  if (typeof (reqOrOptions as Request | undefined)?.params === 'object') {
    handleIdempotency(
      reqOrOptions as Request,
      res as Response,
      next as NextFunction,
      undefined,
    ).catch(next as NextFunction);
    return;
  }

  // Factory usage: idempotency({ requestFingerprint }).
  const options = reqOrOptions as IdempotencyOptions | undefined;
  return (req: Request, res: Response, next: NextFunction): void => {
    handleIdempotency(req, res, next, options).catch(next);
  };
}

async function handleIdempotency(
  req: Request,
  res: Response,
  next: NextFunction,
  options: IdempotencyOptions | undefined,
): Promise<void> {
  const key = req.headers['idempotency-key'];

  // No key supplied — pass through without any idempotency behaviour.
  if (!key || typeof key !== 'string' || key.trim() === '') {
    next();
    return;
  }

  const trimmedKey = key.trim();
  if (
    Buffer.byteLength(trimmedKey, 'utf8') > MAX_IDEMPOTENCY_KEY_BYTES ||
    containsControlCharacters(trimmedKey)
  ) {
    res.status(400).json({
      error: 'Idempotency-Key must be at most 255 bytes and contain no control characters',
    });
    return;
  }

  const requestFingerprint = options?.requestFingerprint ? options.requestFingerprint(req) : null;
  const failureMode = options?.failureMode ?? 'closed';

  // ── Step 1: check for an existing record ─────────────────────────────────
  let existingRecord;
  try {
    existingRecord = await getIdempotencyRecord(trimmedKey);
  } catch (err) {
    logger.warn(`[idempotency] cache_lookup_error key=${trimmedKey} err=${(err as Error).message}`);
    if (failureMode === 'closed') {
      respondStoreUnavailable(res);
      return;
    }
    // DB read failure is non-fatal in 'open' mode; process normally.
    next();
    return;
  }

  if (existingRecord) {
    if (existingRecord.status === 'complete') {
      // ── Case 2: complete cache hit ────────────────────────────────────────
      if (fingerprintConflicts(requestFingerprint, existingRecord.request_fingerprint)) {
        logger.warn(`[idempotency] fingerprint_conflict key=${trimmedKey}`);
        res.status(409).json({
          success: false,
          error: 'Idempotency key was already used with a different request',
          code: 'CONFLICT',
        });
        return;
      }
      logger.info(`[idempotency] cache_hit key=${trimmedKey}`);
      res.set(REPLAYED_HEADER, 'true');
      res.status(existingRecord.status_code).json(JSON.parse(existingRecord.response));
      return;
    }

    // ── Case 3: pending (in-flight duplicate) ─────────────────────────────
    logger.info(`[idempotency] pending_duplicate key=${trimmedKey}`);
    waitForCompletion(trimmedKey, res, requestFingerprint);
    return;
  }

  // ── Step 2: attempt to claim the key (atomic INSERT or lease-based re-claim) ─────
  let claimed: boolean;
  try {
    claimed = await claimIdempotencyKey(trimmedKey, requestFingerprint);
  } catch (err) {
    logger.warn(`[idempotency] claim_error key=${trimmedKey} err=${(err as Error).message}`);
    if (failureMode === 'closed') {
      respondStoreUnavailable(res);
      return;
    }
    // DB claim failure is non-fatal in 'open' mode; process normally.
    next();
    return;
  }

  if (!claimed) {
    // Another process/thread owns the key.
    // Re-read the record to determine whether it's:
    //   • pending (lease may have expired, but claim failed → another loser owns it)
    //   • complete (cached response available)
    //   • gone (edge case — should not happen with our claim logic, but handle gracefully)
    try {
      existingRecord = await getIdempotencyRecord(trimmedKey);
    } catch (err) {
      logger.warn(
        `[idempotency] cache_lookup_error_after_claim key=${trimmedKey} err=${(err as Error).message}`,
      );
      if (failureMode === 'closed') {
        respondStoreUnavailable(res);
        return;
      }
      // DB read failure is non-fatal in 'open' mode; process normally.
      next();
      return;
    }

    if (existingRecord && existingRecord.status === 'complete') {
      // The winner completed while we were trying to claim.
      // Serve the cached response (no fingerprint check needed here
      // because we lost the race; if the fingerprint conflicts the winner
      // would have returned 409 before marking complete).
      logger.info(`[idempotency] served_after_lose_race key=${trimmedKey}`);
      res.set(REPLAYED_HEADER, 'true');
      res.status(existingRecord.status_code).json(JSON.parse(existingRecord.response));
      return;
    }

    // The winner is still pending → treat as pending duplicate.
    logger.info(`[idempotency] lost_claim_race key=${trimmedKey}`);
    waitForCompletion(trimmedKey, res, requestFingerprint);
    return;
  }

  // ── Step 3: we own the key — register the completion via inFlightLock ────
  //
  // We wrap next() inside inFlightLock.withLock so that any concurrent loser
  // that calls waitForCompletion() will simply await this exact Promise and
  // share the result rather than polling the DB.
  //
  // We use a "deferred" pattern: create the resolution handles up-front so
