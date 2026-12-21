import { Pool } from 'pg';
import { getDatabase } from '../../db/database';
import { logger } from '../../utils/logger';

export interface UnprocessedEvent {
  id: number;
  contract_id: string;
  event_type: string;
  tx_hash: string;
  ledger: number;
  event_index: number;
  raw_event: string;
  error_message: string;
  retry_count: number;
  created_at: string;
  processed_at: string | null;
  ledger_close_time: string | null;
  tx_application_order: number | null;
}

export interface RecordUnappliedEventInput {
  contractId: string;
  eventType: string;
  txHash: string;
  ledger: number;
  eventIndex: number;
  rawEvent: unknown;
  errorMessage: string;
  ledgerCloseTime?: string | null;
  txApplicationOrder?: number | null;
}

export async function recordUnappliedEvent(
  input: RecordUnappliedEventInput,
  pool?: Pool
): Promise<void> {
  const db = pool ?? getDatabase();
  const rawEvent = JSON.stringify(input.rawEvent);
  const ledgerCloseTime = input.ledgerCloseTime ?? null;
  const txApplicationOrder = input.txApplicationOrder ?? null;

  try {
    await db.query(
      `INSERT INTO indexer_unprocessed_events
         (contract_id, event_type, tx_hash, ledger, event_index, raw_event, error_message, ledger_close_time, tx_application_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        input.contractId,
        input.eventType,
        input.txHash,
        input.ledger,
        input.eventIndex,
        rawEvent,
        input.errorMessage,
        ledgerCloseTime,
        txApplicationOrder,
      ]
    );
  } catch (error) {
    logger.error('Failed to record unapplied event', {
      error: error instanceof Error ? error.message : String(error),
      contractId: input.contractId,
      txHash: input.txHash,
      ledger: input.ledger,
      eventIndex: input.eventIndex,
    });
    throw error;
  }
}

export async function getUnprocessedEvents(
  limit = 100,
  pool?: Pool
): Promise<UnprocessedEvent[]> {
  const db = pool ?? getDatabase();
  const result = await db.query(
    `SELECT id, contract_id, event_type, tx_hash, ledger, event_index, raw_event,
            error_message, retry_count, created_at, processed_at,
            ledger_close_time, tx_application_order
       FROM indexer_unprocessed_events
      WHERE processed_at IS NULL
      ORDER BY ledger ASC, event_index ASC
      LIMIT $1`,
    [limit]
  );
  return result.rows as UnprocessedEvent[];
}

export async function markEventProcessed(
  id: number,
  pool?: Pool
): Promise<void> {
  const db = pool ?? getDatabase();
  await db.query(
    `UPDATE indexer_unprocessed_events
        SET processed_at = NOW()
      WHERE id = $1`,
    [id]
  );
}

export async function incrementRetryCount(
  id: number,
  errorMessage: string,
  pool?: Pool
): Promise<void> {
  const db = pool ?? getDatabase();
  await db.query(
    `UPDATE indexer_unprocessed_events
        SET retry_count = retry_count + 1,
            error_message = $2
      WHERE id = $1`,
    [id, errorMessage]
  );
}
