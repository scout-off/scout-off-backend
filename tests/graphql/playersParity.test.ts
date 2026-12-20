/**
 * REST vs GraphQL `players` parity tests (#2070).
 *
 * Uses the real SQLite database (no DB mocks) to assert that REST
 * `GET /api/players` and GraphQL `Query.players` return identical player ID
 * sequences across every sort mode, sort direction, position alias, and
 * cursor-paginated page, and that query cost accounts for list size.
 */
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';
import app from '../../src/app';
import { insertOrUpdatePlayer, updatePlayerProgress } from '../../src/db';
import { invalidatePlayerCache } from '../../src/services/cache';
import * as featureFlags from '../../src/services/featureFlags';
import {
  PLAYER_SORT_BY_VALUES,
  SORT_ORDER_VALUES,
  type PlayerSortBy,
  type SortOrder,
} from '../../src/utils/playerSort';

const REGION_PREFIX = `parity-${Date.now()}`;
const REGION_A = `${REGION_PREFIX}-africa`;
const REGION_B = `${REGION_PREFIX}-europe`;
const REGION_C = `${REGION_PREFIX}-latam`;

interface SeedSpec {
  id: string;
  region: string;
  position: 'goalkeeper' | 'defender' | 'midfielder' | 'forward';
  tier: number;
  registeredAt: number;
}

const SEEDS: SeedSpec[] = [
  {
    id: `${REGION_PREFIX}-p01`,
    region: REGION_A,
    position: 'forward',
    tier: 3,
    registeredAt: 1000,
  },
  {
    id: `${REGION_PREFIX}-p02`,
    region: REGION_B,
    position: 'forward',
    tier: 3,
    registeredAt: 2000,
  },
  {
    id: `${REGION_PREFIX}-p03`,
    region: REGION_C,
    position: 'goalkeeper',
    tier: 2,
    registeredAt: 3000,
  },
  {
    id: `${REGION_PREFIX}-p04`,
    region: REGION_A,
    position: 'midfielder',
    tier: 2,
    registeredAt: 4000,
  },
  {
    id: `${REGION_PREFIX}-p05`,
    region: REGION_B,
    position: 'defender',
    tier: 1,
    registeredAt: 5000,
  },
  {
    id: `${REGION_PREFIX}-p06`,
    region: REGION_A,
    position: 'goalkeeper',
    tier: 1,
    registeredAt: 6000,
  },
  {
    id: `${REGION_PREFIX}-p07`,
    region: REGION_C,
    position: 'forward',
    tier: 0,
    registeredAt: 7000,
  },
  {
    id: `${REGION_PREFIX}-p08`,
    region: REGION_A,
    position: 'forward',
    tier: 2,
    registeredAt: 8000,
  },
  {
    id: `${REGION_PREFIX}-p09`,
    region: REGION_B,
    position: 'midfielder',
    tier: 3,
    registeredAt: 9000,
  },
];

beforeAll(async () => {
  jest.spyOn(featureFlags, 'isFeatureEnabled').mockResolvedValue(true);
  for (const seed of SEEDS) {
    await insertOrUpdatePlayer({
      player_id: seed.id,
      on_chain_player_id: null,
      wallet: Keypair.random().publicKey(),
      position: seed.position,
      region: seed.region,
      metadata_uri: `ipfs://Qm${seed.id}`,
      created_at: seed.registeredAt,
      registered_at: seed.registeredAt,
    });
    if (seed.tier > 0) {
      await updatePlayerProgress(seed.id, seed.tier);
    }
  }
  await invalidatePlayerCache();
});

afterAll(() => {
  jest.restoreAllMocks();
});

async function fetchRestPage(params: {
  region?: string;
  position?: string;
  minTier?: number;
  sortBy?: PlayerSortBy;
  sortOrder?: SortOrder;
  pageSize?: number;
  page?: number;
  cursor?: string;
}): Promise<{ ids: string[]; nextCursor: string | null; total: number }> {
  const query = new URLSearchParams();
  if (params.region) query.set('region', params.region);
  if (params.position) query.set('position', params.position);
  if (params.minTier !== undefined) query.set('minTier', String(params.minTier));
  if (params.sortBy) query.set('sortBy', params.sortBy);
  if (params.sortOrder) query.set('sortOrder', params.sortOrder);
  if (params.pageSize !== undefined) query.set('pageSize', String(params.pageSize));
  if (params.page !== undefined) query.set('page', String(params.page));
  if (params.cursor) query.set('cursor', params.cursor);

  const res = await request(app).get(`/api/players?${query.toString()}`);
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return {
    ids: (res.body.data as Array<{ player_id: string }>).map((p) => p.player_id),
    nextCursor: (res.body.nextCursor as string | null) ?? null,
    total: res.body.total as number,
  };
}

async function fetchGraphqlPage(params: {
  region?: string;
  position?: string;
  minTier?: number;
  sortBy?: PlayerSortBy;
  sortOrder?: SortOrder;
  first?: number;
  after?: string;
  cursor?: string;
  page?: number;
  pageSize?: number;
}): Promise<{
  ids: string[];
  endCursor: string | null;
  hasNextPage: boolean;
  total: number;
}> {
  const query = `
    query PlayersParity(
      $region: String
      $position: String
      $minTier: Int
      $sortBy: PlayerSortBy
      $sortOrder: SortOrder
      $first: Int
      $after: String
      $cursor: String
      $page: Int
      $pageSize: Int
    ) {
      players(
        region: $region
        position: $position
        minTier: $minTier
        sortBy: $sortBy
        sortOrder: $sortOrder
        first: $first
        after: $after
        cursor: $cursor
        page: $page
        pageSize: $pageSize
      ) {
        nodes {
          player_id
        }
        pageInfo {
          total
          page
          pageSize
          pages
          endCursor
          hasNextPage
        }
      }
    }
  `;

  const variables = {
    region: params.region ?? null,
    position: params.position ?? null,
    minTier: params.minTier ?? null,
    sortBy: params.sortBy ? params.sortBy.toUpperCase() : null,
    sortOrder: params.sortOrder ? params.sortOrder.toUpperCase() : null,
    first: params.first ?? null,
    after: params.after ?? null,
    cursor: params.cursor ?? null,
    page: params.page ?? null,
    pageSize: params.pageSize ?? null,
  };

  const res = await request(app).post('/graphql').send({ query, variables });
  expect(res.status).toBe(200);
  expect(res.body.errors).toBeUndefined();
  const conn = res.body.data.players as {
    nodes: Array<{ player_id: string }>;
    pageInfo: { endCursor: string | null; hasNextPage: boolean; total: number };
  };
  return {
    ids: conn.nodes.map((n) => n.player_id),
    endCursor: conn.pageInfo.endCursor,
    hasNextPage: conn.pageInfo.hasNextPage,
    total: conn.pageInfo.total,
  };
}

describe('GraphQL players parity with REST (#2070)', () => {
  for (const sortBy of PLAYER_SORT_BY_VALUES) {
    for (const sortOrder of SORT_ORDER_VALUES) {
      it(`returns identical player ID sequence for sortBy=${sortBy} sortOrder=${sortOrder}`, async () => {
        const rest = await fetchRestPage({
          region: REGION_A,
          sortBy,
          sortOrder,
          pageSize: 50,
        });
        const gql = await fetchGraphqlPage({
          region: REGION_A,
          sortBy,
          sortOrder,
          first: 50,
        });

        expect(gql.ids).toEqual(rest.ids);
        expect(gql.total).toBe(rest.total);
        expect(gql.ids.length).toBeGreaterThanOrEqual(4);
      });
    }
  }

  it('walks all pages via cursor pagination identically to REST across sort modes', async () => {
    for (const [sortBy, sortOrder] of [
      ['tier', 'desc'],
      ['tier', 'asc'],
      ['created_at', 'desc'],
      ['created_at', 'asc'],
      ['relevance', 'desc'],
    ] as Array<[PlayerSortBy, SortOrder]>) {
      const restIds: string[] = [];
      let restCursor: string | undefined;
      for (let guard = 0; guard < 10; guard += 1) {
        const page = await fetchRestPage({
          region: REGION_A,
          sortBy,
          sortOrder,
          pageSize: 2,
          cursor: restCursor,
        });
        restIds.push(...page.ids);
        if (!page.nextCursor) break;
        restCursor = page.nextCursor;
      }

      const gqlIds: string[] = [];
      let gqlAfter: string | undefined;
      for (let guard = 0; guard < 10; guard += 1) {
        const page = await fetchGraphqlPage({
          region: REGION_A,
          sortBy,
          sortOrder,
          first: 2,
          after: gqlAfter,
        });
        gqlIds.push(...page.ids);
        if (!page.hasNextPage) break;
        expect(page.endCursor).toBeTruthy();
        gqlAfter = page.endCursor ?? undefined;
      }

      expect(gqlIds).toEqual(restIds);
      expect(new Set(gqlIds).size).toBe(gqlIds.length);
      expect(gqlIds.length).toBe(4);
    }
  });

  it('accepts REST cursors in GraphQL `after` and `cursor` arguments interchangeably', async () => {
    const restPage1 = await fetchRestPage({
      region: REGION_A,
      sortBy: 'created_at',
      sortOrder: 'asc',
      pageSize: 2,
    });
    expect(restPage1.nextCursor).toBeTruthy();

    const restPage2 = await fetchRestPage({
      region: REGION_A,
      sortBy: 'created_at',
      sortOrder: 'asc',
      pageSize: 2,
      cursor: restPage1.nextCursor!,
    });

    const gqlViaAfter = await fetchGraphqlPage({
      region: REGION_A,
      sortBy: 'created_at',
      sortOrder: 'asc',
      first: 2,
      after: restPage1.nextCursor!,
    });
    const gqlViaCursor = await fetchGraphqlPage({
      region: REGION_A,
      sortBy: 'created_at',
      sortOrder: 'asc',
      first: 2,
      cursor: restPage1.nextCursor!,
    });

    expect(gqlViaAfter.ids).toEqual(restPage2.ids);
    expect(gqlViaCursor.ids).toEqual(restPage2.ids);
  });

  it('normalizes position aliases identically to REST (GK, ST, CM, CB)', async () => {
    for (const [alias, region] of [
      ['ST', REGION_A],
      ['GK', REGION_A],
      ['CM', REGION_B],
      ['CB', REGION_B],
    ] as const) {
      const rest = await fetchRestPage({ region, position: alias, pageSize: 20 });
      const gql = await fetchGraphqlPage({ region, position: alias, first: 20 });

      expect(gql.ids).toEqual(rest.ids);
      expect(gql.ids.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('keeps deprecated page/pageSize working and marks them deprecated in GraphQL introspection', async () => {
    const rest = await fetchRestPage({
      region: REGION_A,
      sortBy: 'created_at',
      sortOrder: 'asc',
      page: 2,
      pageSize: 2,
    });
    const gql = await fetchGraphqlPage({
      region: REGION_A,
      sortBy: 'created_at',
      sortOrder: 'asc',
      page: 2,
      pageSize: 2,
    });
    expect(gql.ids).toEqual(rest.ids);

    // Introspection reports `page` and `pageSize` as deprecated
    const intro = await request(app)
      .post('/graphql')
      .send({
        query: `{
          __type(name: "Query") {
            fields {
              name
              args(includeDeprecated: true) {
                name
                isDeprecated
                deprecationReason
              }
            }
          }
        }`,
      });
    expect(intro.status).toBe(200);
    const playersField = (
      intro.body.data.__type.fields as Array<{
        name: string;
        args: Array<{ name: string; isDeprecated: boolean; deprecationReason: string | null }>;
      }>
    ).find((f) => f.name === 'players');
    expect(playersField).toBeDefined();
    const pageArg = playersField!.args.find((a) => a.name === 'page');
    const pageSizeArg = playersField!.args.find((a) => a.name === 'pageSize');
    expect(pageArg?.isDeprecated).toBe(true);
    expect(pageSizeArg?.isDeprecated).toBe(true);
  });

  it('accounts for requested list size in GraphQL query cost validation', async () => {
    const selection = `{
      nodes {
        player_id
        milestones {
          milestoneId
          playerId
          milestoneType
          evidenceUri
          approved
          approvedBy
          submittedAt
          approvedAt
        }
      }
      pageInfo { endCursor hasNextPage }
    }`;

    // Small list size (first: 10 -> 1x multiplier) passes comfortably
    const smallRes = await request(app)
      .post('/graphql')
      .send({ query: `{ players(first: 10) ${selection} }` });
    expect(smallRes.status).toBe(200);
    expect(smallRes.body.errors).toBeUndefined();

    // Large list size (first: 100 -> 10x multiplier on nodes subtree) is rejected
    const largeRes = await request(app)
      .post('/graphql')
      .send({ query: `{ players(first: 100) ${selection} }` });
    expect(largeRes.status).toBe(200);
    const costError = largeRes.body.errors?.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (e: any) => e.extensions?.code === 'QUERY_COST_EXCEEDED',
    );
    expect(costError).toBeDefined();
  });
});
