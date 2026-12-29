import path from 'path';
import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { logger } from '../utils/logger';
import { gatewayUrl, pinJson, pinFile, isPinataConfigured } from '../services/ipfs';
import {
  getPendingMilestones as getPendingMilestonesFromDb,
  getDriver,
  getEventsCount,
  getValidatorStats,
} from '../db';
import { invalidateMilestoneCache } from '../services/cache';
import { recordAudit } from '../utils/audit';
import { isValidMetadataUri, URI_VALIDATION_ERROR } from '../utils/uriValidator';
import { isValidPlayerId } from '../utils/playerIdValidator';
import { checkWalletOwnership } from '../middleware/requireOwner';
import { asUnixMillis, millisToIso } from '../utils/time';
import { getEventsCountByValidator } from '../db/repositories/events';

// Re-exported so callers/tests can import the metadata_uri validator directly
// from validatorController without reaching into utils/uriValidator.
export { isValidMetadataUri };
import { tierForApprovedMilestones } from '../services/tierPromotion';
import config from '../config';
import { safeFetch, SafeFetchError, SafeFetchResult, sniffContentType } from '../utils/safeFetch';
import { recordEvidenceRejection } from '../middleware/metrics';

/** MIME types accepted as evidence. */
const ALLOWED_CONTENT_TYPE_PREFIXES = ['video/', 'image/', 'application/pdf', 'text/plain'];

const BUDGET_WINDOW_MS = 60 * 60 * 1000;
const evidenceBudget = new Map<string, { windowStart: number; bytes: number }>();

function budgetEntry(key: string): { windowStart: number; bytes: number } {
  const now = Date.now();
  let entry = evidenceBudget.get(key);
  if (!entry || now - entry.windowStart >= BUDGET_WINDOW_MS) {
    entry = { windowStart: now, bytes: 0 };
    evidenceBudget.set(key, entry);
  }
  return entry;
}

function hasEvidenceBudget(key: string): boolean {
  return budgetEntry(key).bytes < config.evidenceValidatorBytesPerHour;
}

function consumeEvidenceBudget(key: string, bytes: number): void {
  budgetEntry(key).bytes += bytes;
}

function isAllowedContentType(contentType: string): boolean {
  const normalized = contentType.split(';')[0].trim().toLowerCase();
  return ALLOWED_CONTENT_TYPE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Dedicated error code returned when the evidence content no longer matches the
 * hash that was recorded at submission time (#2028).
 */
export const EVIDENCE_HASH_MISMATCH_CODE = 'EVIDENCE_HASH_MISMATCH';

/** Error thrown when re-fetched evidence does not match the stored digest. */
export class EvidenceHashMismatchError extends Error {
  readonly code = EVIDENCE_HASH_MISMATCH_CODE;
  readonly status = 409;
  constructor(message = 'Evidence content no longer matches the recorded hash') {
    super(message);
    this.name = 'EvidenceHashMismatchError';
  }
}

/** Compute the SHA-256 digest of a buffer. */
export function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Decode a base32 (lowercase, no padding) string as used by CIDv1 multihashes.
 */
function base32Decode(input: string): Buffer {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const cleaned = input.toLowerCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) throw new Error(`Invalid base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

/**
 * Extract the raw multihash bytes from an IPFS CID (v0 base58btc or v1 base32).
 * Returns null when the CID cannot be parsed.
 */
export function decodeCidMultihash(cid: string): Buffer | null {
  // Strip any path/query from the CID.
  const bare = cid.split(/[/?#]/)[0];
  if (!bare) return null;

  // CIDv0: base58btc-encoded multihash starting with "Qm".
  if (bare.startsWith('Qm')) {
    try {
      // Base58 decode.
      const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
      let num = BigInt(0);
      for (const ch of bare) {
        const idx = alphabet.indexOf(ch);
        if (idx === -1) return null;
        num = num * BigInt(58) + BigInt(idx);
      }
      const bytes: number[] = [];
      while (num > 0) {
        bytes.unshift(Number(num & BigInt(0xff)));
        num >>= BigInt(8);
      }
      // Leading '1's map to zero bytes.
      for (const ch of bare) {
        if (ch === '1') bytes.unshift(0);
        else break;
      }
      return Buffer.from(bytes);
    } catch {
      return null;
    }
  }

  // CIDv1: multibase prefix. Support base32 ('b') and base58btc ('z').
  const multibase = bare[0];
  const body = bare.slice(1);
  let decoded: Buffer;
  try {
    if (multibase === 'b') {
      decoded = base32Decode(body);
    } else if (multibase === 'z') {
      const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
      let num = BigInt(0);
      for (const ch of body) {
        const idx = alphabet.indexOf(ch);
        if (idx === -1) return null;
        num = num * BigInt(58) + BigInt(idx);
      }
      const bytes: number[] = [];
      while (num > 0) {
        bytes.unshift(Number(num & BigInt(0xff)));
        num >>= BigInt(8);
      }
      for (const ch of body) {
        if (ch === '1') bytes.unshift(0);
        else break;
      }
      decoded = Buffer.from(bytes);
    } else {
      return null;
    }
  } catch {
    return null;
  }

  // CIDv1 layout: <version varint><codec varint><multihash...>
  // Skip version (1 byte for v1) and codec varint.
  let offset = 0;
  const readVarint = (): number | null => {
    let result = 0;
    let shift = 0;
    while (offset < decoded.length) {
      const byte = decoded[offset++];
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
      if (shift > 35) return null;
    }
    return null;
  };
  const version = readVarint();
  if (version === null) return null;
  const codec = readVarint();
  if (codec === null) return null;
  return decoded.subarray(offset);
}

/**
 * Verify that the multihash embedded in an IPFS CID matches the SHA-256 digest
 * of the content bytes. Returns true when they match, false otherwise.
 * Only sha2-256 (multihash code 0x12) is supported.
 */
export function verifyCidMatchesContent(cid: string, content: Buffer): boolean {
  const multihash = decodeCidMultihash(cid);
  if (!multihash || multihash.length < 2) return false;
  const hashCode = multihash[0];
  const digestLength = multihash[1];
  // sha2-256 multihash code is 0x12, digest length 32.
  if (hashCode !== 0x12 || digestLength !== 32) return false;
  const expected = multihash.subarray(2, 2 + digestLength);
  if (expected.length !== 32) return false;
  const actual = crypto.createHash('sha256').update(content).digest();
  return crypto.timingSafeEqual(expected, actual);
}

/**
 * Download an HTTPS URL, validate its content and size, then pin the
 * file buffer to IPFS via Pinata.  Returns the resulting CID and the SHA-256
 * digest of the downloaded bytes.
 *
 * Throws structured errors that the route handler converts to HTTP responses:
 *   - { status: 422, message } — unsupported content type
 *   - { status: 413, message } — file exceeds EVIDENCE_MAX_BYTES
 *   - { status: 422, message } — URL resolves to a private/metadata address,
 *     redirects somewhere disallowed, or content bytes don't match the type
 *   - { status: 429, message } — per-validator hourly byte budget exhausted
 *
 * The download goes through the SSRF-safe fetcher in utils/safeFetch.ts.
 */
export async function downloadAndPinEvidence(
  url: string,
  budgetKey = 'unknown',
): Promise<{ cid: string; evidenceHash: string }> {
  // In local development/test, preserve offline evidence submission without
  // pretending an empty file was pinned. Deployments must never persist a
  // synthetic evidence CID.
  if (!isPinataConfigured()) {
    if (config.nodeEnv === 'development' || config.nodeEnv === 'test') {
      const stubFilename = path.basename(new URL(url).pathname) || 'evidence';
      logger.warn('[validator] Pinata not configured — returning local evidence stub CID');
      const stubPayload = { evidenceUri: url, filename: stubFilename };
      const cid = await pinJson(stubPayload);
      const evidenceHash = sha256Hex(Buffer.from(JSON.stringify(stubPayload)));
      return { cid, evidenceHash };
    }
    throw new Error(
      'IPFS service unavailable: PINATA_API_KEY and PINATA_SECRET must be set in staging and production',
    );
  }

  // Per-validator byte budget (sliding hour window).
  if (!hasEvidenceBudget(budgetKey)) {
    recordEvidenceRejection('budget_exceeded');
    const err = new Error(
      'Evidence download budget exceeded for this validator; try again later',
    ) as Error & { status: number };
    err.status = 429;
    throw err;
  }

  let fetched: SafeFetchResult;
  try {
    fetched = await safeFetch(url, {
      maxBytes: config.evidenceMaxBytes,
      timeoutMs: 30000,
      maxRedirects: 3,
    });
  } catch (fetchErr) {
    if (fetchErr instanceof SafeFetchError) {
      recordEvidenceRejection(fetchErr.reason);
      const err = new Error(fetchErr.message) as Error & { status: number };
      err.status = fetchErr.status;
      throw err;
    }
    throw fetchErr;
  }
  const { buffer, declaredContentType } = fetched;
  consumeEvidenceBudget(budgetKey, buffer.length);

  // Trust magic bytes, not the remote Content-Type.
  const declared = declaredContentType.split(';')[0].trim().toLowerCase();
  const sniffed = sniffContentType(buffer);
  if (declared && declared !== 'application/octet-stream' && !isAllowedContentType(declared)) {
    recordEvidenceRejection('unsupported_content');
    const err = new Error(
      `Unsupported evidence content type: ${declared}. Accepted: video/*, image/*, application/pdf, text/plain`,
    ) as Error & { status: number };
    err.status = 422;
    throw err;
  }
  if (
    !sniffed ||
    (declared &&
      declared !== 'application/octet-stream' &&
      declared.split('/')[0] !== sniffed.split('/')[0])
  ) {
    recordEvidenceRejection('unsupported_content');
    const err = new Error(
      `Evidence content does not match an accepted type (declared ${declared || 'none'}, detected ${sniffed ?? 'unknown'}). Accepted: video/*, image/*, application/pdf, text/plain`,
    ) as Error & { status: number };
    err.status = 422;
    throw err;
  }

  const filename = path.basename(new URL(fetched.finalUrl).pathname) || 'evidence';
  const cid = await pinFile(buffer, filename, sniffed);
  const evidenceHash = sha256Hex(buffer);
  return { cid, evidenceHash };
}

/**
 * Fetch the bytes referenced by an IPFS URI through a gateway and verify that
 * the CID's multihash matches the content. Returns the SHA-256 digest of the
 * content on success, or throws EvidenceHashMismatchError when the CID does not
 * match the fetched bytes.
 */
export async function fetchAndVerifyIpfsEvidence(
  evidenceUri: string,
  budgetKey = 'unknown',
): Promise<{ evidenceHash: string; content: Buffer }> {
  const cid = evidenceUri.startsWith('ipfs://') ? evidenceUri.slice('ipfs://'.length) : evidenceUri;
  const url = gatewayUrl(cid);

  if (!hasEvidenceBudget(budgetKey)) {
    recordEvidenceRejection('budget_exceeded');
    const err = new Error(
      'Evidence download budget exceeded for this validator; try again later',
    ) as Error & { status: number };
    err.status = 429;
    throw err;
  }

  let fetched: SafeFetchResult;
  try {
    fetched = await safeFetch(url, {
      maxBytes: config.evidenceMaxBytes,
      timeoutMs: 30000,
      maxRedirects: 3,
    });
  } catch (fetchErr) {
    if (fetchErr instanceof SafeFetchError) {
      recordEvidenceRejection(fetchErr.reason);
      const err = new Error(fetchErr.message) as Error & { status: number };
      err.status = fetchErr.status;
      throw err;
    }
    throw fetchErr;
  }
  consumeEvidenceBudget(budgetKey, fetched.buffer.length);

  if (!verifyCidMatchesContent(cid, fetched.buffer)) {
    throw new EvidenceHashMismatchError(
      'IPFS CID multihash does not match the fetched evidence content',
    );
  }
  return { evidenceHash: sha256Hex(fetched.buffer), content: fetched.buffer };
}

/**
 * Re-fetch the evidence referenced by a stored milestone and recompute its
 * SHA-256 digest. Used on the approval path to detect mutable evidence.
 */
export async function recomputeEvidenceHash(
  evidenceUri: string,
  budgetKey = 'unknown',
): Promise<string> {
  if (evidenceUri.startsWith('https://')) {
    if (!hasEvidenceBudget(budgetKey)) {
      recordEvidenceRejection('budget_exceeded');
      const err = new Error(
        'Evidence download budget exceeded for this validator; try again later',
      ) as Error & { status: number };
      err.status = 429;
      throw err;
    }
    let fetched: SafeFetchResult;
    try {
      fetched = await safeFetch(evidenceUri, {
        maxBytes: config.evidenceMaxBytes,
        timeoutMs: 30000,
        maxRedirects: 3,
      });
    } catch (fetchErr) {
      if (fetchErr instanceof SafeFetchError) {
        recordEvidenceRejection(fetchErr.reason);
        const err = new Error(fetchErr.message) as Error & { status: number };
        err.status = fetchErr.status;
        throw err;
      }
      throw fetchErr;
    }
    consumeEvidenceBudget(budgetKey, fetched.buffer.length);
    return sha256Hex(fetched.buffer);
  }

  // IPFS URI: fetch through gateway and verify the CID multihash.
  const { evidenceHash } = await fetchAndVerifyIpfsEvidence(evidenceUri, budgetKey);
  return evidenceHash;
}

/**
 * Maximum accepted length for `evidenceUri` (#1851).
 *
 * The progress contract stores `evidence_uri` as an unbounded Soroban `String`,
 * so the binding limit is the Soroban host's per-value size cap (256 KiB).
 * 512 characters stays well below that cap while covering IPFS CIDs, gateway
 * URLs and Arweave URIs, so oversized input is rejected with a 400 before it
 * ever reaches the contract.
 */
export const MAX_EVIDENCE_URI_LENGTH = 512;

export const milestoneSchema = z
  .object({
    playerId: z
      .string()
      .min(1)
      .refine(
        isValidPlayerId,
        'playerId must be 1-128 characters of letters, numbers, underscores, or hyphens',
      ),
    milestoneType: z.enum(['identity', 'performance', 'trial_offer']),
    evidenceUri: z
      .string()
      .min(1)
      .max(
        MAX_EVIDENCE_URI_LENGTH,
        `evidenceUri cannot exceed ${MAX_EVIDENCE_URI_LENGTH} characters`,
      )
      .refine(isValidMetadataUri, URI_VALIDATION_ERROR),
    // Optional free-text fields (#29). Accepted and persisted with the audit
    // record; not required for submission.
    notes: z.string().max(2000).optional(),
    validatorComment: z.string().max(2000).optional(),
  })
  .strict();

export const MAX_PAGE_SIZE = 100;

/** Max length for free-text filter values (region, position), issue #1849. */
export const MAX_FILTER_TEXT_LENGTH = 64;

const filterTextSchema = z
  .string()
  .max(MAX_FILTER_TEXT_LENGTH, `must be ${MAX_FILTER_TEXT_LENGTH} characters or fewer`)
  .transform((s) => s.trim());

export const pendingQuerySchema = z.object({
  region: filterTextSchema.optional(),
  position: filterTextSchema.optional(),
  playerId: z.string().optional(),
  // Inclusive bounds on submitted_at (Unix seconds), issue #1135.
  submittedAfter: z.coerce.number().int().optional(),
  submittedBefore: z.coerce.number().int().optional(),
  page: z.coerce.number().int().min(1).optional(),
  // Literal 100 (== MAX_PAGE_SIZE) so the OpenAPI generator's static analysis
  // can emit `maximum: 100`.
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

/** POST /api/validators/milestone */
function getCorrelationId(req: Request): string {
  return String(req.headers?.['x-correlation-id'] ?? req.headers?.['correlation-id'] ?? 'none');
}

export async function submitMilestoneEvidence(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { playerId, milestoneType, evidenceUri } = milestoneSchema.parse(req.body);

    let evidenceCid: string;
    let evidenceHash: string;

    if (evidenceUri.startsWith('https://')) {
      // Download the remote file, validate its content type and size, then pin to IPFS.
      try {
        const result = await downloadAndPinEvidence(evidenceUri, req.account ?? 'unknown');
        evidenceCid = result.cid;
        evidenceHash = result.evidenceHash;
      } catch (downloadErr) {
        const err = downloadErr as Error & { status?: number };
        if (err.status === 422) {
          res.status(422).json({ success: false, error: err.message });
          return;
        }
        if (err.status === 413 || err.status === 429 || err.status === 502 || err.status === 504) {
          res.status(err.status).json({ success: false, error: err.message });
          return;
        }
        throw err;
      }
    } else {
      // evidenceUri is an ipfs:// URI — strip the prefix to get the bare CID and
      // record the metadata envelope on IPFS so we have a stable audit record.
      const cid = evidenceUri.startsWith('ipfs://')
        ? evidenceUri.slice('ipfs://'.length)
        : evidenceUri;
      const envelope = { playerId, milestoneType, evidenceUri: cid };
      evidenceCid = await pinJson(envelope);
      evidenceHash = sha256Hex(Buffer.from(JSON.stringify(envelope)));
    }

    // Invalidate milestone + player cache so updated progress tier is reflected
    await invalidateMilestoneCache(playerId);

    const validatorWallet = req.account ?? 'unknown';
    const correlationId = getCorrelationId(req);
    logger.info(
      `[validator] action=submit_milestone validator=${validatorWallet} playerId=${playerId} milestoneType=${milestoneType} evidenceCid=${evidenceCid} evidenceHash=${evidenceHash} correlationId=${correlationId}`,
    );

    await recordAudit(
      validatorWallet,
      'milestone_submitted',
      { playerId, milestoneType, evidenceCid, evidenceHash },
      `correlationId=${correlationId}`,
    );

    res.status(201).json({ success: true, data: { evidenceCid, evidenceHash } });
  } catch (err) {
    next(err);
  }
}

/** GET /api/validators/milestones/pending or /api/validators/:wallet/milestones/pending */
export async function getPendingMilestones(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const { region, position, playerId, submittedAfter, submittedBefore, page, pageSize } =
    pendingQuerySchema.parse(req.query);
  const validatorWallet = (req.params.wallet as string) || req.account;
  const { data, total } = await getPendingMilestonesFromDb({
    validatorWallet: validatorWallet,
    region,
    position,
    playerId,
    submittedAfter,
    submittedBefore,
    page,
    pageSize,
  });

  // Transform to the desired output format
  const milestones = data.map((m) => ({
    milestoneId: m.milestone_id,
    playerId: m.player_id,
    milestoneType: m.milestone_type,
    evidenceUri: m.evidence_uri,
    evidenceHash: (m as { evidence_hash?: string | null }).evidence_hash ?? null,
    submittedAt: m.submitted_at,
  }));

  const currentValidatorWallet = req.account ?? 'unknown';
  await recordAudit(
    currentValidatorWallet,
    'pending_milestones_viewed',
    {
      region: region ?? null,
      position: position ?? null,
      validatorWallet,
      pendingCount: total,
    },
    'pending milestones viewed',
  );

  const effectivePage = page || 1;
  const effectivePageSize = pageSize || 20;
  res.json({
    success: true,
    data: milestones,
    total,
    page: effectivePage,
    pageSize: effectivePageSize,
    hasMore: effectivePage * effectivePageSize < total,
  });
}

/** Maximum milestone IDs accepted by one bulk-approval request. */
export const BULK_APPROVE_MAX_IDS = 50;

export const bulkApproveSchema = z
  .object({
    milestoneIds: z
      .array(
        z
          .string()
          .min(1)
          .max(200)
          .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
      )
      .min(1)
      .max(BULK_APPROVE_MAX_IDS),
  })
  .strict();

type BulkApproveResult = {
  milestoneId: string;
  status: 'approved' | 'invalid' | 'unauthorized' | 'already_processed' | 'error';
  error?: string;
  code?: string;
  warning?: string;
};

/**
 * Approve up to BULK_APPROVE_MAX_IDS milestones in one request. IDs are read in
 * a single query; each approval commits in its own transaction so one failure
 * does not roll back the others, and a concurrent/replayed approval (the
 * pending row is already gone) is reported as `already_processed` without
 * repeating side effects.
 */
export async function approveBulkMilestones(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { milestoneIds } = bulkApproveSchema.parse(req.body);
    const validatorWallet = req.account ?? 'unknown';
    const correlationId = getCorrelationId(req);

    const driver = getDriver();
    const uniqueIds = Array.from(new Set(milestoneIds));
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = await driver.all<{
      milestone_id: string;
      player_id: string;
      validator_wallet: string;
      evidence_uri: string;
      evidence_hash: string | null;
    }>(
      // sql-injection-ok: generated `?` placeholders only; IDs are bound values.
      `SELECT milestone_id, player_id, validator_wallet, evidence_uri, evidence_hash FROM pending_milestones WHERE milestone_id IN (${placeholders})`,
      uniqueIds,
    );
    const pendingById = new Map(rows.map((row) => [row.milestone_id, row]));
    const results: BulkApproveResult[] = [];

    for (const milestoneId of uniqueIds) {
      const row = pendingById.get(milestoneId);
      if (!row) {
        results.push({ milestoneId, status: 'invalid', error: 'Milestone not found' });
        continue;
      }
      if (row.validator_wallet !== validatorWallet) {
        results.push({
          milestoneId,
          status: 'unauthorized',
          error: 'Not assigned to this validator',
        });
        continue;
      }

      // Re-fetch and re-hash the evidence before approving (#2028). Refuse
      // approval when the content no longer matches the recorded digest.
      if (row.evidence_hash) {
        try {
          const currentHash = await recomputeEvidenceHash(row.evidence_uri, validatorWallet);
          if (currentHash !== row.evidence_hash) {
            results.push({
              milestoneId,
              status: 'error',
              code: EVIDENCE_HASH_MISMATCH_CODE,
              error: 'Evidence content no longer matches the recorded hash',
            });
            continue;
          }
        } catch (verifyErr) {
          if (verifyErr instanceof EvidenceHashMismatchError) {
            results.push({
              milestoneId,
              status: 'error',
              code: EVIDENCE_HASH_MISMATCH_CODE,
              error: verifyErr.message,
            });
            continue;
          }
          const err = verifyErr as Error & { status?: number };
          logger.error(
            `[validator] evidence verification failed for ${milestoneId}: ${err.message}`,
          );
          results.push({
            milestoneId,
            status: 'error',
            code: 'EVIDENCE_VERIFICATION_FAILED',
            error: 'Evidence could not be re-verified before approval',
          });
          continue;
        }
      }

      try {
        const onChainApprovedCount = getEventsCount('milestone_approved', {
          payloadFilter: { player_id: row.player_id },
        });
        const newProgressLevel = tierForApprovedMilestones(onChainApprovedCount + 1);
        const committed = await driver.transaction(async (tx) => {
          const deletion = await tx.run(
            'DELETE FROM pending_milestones WHERE milestone_id = ? AND validator_wallet = ?',
            [milestoneId, validatorWallet],
          );
          if (deletion.changes === 0) return false;

          await tx.run(
            `INSERT INTO validator_stats (wallet, milestones_approved, milestones_rejected)
             VALUES (?, 1, 0)
             ON CONFLICT(wallet) DO UPDATE SET milestones_approved = milestones_approved + 1`,
            [validatorWallet],
          );
          await tx.run('UPDATE players SET progress_level = ? WHERE player_id = ?', [
            newProgressLevel,
            row.player_id,
          ]);
          return true;
        });

        if (!committed) {
          results.push({ milestoneId, status: 'already_processed' });
          continue;
        }

        const approval: BulkApproveResult = { milestoneId, status: 'approved' };
        try {
          await invalidateMilestoneCache(row.player_id);
          await recordAudit(
            validatorWallet,
            'milestone_approved',
            {
              milestoneId,
              playerId: row.player_id,
              evidenceHash: row.evidence_hash ?? null,
              bulk: true,
            },
            `correlationId=${correlationId}`,
          );
        } catch (err) {
          logger.error(`[validator] post-approval processing failed for ${milestoneId}:`, err);
          approval.warning = 'Approval committed, but cache invalidation or audit recording failed';
        }
        results.push(approval);
      } catch (err) {
        logger.error(`[validator] error approving milestone ${milestoneId}:`, err);
        results.push({ milestoneId, status: 'error', error: 'Approval could not be completed' });
      }
    }

    const summary = {
      approved: results.filter((r) => r.status === 'approved').length,
      invalid: results.filter((r) => r.status === 'invalid').length,
      unauthorized: results.filter((r) => r.status === 'unauthorized').length,
      alreadyProcessed: results.filter((r) => r.status === 'already_processed').length,
      errors: results.filter((r) => r.status === 'error').length,
      warnings: results.filter((r) => r.warning !== undefined).length,
    };
    const hasFailures = summary.errors > 0 || summary.warnings > 0;
    res.json({
      success: !hasFailures,
      partialFailure: hasFailures && summary.approved > 0,
      summary,
      data: results,
    });
  } catch (err) {
    next(err);
  }
}

/** Maximum recent-activity items returned by the stats endpoint (#1136). */
const RECENT_ACTIVITY_LIMIT = 20;

/** Number of milliseconds in 30 days, used to filter approvedLast30d. */
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * GET /api/validators/:wallet/stats
 *
 * Returns a dashboard summary for the given validator wallet:
 *   - pending:          number of pending milestones currently assigned to this validator
 *   - approvedTotal:    total milestones approved (from validator_stats table)
 *   - rejectedTotal:    total milestones rejected (from validator_stats table)
 *   - approvedLast30d:  approvals recorded in the last 30 days (from indexed events)
 *   - recent:           up to 20 most recent milestone events (submitted/approved/rejected)
 *                       involving this validator, newest first. Each item's `createdAt`
 *                       is an ISO-8601 timestamp string (or null when unavailable).
 *
 * Auth: validators may only query their own wallet; admins can query any wallet.
 */
export async function getValidatorDashboardStats(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { wallet } = req.params as { wallet: string };

    // Enforce ownership: validators see only their own stats; admins may query any wallet.
    if (!checkWalletOwnership(req, res)) return;

    // 1. Count pending milestones for this validator.
    const { total: pending } = await getPendingMilestonesFromDb({
      validatorWallet: wallet,
      pageSize: 1,
      page: 1,
    });

    // 2. Pull approved / rejected totals from the write-optimised stats table.
    const statsRow = await getValidatorStats(wallet);
    const approvedTotal = statsRow?.milestones_approved ?? 0;
    const rejectedTotal = statsRow?.milestones_rejected ?? 0;

    // 3. Derive approvedLast30d from indexed milestone_approved events.
    //    The `validator` column is populated by the indexer at apply time
    //    (normalising the legacy `validator` / `validator_wallet` payload keys),
    //    so this predicate can use the (validator, created_at DESC) index
    //    instead of scanning JSON payloads.
    //    events.created_at is stored in epoch milliseconds, so the cutoff must
    //    be in milliseconds too.
    const cutoff = Date.now() - THIRTY_DAYS_MS;

    const approvedLast30d = await getEventsCountByValidator('milestone_approved', wallet, {
      createdAfter: cutoff,
    });

    // 4. Build the recent-activity list (bounded to RECENT_ACTIVITY_LIMIT).
    //    A single indexed query over the three milestone event types, ordered
    //    newest first and limited in SQL, replaces the per-type JSON scans and
    //    the in-JS merge/sort.
    const milestoneEventTypes = [
      'milestone_submitted',
      'milestone_approved',
      'milestone_rejected',
    ] as const;

    const driver = getDriver();
    const typePlaceholders = milestoneEventTypes.map(() => '?').join(', ');
    const recentRows = await driver.all<{
      type: string;
      player_id: string | null;
      payload: string;
      created_at: number | null;
    }>(
      // sql-injection-ok: generated `?` placeholders only; values are bound.
      `SELECT type, player_id, payload, created_at
         FROM events
        WHERE validator = ?
          AND type IN (${typePlaceholders})
        ORDER BY created_at DESC
        LIMIT ?`,
      [wallet, ...milestoneEventTypes, RECENT_ACTIVITY_LIMIT],
    );

    const recentActivity = recentRows.map((row) => {
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      return {
        type: row.type,
        playerId: row.player_id ?? null,
        milestoneId: payload.milestone_id ?? null,
        evidenceHash: payload.evidence_hash ?? null,
        // Postgres returns BIGINT columns as strings.
        createdAt:
          row.created_at != null ? millisToIso(asUnixMillis(Number(row.created_at))) : null,
      };
    });

    res.json({
      success: true,
      data: {
        wallet,
        pending,
        approvedTotal,
        rejectedTotal,
        approvedLast30d,
        recent: recentActivity,
      },
    });
  } catch (err) {
    next(err);
  }
}
