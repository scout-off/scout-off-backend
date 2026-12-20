/** Request-scoped read-your-writes routing for optional PostgreSQL replicas. */
import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { runWithRequestContext } from '../utils/requestContext';

const HKDF_INFO = 'read-after-v1';

function ttlMs(): number {
  return config.databaseReadAfterSeconds * 1000;
}

/**
 * Dedicated signing key for read-after markers. Prefers an explicit
 * READ_AFTER_SECRET; otherwise derives a key from the JWT secret via HKDF so
 * the JWT signing key is never reused directly for an unrelated purpose.
 */
function secret(): string {
  if (config.readAfterSecret) return config.readAfterSecret;
  const jwtSecret = config.jwtSecret;
  if (!jwtSecret) return '';
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(jwtSecret, 'utf8'), Buffer.alloc(0), Buffer.from(HKDF_INFO, 'utf8'), 32),
  ).toString('hex');
}
function signedAt(time: number): string {
  const digest = crypto.createHmac('sha256', secret()).update(String(time)).digest('hex');
  return `${time}.${digest}`;
}
export function verifyReadAfter(token: string | undefined, now = Date.now()): boolean {
  if (!token || !secret()) return false;
  const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(token);
  if (!match) return false;
  const time = Number(match[1]);
  if (time > now || now - time > ttlMs()) return false;
  const expected = Buffer.from(signedAt(time).split('.')[1], 'hex');
  const observed = Buffer.from(match[2], 'hex');
  return expected.length === observed.length && crypto.timingSafeEqual(expected, observed);
}
/** Call only from the Express request pipeline; background/indexer reads remain on primary. */
export function canReadReplica(): boolean {
  return requestContext.getStore()?.allowReplica === true;
}
function isSecureRequest(req: Request): boolean {
  return config.nodeEnv === 'production' || req.secure || req.get('X-Forwarded-Proto') === 'https';
}
export function readConsistencyMiddleware(req: Request, res: Response, next: NextFunction): void {
  const readOnly = req.method === 'GET' || req.method === 'HEAD';
  const header = req.get('X-Read-After');
  const cookie = /(?:^|;\s*)scout_read_after=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const marker = header ?? cookie;
  const allowReplica = readOnly && Boolean(secret()) && !verifyReadAfter(marker);
  if (!readOnly && secret()) {
    // Conservatively mark every mutating request, including failures. This may
    // force extra primary reads but never allows stale reads after a write.
    const value = signedAt(Date.now());
    res.setHeader('X-Read-After', value);
    const secure = isSecureRequest(req) ? '; Secure' : '';
    res.append(
      'Set-Cookie',
      `scout_read_after=${value}; Max-Age=${Math.ceil(ttlMs() / 1000)}; Path=/; HttpOnly; SameSite=Lax${secure}`,
    );
  }
  runWithRequestContext({ allowReplica }, next);
}
