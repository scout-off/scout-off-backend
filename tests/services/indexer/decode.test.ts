import { describe, expect, it } from 'vitest';
import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { normalizeSorobanEvent } from '../../../src/services/indexer/decode';

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (pk: string) => Address.fromString(pk).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const map = (entries: Array<[xdr.ScVal, xdr.ScVal]>) =>
  xdr.ScVal.scvMap(entries.map(([k, v]) => new xdr.ScMapEntry({ key: k, val: v })));

const PK = Keypair.random().publicKey();
const PK2 = Keypair.random().publicKey();

interface Case {
  description: string;
  topics: xdr.ScVal[];
  data: xdr.ScVal;
  expectedType: string;
  expectedPayload: Record<string, unknown>;
  failing?: string;
}

const cases: Case[] = [
  {
    description: 'platform_fee_updated with i128 amount and address',
    topics: [sym('platform_fee_updated')],
    data: map([[sym('amount'), i128(1000n)], [sym('recipient'), addr(PK)]]),
    expectedType: 'platform_fee_updated',
    expectedPayload: { amount: '1000', recipient: PK },
  },
  {
    description: 'alias fee_upd maps to platform_fee_updated',
    topics: [sym('fee_upd')],
    data: map([[sym('amount'), i128(250n)], [sym('recipient'), addr(PK)]]),
    expectedType: 'platform_fee_updated',
    expectedPayload: { amount: '250', recipient: PK },
  },
  {
    description: 'progress_created with tuple data',
    topics: [sym('progress_created'), addr(PK)],
    data: xdr.ScVal.scvVec([u32(1), i128(500n)]),
    expectedType: 'progress_created',
    expectedPayload: { id: 1, amount: '500' },
  },
  {
    description: 'progress_completed with address and i128',
    topics: [sym('progress_completed'), addr(PK2)],
    data: map([[sym('amount'), i128(42n)]]),
    expectedType: 'progress_completed',
    expectedPayload: { amount: '42' },
  },
  {
    description: 'unknown symbol falls back to raw type',
    topics: [sym('totally_unknown_event')],
    data: xdr.ScVal.scvVoid(),
    expectedType: 'totally_unknown_event',
    expectedPayload: {},
  },
  {
    description: 'malformed topics (non-symbol first topic) is rejected',
    topics: [addr(PK)],
    data: xdr.ScVal.scvVoid(),
    expectedType: '',
    expectedPayload: {},
    failing: 'malformed topics handling — see #1989',
  },
];

describe('normalizeSorobanEvent', () => {
  for (const c of cases) {
    const run = c.failing ? it.failing : it;
    run(c.description, () => {
      const result = normalizeSorobanEvent({ topics: c.topics, data: c.data } as never);
      expect(result.type).toBe(c.expectedType);
      expect(result.payload).toEqual(c.expectedPayload);
    });
  }
});
