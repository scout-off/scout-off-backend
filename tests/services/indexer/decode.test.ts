import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { isKnownEventType, normalizeSorobanEvent } from '../../../src/services/indexer/decode';

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (pk: string) => Address.fromString(pk).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const u64 = (n: bigint) => nativeToScVal(n, { type: 'u64' });
const vec = (...items: xdr.ScVal[]) => xdr.ScVal.scvVec(items);

const PK = Keypair.random().publicKey();
const PK2 = Keypair.random().publicKey();

interface Case {
  description: string;
  topic: xdr.ScVal[];
  value: xdr.ScVal;
  expectedType: string;
  expectedPayload: Record<string, unknown>;
}

/** Topics and values are built in the shapes the contracts emit. */
const cases: Case[] = [
  {
    description: 'maps fee_upd to platform_fee_updated',
    topic: [sym('fee_upd')],
    value: vec(u32(250)),
    expectedType: 'platform_fee_updated',
    expectedPayload: { new_bps: 250 },
  },
  {
    description: 'decodes fees_withdrawn with an address and an i128 amount',
    topic: [sym('fees_withdrawn')],
    value: vec(addr(PK), i128(1000n)),
    expectedType: 'fees_withdrawn',
    expectedPayload: { admin: PK, amount: '1000' },
  },
  {
    description: 'maps player_rg to player_registered',
    topic: [sym('player_rg'), addr(PK)],
    value: vec(u64(7n), nativeToScVal('ipfs://meta'), nativeToScVal('GK'), nativeToScVal('EU')),
    expectedType: 'player_registered',
    expectedPayload: {
      player_id: '7',
      on_chain_player_id: '7',
      wallet: PK,
      metadata_uri: 'ipfs://meta',
      position: 'GK',
      region: 'EU',
    },
  },
  {
    description: 'maps tok_buy to token_bought and stringifies the amount',
    topic: [sym('tok_buy'), u64(7n)],
    value: vec(addr(PK2), i128(42n)),
    expectedType: 'token_bought',
    expectedPayload: { buyer: PK2, amount: '42', player_id: '7', on_chain_player_id: '7' },
  },
  {
    description: 'normalises map keys to snake_case',
    topic: [sym('totally_unknown_event')],
    value: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: sym('feeAmount'), val: i128(5n) })]),
    expectedType: 'totally_unknown_event',
    expectedPayload: { fee_amount: '5' },
  },
];

describe('normalizeSorobanEvent', () => {
  it.each(cases)('$description', ({ topic, value, expectedType, expectedPayload }) => {
    expect(normalizeSorobanEvent({ topic, value })).toEqual({
      type: expectedType,
      payload: expectedPayload,
    });
  });

  it('returns an empty type when the event has no topics', () => {
    expect(normalizeSorobanEvent({ topic: [] }).type).toBe('');
  });

  it('gives a non-symbol first topic a type the indexer will not apply', () => {
    const { type } = normalizeSorobanEvent({ topic: [addr(PK)], value: xdr.ScVal.scvVoid() });
    expect(isKnownEventType(type)).toBe(false);
  });
});
