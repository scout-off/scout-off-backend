import {
  rpc,
  Contract,
  nativeToScVal,
  scValToNative,
  Keypair,
  Account,
} from '@stellar/stellar-sdk';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import config from '../config';
import {
  PaymentError,
  createTxBuilder,
  isPlayerNotFoundError,
  resolveOnChainPlayerId,
  sendTransactionWithCorrelation,
  server,
} from './stellarCore';

const tracer = trace.getTracer('scout-off-backend');

export interface OnChainMilestone {
  milestoneId: string;
  playerId: string;
  milestoneType: string;
  evidenceUri: string;
  /** Lowercase hex SHA-256 of the canonical evidence bytes, or null for legacy records. */
  evidenceHash: string | null;
  approved: boolean;
  approvedBy: string | null;
  ledger: number | null;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Normalize the on-chain `evidence_hash` (BytesN<32>) into a lowercase hex string.
 * Accepts a Uint8Array/Buffer, an array of byte numbers, or an already-hex string.
 */
export function normalizeEvidenceHash(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return null;
    return trimmed;
  }
  if (raw instanceof Uint8Array) {
    return raw.length > 0 ? toHex(raw) : null;
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null;
    return toHex(Uint8Array.from(raw.map((b) => Number(b) & 0xff)));
  }
  return null;
}

export interface PageResult<T> {
  items: T[];
  next: number | null;
}

export function parseMilestonesFromNative(playerId: string, native: unknown): OnChainMilestone[] {
  if (!Array.isArray(native)) {
    return [];
  }
  return native.map((entry, index) => {
    const rec = (entry ?? {}) as Record<string, unknown>;
    const approved = Boolean(rec.approved);
    const submittedAt = rec.submitted_at ?? rec.submittedAt ?? rec.ledger;
    return {
      milestoneId: String(rec.milestone_id ?? rec.milestoneId ?? index),
      playerId: String(rec.player_id ?? rec.playerId ?? playerId),
      milestoneType: String(rec.milestone_type ?? rec.milestoneType ?? ''),
      evidenceUri: String(rec.evidence_uri ?? rec.evidenceUri ?? ''),
      evidenceHash: normalizeEvidenceHash(rec.evidence_hash ?? rec.evidenceHash),
      approved,
      approvedBy: approved ? String(rec.validator ?? rec.approvedBy ?? '') : null,
      ledger: submittedAt != null ? Number(submittedAt) : null,
    };
  });
}

export interface SubmitMilestoneParams {
  validator: string;
  playerId: string;
  milestoneType: string;
  evidenceUri: string;
  /** Lowercase hex SHA-256 of the canonical evidence bytes (64 hex chars). */
  evidenceHash: string;
}

function parseEvidenceHashHex(evidenceHash: string): Buffer {
  const normalized = (evidenceHash ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new PaymentError(
      'evidenceHash must be a 64-character hex SHA-256 digest',
      'INVALID_ACCOUNT',
    );
  }
  return Buffer.from(normalized, 'hex');
}

/**
 * Submit a milestone with an on-chain evidence digest via `submit_milestone_v2`.
 *
 * The legacy `submit_milestone` entrypoint is intentionally not called here: new
 * submissions must always bind the evidence URI to its SHA-256 digest.
 */
export async function submitMilestone(params: SubmitMilestoneParams): Promise<string> {
  return tracer.startActiveSpan('stellar.submitMilestone', async (span) => {
    span.setAttribute('stellar.contract_function', 'submit_milestone_v2');
    span.setAttribute('stellar.player_id', params.playerId);
    span.setAttribute('stellar.milestone_type', params.milestoneType);
    try {
      if (!params.playerId) {
        throw new PaymentError('Missing playerId', 'INVALID_ACCOUNT');
      }
      if (!params.evidenceUri) {
        throw new PaymentError('Missing evidenceUri', 'INVALID_ACCOUNT');
      }
      const hashBytes = parseEvidenceHashHex(params.evidenceHash);

      const onChainPlayerId = await resolveOnChainPlayerId(params.playerId);
      if (onChainPlayerId === null) {
        throw new PaymentError('Player not found on-chain', 'MISSING_PLAYER');
      }

      const contract = new Contract(config.progressContractId);
      const validatorKeypair = Keypair.fromSecret(params.validator);
      const sourceAccount = await server.getAccount(validatorKeypair.publicKey());

      const tx = createTxBuilder(sourceAccount)
        .addOperation(
          contract.call(
            'submit_milestone_v2',
            nativeToScVal(validatorKeypair.publicKey(), { type: 'address' }),
            nativeToScVal(onChainPlayerId, { type: 'u64' }),
            nativeToScVal(params.milestoneType, { type: 'symbol' }),
            nativeToScVal(params.evidenceUri, { type: 'string' }),
            nativeToScVal(hashBytes, { type: 'bytes' }),
          ),
        )
        .setTimeout(30)
        .build();

      const prepared = await server.prepareTransaction(tx);
      prepared.sign(validatorKeypair);
      const response = await sendTransactionWithCorrelation(prepared);
      if (response.status === 'ERROR') {
        throw new PaymentError(`Submit failed: ${response.errorResult}`, 'NETWORK_ERROR');
      }
      span.setAttribute('stellar.tx_hash', response.hash);
      return response.hash;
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
 * Query verified milestones for a player by invoking
 * `get_milestones_page(player_id, start, limit) -> Page<Milestone>` on the Soroban contract via
 * simulateTransaction. Read-only — no transaction is signed or submitted.
 *
 * Returns a tamper-proof page of milestones (pending and approved)
 * associated with the given player. The `next` field in the page indicates
 * if more results are available.
 *
 * @param playerId - The player ID to query
 * @param start - Zero-based index of the first milestone to return (default: 0)
 * @param limit - Maximum number of milestones to return (default: 50, max: 50)
 */
export async function queryMilestonesPage(
  playerId: string,
  start?: number,
  limit: number = 50,
): Promise<PageResult<OnChainMilestone>> {
  return tracer.startActiveSpan('stellar.queryMilestonesPage', async (span) => {
    span.setAttribute('stellar.contract_function', 'get_milestones_page');
    span.setAttribute('stellar.player_id', playerId);
    span.setAttribute('stellar.start', start ?? 0);
    span.setAttribute('stellar.limit', limit);
    try {
      if (!playerId) {
        throw new PaymentError('Missing playerId', 'INVALID_ACCOUNT');
      }

      if (start !== undefined && start < 0) {
        throw new PaymentError('Invalid start index', 'INVALID_ACCOUNT');
      }

      // Cap at max page size
      const effectiveLimit = Math.min(limit, 50);
      if (effectiveLimit <= 0) {
        throw new PaymentError('Invalid limit', 'INVALID_ACCOUNT');
      }
      const onChainPlayerId = await resolveOnChainPlayerId(playerId);
      if (onChainPlayerId === null) return { items: [], next: null };

      try {
        const contract = new Contract(config.progressContractId);
        // Use a random ephemeral keypair as the simulation source — no on-chain
        // auth is required for this view-only call, and we never submit the tx.
        const ephemeral = Keypair.random();
        const sourceAccount = new Account(ephemeral.publicKey(), '0');

        const tx = createTxBuilder(sourceAccount)
          .addOperation(
            contract.call(
              'get_milestones_page',
              nativeToScVal(onChainPlayerId, { type: 'u64' }),
              nativeToScVal(start ?? 0, { type: 'u32' }),
              nativeToScVal(effectiveLimit, { type: 'u32' }),
            ),
          )
          .setTimeout(30)
          .build();

        const simResult = await server.simulateTransaction(tx);

        if (rpc.Api.isSimulationError(simResult)) {
          const errMsg = simResult.error ?? '';
          if (isPlayerNotFoundError(errMsg)) {
            throw new PaymentError('Player not found on-chain', 'MISSING_PLAYER');
          }
          throw new PaymentError(`Contract simulation failed: ${errMsg}`, 'NETWORK_ERROR');
        }

        const successSim = simResult as rpc.Api.SimulateTransactionSuccessResponse;
        const retval = successSim.result?.retval;
        if (!retval) {
          span.setAttribute('stellar.milestone_count', 0);
          return { items: [], next: null };
        }

        const page = scValToNative(retval) as { items: unknown[]; next: number | null };
        const milestones = parseMilestonesFromNative(playerId, page.items);
        span.setAttribute('stellar.milestone_count', milestones.length);
        span.setAttribute('stellar.next_cursor', page.next ?? 'null');
        return { items: milestones, next: page.next };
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
 * Query milestones for a player with pagination support.
 *
 * @param playerId - The player ID to query
 * @param start - Zero-based index of the first milestone to return (default: 0)
 * @param limit - Maximum number of milestones to return (default: 50, max: 50)
 * @returns Promise resolving to an array of milestones for this page
 */
export async function queryMilestones(
  playerId: string,
  start?: number,
  limit: number = 50,
): Promise<OnChainMilestone[]> {
  return tracer.startActiveSpan('stellar.queryMilestones', async (span) => {
    span.setAttribute('stellar.contract_function', 'get_milestones_page');
    span.setAttribute('stellar.player_id', playerId);
    span.setAttribute('stellar.start', start ?? 0);
    span.setAttribute('stellar.limit', limit);
    try {
      if (!playerId) {
        throw new PaymentError('Missing playerId', 'INVALID_ACCOUNT');
      }

      if (start !== undefined && start < 0) {
        throw new PaymentError('Invalid start index', 'INVALID_ACCOUNT');
      }

      // Cap at max page size
      const effectiveLimit = Math.min(limit, 50);
      if (effectiveLimit <= 0) {
        throw new PaymentError('Invalid limit', 'INVALID_ACCOUNT');
      }
      const onChainPlayerId = await resolveOnChainPlayerId(playerId);
      if (onChainPlayerId === null) return [];

      try {
        const contract = new Contract(config.progressContractId);
        // Use a random ephemeral keypair as the simulation source — no on-chain
        // auth is required for this view-only call, and we never submit the tx.
        const ephemeral = Keypair.random();
        const sourceAccount = new Account(ephemeral.publicKey(), '0');

        const tx = createTxBuilder(sourceAccount)
          .addOperation(
            contract.call(
              'get_milestones_page',
              nativeToScVal(onChainPlayerId, { type: 'u64' }),
              nativeToScVal(start ?? 0, { type: 'u32' }),
              nativeToScVal(effectiveLimit, { type: 'u32' }),
            ),
          )
          .setTimeout(30)
          .build();

        const simResult = await server.simulateTransaction(tx);

        if (rpc.Api.isSimulationError(simResult)) {
          const errMsg = simResult.error ?? '';
          if (isPlayerNotFoundError(errMsg)) {
            throw new PaymentError('Player not found on-chain', 'MISSING_PLAYER');
          }
          throw new PaymentError(`Contract simulation failed: ${errMsg}`, 'NETWORK_ERROR');
        }

        const successSim = simResult as rpc.Api.SimulateTransactionSuccessResponse;
        const retval = successSim.result?.retval;
        if (!retval) {
          span.setAttribute('stellar.milestone_count', 0);
          return [];
        }

        const milestones = parseMilestonesFromNative(playerId, scValToNative(retval));
        span.setAttribute('stellar.milestone_count', milestones.length);
        return milestones;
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
