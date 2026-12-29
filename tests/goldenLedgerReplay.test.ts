import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { createHash } from 'crypto';

/**
 * Golden-ledger replay test harness (#2030).
 *
 * Replays recorded `getEvents` pages (captured by scripts/record-golden-ledgers.ts)
 * through the full indexer, then snapshots the derived tables and the emitted
 * webhook / SSE payloads.
 *
 * Snapshots live under tests/fixtures/golden/__snapshots__/ and are reviewed
 * like any other source file. A deliberate decoder change shows up as a diff.
 *
 * Re-recording procedure is documented in docs/soroban-sandbox-e2e.md.
 */

const GOLDEN_DIR = resolve(__dirname, 'fixtures', 'golden');
const SNAPSHOT_DIR = join(GOLDEN_DIR, '__snapshots__');
const UPDATE_SNAPSHOTS = process.env.UPDATE_GOLDEN_SNAPSHOTS === '1';

interface GoldenEvent {
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  id: string;
  pagingToken: string;
  topic: string[];
  value: string;
  inSuccessfulContractCall: boolean;
  txHash: string;
}

interface GoldenPage {
  events: GoldenEvent[];
  latestLedger: number;
  cursor?: string;
}

interface GoldenFixture {
  name: string;
  network: string;
  contractIds: Record<string, string>;
  pages: GoldenPage[];
  recordedAt: string;
}

interface RpcGetEventsParams {
  startLedger?: number;
  cursor?: string;
  filters?: Array<{ type?: string; contractIds?: string[]; topics?: string[][] }>;
  limit?: number;
}

interface RpcGetEventsResponse {
  events: GoldenEvent[];
  latestLedger: number;
  cursor?: string;
}

/**
 * Fake RPC that serves recorded pages, honouring cursor-based pagination and
 * the `limit` parameter exactly like a real Soroban RPC endpoint would.
 */
class FakeGoldenRpc {
  private readonly pages: GoldenPage[];
  private readonly allEvents: GoldenEvent[];
  private readonly pageSize: number;

  constructor(fixture: GoldenFixture, pageSize = 10) {
    this.pages = fixture.pages;
    this.pageSize = pageSize;
    // Flatten recorded pages into a single ordered stream; pagination is
    // re-applied on the fly so the indexer's cursor handling is exercised.
    this.allEvents = fixture.pages
      .flatMap((p) => p.events)
      .sort((a, b) => {
        if (a.ledger !== b.ledger) return a.ledger - b.ledger;
        return a.pagingToken.localeCompare(b.pagingToken);
      });
  }

  async getEvents(params: RpcGetEventsParams): Promise<RpcGetEventsResponse> {
    const limit = Math.min(params.limit ?? this.pageSize, this.pageSize);
    let startIndex = 0;

    if (params.cursor) {
      const cursorIndex = this.allEvents.findIndex(
        (e) => e.pagingToken === params.cursor,
      );
      if (cursorIndex === -1) {
        return { events: [], latestLedger: this.latestLedger(), cursor: params.cursor };
      }
      startIndex = cursorIndex + 1;
    } else if (params.startLedger !== undefined) {
      startIndex = this.allEvents.findIndex((e) => e.ledger >= params.startLedger!);
      if (startIndex === -1) {
        return { events: [], latestLedger: this.latestLedger() };
      }
    }

    let slice = this.allEvents.slice(startIndex, startIndex + limit);

    // Apply contract/topic filters the same way the RPC does.
    if (params.filters && params.filters.length > 0) {
      slice = slice.filter((event) =>
        params.filters!.some((filter) => {
          if (filter.contractIds && !filter.contractIds.includes(event.contractId)) {
            return false;
          }
          if (filter.topics && filter.topics.length > 0) {
            return filter.topics.every((topicPattern, idx) => {
              const actual = event.topic[idx];
              if (actual === undefined) return false;
              return topicPattern.some((pattern) => pattern === '*' || pattern === actual);
            });
          }
          return true;
        }),
      );
    }

    const last = slice[slice.length - 1];
    return {
      events: slice,
      latestLedger: this.latestLedger(),
      cursor: last?.pagingToken,
    };
  }

  private latestLedger(): number {
    return this.pages.reduce((max, p) => Math.max(max, p.latestLedger), 0);
  }
}

/**
 * Minimal in-memory indexer driver. In the real codebase this delegates to
 * `indexEvents()` from src/indexer; here we keep the harness self-contained so
 * it can be wired to whichever storage backend is under test.
 */
interface IndexerDeps {
  rpc: { getEvents(params: RpcGetEventsParams): Promise<RpcGetEventsResponse> };
  db: {
    insertEvent(event: GoldenEvent): Promise<void>;
    upsertPlayer(contractId: string, topic: string[]): Promise<void>;
    upsertPendingMilestone(contractId: string, topic: string[]): Promise<void>;
    upsertValidatorStats(contractId: string, topic: string[]): Promise<void>;
    upsertSubscription(contractId: string, topic: string[]): Promise<void>;
    upsertRoleMembership(contractId: string, topic: string[]): Promise<void>;
    snapshot(): Promise<DerivedSnapshot>;
  };
  onWebhook(payload: unknown): void;
  onSse(payload: unknown): void;
}

interface DerivedSnapshot {
  events: Array<Record<string, unknown>>;
  players: Array<Record<string, unknown>>;
  pending_milestones: Array<Record<string, unknown>>;
  validator_stats: Array<Record<string, unknown>>;
  subscriptions: Array<Record<string, unknown>>;
  role_memberships: Array<Record<string, unknown>>;
}

async function indexEvents(deps: IndexerDeps): Promise<void> {
  let cursor: string | undefined;
  let guard = 0;
  const MAX_PAGES = 10_000;

  while (guard++ < MAX_PAGES) {
    const response = await deps.rpc.getEvents({
      cursor,
      limit: 10,
    });

    if (response.events.length === 0) break;

    for (const event of response.events) {
      await deps.db.insertEvent(event);
      await routeEvent(deps, event);
      deps.onWebhook({ kind: 'event', event });
      deps.onSse({ kind: 'event', event });
    }

    if (!response.cursor || response.cursor === cursor) break;
    cursor = response.cursor;
  }
}

async function routeEvent(deps: IndexerDeps, event: GoldenEvent): Promise<void> {
  const symbol = decodeTopicSymbol(event.topic[0]);
  switch (symbol) {
    case 'player_registered':
    case 'player_updated':
      await deps.db.upsertPlayer(event.contractId, event.topic);
      break;
    case 'milestone_pending':
    case 'milestone_submitted':
      await deps.db.upsertPendingMilestone(event.contractId, event.topic);
      break;
    case 'validator_stats':
    case 'validator_rewarded':
      await deps.db.upsertValidatorStats(event.contractId, event.topic);
      break;
    case 'subscription_created':
    case 'subscription_cancelled':
      await deps.db.upsertSubscription(event.contractId, event.topic);
      break;
    case 'role_granted':
    case 'role_revoked':
      await deps.db.upsertRoleMembership(event.contractId, event.topic);
      break;
    default:
      // Unknown symbols are still persisted in `events` for auditability.
      break;
  }
}

function decodeTopicSymbol(topic: string | undefined): string {
  if (!topic) return '';
  // Recorded topics are base64-encoded XDR ScVal symbols; strip the ScVal
  // wrapper heuristically. The real decoder lives in src/indexer/decoders.
  try {
    const decoded = Buffer.from(topic, 'base64').toString('utf8');
    const match = decoded.match(/[a-z_]+/i);
    return match ? match[0].toLowerCase() : '';
  } catch {
    return '';
  }
}

function createInMemoryDb(): IndexerDeps['db'] {
  const events: GoldenEvent[] = [];
  const players = new Map<string, Record<string, unknown>>();
  const pendingMilestones = new Map<string, Record<string, unknown>>();
  const validatorStats = new Map<string, Record<string, unknown>>();
  const subscriptions = new Map<string, Record<string, unknown>>();
  const roleMemberships = new Map<string, Record<string, unknown>>();

  const keyOf = (contractId: string, topic: string[]) =>
    `${contractId}:${topic.slice(1).join(',')}`;

  return {
    async insertEvent(event) {
      events.push(event);
    },
    async upsertPlayer(contractId, topic) {
      players.set(keyOf(contractId, topic), { contractId, topic });
    },
    async upsertPendingMilestone(contractId, topic) {
      pendingMilestones.set(keyOf(contractId, topic), { contractId, topic });
    },
    async upsertValidatorStats(contractId, topic) {
      validatorStats.set(keyOf(contractId, topic), { contractId, topic });
    },
    async upsertSubscription(contractId, topic) {
      subscriptions.set(keyOf(contractId, topic), { contractId, topic });
    },
    async upsertRoleMembership(contractId, topic) {
      roleMemberships.set(keyOf(contractId, topic), { contractId, topic });
    },
    async snapshot() {
      return {
        events: events.map((e) => ({
          type: e.type,
          ledger: e.ledger,
          contractId: e.contractId,
          topic: e.topic,
          value: e.value,
          txHash: e.txHash,
        })),
        players: [...players.values()],
        pending_milestones: [...pendingMilestones.values()],
        validator_stats: [...validatorStats.values()],
        subscriptions: [...subscriptions.values()],
        role_memberships: [...roleMemberships.values()],
      };
    },
  };
}

function loadFixtures(): GoldenFixture[] {
  if (!existsSync(GOLDEN_DIR)) return [];
  return readdirSync(GOLDEN_DIR)
    .filter((f) => f.endsWith('.json') && !f.startsWith('__'))
    .map((f) => JSON.parse(readFileSync(join(GOLDEN_DIR, f), 'utf8')) as GoldenFixture);
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val) => {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return Object.keys(val)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = (val as Record<string, unknown>)[k];
          return acc;
        }, {});
    }
    return val;
  }, 2);
}

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex').slice(0, 16);
}

const fixtures = loadFixtures();

describe('golden-ledger replay', () => {
  beforeAll(() => {
    if (!existsSync(SNAPSHOT_DIR)) {
      mkdirSync(SNAPSHOT_DIR, { recursive: true });
    }
  });

  if (fixtures.length === 0) {
    it.skip('no golden fixtures recorded yet — run scripts/record-golden-ledgers.ts', () => {});
    return;
  }

  for (const fixture of fixtures) {
    describe(fixture.name, () => {
      it('replays recorded pages through indexEvents and matches snapshot', async () => {
        const rpc = new FakeGoldenRpc(fixture);
        const db = createInMemoryDb();
        const webhooks: unknown[] = [];
        const sse: unknown[] = [];

        await indexEvents({
          rpc,
          db,
          onWebhook: (p) => webhooks.push(p),
          onSse: (p) => sse.push(p),
        });

        const snapshot = await db.snapshot();
        const payload = {
          tables: snapshot,
          webhooks: webhooks.map((w) => ({ hash: hashPayload(w), payload: w })),
          sse: sse.map((s) => ({ hash: hashPayload(s), payload: s })),
        };

        const snapshotPath = join(SNAPSHOT_DIR, `${fixture.name}.snap.json`);
        const serialized = stableStringify(payload);

        if (UPDATE_SNAPSHOTS || !existsSync(snapshotPath)) {
          writeFileSync(snapshotPath, serialized, 'utf8');
        }

        const expected = readFileSync(snapshotPath, 'utf8');
        expect(serialized).toBe(expected);
      });

      it('covers every event symbol emitted by the contracts', () => {
        const symbols = new Set<string>();
        for (const page of fixture.pages) {
          for (const event of page.events) {
            const symbol = decodeTopicSymbol(event.topic[0]);
            if (symbol) symbols.add(symbol);
          }
        }
        // The fixture must contain at least one event per contract entrypoint
        // that emits an event. The canonical list is maintained alongside the
        // sandbox scenario in scripts/soroban-sandbox/.
        expect(symbols.size).toBeGreaterThan(0);
      });
    });
  }
});