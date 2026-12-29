/**
 * Repository: players, profile history, pending milestones, token registry and search.
 *
 * Moved verbatim out of the 3,500-line `src/db/index.ts` barrel (#1535);
 * behaviour is unchanged. `src/db/index.ts` re-exports every symbol below.
 *
 * Driver status: fully on `getDriver()` (async) — works on both SQLite and PostgreSQL.
 */
import { getDriver, timedQueryAsync } from '../query';
import config from '../../config';

// ─── Player table helpers ─────────────────────────────────────────────────────

export interface PlayerRow {
  player_id: string;
  on_chain_player_id: string | null;
  wallet: string;
  position: string | null;
  region: string | null;
  metadata_uri: string | null;
  progress_level: number;
  created_at: number | null;
  registered_at: number;
  is_active: number;
}

export interface ScoredPlayerRow extends PlayerRow {
  search_score: number;
}

export type PlayerSortBy = 'relevance' | 'tier' | 'region' | 'created_at';
export type PlayerSortOrder = 'asc' | 'desc';

/**
 * Allow-listed ORDER BY presets for `queryPlayers`. Callers pass one of these
 * keys; the repository maps it to a fixed SQL fragment so no caller-supplied
 * text ever reaches the `ORDER BY` clause.
 */
export type PlayerOrderBy = 'created_at_asc' | 'progress_level_desc_created_at_desc';

const PLAYER_ORDER_BY_SQL: Record<PlayerOrderBy, string> = {
  created_at_asc: 'created_at ASC',
  progress_level_desc_created_at_desc: 'progress_level DESC, created_at DESC',
};

export interface QueryPlayersOptions {
  region?: string;
  position?: string;
  minTier?: number;
  limit?: number;
  offset?: number;
  includeDeactivated?: boolean;
  sortBy?: PlayerSortBy;
  sortOrder?: PlayerSortOrder;
  cursor?: string | null;
  /** Allow-listed ordering preset. Defaults to `created_at_asc`. */
  orderBy?: PlayerOrderBy;
}

export interface PlayerProfileHistoryRow {
  id: number;
  metadata_uri: string;
  changed_at: number;
  tx_hash: string;
}

export async function insertPlayerProfileHistory(p: {
  player_id: string;
  metadata_uri: string;
  changed_at: number;
  tx_hash: string;
}): Promise<void> {
  const sql = `INSERT INTO player_profile_history (player_id, metadata_uri, changed_at, tx_hash)
       VALUES (?, ?, ?, ?)`;
  await timedQueryAsync(sql, () =>
    getDriver().run(sql, [p.player_id, p.metadata_uri, p.changed_at, p.tx_hash]),
  );
}

export async function getPlayerProfileHistory(
  playerId: string,
): Promise<PlayerProfileHistoryRow[]> {
  const sql = `SELECT id, metadata_uri, changed_at, tx_hash
       FROM player_profile_history
       WHERE player_id = ?
       ORDER BY changed_at DESC`;
  return timedQueryAsync(sql, () => getDriver().all<PlayerProfileHistoryRow>(sql, [playerId]));
}

/**
 * Returns all history rows for a player ordered oldest-first (ASC), with a
 * 1-based `version` number assigned by insertion order. The version number is
 * derived from the row's position in the ascending sequence so it is stable
 * even after rows are inserted concurrently.
 */
export async function getPlayerProfileHistoryVersioned(
  playerId: string,
): Promise<Array<PlayerProfileHistoryRow & { version: number }>> {
  const sql = `SELECT id, metadata_uri, changed_at, tx_hash
       FROM player_profile_history
       WHERE player_id = ?
       ORDER BY id ASC`;
  const rows = await timedQueryAsync(sql, () =>
    getDriver().all<PlayerProfileHistoryRow>(sql, [playerId]),
  );

  return rows.map((row, idx) => ({ ...row, version: idx + 1 }));
}

/**
 * Counts the number of history rows recorded for a player.
 */
export async function countPlayerProfileHistory(playerId: string): Promise<number> {
  const sql = `SELECT COUNT(*) AS count FROM player_profile_history WHERE player_id = ?`;
  const row = await timedQueryAsync(sql, () =>
    getDriver().get<{ count: number | string }>(sql, [playerId]),
  );
  return Number(row?.count ?? 0);
}

/**
 * Fetches a single history row by its 1-based version number (oldest = 1),
 * using the same deterministic ordering as `getPlayerProfileHistoryVersioned`
 * (ORDER BY id ASC) so version numbers stay stable.
 */
export async function getPlayerProfileHistoryVersion(
  playerId: string,
  version: number,
): Promise<(PlayerProfileHistoryRow & { version: number }) | null> {
  if (!Number.isInteger(version) || version < 1) return null;
  const sql = `SELECT id, metadata_uri, changed_at, tx_hash
       FROM player_profile_history
       WHERE player_id = ?
       ORDER BY id ASC
       LIMIT 1 OFFSET ?`;
  const row = await timedQueryAsync(sql, () =>
    getDriver().get<PlayerProfileHistoryRow>(sql, [playerId, version - 1]),
  );
  return row ? { ...row, version } : null;
}

/**
 * Fetches the two history rows needed to diff version N against version N-1
 * (oldest-first ordering, id tie-break). Returns them in ascending version
 * order; for version 1 only the single row is returned.
 */
export async function getPlayerProfileHistoryVersionPair(
  playerId: string,
  version: number,
): Promise<Array<PlayerProfileHistoryRow & { version: number }>> {
  if (!Number.isInteger(version) || version < 1) return [];
  const offset = version > 1 ? version - 2 : 0;
  const limit = version > 1 ? 2 : 1;
  const sql = `SELECT id, metadata_uri, changed_at, tx_hash
       FROM player_profile_history
       WHERE player_id = ?
       ORDER BY id ASC
       LIMIT ? OFFSET ?`;
  const rows = await timedQueryAsync(sql, () =>
    getDriver().all<PlayerProfileHistoryRow>(sql, [playerId, limit, offset]),
  );
  return rows.map((row, idx) => ({ ...row, version: offset + idx + 1 }));
}

export async function insertOrUpdatePlayer(p: {
  player_id: string;
  on_chain_player_id?: string | null;
  wallet: string;
  position?: string;
  region?: string;
  metadata_uri?: string;
  created_at?: number;
  registered_at?: number;
}): Promise<void> {
  const sql = `INSERT INTO players (player_id, on_chain_player_id, wallet, position, region, metadata_uri, created_at, registered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(player_id) DO UPDATE SET
         on_chain_player_id = COALESCE(excluded.on_chain_player_id, players.on_chain_player_id),
         wallet       = excluded.wallet,
         position     = excluded.position,
         region       = excluded.region,
         metadata_uri = excluded.metadata_uri`;
  await timedQueryAsync(sql, () =>
    getDriver().run(sql, [
      p.player_id,
      p.on_chain_player_id ?? null,
      p.wallet,
      p.position ?? null,
      p.region ?? null,
      p.metadata_uri ?? null,
      p.created_at ?? null,
      p.registered_at ?? 0,
    ]),
  );
}

/** @deprecated Use insertOrUpdatePlayer instead. Will be removed in next release. */
export const upsertPlayer = insertOrUpdatePlayer;

export async function updatePlayerProgress(playerId: string, level: number): Promise<void> {
  const sql = 'UPDATE players SET progress_level = ? WHERE player_id = ?';
  await timedQueryAsync(sql, () => getDriver().run(sql, [level, playerId]));
}

export interface ValidatorStatsRow {
  wallet: string;
  milestones_approved: number;
  milestones_rejected: number;
}

export async function incrementValidatorApproved(wallet: string): Promise<void> {
  const sql = `INSERT INTO validator_stats (wallet, milestones_approved, milestones_rejected)
               VALUES (?, 1, 0)
               ON CONFLICT(wallet) DO UPDATE SET milestones_approved = milestones_approved + 1`;
  await timedQueryAsync(sql, () => getDriver().run(sql, [wallet]));
}

export async function incrementValidatorRejected(wallet: string): Promise<void> {
  const sql = `INSERT INTO validator_stats (wallet, milestones_approved, milestones_rejected)
               VALUES (?, 0, 1)
               ON CONFLICT(wallet) DO UPDATE SET milestones_rejected = milestones_rejected + 1`;
  await timedQueryAsync(sql, () => getDriver().run(sql, [wallet]));
}

export async function getValidatorStats(wallet: string): Promise<ValidatorStatsRow | null> {
  const sql = 'SELECT * FROM validator_stats WHERE wallet = ?';
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get<ValidatorStatsRow>(sql, [wallet])) ?? null,
  );
}

// ─── Validator stats summary (admin + self-service) ───────────────────────────

export interface ValidatorStatsSummaryOptions {
  /** Inclusive lower bound (epoch ms) on the `created_at` of counted events. */
  fromMs?: number;
  /** Inclusive upper bound (epoch ms) on the `created_at` of counted events. */
  toMs?: number;
}

export interface ValidatorStatsSummary {
  /** Approvals in range, or the lifetime `validator_stats` total when no range is given. */
  milestones_approved: number;
  /** Rejections in range, or the lifetime `validator_stats` total when no range is given. */
  milestones_rejected: number;
  /** Milestones currently awaiting this validator's decision. */
  pending_assigned: number;
  /** Median submission→approval latency in whole seconds, or `null` when unknown. */
  median_approval_seconds: number | null;
  /** Epoch ms of the most recent approval/rejection event, or `null` when none. */
  last_action_at: number | null;
}

/**
 * Restricts a JSON field name to a plain identifier so it can be safely
 * interpolated into a SQL expression (values are still bound as parameters).
 */
function assertSafePayloadField(field: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) {
    throw new Error(`Invalid event payload field: ${field}`);
  }
}

/**
 * Dialect-portable expression that extracts a scalar JSON field from an
 * `events.payload` TEXT column — SQLite uses `json_extract` (JSON1), Postgres
 * uses the `->>` operator.
 */
function eventPayloadFieldExpr(column: string, field: string): string {
  assertSafePayloadField(field);
  return config.dbDriver === 'postgres'
    ? `${column}::json ->> '${field}'`
    : `json_extract(${column}, '$."${field}"')`;
}

/**
 * `(validator = ? OR validator_wallet = ?)` — matches how approvals and
 * rejections tag the acting validator in their event payloads.
 */
function validatorPayloadMatch(column: string): string {
  return `(${eventPayloadFieldExpr(column, 'validator')} = ? OR ${eventPayloadFieldExpr(column, 'validator_wallet')} = ?)`;
}

/** Builds an optional `AND <column> >= ?` / `<= ?` clause plus its bound params. */
function buildCreatedAtRange(
  column: string,
  fromMs?: number,
  toMs?: number,
): { sql: string; params: number[] } {
  const clauses: string[] = [];
  const params: number[] = [];
  if (fromMs !== undefined) {
    clauses.push(`${column} >= ?`);
    params.push(fromMs);
  }
  if (toMs !== undefined) {
    clauses.push(`${column} <= ?`);
    params.push(toMs);
  }
  return { sql: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params };
}

/**
 * Aggregated statistics for a single validator, shared by the admin
 * `GET /api/admin/validators/:wallet/stats` endpoint and the validator
 * self-service dashboard.
 *
 * Every metric is computed in SQL — there is no per-row iteration in JS — and
 * each query is portable across the SQLite and PostgreSQL drivers
 * (`json_extract` / `->>` and window functions are available on both).
 *
 * - `pending_assigned` counts rows currently in `pending_milestones`.
 * - `median_approval_seconds` pairs each `milestone_approved` event with the
 *   earliest matching `milestone_submitted` event (joined on `milestone_id`)
 *   and takes the SQL median of the per-approval latencies.  Duplicate
 *   submissions for the same milestone are collapsed to the earliest one so
 *   they cannot skew the median.
 *
 * When `fromMs`/`toMs` are supplied, the approval/rejection counts, the median
 * and `last_action_at` are restricted to events whose `created_at` falls in the
 * range; when they are omitted the lifetime counters in `validator_stats` are
 * used for the approval/rejection totals.
 */
export async function getValidatorStatsSummary(
  wallet: string,
  options: ValidatorStatsSummaryOptions = {},
): Promise<ValidatorStatsSummary> {
  const driver = getDriver();
  const { fromMs, toMs } = options;
  const hasRange = fromMs !== undefined || toMs !== undefined;

  const pendingSql = 'SELECT COUNT(*) AS count FROM pending_milestones WHERE validator_wallet = ?';
  const pendingRow = await timedQueryAsync(pendingSql, () =>
    driver.get<{ count: number | string }>(pendingSql, [wallet]),
  );
  const pending_assigned = Number(pendingRow?.count ?? 0);

  const range = buildCreatedAtRange('created_at', fromMs, toMs);
  const actionTypes = "type IN ('milestone_approved', 'milestone_rejected')";

  let milestones_approved = 0;
  let milestones_rejected = 0;

  if (hasRange) {
    // sql-injection-check-ignore: action types are hardcoded, JSON field names are identifier-validated, and values are bound via params.
    const countSql = `SELECT type, COUNT(*) AS count FROM events
                      WHERE ${actionTypes} AND ${validatorPayloadMatch('payload')}${range.sql}
                      GROUP BY type`;
    const rows = await timedQueryAsync(countSql, () =>
      driver.all<{ type: string; count: number | string }>(countSql, [
        wallet,
        wallet,
        ...range.params,
      ]),
    );
    for (const row of rows) {
      if (row.type === 'milestone_approved') milestones_approved = Number(row.count);
      else if (row.type === 'milestone_rejected') milestones_rejected = Number(row.count);
    }
  } else {
    const stats = await getValidatorStats(wallet);
    milestones_approved = Number(stats?.milestones_approved ?? 0);
    milestones_rejected = Number(stats?.milestones_rejected ?? 0);
  }

  // sql-injection-check-ignore: action types are hardcoded, JSON field names are identifier-validated, and values are bound via params.
  const lastSql = `SELECT MAX(created_at) AS last_at FROM events
                   WHERE ${actionTypes} AND ${validatorPayloadMatch('payload')}${range.sql}`;
  const lastRow = await timedQueryAsync(lastSql, () =>
    driver.get<{ last_at: number | string | null }>(lastSql, [wallet, wallet, ...range.params]),
  );
  const last_action_at = lastRow?.last_at != null ? Number(lastRow.last_at) : null;

  // Median submission→approval latency, computed entirely in SQL.  The
  // `submitted` CTE collapses duplicate submissions for the same milestone to
  // the earliest `created_at`; the `ranked` CTE numbers each latency so a
  // single AVG selects the middle row (odd count) or the mean of the two
  // middle rows (even count).
  const submittedKey = eventPayloadFieldExpr('payload', 'milestone_id');
  const approvedKey = eventPayloadFieldExpr('a.payload', 'milestone_id');
  const approvedRange = buildCreatedAtRange('a.created_at', fromMs, toMs);
  // sql-injection-check-ignore: JSON field names are identifier-validated and all values are bound via params.
  const medianSql = `
    WITH submitted AS (
      SELECT ${submittedKey} AS milestone_id, MIN(created_at) AS submitted_at
      FROM events
      WHERE type = 'milestone_submitted' AND created_at IS NOT NULL
      GROUP BY ${submittedKey}
    ),
    latencies AS (
      SELECT (a.created_at - submitted.submitted_at) / 1000.0 AS latency
      FROM events a
      JOIN submitted ON submitted.milestone_id = ${approvedKey}
      WHERE a.type = 'milestone_approved'
        AND a.created_at IS NOT NULL
        AND a.created_at >= submitted.submitted_at
        AND ${validatorPayloadMatch('a.payload')}${approvedRange.sql}
    ),
    ranked AS (
      SELECT latency,
             ROW_NUMBER() OVER (ORDER BY latency) AS rn,
             COUNT(*) OVER () AS cnt
      FROM latencies
    )
    SELECT AVG(latency) AS median
    FROM ranked
    WHERE rn IN ((cnt + 1) / 2, (cnt + 2) / 2)`;
  const medianRow = await timedQueryAsync(medianSql, () =>
    driver.get<{ median: number | string | null }>(medianSql, [
      wallet,
      wallet,
      ...approvedRange.params,
    ]),
  );
  const median_approval_seconds =
    medianRow?.median != null ? Math.round(Number(medianRow.median)) : null;

  return {
    milestones_approved,
    milestones_rejected,
    pending_assigned,
    median_approval_seconds,
    last_action_at,
  };
}

export interface PendingMilestoneRow {
  milestone_id: string;
  player_id: string;
  validator_wallet: string;
  milestone_type: string;
  evidence_uri: string;
  submitted_at: number;
}

export async function insertPendingMilestone(
  milestoneId: string,
  playerId: string,
  validatorWallet: string,
  milestoneType: string,
  evidenceUri: string,
  submittedAt: number,
): Promise<void> {
  const sql = `INSERT INTO pending_milestones
               (milestone_id, player_id, validator_wallet, milestone_type, evidence_uri, submitted_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (milestone_id) DO NOTHING`;
  await timedQueryAsync(sql, () =>
    getDriver().run(sql, [
      milestoneId,
      playerId,
      validatorWallet,
      milestoneType,
      evidenceUri,
      submittedAt,
    ]),
  );
}

export async function removePendingMilestone(milestoneId: string): Promise<void> {
  const sql = 'DELETE FROM pending_milestones WHERE milestone_id = ?';
  await timedQueryAsync(sql, () => getDriver().run(sql, [milestoneId]));
}

/**
 * Cancel (delete) all pending milestones for a given player.
 * Returns the number of rows removed.
 */
export async function cancelPendingMilestonesForPlayer(playerId: string): Promise<number> {
  const sql = 'DELETE FROM pending_milestones WHERE player_id = ?';
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [playerId]);
    return info.changes;
  });
}

export interface GetPendingMilestonesOptions {
  validatorWallet?: string;
  position?: string;
  region?: string;
  playerId?: string;
  /** Inclusive lower bound on pm.submitted_at (Unix seconds). */
  submittedAfter?: number;
  /** Inclusive upper bound on pm.submitted_at (Unix seconds). */
  submittedBefore?: number;
  page?: number;
  pageSize?: number;
}

export async function getPendingMilestones(
  options: GetPendingMilestonesOptions,
): Promise<{ data: PendingMilestoneRow[]; total: number }> {
  const driver = getDriver();
  // We need to join with players to filter by position and region
  const whereConditions: string[] = [];
  const params: (string | number)[] = [];

  if (options.validatorWallet) {
    whereConditions.push('pm.validator_wallet = ?');
    params.push(options.validatorWallet);
  }
  if (options.position) {
    whereConditions.push('p.position = ?');
    params.push(options.position);
  }
  if (options.region) {
    whereConditions.push('p.region = ?');
    params.push(options.region);
  }
  if (options.playerId) {
    whereConditions.push('pm.player_id = ?');
    params.push(options.playerId);
  }
  if (options.submittedAfter !== undefined) {
    whereConditions.push('pm.submitted_at >= ?');
    params.push(options.submittedAfter);
  }
  if (options.submittedBefore !== undefined) {
    whereConditions.push('pm.submitted_at <= ?');
    params.push(options.submittedBefore);
  }

  const whereClause = whereConditions.length > 0 ? 'WHERE ' + whereConditions.join(' AND ') : '';

  // Get total count
  // sql-injection-check-ignore: `whereClause` is built from hardcoded `col = ?` conditions; values are bound via params.
  const countSql = `SELECT COUNT(*) AS total FROM pending_milestones pm
                    LEFT JOIN players p ON pm.player_id = p.player_id
                    ${whereClause}`;
  const countRow = await timedQueryAsync(countSql, () =>
    driver.get<{ total: number }>(countSql, params),
  );
  const total = Number(countRow?.total ?? 0);

  // Get paginated data
  const page = options.page || 1;
  const pageSize = options.pageSize || 20;
  const offset = (page - 1) * pageSize;
  // sql-injection-check-ignore: `whereClause` is built from hardcoded `col = ?` conditions; values are bound via params.
  const dataSql = `SELECT pm.* FROM pending_milestones pm
                   LEFT JOIN players p ON pm.player_id = p.player_id
                   ${whereClause}
                   ORDER BY pm.submitted_at DESC
                   LIMIT ? OFFSET ?`;
  const data = await timedQueryAsync(dataSql, () =>
    driver.all<PendingMilestoneRow>(dataSql, [...params, pageSize, offset]),
  );

  return { data, total };
}

export async function getPlayerById(playerId: string): Promise<PlayerRow | null> {
  const sql = 'SELECT * FROM players WHERE player_id = ?';
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get<PlayerRow>(sql, [playerId])) ?? null,
  );
}

export async function getPlayerByWallet(wallet: string): Promise<PlayerRow | null> {
  const sql = 'SELECT * FROM players WHERE wallet = ?';
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get<PlayerRow>(sql, [wallet])) ?? null,
  );
}

export async function getPlayerByOnChainId(onChainPlayerId: string): Promise<PlayerRow | null> {
  const sql = 'SELECT * FROM players WHERE on_chain_player_id = ?';
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get<PlayerRow>(sql, [onChainPlayerId])) ?? null,
  );
}

export async function getPlayersMissingOnChainId(
  afterPlayerId: string,
  limit: number,
): Promise<PlayerRow[]> {
  const sql = `SELECT * FROM players
               WHERE on_chain_player_id IS NULL AND player_id > ?
               ORDER BY player_id LIMIT ?`;
  return timedQueryAsync(sql, () => getDriver().all<PlayerRow>(sql, [afterPlayerId, limit]));
}

export async function setPlayerOnChainId(playerId: string, onChainPlayerId: string): Promise<void> {
  const sql = `UPDATE players SET on_chain_player_id = ?
               WHERE player_id = ? AND (on_chain_player_id IS NULL OR on_chain_player_id = ?)`;
  await timedQueryAsync(sql, () =>
    getDriver().run(sql, [onChainPlayerId, playerId, onChainPlayerId]),
  );
  const player = await getPlayerById(playerId);
  if (!player || player.on_chain_player_id !== onChainPlayerId) {
    throw new Error(`Player ${playerId} already has a different on-chain ID mapping`);
  }
}

// ─── Player token registry ───────────────────────────────────────────────────

export interface PlayerTokenHolderRow {
  holder_wallet: string;
  token_balance: number | string;
}

export interface PlayerTokenInventory {
  totalSupply: number;
  soldTokens: number;
  holders: Array<{ holder: string; tokens: number }>;
}

export type PlayerTokenPurchaseResult =
  | { status: 'not_found' }
  | { status: 'exhausted'; remaining: number }
  | { status: 'purchased'; newBalance: number };

export async function seedPlayerTokenSupply(playerId: string, totalSupply: number): Promise<void> {
  const sql = `INSERT INTO player_token_supply (player_id, total_supply)
               VALUES (?, ?)
               ON CONFLICT(player_id) DO UPDATE SET total_supply = excluded.total_supply`;
  await timedQueryAsync(sql, () => getDriver().run(sql, [playerId, totalSupply]));
}

export async function getPlayerTokenInventory(
  playerId: string,
): Promise<PlayerTokenInventory | null> {
  const supplySql = 'SELECT total_supply FROM player_token_supply WHERE player_id = ?';
  const supply = await timedQueryAsync(supplySql, () =>
    getDriver().get<{ total_supply: number | string }>(supplySql, [playerId]),
  );
  if (!supply) return null;

  const holdersSql = `SELECT holder_wallet, token_balance
                      FROM player_token_balances
                      WHERE player_id = ?
                      ORDER BY holder_wallet`;
  const rows = await timedQueryAsync(holdersSql, () =>
    getDriver().all<PlayerTokenHolderRow>(holdersSql, [playerId]),
  );
  const holders = rows.map((row) => ({
    holder: row.holder_wallet,
    tokens: Number(row.token_balance),
  }));

  return {
    totalSupply: Number(supply.total_supply),
    soldTokens: holders.reduce((total, row) => total + row.tokens, 0),
    holders,
  };
}

export async function purchasePlayerTokens(
  playerId: string,
  buyerWallet: string,
  amount: number,
): Promise<PlayerTokenPurchaseResult> {
  return getDriver().transaction(async (tx) => {
    await tx.lockForWrite(`player-token:${playerId}`);

    const supply = await tx.get<{ total_supply: number | string }>(
      'SELECT total_supply FROM player_token_supply WHERE player_id = ?',
      [playerId],
    );
    if (!supply) return { status: 'not_found' };

    const sold = await tx.value<number | string>(
      'SELECT COALESCE(SUM(token_balance), 0) FROM player_token_balances WHERE player_id = ?',
      [playerId],
    );
    const remaining = Number(supply.total_supply) - Number(sold ?? 0);
    if (amount > remaining) return { status: 'exhausted', remaining };

    const balanceSql = `INSERT INTO player_token_balances (player_id, holder_wallet, token_balance)
                        VALUES (?, ?, ?)
                        ON CONFLICT(player_id, holder_wallet) DO UPDATE
                        SET token_balance = player_token_balances.token_balance + excluded.token_balance`;
    await tx.run(balanceSql, [playerId, buyerWallet, amount]);

    const balance = await tx.value<number | string>(
      'SELECT token_balance FROM player_token_balances WHERE player_id = ? AND holder_wallet = ?',
      [playerId, buyerWallet],
    );
    return { status: 'purchased', newBalance: Number(balance) };
  });
}

export async function resetPlayerTokenRegistry(): Promise<void> {
  await getDriver().transaction(async (tx) => {
    await tx.run('DELETE FROM player_token_balances');
    await tx.run('DELETE FROM player_token_supply');
  });
}

export async function deactivatePlayer(playerId: string): Promise<void> {
  const sql = 'UPDATE players SET is_active = 0 WHERE player_id = ?';
  await timedQueryAsync(sql, () => getDriver().run(sql, [playerId]));
}

/** Deactivate a player and persist a human-readable reason. */
export async function deactivatePlayerWithReason(playerId: string, reason: string): Promise<void> {
  const sql = 'UPDATE players SET is_active = 0, deactivation_reason = ? WHERE player_id = ?';
  await timedQueryAsync(sql, () => getDriver().run(sql, [reason, playerId]));
}

export async function reactivatePlayer(playerId: string): Promise<void> {
  const sql = 'UPDATE players SET is_active = 1 WHERE player_id = ?';
  await timedQueryAsync(sql, () => getDriver().run(sql, [playerId]));
}

/** Clear deactivation state and reason on reactivation. */
export async function reactivatePlayerWithReason(playerId: string): Promise<void> {
  const sql = 'UPDATE players SET is_active = 1, deactivation_reason = NULL WHERE player_id = ?';
  await timedQueryAsync(sql, () => getDriver().run(sql, [playerId]));
}

function buildPlayerWhereClause(opts: QueryPlayersOptions): {
  where: string;
  params: (string | number)[];
} {
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (opts.region) {
    conditions.push('region = ?');
    params.push(opts.region);
  }
  if (opts.position) {
    conditions.push('position = ?');
    params.push(opts.position);
  }
  if (opts.minTier !== undefined) {
    conditions.push('progress_level >= ?');
    params.push(opts.minTier);
  }
  if (!opts.includeDeactivated) {
    conditions.push('is_active = 1');
  }

  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  return { where, params };
}

export async function queryPlayers(opts: QueryPlayersOptions): Promise<PlayerRow[]> {
  const { where, params } = buildPlayerWhereClause(opts);
  const limit = opts.limit ?? 20;
  const offset = opts.offset ?? 0;
  // When no explicit sort/cursor/orderBy is requested, keep the historical
  // `created_at ASC` ordering used by the player list endpoint.
  if (!opts.sortBy && !opts.cursor && !opts.orderBy) {
    // sql-injection-check-ignore: `where` is built from hardcoded `col = ?` conditions; values are bound via params.
    const sql = `SELECT * FROM players ${where} ORDER BY created_at ASC LIMIT ? OFFSET ?`;
    return timedQueryAsync(sql, () => getDriver().all<PlayerRow>(sql, [...params, limit, offset]));
  }

  if (opts.sortBy || opts.cursor) {
    const sortBy = opts.sortBy ?? 'created_at';
    const sortOrder = opts.sortOrder ?? 'asc';

    const result = await searchPlayers({
      region: opts.region,
      position: opts.position,
      minTier: opts.minTier,
      includeDeactivated: opts.includeDeactivated,
      limit,
      offset,
      sortBy,
      sortOrder,
      cursor: opts.cursor ?? null,
    });
    return result.data;
  }

  // Map the allow-listed key to a fixed SQL fragment; unknown values fall back to the default.
  const orderBySql =
    PLAYER_ORDER_BY_SQL[opts.orderBy ?? 'created_at_asc'] ?? PLAYER_ORDER_BY_SQL.created_at_asc;
  // sql-injection-check-ignore: `where` is built from hardcoded `col = ?` conditions; `orderBySql` is drawn from a fixed allow-list; values are bound via params.
  const sql = `SELECT * FROM players ${where} ORDER BY ${orderBySql} LIMIT ? OFFSET ?`;
  return timedQueryAsync(sql, () => getDriver().all<PlayerRow>(sql, [...params, limit, offset]));
}

/** Fetch players by id in one query. Unknown ids are simply absent from the result. */
export async function queryPlayersByIds(playerIds: string[]): Promise<PlayerRow[]> {
  if (playerIds.length === 0) return [];
  const placeholders = playerIds.map(() => '?').join(', ');
  // sql-injection-check-ignore: only generated `?` placeholders are interpolated; values are bound via params.
  const sql = `SELECT * FROM players WHERE player_id IN (${placeholders})`;
  return timedQueryAsync(sql, () => getDriver().all<PlayerRow>(sql, playerIds));
}

/**
 * Returns active players ordered by tier (`progress_level DESC`) then recency
 * (`created_at DESC`). Thin wrapper over `queryPlayers` with the allow-listed
 * ordering preset, used as the recommendations fallback for new scouts.
 */
export async function queryTopPlayersByTier(limit: number, offset = 0): Promise<PlayerRow[]> {
  return queryPlayers({
    limit,
    offset,
    orderBy: 'progress_level_desc_created_at_desc',
  });
}

export async function countPlayers(
  opts: Omit<QueryPlayersOptions, 'limit' | 'offset'>,
): Promise<number> {
  const { where, params } = buildPlayerWhereClause(opts);
  // sql-injection-check-ignore: `where` is built from hardcoded `col = ?` conditions; values are bound via params.
  const sql = `SELECT COUNT(*) as count FROM players ${where}`;
  return timedQueryAsync(sql, async () => {
    const row = await getDriver().get<{ count: number | string }>(sql, params);
    return Number(row?.count ?? 0);
  });
}

// ─── Player search ranking & cursor pagination (#577) ─────────────────────────

export interface SearchPlayersOptions {
  region?: string;
  position?: string;
  minTier?: number;
  limit?: number;
  offset?: number;
  sortBy?: PlayerSortBy;
  sortOrder?: PlayerSortOrder;
  cursor?: string | null;
  includeDeactivated?: boolean;
}

export interface SearchPlayersResult {
  data: PlayerRow[];
  nextCursor: string | null;
}

export function encodeCursor(values: (string | number)[]): string {
  return Buffer.from(JSON.stringify(values)).toString('base64');
}

export function decodeCursor(cursor: string): (string | number)[] | null {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8'));
    return Array.isArray(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export async function searchPlayers(opts: SearchPlayersOptions): Promise<SearchPlayersResult> {
  const driver = getDriver();
  const sortBy = opts.sortBy ?? 'relevance';
  const sortOrder = opts.sortOrder ?? 'desc';
  const direction = sortOrder === 'asc' ? 'ASC' : 'DESC';
  const limit = opts.limit ?? 20;

  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (opts.region) {
    conditions.push('region = ?');
    params.push(opts.region);
  }
  if (opts.position) {
    conditions.push('position = ?');
    params.push(opts.position);
  }
  if (opts.minTier !== undefined) {
    conditions.push('progress_level >= ?');
    params.push(opts.minTier);
  }
  if (!opts.includeDeactivated) {
    conditions.push('is_active = 1');
  }

  const baseWhere = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';

  const useCursor = !!opts.cursor;

  if (sortBy === 'relevance') {
    let cursorWhere = '';
    const cursorParams: (string | number)[] = [];
    const offsetClause = !useCursor && opts.offset ? `OFFSET ${opts.offset}` : '';

    if (useCursor) {
      const decoded = decodeCursor(opts.cursor as string);
      if (decoded && decoded.length >= 2) {
        const op = sortOrder === 'asc' ? '>' : '<';
        cursorWhere = `AND (search_score, player_id) ${op} (?, ?)`;
        cursorParams.push(decoded[0] as number, decoded[1] as string);
      }
    }

    const fetchLimit = useCursor ? limit + 1 : limit;
    // sql-injection-check-ignore: baseWhere/cursorWhere use `?` placeholders for values; offsetClause embeds a validated number.
    const sql = `WITH scored AS (
      SELECT *,
        (CAST(progress_level AS REAL) * 10.0) +
        (CASE WHEN registered_at > 0 THEN 5.0 ELSE 0.0 END) AS search_score
      FROM players
      ${baseWhere}
    )
    SELECT * FROM scored
    ${cursorWhere}
    ORDER BY search_score ${direction}, player_id ASC
    LIMIT ? ${offsetClause}`;

    const allParams = [...params, ...cursorParams, fetchLimit];
    const rows = await timedQueryAsync(sql, () => driver.all<ScoredPlayerRow>(sql, allParams));

    if (useCursor) {
      return processCursorResults(rows, limit, sortBy, sortOrder);
    }
    return { data: rows as PlayerRow[], nextCursor: null };
  }

  let orderColumn: string;
  switch (sortBy) {
    case 'tier':
      orderColumn = 'progress_level';
      break;
    case 'region':
      orderColumn = 'region';
      break;
    case 'created_at':
      orderColumn = 'registered_at';
      break;
    default:
      orderColumn = 'registered_at';
  }

  let cursorWhere = '';
  const cursorParams: (string | number)[] = [];
  const offsetClause = !useCursor && opts.offset ? `OFFSET ${opts.offset}` : '';

  if (useCursor) {
    const decoded = decodeCursor(opts.cursor as string);
    if (decoded && decoded.length >= 2) {
      const lastVal = decoded[0] as string | number;
      const lastPlayerId = decoded[1] as string;
      const op = direction === 'ASC' ? '>' : '<';
      cursorWhere = `AND (${orderColumn}, player_id) ${op} (?, ?)`;
      cursorParams.push(lastVal, lastPlayerId);
    }
  }

  const fetchLimit = useCursor ? limit + 1 : limit;
  // sql-injection-check-ignore: baseWhere/cursorWhere use `?` placeholders for values; orderColumn/direction are drawn from fixed enums; offsetClause embeds a validated number.
  const sql = `SELECT * FROM players ${baseWhere} ${cursorWhere} ORDER BY ${orderColumn} ${direction}, player_id ASC LIMIT ? ${offsetClause}`;
  const allParams = [...params, ...cursorParams, fetchLimit];
  const rows = await timedQueryAsync(sql, () => driver.all<PlayerRow>(sql, allParams));

  if (useCursor) {
    return processCursorResults(rows, limit, sortBy, sortOrder);
  }
  return { data: rows as PlayerRow[], nextCursor: null };
}

function processCursorResults(
  rows: (PlayerRow | ScoredPlayerRow)[],
  limit: number,
  sortBy: string,
  _sortOrder: string,
): SearchPlayersResult {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;

  let nextCursor: string | null = null;
  if (hasMore && data.length > 0) {
    const last = data[data.length - 1];
    if (sortBy === 'relevance') {
      const scored = last as ScoredPlayerRow;
      nextCursor = encodeCursor([scored.search_score, scored.player_id]);
    } else {
      let lastVal: string | number;
      switch (sortBy) {
        case 'tier':
          lastVal = last.progress_level;
          break;
        case 'region':
          lastVal = last.region ?? '';
          break;
        case 'created_at':
          lastVal = last.registered_at;
          break;
        default:
          lastVal = last.registered_at;
      }
      nextCursor = encodeCursor([lastVal, last.player_id]);
    }
  }

  return { data, nextCursor };
}
