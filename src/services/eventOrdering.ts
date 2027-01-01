/**
 * Deterministic total order for indexed Soroban events (#1111).
 *
 * Sort key: (ledger ASC, tx_application_order ASC, event_index ASC, contract_id ASC)
 *
 * Co-transaction events (same ledger + tx_application_order / tx_hash) are an
 * atomic group: consumers must apply them as a unit in this order so
 * downstream tier promotion, cache invalidation, and webhooks never observe
 * a later event before an earlier sibling from the same transaction.
 */

export interface OrderedEventFields {
  ledger: number;
  txApplicationOrder: number;
  eventIndex: number;
  contractId: string;
  txHash: string;
}

/**
 * Local, backend-facing view of a Soroban RPC event.
 *
 * Based on `rpc.Api.EventResponse` from the pinned `@stellar/stellar-sdk`
 * (v17.4.0). Only the fields the indexer actually relies on are listed here,
 * so field-name drift across SDK versions surfaces as a compile error rather
 * than silently reading `undefined` through an `any` cast.
 *
 * Fields the SDK does not (or not reliably) expose are declared explicitly and
 * documented below.
 */
export interface RpcEvent {
  /** Ledger sequence number the event was emitted in. */
  ledger: number;
  /** Transaction hash that produced the event. */
  txHash: string;
  /** Opaque RPC paging / event id, often "ledger-txIndex-eventIndex". */
  id?: string;
  /** Contract id (C... address) that emitted the event. */
  contractId?: string;
  /** XDR-decoded topic values. */
  topic?: unknown[];
  /** XDR-decoded event body. */
  value?: unknown;
  /** ISO timestamp of the ledger close, when the RPC supplies it. */
  ledgerClosedAt?: string;
  /** Opaque paging token returned by `getEvents`. */
  pagingToken?: string;
  /**
   * Ledger hash used by reorg detection.
   *
   * NOTE: `rpc.Api.EventResponse` in the pinned SDK does not expose a
   * `ledgerHash` field; some RPC backends / fixtures include it anyway. It is
   * therefore typed as an optional extension here rather than read via `any`.
   */
  ledgerHash?: string;
  /** Optional explicit ordinals when the RPC / fixture supplies them. */
  txIndex?: number;
  eventIndex?: number;
}

/** RPC-ish event shape we normalize from getEvents responses / fixtures. */
export type RawIndexerEvent = RpcEvent;

/**
 * Adapt an SDK `getEvents` entry to {@link RpcEvent}. The SDK wraps `contractId`
 * in a `Contract` object, whereas everything downstream stores it as a string.
 */
export function toRpcEvent(
  event: Omit<RpcEvent, 'contractId'> & { contractId?: string | { contractId(): string } },
): RpcEvent {
  const { contractId } = event;
  return {
    ...event,
    contractId: typeof contractId === 'object' ? contractId.contractId() : contractId,
  };
}

/** Unix seconds at which a ledger is expected to close, extrapolated from a known one. */
export function estimateLedgerCloseSeconds(
  targetLedger: number,
  known: { ledger: number; closedAtMs: number },
  averageLedgerSeconds: number,
): number {
  return Math.floor(known.closedAtMs / 1000) + (targetLedger - known.ledger) * averageLedgerSeconds;
}

export interface NormalizedIndexerEvent extends OrderedEventFields {
  raw: RpcEvent;
}

/**
 * Parse ledger / tx / event ordinals from a Soroban RPC event id / paging token.
 * Accepts common forms: "0000123456-0000000001-0000000000" or "123456-1-0".
 * Returns null when the token cannot be parsed.
 */
export function parseEventIdOrdinals(
  id: string | undefined | null,
): { ledger: number; txApplicationOrder: number; eventIndex: number } | null {
  if (!id) return null;
  const parts = id.split('-').map((p) => p.trim());
  if (parts.length < 3) return null;
  const ledger = Number(parts[0]);
  const txApplicationOrder = Number(parts[1]);
  const eventIndex = Number(parts[2]);
  if (![ledger, txApplicationOrder, eventIndex].every((n) => Number.isFinite(n))) {
    return null;
  }
  return { ledger, txApplicationOrder, eventIndex };
}

/**
 * Assign deterministic ordinals to a batch of RPC events, then sort them into
 * the canonical total order. Assignment is stable regardless of the order the
 * RPC returned the array:
 *   1. Prefer explicit txIndex / eventIndex / parseable id
 *   2. Fall back to first-seen order within each ledger for tx order, and
 *      first-seen order within each tx for event_index
 */
export function normalizeAndSortEvents(
  events: RawIndexerEvent[],
  defaultContractId = '',
): NormalizedIndexerEvent[] {
  // First pass: group by ledger then by txHash in the order we discover them
  // after a stable pre-sort by parseable id (when present).
  const preSorted = [...events].sort((a, b) => {
    if (a.ledger !== b.ledger) return a.ledger - b.ledger;
    const aId = a.id ?? '';
    const bId = b.id ?? '';
    if (aId && bId && aId !== bId) return aId < bId ? -1 : 1;
    if (a.txHash !== b.txHash) return a.txHash < b.txHash ? -1 : a.txHash > b.txHash ? 1 : 0;
    return 0;
  });

  const txOrderByLedger = new Map<string, number>(); // `${ledger}:${txHash}` → order
  const nextTxOrderByLedger = new Map<number, number>();
  const eventIndexByTx = new Map<string, number>(); // txHash → next index

  const normalized: NormalizedIndexerEvent[] = preSorted.map((raw) => {
    const parsed = parseEventIdOrdinals(raw.id ?? raw.pagingToken);
    const contractId = raw.contractId ?? defaultContractId;

    let txApplicationOrder: number;
    if (typeof raw.txIndex === 'number' && Number.isFinite(raw.txIndex)) {
      txApplicationOrder = raw.txIndex;
    } else if (parsed) {
      txApplicationOrder = parsed.txApplicationOrder;
    } else {
      const key = `${raw.ledger}:${raw.txHash}`;
      let order = txOrderByLedger.get(key);
      if (order === undefined) {
        order = nextTxOrderByLedger.get(raw.ledger) ?? 0;
        nextTxOrderByLedger.set(raw.ledger, order + 1);
        txOrderByLedger.set(key, order);
      }
      txApplicationOrder = order;
    }

    let eventIndex: number;
    if (typeof raw.eventIndex === 'number' && Number.isFinite(raw.eventIndex)) {
      eventIndex = raw.eventIndex;
    } else if (parsed) {
      eventIndex = parsed.eventIndex;
    } else {
      const next = eventIndexByTx.get(raw.txHash) ?? 0;
      eventIndexByTx.set(raw.txHash, next + 1);
      eventIndex = next;
    }

    return {
      ledger: raw.ledger,
      txApplicationOrder,
      eventIndex,
      contractId,
      txHash: raw.txHash,
      raw,
    };
  });

  return sortByEventOrdinal(normalized);
}

/** Compare two ordinal tuples; negative if a < b. */
export function compareEventOrdinals(a: OrderedEventFields, b: OrderedEventFields): number {
  if (a.ledger !== b.ledger) return a.ledger - b.ledger;
  if (a.txApplicationOrder !== b.txApplicationOrder) {
    return a.txApplicationOrder - b.txApplicationOrder;
  }
  if (a.eventIndex !== b.eventIndex) return a.eventIndex - b.eventIndex;
  if (a.contractId !== b.contractId) {
    return a.contractId < b.contractId ? -1 : a.contractId > b.contractId ? 1 : 0;
  }
  return 0;
}

export function sortByEventOrdinal<T extends OrderedEventFields>(events: T[]): T[] {
  return [...events].sort(compareEventOrdinals);
}

/**
 * Group consecutive events that share the same (ledger, tx_application_order, tx_hash)
 * into atomic co-transaction batches. Caller must pass events already in total order.
 */
export function groupCoTransactionEvents<T extends OrderedEventFields & { txHash: string }>(
  events: T[],
): T[][] {
  const groups: T[][] = [];
  for (const event of events) {
    const last = groups[groups.length - 1];
    if (
      last &&
      last[0].ledger === event.ledger &&
      last[0].txApplicationOrder === event.txApplicationOrder &&
      last[0].txHash === event.txHash
    ) {
      last.push(event);
    } else {
      groups.push([event]);
    }
  }
  return groups;
}

/** SQL ORDER BY fragment used by every events consumer query. */
export const EVENTS_ORDER_BY_SQL =
  'ledger ASC, tx_application_order ASC, event_index ASC, contract_id ASC, id ASC';
