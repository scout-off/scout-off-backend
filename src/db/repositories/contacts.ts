/**
 * Repository: paid contact unlocks and unlock counts.
 *
 * Moved verbatim out of the 3,500-line `src/db/index.ts` barrel (#1535);
 * behaviour is unchanged. `src/db/index.ts` re-exports every symbol below.
 *
 * Driver status: fully on `getDriver()` (async) — works on both SQLite and PostgreSQL.
 */
import { getDriver, timedQueryAsync } from '../query';

// ─── Contact unlock helpers ───────────────────────────────────────────────────

export interface ContactUnlockRow {
  scout_wallet: string;
  player_id: string;
  tx_hash: string;
  unlocked_at: number;
}

export async function insertContactUnlock(p: {
  scout_wallet: string;
  player_id: string;
  tx_hash: string;
  unlocked_at: number;
}): Promise<void> {
  const sql = `INSERT INTO contact_unlocks (scout_wallet, player_id, tx_hash, unlocked_at) VALUES (?, ?, ?, ?) ON CONFLICT(scout_wallet, player_id) DO NOTHING`;
  await timedQueryAsync(sql, () =>
    getDriver().run(sql, [p.scout_wallet, p.player_id, p.tx_hash, p.unlocked_at]),
  );
}

export async function getContactUnlocksByScout(
  scoutWallet: string,
  limit?: number,
  offset?: number,
): Promise<ContactUnlockRow[]> {
  const hasLimit = typeof limit === 'number' && Number.isFinite(limit) && limit >= 0;
  const hasOffset = typeof offset === 'number' && Number.isFinite(offset) && offset > 0;
  if (!hasLimit && !hasOffset) {
    const sql = `SELECT * FROM contact_unlocks WHERE scout_wallet = ? ORDER BY unlocked_at DESC, player_id ASC`;
    return timedQueryAsync(sql, () => getDriver().all<ContactUnlockRow>(sql, [scoutWallet]));
  }
  const params: (string | number)[] = [scoutWallet];
  let sql = `SELECT * FROM contact_unlocks WHERE scout_wallet = ? ORDER BY unlocked_at DESC, player_id ASC`;
  if (hasLimit) {
    sql += ` LIMIT ?`;
    params.push(limit as number);
  }
  if (hasOffset) {
    // SQLite requires LIMIT before OFFSET; Postgres accepts OFFSET with LIMIT -1.
    if (!hasLimit) {
      sql += ` LIMIT -1`;
    }
    sql += ` OFFSET ?`;
    params.push(offset as number);
  }
  return timedQueryAsync(sql, () => getDriver().all<ContactUnlockRow>(sql, params));
}

export async function countContactUnlocksByScout(scoutWallet: string): Promise<number> {
  const sql = `SELECT COUNT(*) AS count FROM contact_unlocks WHERE scout_wallet = ?`;
  return timedQueryAsync(sql, async () => {
    const row = await getDriver().get<{ count: number | string }>(sql, [scoutWallet]);
    return Number(row?.count ?? 0);
  });
}

/**
 * Return all contact-unlock rows for a given player (i.e. every scout who has
 * unlocked that player's contact details). Used to fan out SSE notifications
 * when a player is deactivated.
 */
export async function getContactUnlocksByPlayer(playerId: string): Promise<ContactUnlockRow[]> {
  const sql = `SELECT * FROM contact_unlocks WHERE player_id = ? ORDER BY unlocked_at DESC`;
  return timedQueryAsync(sql, () => getDriver().all<ContactUnlockRow>(sql, [playerId]));
}

export async function hasContactUnlock(scoutWallet: string, playerId: string): Promise<boolean> {
  const sql = `SELECT 1 FROM contact_unlocks WHERE scout_wallet = ? AND player_id = ? LIMIT 1`;
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get(sql, [scoutWallet, playerId])) !== undefined,
  );
}
