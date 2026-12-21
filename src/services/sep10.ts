import crypto from 'crypto';
import {
  Keypair,
  TransactionBuilder,
  BASE_FEE,
  Operation,
  Account,
  Transaction,
  StrKey,
} from '@stellar/stellar-sdk';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import config, { SEP10_CLIENT_DOMAIN_PATTERN } from '../config';
import { safeFetch, SafeFetchError, SafeFetchOptions } from '../utils/safeFetch';

const tracer = trace.getTracer('scout-off-backend');

/**
 * Error codes for SEP-10 authentication failures.
 * Each code maps to a specific failure mode and determines the HTTP status
 * and ErrorCode returned to clients.
 */
export enum Sep10ErrorCode {
  /** Challenge signature verification failed */
  INVALID_SIGNATURE = 'INVALID_SIGNATURE',
  /** Challenge source account is not the server account */
  WRONG_SOURCE = 'WRONG_SOURCE',
  /** Challenge sequence number must be 0 */
  BAD_SEQUENCE = 'BAD_SEQUENCE',
  /** Challenge must have time bounds */
  MISSING_TIMEBOUNDS = 'MISSING_TIMEBOUNDS',
  /** Challenge minTime is in the future (beyond grace window) */
  FUTURE_MIN_TIME = 'FUTURE_MIN_TIME',
  /** Challenge maxTime has passed */
  CHALLENGE_EXPIRED = 'CHALLENGE_EXPIRED',
  /** Challenge must have at least one operation */
  NO_OPERATIONS = 'NO_OPERATIONS',
  /** First operation must be manageData */
  WRONG_OPERATION_TYPE = 'WRONG_OPERATION_TYPE',
  /** Operation name must be 'scoutoff auth' */
  WRONG_OPERATION_NAME = 'WRONG_OPERATION_NAME',
  /** Missing or invalid nonce value */
  INVALID_NONCE = 'INVALID_NONCE',
  /** Missing source account in operation */
  MISSING_SOURCE_ACCOUNT = 'MISSING_SOURCE_ACCOUNT',
  /** Challenge not signed by the server */
  NOT_SIGNED_BY_SERVER = 'NOT_SIGNED_BY_SERVER',
  /** Additional operations must be sourced by the server */
  CLIENT_SOURCED_OPERATION = 'CLIENT_SOURCED_OPERATION',
  /** Challenge has already been used (replay protection) */
  ALREADY_USED = 'ALREADY_USED',
  /** XDR parsing failed - malformed input */
  MALFORMED_XDR = 'MALFORMED_XDR',
  /** client_domain is not a bare public hostname */
  INVALID_CLIENT_DOMAIN = 'INVALID_CLIENT_DOMAIN',
  /** client_domain is not on SEP10_CLIENT_DOMAIN_ALLOWLIST */
  CLIENT_DOMAIN_NOT_ALLOWED = 'CLIENT_DOMAIN_NOT_ALLOWED',
  /** SEP10_CLIENT_DOMAIN_REQUIRED is on but the challenge has no client_domain */
  CLIENT_DOMAIN_REQUIRED = 'CLIENT_DOMAIN_REQUIRED',
  /** The client domain's stellar.toml could not be fetched */
  CLIENT_DOMAIN_TOML_FETCH_FAILED = 'CLIENT_DOMAIN_TOML_FETCH_FAILED',
  /** The client domain's stellar.toml has no valid SIGNING_KEY */
  CLIENT_DOMAIN_SIGNING_KEY_MISSING = 'CLIENT_DOMAIN_SIGNING_KEY_MISSING',
  /** The challenge has a client_domain op but no signature from its signing key */
  MISSING_CLIENT_DOMAIN_SIGNATURE = 'MISSING_CLIENT_DOMAIN_SIGNATURE',
}

/**
 * Custom error class for SEP-10 authentication failures.
 *
 * Usage:
 *   throw new Sep10Error(Sep10ErrorCode.CHALLENGE_EXPIRED, 'Challenge has expired');
 *
 * The error code determines:
 *   - HTTP status (401 for auth failures, 400 for malformed input)
 *   - ErrorCode mapping (TOKEN_EXPIRED, TOKEN_INVALID, VALIDATION_ERROR, etc.)
 *   - Client-facing message (generic, stable text)
 *   - Server-side logging (includes detailed reason)
 */
export class Sep10Error extends Error {
  constructor(
    public code: Sep10ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'Sep10Error';
  }
}

/**
 * Resolve the SEP-10 server signing keypair.
 *
 * Priority:
 *   1. `config.sep10ServerSecret` — the persisted secret loaded from the
 *      SEP10_SERVER_SECRET environment variable.  All backend instances in a
 *      horizontally-scaled deployment **must** share this value so that a
 *      challenge issued by one instance can be verified by any other.
 *   2. Ephemeral fallback — generated once at module load when the secret is
 *      absent.  This is intentionally tolerated only in development and test
 *      environments (production and staging emit a warning / error at config
 *      load time before reaching this point).  The fallback is acceptable for
 *      single-process local dev but will cause cross-instance failures under a
 *      load balancer, which is exactly the scenario SEP10_SERVER_SECRET solves.
 */
function resolveServerKeypair(): Keypair {
  if (config.sep10ServerSecret) {
    try {
      return Keypair.fromSecret(config.sep10ServerSecret);
    } catch (err) {
      throw new Sep10Error(
        Sep10ErrorCode.MALFORMED_XDR,
        `SEP10_SERVER_SECRET is not a valid Stellar secret key (strkey starting with 'S'). Original error: ${(err as Error).message}`,
      );
    }
  }
  // Ephemeral fallback for development / test only.
  return Keypair.random();
}

const SERVER_KEYPAIR = resolveServerKeypair();
const CHALLENGE_TTL_SECONDS = 300; // 5 min to sign the challenge
const TIME_GRACE_WINDOW_SECONDS = 60; // Allow minTime to be up to 60 seconds in the future

/**
 * Tracks nonces (the base64-encoded manageData value) of SEP-10 challenges
 * that have already been redeemed, so a captured signed
 * challenge can't be replayed against POST /auth/token for as long as its
 * TTL window remains valid (#693).
 *
 * Keyed by nonce, valued by the challenge's own `maxTime` (epoch seconds) —
 * entries are pruned once that time has passed, since an expired challenge
 * is already rejected by the TTL check and doesn't need tracking anymore.
 */
const consumedChallengeNonces = new Map<string, number>();

function pruneConsumedChallengeNonces(nowSeconds: number): void {
  for (const [nonce, expiresAt] of consumedChallengeNonces) {
    if (expiresAt <= nowSeconds) {
      consumedChallengeNonces.delete(nonce);
    }
  }
}

/**
 * Returns the server keypair used for signing challenges.
 * Exposed for verification logic and testing.
 */
export function getServerKeypair(): Keypair {
  return SERVER_KEYPAIR;
}

// ─── client_domain (SEP-10 §client_domain, #1514) ─────────────────────────────

const CLIENT_DOMAIN_OP_NAME = 'client_domain';
const STELLAR_TOML_MAX_BYTES = 100 * 1024;
const STELLAR_TOML_TIMEOUT_MS = 5_000;
const SIGNING_KEY_CACHE_TTL_MS = 5 * 60 * 1000;

const signingKeyCache = new Map<string, { signingKey: string; expiresAt: number }>();

/** Test hook: clear cached stellar.toml signing keys. */
export function clearClientDomainCache(): void {
  signingKeyCache.clear();
}

/**
 * Normalise and validate a client_domain: a bare hostname (no scheme, port or
 * path) that is on the allowlist when one is configured.
 */
export function normalizeClientDomain(raw: string): string {
  const domain = raw.trim().toLowerCase();
  if (!SEP10_CLIENT_DOMAIN_PATTERN.test(domain)) {
    throw new Sep10Error(Sep10ErrorCode.INVALID_CLIENT_DOMAIN, `Invalid client_domain: ${raw}`);
  }
  const allowlist = config.sep10ClientDomainAllowlist;
  if (allowlist.length > 0 && !allowlist.includes(domain)) {
    throw new Sep10Error(
      Sep10ErrorCode.CLIENT_DOMAIN_NOT_ALLOWED,
      `client_domain ${domain} is not allowed`,
    );
  }
  return domain;
}

/** Extract SIGNING_KEY from a stellar.toml document (top-level key only). */
export function parseSigningKey(toml: string): string | null {
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break; // SIGNING_KEY must be a top-level key
    const m = /^\s*SIGNING_KEY\s*=\s*["']([^"']+)["']\s*(#.*)?$/.exec(line);
    if (m) return StrKey.isValidEd25519PublicKey(m[1]) ? m[1] : null;
  }
  return null;
}

/**
 * Fetch (SSRF-safe, size- and time-bounded) and cache the SIGNING_KEY from
 * https://<domain>/.well-known/stellar.toml.
 *
 * `fetchOptions` is injectable for tests (resolver / request).
 */
export async function resolveClientDomainSigningKey(
  domain: string,
  fetchOptions: Partial<SafeFetchOptions> = {},
): Promise<string> {
  const cached = signingKeyCache.get(domain);
  if (cached && cached.expiresAt > Date.now()) return cached.signingKey;

  let body: Buffer;
  try {
    ({ buffer: body } = await safeFetch(`https://${domain}/.well-known/stellar.toml`, {
      maxBytes: STELLAR_TOML_MAX_BYTES,
      timeoutMs: STELLAR_TOML_TIMEOUT_MS,
      ...fetchOptions,
    }));
  } catch (err) {
    const reason = err instanceof SafeFetchError ? err.message : (err as Error).message;
    throw new Sep10Error(
      Sep10ErrorCode.CLIENT_DOMAIN_TOML_FETCH_FAILED,
      `Failed to fetch stellar.toml for ${domain}: ${reason}`,
    );
  }

  const signingKey = parseSigningKey(body.toString('utf8'));
  if (!signingKey) {
    throw new Sep10Error(
      Sep10ErrorCode.CLIENT_DOMAIN_SIGNING_KEY_MISSING,
      `stellar.toml for ${domain} has no valid SIGNING_KEY`,
    );
  }

  signingKeyCache.set(domain, {
    signingKey,
    expiresAt: Date.now() + SIGNING_KEY_CACHE_TTL_MS,
  });
  return signingKey;
}

// ─── Challenge building / verification ────────────────────────────────────────

/**
 * Build a SEP-10 challenge transaction for the given client account.
 *
 * The challenge is a Stellar transaction with sequence number 0, time bounds
 * of [now, now + CHALLENGE_TTL_SECONDS], and a single manageData operation
 * whose name is 'scoutoff auth' and whose value is a random nonce.
 */
export function buildChallenge(clientAccount: string): Transaction {
  const serverKeypair = getServerKeypair();
  const now = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(32).toString('base64');

  const account = new Account(serverKeypair.publicKey(), '-1');
  const transaction = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: config.stellarNetworkPassphrase,
    timebounds: {
      minTime: now,
      maxTime: now + CHALLENGE_TTL_SECONDS,
    },
  })
    .addOperation(
      Operation.manageData({
        name: 'scoutoff auth',
        value: nonce,
        source: clientAccount,
      }),
    )
    .build();

  transaction.sign(serverKeypair);
  return transaction;
}

/**
 * Verify a signed SEP-10 challenge transaction.
 *
 * Returns the client account public key on success, or throws a Sep10Error
 * with a specific error code on failure.
 */
export function verifyChallenge(
  challengeXdr: string,
  clientAccount: string,
): { nonce: string; maxTime: number } {
  let transaction: Transaction;
  try {
    transaction = new Transaction(challengeXdr, config.stellarNetworkPassphrase);
  } catch (err) {
    throw new Sep10Error(
      Sep10ErrorCode.MALFORMED_XDR,
      `Failed to parse challenge XDR: ${(err as Error).message}`,
    );
  }

  const serverKeypair = getServerKeypair();
  const serverPublicKey = serverKeypair.publicKey();

  // Source account must be the server account
  if (transaction.source !== serverPublicKey) {
    throw new Sep10Error(
      Sep10ErrorCode.WRONG_SOURCE,
      `Challenge source account ${transaction.source} is not the server account`,
    );
  }

  // Sequence number must be 0
  if (transaction.sequence !== '0') {
    throw new Sep10Error(
      Sep10ErrorCode.BAD_SEQUENCE,
      `Challenge sequence number must be 0, got ${transaction.sequence}`,
    );
  }

  // Time bounds are required
  if (!transaction.timeBounds) {
    throw new Sep10Error(
      Sep10ErrorCode.MISSING_TIMEBOUNDS,
      'Challenge transaction must have time bounds',
    );
  }

  const now = Math.floor(Date.now() / 1000);
  const minTime = Number(transaction.timeBounds.minTime);
  const maxTime = Number(transaction.timeBounds.maxTime);

  if (minTime > now + TIME_GRACE_WINDOW_SECONDS) {
    throw new Sep10Error(
      Sep10ErrorCode.FUTURE_MIN_TIME,
      `Challenge minTime ${minTime} is in the future`,
    );
  }

  if (maxTime < now) {
    throw new Sep10Error(
      Sep10ErrorCode.CHALLENGE_EXPIRED,
      `Challenge expired at ${maxTime}`,
    );
  }

  // Must have at least one operation
  if (transaction.operations.length === 0) {
    throw new Sep10Error(
      Sep10ErrorCode.NO_OPERATIONS,
      'Challenge transaction must have at least one operation',
    );
  }

  // First operation must be manageData
  const firstOp = transaction.operations[0];
  if (firstOp.type !== 'manageData') {
    throw new Sep10Error(
      Sep10ErrorCode.WRONG_OPERATION_TYPE,
      `First operation must be manageData, got ${firstOp.type}`,
    );
  }

  // Operation name must be 'scoutoff auth'
  if (firstOp.name !== 'scoutoff auth') {
    throw new Sep10Error(
      Sep10ErrorCode.WRONG_OPERATION_NAME,
      `Operation name must be 'scoutoff auth', got ${firstOp.name}`,
    );
  }

  // Nonce value must be present
  if (!firstOp.value) {
    throw new Sep10Error(
      Sep10ErrorCode.INVALID_NONCE,
      'Challenge operation is missing nonce value',
    );
  }

  // Operation source must be the client account
  if (firstOp.source !== clientAccount) {
    throw new Sep10Error(
      Sep10ErrorCode.MISSING_SOURCE_ACCOUNT,
      `Challenge operation source ${firstOp.source} does not match client account ${clientAccount}`,
    );
  }

  // Challenge must be signed by the server
  const serverSignature = transaction.signatures.find((sig) => {
    try {
      return serverKeypair.verify(transaction.hash(), sig.signature());
    } catch {
      return false;
    }
  });
  if (!serverSignature) {
    throw new Sep10Error(
      Sep10ErrorCode.NOT_SIGNED_BY_SERVER,
      'Challenge is not signed by the server',
    );
  }

  // Additional operations must be sourced by the server
  for (let i = 1; i < transaction.operations.length; i++) {
    const op = transaction.operations[i];
    if (op.source && op.source !== serverPublicKey) {
      throw new Sep10Error(
        Sep10ErrorCode.CLIENT_SOURCED_OPERATION,
        `Additional operation ${i} must be sourced by the server`,
      );
    }
  }

  // Replay protection: check nonce hasn't been consumed
  const nonce = firstOp.value.toString('base64');
  pruneConsumedChallengeNonces(now);
  if (consumedChallengeNonces.has(nonce)) {
    throw new Sep10Error(
      Sep10ErrorCode.ALREADY_USED,
      'Challenge has already been used',
    );
  }

  return { nonce, maxTime };
}

/**
 * Mark a challenge nonce as consumed (called after successful verification
 * and before issuing a token).
 */
export function consumeChallengeNonce(nonce: string, maxTime: number): void {
  consumedChallengeNonces.set(nonce, maxTime);
}

/**
 * Verify a client_domain operation and its signature.
 *
 * Returns the client_domain string if present and valid, or null if the
 * challenge has no client_domain operation.
 */
export async function verifyClientDomain(
  transaction: Transaction,
  fetchOptions: Partial<SafeFetchOptions> = {},
): Promise<string | null> {
  const clientDomainOp = transaction.operations.find(
    (op) => op.type === 'manageData' && op.name === CLIENT_DOMAIN_OP_NAME,
  );

  if (!clientDomainOp) {
    if (config.sep10ClientDomainRequired) {
      throw new Sep10Error(
        Sep10ErrorCode.CLIENT_DOMAIN_REQUIRED,
        'Challenge must include a client_domain operation',
      );
    }
    return null;
  }

  if (!clientDomainOp.value) {
    throw new Sep10Error(
      Sep10ErrorCode.INVALID_CLIENT_DOMAIN,
      'client_domain operation is missing value',
    );
  }

  const domain = normalizeClientDomain(clientDomainOp.value.toString('utf8'));
  const signingKey = await resolveClientDomainSigningKey(domain, fetchOptions);

  // Verify the challenge is signed by the client domain's signing key
  const clientKeypair = Keypair.fromPublicKey(signingKey);
  const clientSignature = transaction.signatures.find((sig) => {
    try {
      return clientKeypair.verify(transaction.hash(), sig.signature());
    } catch {
      return false;
    }
  });

  if (!clientSignature) {
    throw new Sep10Error(
      Sep10ErrorCode.MISSING_CLIENT_DOMAIN_SIGNATURE,
      `Challenge is not signed by the client domain signing key for ${domain}`,
    );
  }

  return domain;
}
