import fs from 'fs';
import path from 'path';
import Ajv2020 from 'ajv/dist/2020';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { CONTRACT_EVENT_TYPES } from '../src/types';
import { normalizeSorobanEvent } from '../src/services/indexer/decode';
import { getEventSchemaVersion } from '../src/schemas/eventSchemas';

const SCHEMA_DIR = path.resolve(__dirname, '..', 'schemas', 'events');
const load = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, `${name}.json`), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true });

const u32 = (n: number) => nativeToScVal(n, { type: 'u32' });
const u64 = (n: number) => nativeToScVal(n, { type: 'u64' });
const i128 = (n: number) => nativeToScVal(n, { type: 'i128' });
const str = (s: string) => nativeToScVal(s, { type: 'string' });
const sym = (s: string) => nativeToScVal(s, { type: 'symbol' });
const vec = (...v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);
const WALLET = 'GWALLET';

/** Events in the topic/value shape the contracts publish. */
const FIXTURES: Array<[string, { topic: xdr.ScVal[]; value: xdr.ScVal }]> = [
  [
    'player_registered',
    {
      topic: [sym('player_rg'), str(WALLET)],
      value: vec(u64(1), str('ipfs://m'), str('Forward'), str('Lagos')),
    },
  ],
  [
    'scout_subscribed',
    { topic: [sym('scout_subscribed')], value: vec(str(WALLET), u32(1), u32(100), u32(5000)) },
  ],
  ['contact_unlocked', { topic: [sym('contact_unlocked')], value: vec(str(WALLET), u64(1)) }],
  [
    'milestone_submitted',
    {
      topic: [sym('milestone_submitted'), str(WALLET), u64(1)],
      value: vec(u64(9), sym('match'), str('ipfs://e')),
    },
  ],
  [
    'milestone_approved',
    { topic: [sym('milestone_approved'), str(WALLET), u64(1)], value: vec(u64(9), u32(2)) },
  ],
  ['subscription_cancelled', { topic: [sym('sub_cancelled'), str(WALLET)], value: vec(u32(1)) }],
  ['fees_withdrawn', { topic: [sym('fees_withdrawn')], value: vec(str(WALLET), i128(500)) }],
  ['token_issued', { topic: [sym('tok_iss'), u64(1)], value: vec(i128(1000)) }],
  ['token_bought', { topic: [sym('tok_buy'), u64(1)], value: vec(str(WALLET), i128(5)) }],
];

describe('published event schemas', () => {
  it.each([...CONTRACT_EVENT_TYPES])('publishes a valid schema for %s', (type) => {
    const schema = load(`${type}.v${getEventSchemaVersion(type)}`);
    expect(schema.title).toBe(type);
    expect(ajv.validateSchema(schema)).toBe(true);
  });

  it('lists exactly the known event types in the envelope', () => {
    expect([...load('envelope.v1').properties.eventType.enum].sort()).toEqual(
      [...CONTRACT_EVENT_TYPES].sort(),
    );
  });

  it.each(FIXTURES)('decodes %s to a payload that matches its schema', (type, raw) => {
    const decoded = normalizeSorobanEvent(raw);
    expect(decoded.type).toBe(type);
    // Payloads are delivered as JSON, so validate the serialised form.
    const payload = JSON.parse(JSON.stringify(decoded.payload));
    const validate = ajv.compile(load(`${type}.v1`));
    validate(payload);
    expect(validate.errors ?? []).toEqual([]);

    const validateEnvelope =
      ajv.getSchema(load('envelope.v1').$id) ?? ajv.compile(load('envelope.v1'));
    validateEnvelope({
      deliveryId: 'delivery-1',
      eventType: type,
      schemaVersion: getEventSchemaVersion(type),
      payload,
    });
    expect(validateEnvelope.errors ?? []).toEqual([]);
  });
});
