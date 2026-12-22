/**
 * IPFS CID validation helper.
 * Supports CIDv0 (base58, starts with Qm, 46 chars) and
 * CIDv1 (base32/base58/base64, starts with 'b', 'z', or 'f').
 */

import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { base58btc } from 'multiformats/bases/base58';
import { base32 } from 'multiformats/bases/base32';
import { base64 } from 'multiformats/bases/base64';
import { base16 } from 'multiformats/bases/base16';
import { identity } from 'multiformats/hashes/identity';

// CIDv0: Base58-encoded SHA2-256 multihash — always starts with "Qm" and is 46 chars
const CID_V0_REGEX = /^Qm[1-9A-HJ-NP-Za-km-z]{44}$/;

// CIDv1: multibase-prefixed (base32 "b", base58btc "z", base64 "f", etc.)
// Relaxed pattern: multibase prefix followed by at least 10 base-encoded chars
const CID_V1_REGEX = /^[bBzZfFuU][2-7A-Za-z0-9+/]{10,}$/;

/** Matches both CIDv0 and CIDv1 formats */
export const CID_REGEX = new RegExp(`(${CID_V0_REGEX.source})|(${CID_V1_REGEX.source})`);

/**
 * Returns true if the given string is a valid IPFS CID (v0 or v1).
 */
export function isValidCid(cid: string): boolean {
  if (typeof cid !== 'string') return false;
  return CID_V0_REGEX.test(cid) || CID_V1_REGEX.test(cid);
}

/** Result of verifying content bytes against an IPFS CID. */
export interface CidVerificationResult {
  /** True when the CID parses and its multihash digest matches the content. */
  valid: boolean;
  /** Machine-readable reason when `valid` is false. */
  reason?:
    | 'invalid_cid'
    | 'unsupported_hash'
    | 'digest_mismatch'
    | 'invalid_content';
  /** Human-readable explanation suitable for logs and API errors. */
  message?: string;
  /** Hex-encoded digest extracted from the CID, when available. */
  expectedDigestHex?: string;
  /** Hex-encoded SHA-256 digest computed from the content, when available. */
  actualDigestHex?: string;
}

/**
 * Parses a CID string (v0 or v1) into a multiformats CID object.
 * Returns null when the string is not a valid CID.
 */
export function parseCid(cid: string): CID | null {
  if (typeof cid !== 'string' || cid.length === 0) return null;

  // CIDv0 is bare base58btc without a multibase prefix.
  if (CID_V0_REGEX.test(cid)) {
    try {
      return CID.parse(cid, base58btc);
    } catch {
      return null;
    }
  }

  if (!CID_V1_REGEX.test(cid)) return null;

  const prefix = cid[0];
  const decoder =
    prefix === 'b' || prefix === 'B'
      ? base32
      : prefix === 'z' || prefix === 'Z'
        ? base58btc
        : prefix === 'f' || prefix === 'F'
          ? base16
          : prefix === 'u' || prefix === 'U'
            ? base64
            : null;

  if (!decoder) return null;

  try {
    return CID.parse(cid, decoder);
  } catch {
    return null;
  }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Verifies that the multihash digest embedded in an IPFS CID matches the
 * SHA-256 digest of the supplied content bytes.
 *
 * Supports CIDv0 (always sha2-256) and CIDv1 with sha2-256 or identity
 * multihashes. Any other hash algorithm is reported as `unsupported_hash`.
 */
export async function verifyCidContent(
  cid: string,
  content: Uint8Array,
): Promise<CidVerificationResult> {
  if (!(content instanceof Uint8Array)) {
    return {
      valid: false,
      reason: 'invalid_content',
      message: 'Content must be provided as a Uint8Array.',
    };
  }

  const parsed = parseCid(cid);
  if (!parsed) {
    return {
      valid: false,
      reason: 'invalid_cid',
      message: `Invalid IPFS CID: ${cid}`,
    };
  }

  const expectedDigest = parsed.multihash.digest;
  const expectedDigestHex = toHex(expectedDigest);

  // Identity multihash: the digest is the content itself.
  if (parsed.multihash.code === identity.code) {
    const actualDigestHex = toHex(content);
    if (bytesEqual(expectedDigest, content)) {
      return { valid: true, expectedDigestHex, actualDigestHex };
    }
    return {
      valid: false,
      reason: 'digest_mismatch',
      message: 'CID identity digest does not match the content bytes.',
      expectedDigestHex,
      actualDigestHex,
    };
  }

  // sha2-256 is the only hash algorithm we can verify against fetched bytes.
  if (parsed.multihash.code !== sha256.code) {
    return {
      valid: false,
      reason: 'unsupported_hash',
      message: `Unsupported multihash algorithm code: ${parsed.multihash.code}`,
      expectedDigestHex,
    };
  }

  const actualDigest = (await sha256.digest(content)).digest;
  const actualDigestHex = toHex(actualDigest);

  if (bytesEqual(expectedDigest, actualDigest)) {
    return { valid: true, expectedDigestHex, actualDigestHex };
  }

  return {
    valid: false,
    reason: 'digest_mismatch',
    message: 'CID multihash digest does not match the SHA-256 of the content.',
    expectedDigestHex,
    actualDigestHex,
  };
}

/**
 * Extracts the hex-encoded multihash digest from a CID string.
 * Returns null when the CID cannot be parsed.
 */
export function extractCidDigestHex(cid: string): string | null {
  const parsed = parseCid(cid);
  if (!parsed) return null;
  return toHex(parsed.multihash.digest);
}