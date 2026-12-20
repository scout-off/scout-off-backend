import {
  rpc,
  Contract,
  TransactionBuilder,
  Transaction,
  FeeBumpTransaction,
  BASE_FEE,
  Keypair,
  Account,
  Address,
  scValToNative,
} from '@stellar/stellar-sdk';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import config from '../config';
import { extractContractErrorCode } from '../utils/contractErrors';
import { correlationMemoFromContext, recordTxCorrelation } from './txCorrelation';
import { getRequestSignal } from '../utils/requestContext';

import { RetryingCircuitBreaker } from '../utils/circuitBreaker';
import { getPlayerById } from '../db';
import { txSubmissionMetrics } from '../utils/metrics';

const tracer = trace.getTracer('scout-off-backend');

const rawServer = new rpc.Server(config.sorobanRpcUrl, {
  allowHttp: config.sorobanRpcUrl.startsWith('http://'),
  timeout: config.stellarRpcTimeoutMs,
});

// Ensure the underlying HTTP client also respects the RPC timeout when the
// SDK exposes it (version-dependent; optional chaining keeps this safe).
if ((rawServer as { httpClient?: { defaults?: { timeout?: number } } }).httpClient?.defaults) {
  (rawServer as { httpClient: { defaults: { timeout: number } } }).httpClient.defaults.timeout =
    config.stellarRpcTimeoutMs;
}

/**
 * Stellar RPC breaker (#1564). Thresholds come from the validated config so an
 * invalid CIRCUIT_BREAKER_* value fails at startup instead of silently
 * disabling the breaker.
 */
export const stellarBreaker = new RetryingCircuitBreaker({
  failureThreshold: config.circuitBreaker.default.failureThreshold,
  resetTimeoutMs: config.circuitBreaker.default.resetTimeoutMs,
});

const server = new Proxy(rawServer, {
  get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver);
    if (typeof value === 'function') {
      return (...args: any[]) => stellarBreaker.execute(() => value.apply(target, args));
    }
    return value;
  },
});

export { server };

export function networkPassphrase(): string {
  return config.networkPassphrase;
}

/**
 * Build a TransactionBuilder with an optional short correlation memo (#1113).
 * Memo is omitted when no request correlation context is active (background jobs).
 */
export function createTxBuilder(sourceAccount: Account): TransactionBuilder {
  const opts: ConstructorParameters<typeof TransactionBuilder>[1] = {
    fee: BASE_FEE,
    networkPassphrase: networkPassphrase(),
  };
  const memo = correlationMemoFromContext();
  if (memo) {
    opts.memo = memo;
  }
  return new TransactionBuilder(sourceAccount, opts);
}

/**
 * Submit a prepared transaction and bridge the current correlation id to the
 * resulting tx hash for later indexer / webhook re-attachment.
 */
export async function sendTransactionWithCorrelation(
  preparedTx: ReturnType<TransactionBuilder['build']>,
) {
  // If the client disconnected or the request timed out, do not submit the
  // irreversible transaction: the client believes it failed and may retry.
  const signal = getRequestSignal();
  if (signal?.aborted) {
    throw new Error('Request aborted before transaction submission');
  }
  const sendResult = await server.sendTransaction(preparedTx);
  if (sendResult.hash) {
    await recordTxCorrelation(sendResult.hash);
  }
  return sendResult;
}

export async function getLatestLedger(): Promise<number> {
  const ledger = await server.getLatestLedger();
  return ledger.sequence;
}

export type PaymentStatus = 'pending' | 'submitted' | 'failed';

export interface ContactPaymentResult {
  transactionId: string;
  status: PaymentStatus;
}

export type PaymentErrorCode =
  | 'INSUFFICIENT_FUNDS'
  | 'INVALID_ACCOUNT'
  | 'NETWORK_ERROR'
  | 'MISSING_PLAYER'
  | 'PENDING_REGISTRATION'
  | 'EXPIRED_TRUSTLINE'
  | 'CONTRACT_PAUSED'
  | 'CONTRACT_ERROR'
  | 'UNKNOWN';

export class PaymentError extends Error {
  constructor(
    message: string,
    public readonly code: PaymentErrorCode,
  ) {
    super(message);
    this.name = 'PaymentError';
  }
}

export async function resolveOnChainPlayerId(playerId: string): Promise<bigint | null> {
  const player = await getPlayerById(playerId);
  if (!player) {
    throw new PaymentError('Player not found', 'MISSING_PLAYER');
  }
  if (!player.on_chain_player_id) return null;
  if (!/^\d+$/.test(player.on_chain_player_id)) {
    throw new PaymentError('Invalid on-chain player ID mapping', 'CONTRACT_ERROR');
  }
  return BigInt(player.on_chain_player_id);
}

export async function requireOnChainPlayerId(playerId: string): Promise<bigint> {
  const onChainPlayerId = await resolveOnChainPlayerId(playerId);
  if (onChainPlayerId === null) {
    throw new PaymentError('Player registration is pending on-chain', 'PENDING_REGISTRATION');
  }
  return onChainPlayerId;
}

/** Matches the contract's ContractPaused (#10) error in a simulation/result error string. */
export function isContractPausedError(message: string): boolean {
  return extractContractErrorCode(message) === 10 || /contract.?paused/i.test(message);
}

/** Matches the contract's PlayerNotFound (#3) error in a simulation/result error string. */
export function isPlayerNotFoundError(message: string): boolean {
  return extractContractErrorCode(message) === 3 || /player.?not.?found/i.test(message);
}

/** Matches Soroban contract error #7 (InsufficientFee) in a simulation/result error string. */
export function isInsufficientFeeError(message: string): boolean {
  return extractContractErrorCode(message) === 7 || /insufficient.?fee/i.test(message);
}

/**
 * Classify a contract error message (from simulation, submission, or the
 * confirmed transaction XDR) into the matching PaymentError, or null when the
 * message is unrecognised.
 */
export function contractErrorToPaymentError(message: string): PaymentError | null {
  if (isInsufficientFeeError(message)) {
    return new PaymentError('Insufficient funds to unlock contact', 'INSUFFICIENT_FUNDS');
  }
  if (isContractPausedError(message)) {
    return new PaymentError(
      'Contract is paused; contact unlocks are unavailable',
      'CONTRACT_PAUSED',
    );
  }
  if (isPlayerNotFoundError(message)) {
    return new PaymentError('Player not found on-chain', 'MISSING_PLAYER');
  }
  return null;
}

/**
 * Poll `getTransaction(hash)` until the transaction reaches a final status
 * (SUCCESS or FAILED), bounded by `config.txConfirmationTimeoutMs` and the
 * transaction's own time bounds (when supplied).
 *
 * Polling uses exponential backoff (base/cap from config) instead of a fixed
 * interval so congested networks are not hammered while still confirming
 * quickly in the common case.
 *
 * A transaction that is still NOT_FOUND when the deadline passes is reported
 * as a PaymentError NETWORK_ERROR — a submitted-but-unconfirmed transaction
 * must never be treated as a completed unlock by the caller.
 */
export async function waitForTransactionConfirmation(
  hash: string,
  options: { deadlineMs?: number } = {},
): Promise<rpc.Api.GetTransactionResponse> {
  const deadline = Math.min(
    Date.now() + config.txConfirmationTimeoutMs,
    options.deadlineMs ?? Number.POSITIVE_INFINITY,
  );
  const baseDelay = config.txSubmission.backoffBaseMs;
  const capDelay = config.txSubmission.backoffCapMs;
  let attempt = 0;
  let getResult;
  try {
    getResult = await server.getTransaction(hash);
    while (getResult.status === rpc.Api.GetTransactionStatus.NOT_FOUND && Date.now() < deadline) {
      const delay = Math.min(capDelay, baseDelay * 2 ** attempt);
      attempt += 1;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(delay, remaining)));
      getResult = await server.getTransaction(hash);
    }
  } catch (err) {
    throw new PaymentError(`RPC call failed: ${(err as Error).message}`, 'NETWORK_ERROR');
  }

  if (getResult.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    throw new PaymentError('Transaction confirmation timed out', 'NETWORK_ERROR');
  }

  return getResult;
}

export type SubmitOutcome =
  | 'PENDING'
  | 'DUPLICATE'
  | 'TRY_AGAIN_LATER'
  | 'ERROR'
  | 'CONFIRMED'
  | 'FAILED'
  | 'TIMEOUT';

export type SubmitRetryReason =
  | 'try_again_later'
  | 'duplicate'
  | 'insufficient_fee'
  | 'bad_seq'
  | 'poll';

export interface SubmitAndConfirmOptions {
  /**
   * Rebuilds the transaction with a higher inclusion fee (in stroops per
   * operation) when the network rejects it with `txInsufficientFee`. The
   * returned transaction must be signed by the same signer(s) as the original.
   * When omitted, fee-bumping falls back to the platform fee account.
   */
  rebuildWithFee?: (feePerOperation: number) => Promise<Transaction>;
  /**
   * Refreshes the transaction's sequence number when the network rejects it
   * with `txBadSeq` (coordination with #654). When omitted, `txBadSeq` fails
   * fast.
   */
  refreshSequence?: () => Promise<Transaction>;
  /** Overrides the confirmation timeout (ms) for this submission. */
  timeoutMs?: number;
}

function txTimeBoundsDeadline(tx: Transaction | FeeBumpTransaction): number | undefined {
  const inner = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
  const maxTime = inner.timeBounds?.maxTime;
  if (!maxTime) return undefined;
  const parsed = Number(maxTime);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed * 1000;
}

function decodeErrorResult(sendResult: rpc.Api.SendTransactionResponse): string {
  const errorResult = (sendResult as { errorResult?: { toXDR?: (fmt?: string) => string } })
    .errorResult;
  if (!errorResult) return '';
  try {
    const xdr = errorResult.toXDR?.('base64') ?? '';
    // TransactionResult codes are surfaced as their XDR name where possible.
    const resultCode = (errorResult as { result?: { switch?: () => unknown } }).result?.switch?.();
    return `${String(resultCode ?? '')} ${xdr}`.trim();
  } catch {
    return '';
  }
}

function isInsufficientFeeResult(sendResult: rpc.Api.SendTransactionResponse): boolean {
  const decoded = decodeErrorResult(sendResult);
  return /txInsufficientFee|InsufficientFee/i.test(decoded);
}

function isBadSeqResult(sendResult: rpc.Api.SendTransactionResponse): boolean {
  const decoded = decodeErrorResult(sendResult);
  return /txBadSeq|BadSeq/i.test(decoded);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Single, robust submission routine for every Soroban contract write.
 *
 * Classifies each `sendTransaction` outcome:
 *  - PENDING          → poll `getTransaction` with exponential backoff
 *  - DUPLICATE        → treat as pending for the same hash (idempotent)
 *  - TRY_AGAIN_LATER  → resubmit the *same signed envelope* with bounded backoff
 *                       until its time bounds expire
 *  - ERROR            → decode `errorResult`; on `txInsufficientFee` rebuild with
 *                       a higher inclusion fee (bounded by config) or wrap in a
 *                       fee-bump transaction signed by the platform fee account;
 *                       on `txBadSeq` refresh the sequence when a refresher is
 *                       supplied, otherwise fail fast.
 *
 * A resubmitted transaction always reuses the same signed envelope/hash, so it
 * can never be applied twice. Final failures surface as PaymentError so
 * `errorHandler` keeps mapping them.
 */
export async function submitAndConfirm(
  preparedTx: Transaction,
  options: SubmitAndConfirmOptions = {},
): Promise<rpc.Api.GetTransactionResponse> {
  const signal = getRequestSignal();
  if (signal?.aborted) {
    throw new Error('Request aborted before transaction submission');
  }

  const startedAt = Date.now();
  const hardDeadline = startedAt + (options.timeoutMs ?? config.txConfirmationTimeoutMs);
  const { maxResubmissions, maxInclusionFeeStroops, backoffBaseMs, backoffCapMs } =
    config.txSubmission;

  let currentTx: Transaction | FeeBumpTransaction = preparedTx;
  let hash: string | undefined;
  let resubmissions = 0;
  let feeBumps = 0;
  let seqRefreshes = 0;
  let attempt = 0;

  const recordOutcome = (outcome: SubmitOutcome) => {
    txSubmissionMetrics.outcomes.add(1, { outcome });
  };

  const recordRetry = (reason: SubmitRetryReason) => {
    txSubmissionMetrics.retries.add(1, { reason });
  };

  const finish = (response: rpc.Api.GetTransactionResponse): rpc.Api.GetTransactionResponse => {
    const outcome: SubmitOutcome =
      response.status === rpc.Api.GetTransactionStatus.SUCCESS ? 'CONFIRMED' : 'FAILED';
    recordOutcome(outcome);
    txSubmissionMetrics.timeToInclusion.record(Date.now() - startedAt, { outcome });
    return response;
  };

  const fail = (message: string, code: PaymentErrorCode, outcome: SubmitOutcome): never => {
    recordOutcome(outcome);
    txSubmissionMetrics.timeToInclusion.record(Date.now() - startedAt, { outcome });
    throw new PaymentError(message, code);
  };

  while (true) {
    const txDeadline = txTimeBoundsDeadline(currentTx);
    const deadline = Math.min(hardDeadline, txDeadline ?? Number.POSITIVE_INFINITY);

    if (Date.now() >= deadline) {
      fail('Transaction submission timed out', 'NETWORK_ERROR', 'TIMEOUT');
    }

    let sendResult: rpc.Api.SendTransactionResponse;
    try {
      sendResult = await sendTransactionWithCorrelation(currentTx);
    } catch (err) {
      if (err instanceof PaymentError) throw err;
      fail(`RPC call failed: ${(err as Error).message}`, 'NETWORK_ERROR', 'ERROR');
    }

    const status = sendResult.status as string;
    hash = sendResult.hash ?? hash;

    if (status === 'PENDING' || status === 'DUPLICATE') {
      recordOutcome(status as SubmitOutcome);
      if (status === 'DUPLICATE') recordRetry('duplicate');
      if (!hash) {
        fail('RPC returned no transaction hash', 'NETWORK_ERROR', 'ERROR');
      }
      try {
        const confirmed = await waitForTransactionConfirmation(hash, { deadlineMs: deadline });
        return finish(confirmed);
      } catch (err) {
        if (err instanceof PaymentError) {
          recordOutcome('TIMEOUT');
          txSubmissionMetrics.timeToInclusion.record(Date.now() - startedAt, {
            outcome: 'TIMEOUT',
          });
          throw err;
        }
        throw err;
      }
    }

    if (status === 'TRY_AGAIN_LATER') {
      recordOutcome('TRY_AGAIN_LATER');
      recordRetry('try_again_later');
      if (resubmissions >= maxResubmissions) {
        fail('Transaction rejected: node busy (TRY_AGAIN_LATER)', 'NETWORK_ERROR', 'ERROR');
      }
      const delay = Math.min(backoffCapMs, backoffBaseMs * 2 ** attempt);
      attempt += 1;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        fail('Transaction submission timed out', 'NETWORK_ERROR', 'TIMEOUT');
      }
      await sleep(Math.min(delay, remaining));
      resubmissions += 1;
      // Resubmit the exact same signed envelope (same hash) — idempotent.
      continue;
    }

    if (status === 'ERROR') {
      recordOutcome('ERROR');

      if (isInsufficientFeeResult(sendResult)) {
        recordRetry('insufficient_fee');
        const currentFee = Number(
          (currentTx instanceof FeeBumpTransaction
            ? currentTx.fee
            : currentTx.fee
          ).toString(),
        );
        const nextFee = Math.max(
          Math.ceil(currentFee * 1.5),
          currentFee + Number(BASE_FEE) * 2,
        );
        if (nextFee > maxInclusionFeeStroops || feeBumps >= maxResubmissions) {
          fail('Transaction rejected: insufficient fee', 'NETWORK_ERROR', 'ERROR');
        }
        if (options.rebuildWithFee) {
          currentTx = await options.rebuildWithFee(Math.ceil(nextFee / Math.max(1, currentTx.operations.length)));
        } else if (config.platformFeeAccountSecret) {
          const feeAccount = Keypair.fromSecret(config.platformFeeAccountSecret);
          const inner = currentTx instanceof FeeBumpTransaction
            ? currentTx.innerTransaction
            : currentTx;
          currentTx = TransactionBuilder.buildFeeBumpTransaction(
            feeAccount,
            String(nextFee),
            inner,
            networkPassphrase(),
          );
          currentTx.sign(feeAccount);
        } else {
          fail('Transaction rejected: insufficient fee', 'NETWORK_ERROR', 'ERROR');
        }
        feeBumps += 1;
        hash = undefined;
        continue;
      }

      if (isBadSeqResult(sendResult)) {
        recordRetry('bad_seq');
        if (!options.refreshSequence || seqRefreshes >= maxResubmissions) {
          fail('Transaction rejected: bad sequence number', 'NETWORK_ERROR', 'ERROR');
        }
        currentTx = await options.refreshSequence();
        seqRefreshes += 1;
        hash = undefined;
        continue;
      }

      const decoded = decodeErrorResult(sendResult);
      fail(
        `Transaction rejected by network${decoded ? `: ${decoded}` : ''}`,
        'NETWORK_ERROR',
        'ERROR',
      );
    }

    // Unknown status — fail fast rather than polling a transaction that was
    // never accepted.
    fail(`Unexpected sendTransaction status: ${status}`, 'NETWORK_ERROR', 'ERROR');
  }
}

/**
 * Ping the Soroban RPC to verify network reachability.
 */
export async function stellarHealth(): Promise<boolean> {
  try {
    await server.getLatestLedger();
    return true;
  } catch {
    return false;
  }
}

/**
 * Check whether a scout has an active on-chain subscription by invoking
 * `is_subscribed(scout)` on the Soroban contract via simulateTransaction.
 *
 * The contract function returns a plain bool; the expiry ledger is not
 * exposed via this entry point, so expiresAt is '' for active and null
 * for inactive/absent subscriptions.
 */
export async function isSubscribed(
  scoutWallet: string,
): Promise<{ active: boolean; expiresAt: string | null }> {
  return tracer.startActiveSpan('stellar.isSubscribed', async (span) => {
    span.setAttribute('stellar.contract_function', 'is_subscribed');
    try {
      if (!scoutWallet) {
        throw new PaymentError('Missing scoutWallet', 'INVALID_ACCOUNT');
      }

      try {
        const contract = new Contract(config.subscriptionContractId);
        // Use a random ephemeral keypair as the simulation source — no on-chain
        // auth is required for this view-only call, and we never submit the tx.
        const ephemeral = Keypair.random();
        const sourceAccount = new Account(ephemeral.publicKey(), '0');

        const tx = createTxBuilder(sourceAccount)
          .addOperation(contract.call('is_subscribed', Address.fromString(scoutWallet).toScVal()))
          .setTimeout(30)
          .build();

        const simResult = await server.simulateTransaction(tx);

        if (rpc.Api.isSimulationError(simResult)) {
          throw new PaymentError(`Contract simulation failed: ${simResult.error}`, 'NETWORK_ERROR');
        }

        const successSim = simResult as rpc.Api.SimulateTransactionSuccessResponse;
        const retval = successSim.result?.retval;
        if (!retval) {
          span.setAttribute('stellar.active', false);
          return { active: false, expiresAt: null };
        }

        const active = scValToNative(retval) as boolean;
        span.setAttribute('stellar.active', active);
        return { active, expiresAt: active ? '' : null };
      } catch (err) {
        if (err instanceof PaymentError) throw err;
        throw new PaymentError(`RPC call failed: ${(err as Error).message}`, 'NETWORK_ERROR');
      }
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
      span.setAttribute('error.type', (err as Error).name);
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Invoke `pay_to_contact(scout, player_id)` on the Soroban contract to unlock
 * direct contact with a player by paying the platform's micro-fee.
 *
 * Flow mirrors purchaseSubscription() / logTrialOffer():
 *   getAccount → build tx → simulateTransaction → assembleTransaction
 *   → sign → sendTransaction → poll getTransaction until final status.
 *
 * The fee is not supplied by the client — the contract computes it from its
 * own PLATFORM_FEE_BPS-derived configuration (`get_contact_fee()`), so the
 * backend never trusts a caller-supplied amount. Confirmation polling is
 * bounded by config.txConfirmationTimeoutMs: a submitted-but-unconfirmed
 * transaction is reported as an error, never as a completed unlock.
 *
 * On success returns the confirmed transaction hash and a 'submitted' status.
 * Throws PaymentError with code:
 *   'INSUFFICIENT_FUNDS' — contract error #7 (InsufficientFee)
 *   'CONTRACT_PAUSED'    — contract error #10 (ContractPaused)
 *   'MISSING_PLAYER'     — contract error #3 (PlayerNotFound)
 *   'NETWORK_ERROR'      — RPC/transport failure, on-chain rejection with an
 *                          unrecognised error, or confirmation timeout
 */

/** Read the register contract's wallet mapping for one-time database backfills. */
export async function queryOnChainPlayerId(wallet: string): Promise<string | null> {
  if (!wallet) throw new PaymentError('Missing wallet', 'INVALID_ACCOUNT');

  const ephemeral = Keypair.random();
  const sourceAccount = new Account(ephemeral.publicKey(), '0');
  const contract = new Contract(config.registerContractId);
  const tx = createTxBuilder(sourceAccount)
    .addOperation(contract.call('get_player_id', Address.fromString(wallet).toScVal()))
    .setTimeout(30)
    .build();
  const simResult = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simResult)) {
    throw new PaymentError(`Contract simulation failed: ${simResult.error ?? ''}`, 'NETWORK_ERROR');
  }

  const retval = (simResult as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
  if (!retval) return null;
  const playerId = scValToNative(retval);
  return playerId === null || playerId === undefined ? null : String(playerId);
}
