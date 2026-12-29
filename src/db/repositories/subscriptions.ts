/**
 * Repository: scout subscriptions.
 *
 * Moved verbatim out of the 3,500-line `src/db/index.ts` barrel (#1535);
 * behaviour is unchanged. `src/db/index.ts` re-exports every symbol below.
 *
 * Driver status: fully on `getDriver()` (async) — works on both SQLite and PostgreSQL.
 */
import { getDriver, timedQueryAsync } from '../query';
import type { UnixSeconds } from '../../utils/time';

// ─── Subscription helpers ─────────────────────────────────────────────────────

export interface SubscriptionRow {
  id: number;
  scout_wallet: string;
  tier: string;
  /** Unix seconds. */
  expires_at: UnixSeconds;
  /** Unix seconds, or null while active. */
  cancelled_at: UnixSeconds | null;
  /** Unix seconds. */
  created_at: UnixSeconds;
  /** On-chain ledger sequence at which the subscription expires (null for API-only rows). */
  expiry_ledger?: number | null;
  /** Canonical Unix-seconds expiry derived from `expiry_ledger` (null for API-only rows). */
  subscription_expiry?: number | null;
}

/**
 * Canonical subscription projection consumed by status, dashboard, trial-offer
 * gating and webhook payloads. Built from the `subscriptions` table so that
 * event-derived (indexer) and API-derived (HTTP purchase) rows converge.
 */
export interface SubscriptionProjection {
  scout: string;
  tier: string;
  /** Unix seconds. */
  subscription_expiry: number;
  /** Ledger sequence expiry, when known. */
  expiry_ledger: number | null;
  active: boolean;
}

/**
 * Read the latest non-cancelled subscription for a scout as a canonical
 * projection. Returns null when the scout has no subscription row.
 */
export async function getSubscriptionProjection(
  scoutWallet: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<SubscriptionProjection | null> {
  const row = await getLatestSubscription(scoutWallet);
  if (!row) return null;
  const expiry = row.subscription_expiry ?? row.expires_at;
  return {
    scout: row.scout_wallet,
    tier: row.tier,
    subscription_expiry: expiry,
    expiry_ledger: row.expiry_ledger ?? null,
    active: expiry > nowSeconds,
  };
}

export async function getLatestSubscription(scoutWallet: string): Promise<SubscriptionRow | null> {
  const sql = `SELECT * FROM subscriptions WHERE scout_wallet = ? AND cancelled_at IS NULL ORDER BY expires_at DESC LIMIT 1`;
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get<SubscriptionRow>(sql, [scoutWallet])) ?? null,
  );
}

/**
 * Return all subscription rows for a scout (including cancelled), ordered newest-first.
 * Used by the payment history endpoint.
 */
export async function getSubscriptionsByScout(scoutWallet: string): Promise<SubscriptionRow[]> {
  const sql = `SELECT * FROM subscriptions WHERE scout_wallet = ? ORDER BY created_at DESC`;
  return timedQueryAsync(sql, () => getDriver().all<SubscriptionRow>(sql, [scoutWallet]));
}

export async function insertSubscription(p: {
  scout_wallet: string;
  tier: string;
  /** Unix seconds. */
  expires_at: number;
  created_at: number;
  expiry_ledger?: number | null;
  subscription_expiry?: number | null;
}): Promise<number> {
  const sql = `INSERT INTO subscriptions (scout_wallet, tier, expires_at, created_at, expiry_ledger, subscription_expiry) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`;
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [
      p.scout_wallet,
      p.tier,
      p.expires_at,
      p.created_at,
      p.expiry_ledger ?? null,
      p.subscription_expiry ?? null,
    ]);
    return info.lastId;
  });
}

/**
 * Upsert an event-derived subscription row keyed by (scout_wallet, expiry_ledger)
 * so that replaying the same `scout_subscribed` event is idempotent.
 * Stores both the ledger-sequence expiry and the derived Unix-seconds expiry.
 */
export async function upsertEventSubscription(p: {
  scout_wallet: string;
  tier: string;
  expiry_ledger: number;
  subscription_expiry: number;
  created_at: number;
}): Promise<number> {
  const existingSql = `SELECT id FROM subscriptions WHERE scout_wallet = ? AND expiry_ledger = ? LIMIT 1`;
  const existing = await timedQueryAsync(existingSql, () =>
    getDriver().get<{ id: number }>(existingSql, [p.scout_wallet, p.expiry_ledger]),
  );
  if (existing) {
    const updateSql = `UPDATE subscriptions SET tier = ?, expires_at = ?, subscription_expiry = ?, cancelled_at = NULL WHERE id = ?`;
    await timedQueryAsync(updateSql, () =>
      getDriver().run(updateSql, [p.tier, p.subscription_expiry, p.subscription_expiry, existing.id]),
    );
    return existing.id;
  }
  return insertSubscription({
    scout_wallet: p.scout_wallet,
    tier: p.tier,
    expires_at: p.subscription_expiry,
    created_at: p.created_at,
    expiry_ledger: p.expiry_ledger,
    subscription_expiry: p.subscription_expiry,
  });
}

export async function dbRenewSubscription(p: {
  id: number;
  tier: string;
  /** Unix seconds. */
  expires_at: number;
  expiry_ledger?: number | null;
  subscription_expiry?: number | null;
}): Promise<void> {
  const sql = `UPDATE subscriptions SET tier = ?, expires_at = ?, expiry_ledger = COALESCE(?, expiry_ledger), subscription_expiry = COALESCE(?, subscription_expiry) WHERE id = ?`;
  await timedQueryAsync(sql, () =>
    getDriver().run(sql, [
      p.tier,
      p.expires_at,
      p.expiry_ledger ?? null,
      p.subscription_expiry ?? null,
      p.id,
    ]),
  );
}

export async function dbCancelSubscription(p: { id: number; cancelled_at: UnixSeconds }): Promise<void> {
  const sql = `UPDATE subscriptions SET cancelled_at = ? WHERE id = ?`;
  await timedQueryAsync(sql, () => getDriver().run(sql, [p.cancelled_at, p.id]));
}

/**
 * Apply an on-chain `sub_cancelled` event to the scout's latest active
 * subscription: expire it at the event's ledger close time and mark it
 * cancelled. Returns the affected row id, or null when the scout has no
 * active subscription to cancel.
 */
export async function dbApplySubscriptionCancellation(p: {
  scout_wallet: string;
  cancelled_at: number;
}): Promise<number | null> {
  const latest = await getLatestSubscription(p.scout_wallet);
  if (!latest) return null;
  const sql = `UPDATE subscriptions SET expires_at = ?, cancelled_at = ? WHERE id = ?`;
  await timedQueryAsync(sql, () =>
    getDriver().run(sql, [p.cancelled_at, p.cancelled_at, latest.id]),
  );
  return latest.id;
}
