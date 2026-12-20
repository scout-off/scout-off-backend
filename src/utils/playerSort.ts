/**
 * Shared player list sort constants — single source of truth for REST Zod
 * validation (`src/controllers/playerController.ts`) and GraphQL SDL enums
 * (`src/graphql/schema.ts`) to prevent drift (#2070).
 */

export const PLAYER_SORT_BY_VALUES = ['relevance', 'tier', 'region', 'created_at'] as const;
export type PlayerSortBy = (typeof PLAYER_SORT_BY_VALUES)[number];

export const SORT_ORDER_VALUES = ['asc', 'desc'] as const;
export type SortOrder = (typeof SORT_ORDER_VALUES)[number];
