/**
 * Last known paused state per contract (#2032).
 *
 * The on-chain `pause` event is authoritative: the indexer writes it through
 * `upsertContractState`. The admin pause endpoints also record the state
 * optimistically (`setContractPaused`) so clients see it before the event is
 * indexed.
 */
import { getDriver, timedQueryAsync } from '../db';

export interface ContractState {
  contractId: string;
  paused: boolean;
  /** Ledger of the confirming event, or null while only set optimistically. */
  changedLedger: number | null;
  /** ISO-8601 time of the last change. */
  changedAt: string;
}

interface ContractStateRow {
  contract_id: string;
  paused: number;
  changed_ledger: number | string | null;
  changed_at: number | string;
}

function toContractState(row: ContractStateRow): ContractState {
  return {
    contractId: row.contract_id,
    paused: Number(row.paused) === 1,
    changedLedger: row.changed_ledger === null ? null : Number(row.changed_ledger),
    changedAt: new Date(Number(row.changed_at)).toISOString(),
  };
}

export async function getContractState(contractId: string): Promise<ContractState | null> {
  const sql = 'SELECT * FROM contract_state WHERE contract_id = ?';
  return timedQueryAsync(sql, async () => {
    const row = await getDriver().get<ContractStateRow>(sql, [contractId]);
    return row ? toContractState(row) : null;
  });
}

export async function getContractPausedStates(): Promise<ContractState[]> {
  const sql = 'SELECT * FROM contract_state ORDER BY contract_id';
  return timedQueryAsync(sql, async () =>
    (await getDriver().all<ContractStateRow>(sql)).map(toContractState),
  );
}

/** Apply an on-chain `pause` event. Events older than the stored ledger are ignored. */
export async function upsertContractState(p: {
  contract_id: string;
  paused: boolean;
  changed_ledger: number;
  /** Unix milliseconds. */
  changed_at: number;
}): Promise<void> {
  const sql = `
    INSERT INTO contract_state (contract_id, paused, changed_ledger, changed_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (contract_id) DO UPDATE SET
      paused = excluded.paused,
      changed_ledger = excluded.changed_ledger,
      changed_at = excluded.changed_at
    WHERE contract_state.changed_ledger IS NULL
       OR excluded.changed_ledger >= contract_state.changed_ledger
  `;
  await timedQueryAsync(sql, () =>
    getDriver().run(sql, [p.contract_id, p.paused ? 1 : 0, p.changed_ledger, p.changed_at]),
  );
}

/** Record a pause/unpause submitted by this backend, ahead of its on-chain event. */
export async function setContractPaused(contractId: string, paused: boolean): Promise<void> {
  const sql = `
    INSERT INTO contract_state (contract_id, paused, changed_ledger, changed_at)
    VALUES (?, ?, NULL, ?)
    ON CONFLICT (contract_id) DO UPDATE SET
      paused = excluded.paused,
      changed_at = excluded.changed_at
  `;
  await timedQueryAsync(sql, () => getDriver().run(sql, [contractId, paused ? 1 : 0, Date.now()]));
}
