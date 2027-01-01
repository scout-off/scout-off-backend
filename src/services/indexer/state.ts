/**
 * indexer/state.ts
 *
 * Mutable module-level state owned by the indexer (split out of
 * services/indexer.ts).
 *
 * These three counters are read directly by src/app.ts — the readiness probe
 * (/ready, /health/readiness) and the Prometheus gauges — so they must stay
 * live bindings rather than values copied into the barrel. services/indexer.ts
 * therefore re-exports them with `export { ... } from`, which TypeScript emits
 * as getter-backed accessors (a live read of the binding declared here).
 *
 * Mutations go through the setters below so the write always lands on this
 * module's binding — the one the barrel's getters read.
 */

/** Current indexer lag in ledgers (latestChainLedger - lastIndexedLedger). Reset after each poll. */
export let indexerLedgerLag = 0;

/** Epoch ms of the last successful indexEvents() run (0 = never succeeded). */
export let indexerLastSuccessAt = 0;

/** Lifetime count of poll failures (thrown errors in indexEvents()). */
export let indexerPollFailuresTotal = 0;

/** Publish the indexer's ledger lag (in ledgers). */
export function setIndexerLedgerLag(lag: number): void {
  indexerLedgerLag = lag;
}

/** Record the completion time of a successful poll (defaults to now). */
export function markIndexerSuccess(at: number = Date.now()): void {
  indexerLastSuccessAt = at;
}

/** Count one poll failure. */
export function incrementIndexerPollFailures(): void {
  indexerPollFailuresTotal += 1;
}

/**
 * Cached paused state of a contract, derived from on-chain `pause` events
 * (and optimistically updated by the admin pause/unpause endpoints).
 */
export interface ContractPausedState {
  contractId: string;
  paused: boolean;
  /** Ledger at which the state last changed (0 = seeded from simulation). */
  changedLedger: number;
  /** Epoch ms at which the state was last recorded. */
  changedAt: number;
}

/**
 * In-memory mirror of the `contract_state` table, keyed by contract id.
 * Kept as a live binding so health/admin endpoints and write-path guards
 * read the same map the indexer mutates.
 */
export const contractPausedStates = new Map<string, ContractPausedState>();

/** Return the cached paused state for a contract, or undefined if unknown. */
export function getContractPausedState(contractId: string): ContractPausedState | undefined {
  return contractPausedStates.get(contractId);
}

/** True only when the contract is known to be paused. */
export function isContractPaused(contractId: string): boolean {
  return contractPausedStates.get(contractId)?.paused === true;
}

/**
 * Record the paused state for a contract.
 *
 * Returns the previous state (or undefined) so callers can detect transitions
 * and emit `contract_paused` / `contract_unpaused` events only on change.
 */
export function setContractPausedState(
  contractId: string,
  paused: boolean,
  changedLedger: number = 0,
  changedAt: number = Date.now(),
): ContractPausedState | undefined {
  const previous = contractPausedStates.get(contractId);
  contractPausedStates.set(contractId, {
    contractId,
    paused,
    changedLedger,
    changedAt,
  });
  return previous;
}

/** Snapshot of all cached contract states (for health/admin endpoints). */
export function getAllContractPausedStates(): ContractPausedState[] {
  return Array.from(contractPausedStates.values());
}

/** Drop all cached contract states (used by tests). */
export function resetContractPausedStates(): void {
  contractPausedStates.clear();
}
