/**
 * #2065 — Recognise and apply on-chain `platform_fee_updated` (`fee_upd`)
 * events so chain-derived fee changes reach `platform_fee_config`,
 * `admin_fee_config_log` (with `source = 'chain'`), and
 * `GET /api/admin/fees/config` (#1314).
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { indexEvents, isKnownEventType, replayUnprocessedEvent } from '../../src/services/indexer';
import { normalizeSorobanEvent, serializeEventForReplay } from '../../src/services/indexer/decode';
import {
  getPlatformFeeConfig,
  insertUnprocessedEvent,
  listAdminFeeConfigLog,
  listUnprocessedEvents,
} from '../../src/db';
import app from '../../src/app';

jest.mock('../../src/services/stellar', () => ({
  server: { getEvents: jest.fn() },
}));
jest.mock('../../src/services/webhooks', () => ({
  dispatchEventWebhook: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/services/cache', () => ({
  getPlayerListLastModified: jest.fn(() => 0),
  __setPlayerListLastModifiedForTests: jest.fn(),
  invalidatePlayerCache: jest.fn().mockResolvedValue(undefined),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { server } = require('../../src/services/stellar') as {
  server: { getEvents: jest.Mock };
};

const SECRET = process.env.JWT_SECRET ?? 'test-secret';
const ADMIN_WALLET = 'GADMINWALLET1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';

function makeAdminToken(): string {
  return jwt.sign({ sub: ADMIN_WALLET, role: 'admin' }, SECRET, { expiresIn: '1h' });
}

function makeFeeUpdatedXdrEvent(
  newBps: number,
  txHash: string,
  ledger: number,
  topicName = 'fee_upd',
  contractId = CONTRACT_ID,
) {
  const topic0Xdr = nativeToScVal(topicName, { type: 'symbol' }).toXDR('base64');
  const valueXdr = nativeToScVal([newBps]).toXDR('base64');

  return {
    topic: [xdr.ScVal.fromXDR(topic0Xdr, 'base64')],
    value: xdr.ScVal.fromXDR(valueXdr, 'base64'),
    ledger,
    txHash,
    eventIndex: 0,
    contractId,
    ledgerClosedAt: '2026-12-20T12:00:00Z',
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('indexer platform_fee_updated decode, apply, API, and replay (#2065)', () => {
  it('recognises platform_fee_updated in CONTRACT_EVENT_TYPES and decodes fee_upd XDR fixture', () => {
    expect(isKnownEventType('platform_fee_updated')).toBe(true);

    const raw = makeFeeUpdatedXdrEvent(250, 'tx-fee-decode-1', 700);
    const decoded = normalizeSorobanEvent(raw);
    expect(decoded.type).toBe('platform_fee_updated');
    expect(decoded.payload.new_bps).toBe(250);
  });

  it('applies an on-chain fee_upd event without parking it as unknown and exposes it via GET /api/admin/fees/config', async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const txHash = `tx-fee-chain-${suffix}`;
    const contractId =
      `CFEE${suffix.toUpperCase()}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`.slice(0, 56);

    server.getEvents.mockResolvedValueOnce({
      latestLedger: 750,
      events: [makeFeeUpdatedXdrEvent(350, txHash, 750, 'fee_upd', contractId)],
    });

    await indexEvents();

    // Must NOT be parked in indexer_unprocessed_events
    const { data: parked } = await listUnprocessedEvents({ type: 'platform_fee_updated' });
    expect(parked.some((row) => row.tx_hash === txHash)).toBe(false);

    // Current fee state updated per contract
    const feeConfig = await getPlatformFeeConfig(contractId);
    expect(feeConfig).not.toBeNull();
    expect(feeConfig?.fee_bps).toBe(350);
    expect(feeConfig?.source).toBe('chain');
    expect(feeConfig?.tx_hash).toBe(txHash);
    expect(feeConfig?.ledger).toBe(750);

    // Audit log records source = 'chain', ledger, and tx_hash
    const logs = await listAdminFeeConfigLog(50, 0);
    const logRow = logs.find((r) => r.tx_hash === txHash);
    expect(logRow).toBeDefined();
    expect(logRow?.new_fee_bps).toBe(350);
    expect(logRow?.source).toBe('chain');
    expect(logRow?.ledger).toBe(750);
    expect(logRow?.contract_id).toBe(contractId);

    // GET /api/admin/fees/config reports the chain-derived fee and timestamp
    const res = await request(app)
      .get(`/api/admin/fees/config?contractId=${encodeURIComponent(contractId)}`)
      .set('Authorization', `Bearer ${makeAdminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.current).toMatchObject({
      contractId,
      feeBps: 350,
      source: 'chain',
      txHash,
      ledger: 750,
    });
    expect(typeof res.body.data.current.updatedAt).toBe('number');
  });

  it('replays a previously parked unknown_type platform_fee_updated event cleanly', async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const txHash = `tx-fee-replay-${suffix}`;
    const contractId =
      `CRPL${suffix.toUpperCase()}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`.slice(0, 56);
    const raw = makeFeeUpdatedXdrEvent(425, txHash, 800, 'fee_upd', contractId);
    const { topicJson, valueXdr } = serializeEventForReplay(raw);

    await insertUnprocessedEvent({
      type: 'platform_fee_updated',
      ledger: 800,
      tx_hash: txHash,
      event_index: 0,
      contract_id: contractId,
      topic_json: topicJson,
      value_xdr: valueXdr,
      reason: 'unknown_type',
      payload: JSON.stringify({ new_bps: 425 }),
    });

    const { data: parked } = await listUnprocessedEvents({ type: 'platform_fee_updated' });
    const parkedRow = parked.find((r) => r.tx_hash === txHash);
    expect(parkedRow).toBeDefined();

    const replayResult = await replayUnprocessedEvent(parkedRow!.id);
    expect(replayResult).toEqual({ status: 'applied' });

    const feeConfig = await getPlatformFeeConfig(contractId);
    expect(feeConfig?.fee_bps).toBe(425);
    expect(feeConfig?.source).toBe('chain');
    expect(feeConfig?.tx_hash).toBe(txHash);
  });
});
