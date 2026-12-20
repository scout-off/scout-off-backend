import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import fs from 'fs';
import path from 'path';

// ---------------------------------------------------------------------------
// Schema loading
// ---------------------------------------------------------------------------

const SCHEMA_DIR = path.resolve(__dirname, '..', 'schemas', 'events');

type JsonSchema = Record<string, any>;

function loadSchemas(): Record<string, JsonSchema> {
  const schemas: Record<string, JsonSchema> = {};
  if (!fs.existsSync(SCHEMA_DIR)) {
    return schemas;
  }
  for (const file of fs.readdirSync(SCHEMA_DIR)) {
    if (!file.endsWith('.json')) continue;
    const full = path.join(SCHEMA_DIR, file);
    const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as JsonSchema;
    const id = parsed.$id ?? file;
    schemas[id] = parsed;
    schemas[file] = parsed;
  }
  return schemas;
}

function buildAjv(schemas: Record<string, JsonSchema>): Ajv2020 {
  const ajv = new Ajv2020({
    strict: false,
    allErrors: true,
    allowUnionTypes: true,
  });
  addFormats(ajv);
  for (const [key, schema] of Object.entries(schemas)) {
    if (key.endsWith('.json') || key.startsWith('http')) {
      try {
        ajv.addSchema(schema, key);
      } catch {
        // Duplicate $id registration is harmless for our purposes.
      }
    }
  }
  return ajv;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface FixtureEvent {
  eventType: string;
  /** Raw Soroban-style event as returned by the RPC / indexer. */
  raw: Record<string, any>;
}

const FIXTURES: FixtureEvent[] = [
  {
    eventType: 'contract_initialized',
    raw: {
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      topics: ['contract_initialized', 'admin'],
      value: { admin: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF' },
      ledger: 1000,
      txHash: 'a'.repeat(64),
    },
  },
  {
    eventType: 'stream_created',
    raw: {
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      topics: ['stream_created', '1'],
      value: {
        streamId: '1',
        sender: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        recipient: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
        amount: '1000000',
        startTime: 1700000000,
        endTime: 1700086400,
      },
      ledger: 1001,
      txHash: 'b'.repeat(64),
    },
  },
  {
    eventType: 'stream_withdrawn',
    raw: {
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      topics: ['stream_withdrawn', '1'],
      value: { streamId: '1', amount: '250000' },
      ledger: 1002,
      txHash: 'c'.repeat(64),
    },
  },
  {
    eventType: 'stream_cancelled',
    raw: {
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      topics: ['stream_cancelled', '1'],
      value: { streamId: '1', refunded: '750000' },
      ledger: 1003,
      txHash: 'd'.repeat(64),
    },
  },
  {
    eventType: 'stream_completed',
    raw: {
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      topics: ['stream_completed', '1'],
      value: { streamId: '1' },
      ledger: 1004,
      txHash: 'e'.repeat(64),
    },
  },
];

// ---------------------------------------------------------------------------
// Module loading (tolerant of differing export names across the codebase)
// ---------------------------------------------------------------------------

type AnyFn = (...args: any[]) => any;

interface EventModules {
  normalizeSorobanEvent?: AnyFn;
  decodeEvent?: AnyFn;
  dispatchIndexerWebhooks?: AnyFn;
  dispatchIndexerWebhookEvents?: AnyFn;
  dispatchEventWebhook?: AnyFn;
  CONTRACT_EVENT_TYPES?: string[];
}

function tryRequire(modulePath: string): any {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(modulePath);
  } catch {
    return undefined;
  }
}

function loadEventModules(): EventModules {
  const candidates = [
    '../src/services/events',
    '../src/services/eventDecoder',
    '../src/services/sorobanEvents',
    '../src/indexer/events',
    '../src/webhooks',
    '../src/services/webhooks',
    '../src/services/webhookDispatcher',
  ];

  const merged: EventModules = {};
  for (const candidate of candidates) {
    const mod = tryRequire(candidate);
    if (!mod) continue;
    if (typeof mod.normalizeSorobanEvent === 'function' && !merged.normalizeSorobanEvent) {
      merged.normalizeSorobanEvent = mod.normalizeSorobanEvent;
    }
    if (typeof mod.decodeEvent === 'function' && !merged.decodeEvent) {
      merged.decodeEvent = mod.decodeEvent;
    }
    if (typeof mod.dispatchIndexerWebhooks === 'function' && !merged.dispatchIndexerWebhooks) {
      merged.dispatchIndexerWebhooks = mod.dispatchIndexerWebhooks;
    }
    if (
      typeof mod.dispatchIndexerWebhookEvents === 'function' &&
      !merged.dispatchIndexerWebhookEvents
    ) {
      merged.dispatchIndexerWebhookEvents = mod.dispatchIndexerWebhookEvents;
    }
    if (typeof mod.dispatchEventWebhook === 'function' && !merged.dispatchEventWebhook) {
      merged.dispatchEventWebhook = mod.dispatchEventWebhook;
    }
    if (Array.isArray(mod.CONTRACT_EVENT_TYPES) && !merged.CONTRACT_EVENT_TYPES) {
      merged.CONTRACT_EVENT_TYPES = mod.CONTRACT_EVENT_TYPES;
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Dispatched envelope capture
// ---------------------------------------------------------------------------

interface CapturedDelivery {
  eventType: string;
  envelope: Record<string, any>;
}

const captured: CapturedDelivery[] = [];

function captureEnvelope(eventType: string, envelope: Record<string, any>): void {
  captured.push({ eventType, envelope });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('webhook / SSE event schema contract', () => {
  const schemas = loadSchemas();
  const ajv = buildAjv(schemas);
  const modules = loadEventModules();

  beforeAll(() => {
    captured.length = 0;
  });

  afterAll(() => {
    jest.restoreAllMocks?.();
  });

  it('publishes a JSON Schema for every deliverable event type', () => {
    const eventTypes = modules.CONTRACT_EVENT_TYPES ?? [];
    expect(eventTypes.length).toBeGreaterThan(0);

    for (const eventType of eventTypes) {
      const schemaPath = path.join(SCHEMA_DIR, `${eventType}.v1.json`);
      expect(fs.existsSync(schemaPath)).toBe(true);
    }
  });

  it('publishes a delivery envelope schema with schemaVersion', () => {
    const envelopePath = path.join(SCHEMA_DIR, 'envelope.v1.json');
    expect(fs.existsSync(envelopePath)).toBe(true);

    const envelopeSchema = JSON.parse(fs.readFileSync(envelopePath, 'utf8'));
    expect(envelopeSchema.properties).toBeDefined();
    expect(envelopeSchema.properties.schemaVersion).toBeDefined();
    expect(envelopeSchema.required).toEqual(
      expect.arrayContaining(['deliveryId', 'eventType', 'payload', 'schemaVersion']),
    );
  });

  it('validates decoded fixture payloads against their schemas', () => {
    const decode = modules.normalizeSorobanEvent ?? modules.decodeEvent;
    expect(typeof decode).toBe('function');

    for (const fixture of FIXTURES) {
      const decoded = decode!(fixture.raw);
      expect(decoded).toBeDefined();

      const payload = decoded.payload ?? decoded;
      const schemaKey = `${fixture.eventType}.v1.json`;
      const validate = ajv.getSchema(schemaKey) ?? ajv.compile(schemas[schemaKey]);

      const valid = validate(payload);
      if (!valid) {
        throw new Error(
          `Payload for ${fixture.eventType} failed schema validation: ${JSON.stringify(
            validate.errors,
            null,
            2,
          )}`,
        );
      }
      expect(valid).toBe(true);
    }
  });

  it('validates dispatched envelopes and payloads against schemas', async () => {
    const dispatch =
      modules.dispatchIndexerWebhookEvents ??
      modules.dispatchIndexerWebhooks ??
      modules.dispatchEventWebhook;
    expect(typeof dispatch).toBe('function');

    // Intercept the actual delivery call so we can inspect the real envelope.
    const originalFetch = (globalThis as any).fetch;
    const fetchMock = jest.fn(async (_url: any, init: any) => {
      try {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
        if (body && typeof body === 'object') {
          captureEnvelope(body.eventType ?? 'unknown', body);
        }
      } catch {
        // Ignore non-JSON bodies.
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
        text: async () => 'ok',
      } as any;
    });
    (globalThis as any).fetch = fetchMock;

    try {
      for (const fixture of FIXTURES) {
        await dispatch!(fixture.raw);
      }
    } finally {
      (globalThis as any).fetch = originalFetch;
    }

    expect(captured.length).toBeGreaterThan(0);

    const envelopeSchemaKey = 'envelope.v1.json';
    const validateEnvelope =
      ajv.getSchema(envelopeSchemaKey) ?? ajv.compile(schemas[envelopeSchemaKey]);

    for (const delivery of captured) {
      const validEnvelope = validateEnvelope(delivery.envelope);
      if (!validEnvelope) {
        throw new Error(
          `Envelope for ${delivery.eventType} failed schema validation: ${JSON.stringify(
            validateEnvelope.errors,
            null,
            2,
          )}`,
        );
      }
      expect(validEnvelope).toBe(true);

      const payloadSchemaKey = `${delivery.eventType}.v1.json`;
      const payloadSchema = schemas[payloadSchemaKey];
      if (!payloadSchema) {
        throw new Error(`Missing schema for dispatched event type: ${delivery.eventType}`);
      }
      const validatePayload = ajv.getSchema(payloadSchemaKey) ?? ajv.compile(payloadSchema);
      const validPayload = validatePayload(delivery.envelope.payload);
      if (!validPayload) {
        throw new Error(
          `Dispatched payload for ${delivery.eventType} failed schema validation: ${JSON.stringify(
            validatePayload.errors,
            null,
            2,
          )}`,
        );
      }
      expect(validPayload).toBe(true);
    }
  });
});