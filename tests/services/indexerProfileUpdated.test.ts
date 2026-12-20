/**
 * #2075 — Decode and apply on-chain `profile_updated` contract events:
 * topics: ("profile_updated", player_id)
 * value:  (metadata_uri,)
 */
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { indexEvents } from '../../src/services/indexer';
import { normalizeSorobanEvent } from '../../src/services/indexer/decode';
import {
  getPlayerById,
  getPlayerProfileHistory,
  insertOrUpdatePlayer,
  insertPlayerProfileHistory,
} from '../../src/db';
import { broadcaster } from '../../src/services/eventBroadcaster';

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
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { dispatchEventWebhook } = require('../../src/services/webhooks') as {
  dispatchEventWebhook: jest.Mock;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { invalidatePlayerCache } = require('../../src/services/cache') as {
  invalidatePlayerCache: jest.Mock;
};

function makeProfileUpdatedXdrEvent(
  onChainPlayerId: bigint | number,
  metadataUri: string,
  txHash: string,
  ledger: number,
) {
  const topic0Xdr = nativeToScVal('profile_updated', { type: 'symbol' }).toXDR('base64');
  const topic1Xdr = nativeToScVal(BigInt(onChainPlayerId), { type: 'u64' }).toXDR('base64');
  const valueXdr = nativeToScVal([metadataUri]).toXDR('base64');

  return {
    topic: [xdr.ScVal.fromXDR(topic0Xdr, 'base64'), xdr.ScVal.fromXDR(topic1Xdr, 'base64')],
    value: xdr.ScVal.fromXDR(valueXdr, 'base64'),
    ledger,
    txHash,
    eventIndex: 0,
    ledgerClosedAt: '2026-12-20T10:00:00Z',
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('indexer profile_updated decode & apply (#2075)', () => {
  it('decodes player_id from topic index 1 and metadata_uri from tuple[0] using an XDR fixture', () => {
    const raw = makeProfileUpdatedXdrEvent(
      42,
      'ipfs://QmUpdatedProfileCid001',
      'tx-decode-profile-1',
      500,
    );

    const decoded = normalizeSorobanEvent(raw);
    expect(decoded.type).toBe('profile_updated');
    expect(decoded.payload.on_chain_player_id).toBe('42');
    expect(decoded.payload.player_id).toBe('42');
    expect(decoded.payload.metadata_uri).toBe('ipfs://QmUpdatedProfileCid001');
  });

  it('applies a direct on-chain profile_updated event, updates metadata_uri, records history, invalidates cache, and broadcasts SSE/webhooks', async () => {
    const cuid = `player-prof-${Math.random().toString(36).slice(2, 10)}`;
    const onChainId = Math.floor(100000 + Math.random() * 800000);
    const wallet = `GPROF${onChainId}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`.slice(0, 56);
    const txHash = `tx-prof-direct-${onChainId}`;
    const nextUri = `ipfs://QmDirectChainUpdate${onChainId}`;

    await insertOrUpdatePlayer({
      player_id: cuid,
      on_chain_player_id: String(onChainId),
      wallet,
      position: 'Forward',
      region: 'EU',
      metadata_uri: 'ipfs://QmOriginalProfile',
      created_at: Date.now() - 10_000,
      registered_at: Date.now() - 10_000,
    });

    const broadcastSpy = jest.spyOn(broadcaster, 'broadcast');
    server.getEvents.mockResolvedValueOnce({
      latestLedger: 610,
      events: [makeProfileUpdatedXdrEvent(onChainId, nextUri, txHash, 610)],
    });

    await indexEvents();

    const updatedPlayer = await getPlayerById(cuid);
    expect(updatedPlayer?.metadata_uri).toBe(nextUri);

    const history = await getPlayerProfileHistory(cuid);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      metadata_uri: nextUri,
      tx_hash: txHash,
    });

    expect(invalidatePlayerCache).toHaveBeenCalledWith(cuid);
    expect(broadcastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'profile_updated',
        payload: expect.objectContaining({
          player_id: cuid,
          metadata_uri: nextUri,
          tx_hash: txHash,
        }),
      }),
    );
    expect(dispatchEventWebhook).toHaveBeenCalledWith(
      'profile_updated',
      expect.objectContaining({
        player_id: cuid,
        metadata_uri: nextUri,
      }),
    );

    broadcastSpy.mockRestore();
  });

  it('does not create duplicate history entries when the update already originated from the backend HTTP path', async () => {
    const cuid = `player-idemp-${Math.random().toString(36).slice(2, 10)}`;
    const onChainId = Math.floor(100000 + Math.random() * 800000);
    const wallet = `GIDMP${onChainId}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`.slice(0, 56);
    const txHash = `tx-prof-http-${onChainId}`;
    const uri = `ipfs://QmHttpOriginUpdate${onChainId}`;

    await insertOrUpdatePlayer({
      player_id: cuid,
      on_chain_player_id: String(onChainId),
      wallet,
      position: 'Midfielder',
      region: 'LATAM',
      metadata_uri: 'ipfs://QmOldUri',
      created_at: Date.now() - 20_000,
      registered_at: Date.now() - 20_000,
    });

    // Simulate HTTP PUT /api/players/:playerId having already written the history entry.
    await insertPlayerProfileHistory({
      player_id: cuid,
      metadata_uri: uri,
      changed_at: Date.now() - 1_000,
      tx_hash: txHash,
    });

    server.getEvents.mockResolvedValueOnce({
      latestLedger: 620,
      events: [makeProfileUpdatedXdrEvent(onChainId, uri, txHash, 620)],
    });

    await indexEvents();

    const updatedPlayer = await getPlayerById(cuid);
    expect(updatedPlayer?.metadata_uri).toBe(uri);

    const history = await getPlayerProfileHistory(cuid);
    expect(history).toHaveLength(1);
    expect(history[0].tx_hash).toBe(txHash);
  });
});
