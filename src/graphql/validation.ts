/**
 * GraphQL validation rules shared by the mounted endpoint and tests.
 *
 * Rules:
 *   - Depth limiting (createDepthLimitRule): rejects queries deeper than
 *     the configured max depth (DoS guard for deeply nested queries).
 *   - Query-cost limiting (createQueryCostRule): rejects queries whose
 *     calculated cost exceeds the configured max cost. Cost accounts for EVERY
 *     field node in the operation — including aliases — so a request with
 *     ~20+ aliased expensive operations cannot bypass the depth limit by
 *     widening instead of deepening (#1019).
 *
 * Both rules use the standard graphql ValidationContext API — no external
 * plugin required (matches the existing codebase approach).
 */

import {
  GraphQLError,
  ValidationContext,
  Kind,
  type ASTNode,
  type FieldNode,
  type GraphQLObjectType,
  type GraphQLSchema,
  type GraphQLType,
  getNamedType,
  isListType,
  isNonNullType,
  isObjectType,
} from 'graphql';
import { config } from '../config';

/**
 * Default maximum nesting depth of a single operation's selection sets.
 *
 * The effective limit is read from config (GRAPHQL_MAX_DEPTH) when the
 * validation rules are built; this constant is retained as the documented
 * default for callers that need a fallback value.
 */
export const MAX_DEPTH = 5;

/**
 * Default maximum allowed query cost per operation.
 *
 * Cost model: every field costs FIELD_COST (1); expensive fields
 * (milestones, players, player, scoutSubscription — each performs DB/RPC
 * work) cost EXPENSIVE_COST (5) per occurrence, so aliasing an expensive
 * field N times costs EXPENSIVE_COST × N plus the cost of its sub-fields.
 *
 * List fields multiply their child selection cost by the requested page
 * size (`pageSize`, `first`, or the server default when omitted) so a
 * cheap-looking `players(pageSize: 100) { items { … } }` query cannot fan
 * out into hundreds of DataLoader calls.
 *
 * A typical aliased `milestones { milestoneId playerId }` block costs 7
 * (5 + 2 × 1). The default MAX_QUERY_COST = 135 means 20 such aliases (140)
 * are rejected while 19 (133) still pass — the required "~20+ aliased
 * expensive operations" abuse boundary. Normal queries (a handful of
 * fields) cost well under 100 and are unaffected.
 *
 * The effective limit is read from config (GRAPHQL_MAX_QUERY_COST) when the
 * validation rules are built; this constant is retained as the documented
 * default for callers that need a fallback value.
 */
export const MAX_QUERY_COST = 135;

/** Fields whose resolvers perform expensive work (DB/RPC per occurrence). */
const EXPENSIVE_FIELDS = new Set(['milestones', 'players', 'player', 'scoutSubscription']);

const FIELD_COST = 1;
const EXPENSIVE_COST = 5;

/** Server default page size used when a list field omits its size argument. */
const DEFAULT_PAGE_SIZE = 20;

/** Argument names that bound the number of items a list field can return. */
const PAGE_SIZE_ARGS = ['pageSize', 'first'] as const;

/**
 * Returns a GraphQL validation rule that rejects queries deeper than
 * maxDepth. When maxDepth is omitted, the configured GRAPHQL_MAX_DEPTH
 * value is used.
 *
 * Depth is measured as the maximum nesting of selection sets in a single
 * operation. Fragment spreads are followed so inlined and named fragments
 * are both counted. Introspection fields (__schema, __type) are excluded.
 */
export function createDepthLimitRule(maxDepth: number = config.graphqlMaxDepth) {
  return function depthLimitRule(context: ValidationContext) {
    return {
      OperationDefinition(operation: ASTNode) {
        if (operation.kind !== Kind.OPERATION_DEFINITION) return;

        const fragments = context
          .getDocument()
          .definitions.filter(
            (d): d is import('graphql').FragmentDefinitionNode =>
              d.kind === Kind.FRAGMENT_DEFINITION,
          )
          .reduce<Record<string, import('graphql').FragmentDefinitionNode>>((acc, frag) => {
            acc[frag.name.value] = frag;
            return acc;
          }, {});

        function measureDepth(
          node: import('graphql').SelectionSetNode | undefined,
          depth: number,
          visited: Set<string>,
        ): number {
          if (!node) return depth;
          let max = depth;
          for (const selection of node.selections) {
            if (selection.kind === Kind.FIELD) {
              // skip meta-fields
              if (selection.name.value.startsWith('__')) continue;
              const childDepth = measureDepth(selection.selectionSet, depth + 1, visited);
              if (childDepth > max) max = childDepth;
            } else if (selection.kind === Kind.INLINE_FRAGMENT) {
              const childDepth = measureDepth(selection.selectionSet, depth, visited);
              if (childDepth > max) max = childDepth;
            } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
              const fragName = selection.name.value;
              if (!visited.has(fragName) && fragments[fragName]) {
                visited.add(fragName);
                const childDepth = measureDepth(fragments[fragName].selectionSet, depth, visited);
                if (childDepth > max) max = childDepth;
              }
            }
          }
          return max;
        }

        const depth = measureDepth(operation.selectionSet, 0, new Set());
        if (depth > maxDepth) {
          context.reportError(
            new GraphQLError(`Query depth ${depth} exceeds maximum allowed depth of ${maxDepth}.`, {
              nodes: [operation],
            }),
          );
        }
      },
    };
  };
}

/**
 * Resolves the schema field definition for a field node, walking the parent
 * type when available. Returns undefined for meta-fields or unknown fields.
 */
function resolveFieldType(
  schema: GraphQLSchema,
  parentType: GraphQLObjectType | undefined,
  field: FieldNode,
): GraphQLType | undefined {
  if (!parentType) return undefined;
  const fieldDef = parentType.getFields()[field.name.value];
  return fieldDef?.type;
}

/**
 * Extracts the requested page size from a list field's arguments, falling
 * back to the server default when omitted or non-numeric.
 */
function getRequestedPageSize(field: FieldNode): number {
  const args = field.arguments ?? [];
  for (const arg of args) {
    if ((PAGE_SIZE_ARGS as readonly string[]).includes(arg.name.value)) {
      if (arg.value.kind === Kind.INT) {
        const parsed = parseInt(arg.value.value, 10);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
    }
  }
  return DEFAULT_PAGE_SIZE;
}

/**
 * Returns a GraphQL validation rule that rejects operations whose
 * calculated cost exceeds maxCost. When maxCost is omitted, the configured
 * GRAPHQL_MAX_QUERY_COST value is used.
 *
 * Cost counting:
 *   - every Field node (alias or not) contributes its field cost;
 *   - list fields multiply their child selection cost by the requested page
 *     size (`pageSize`, `first`, or DEFAULT_PAGE_SIZE when omitted);
 *   - fragment spreads are expanded once per use (visited-set so shared
 *     fragments are not double-counted);
 *   - introspection meta-fields (__schema / __type / __typename) are free;
 *   - an operation is rejected when cost >= maxCost.
 *
 * The error carries `extensions.code = 'QUERY_COST_EXCEEDED'` for clients
 * that want to distinguish cost rejection from other validation errors.
 */
export function createQueryCostRule(maxCost: number = config.graphqlMaxQueryCost) {
  return function queryCostRule(context: ValidationContext) {
    const schema = context.getSchema();

    return {
      OperationDefinition(operation: ASTNode) {
        if (operation.kind !== Kind.OPERATION_DEFINITION) return;

        const fragments = context
          .getDocument()
          .definitions.filter(
            (d): d is import('graphql').FragmentDefinitionNode =>
              d.kind === Kind.FRAGMENT_DEFINITION,
          )
          .reduce<Record<string, import('graphql').FragmentDefinitionNode>>((acc, frag) => {
            acc[frag.name.value] = frag;
            return acc;
          }, {});

        function calculateCost(
          node: import('graphql').SelectionSetNode | undefined,
          visited: Set<string>,
          parentType: GraphQLObjectType | undefined,
        ): number {
          if (!node) return 0;
          let total = 0;
          for (const selection of node.selections) {
            if (selection.kind === Kind.FIELD) {
              // Meta-fields (__schema, __type, __typename) are free.
              if (selection.name.value.startsWith('__')) continue;
              const fieldCost = EXPENSIVE_FIELDS.has(selection.name.value)
                ? EXPENSIVE_COST
                : FIELD_COST;
              total += fieldCost;

              const fieldType = resolveFieldType(schema, parentType, selection);
              const isList = fieldType
                ? isListType(isNonNullType(fieldType) ? fieldType.ofType : fieldType)
                : false;
              const childType = fieldType ? getNamedType(fieldType) : undefined;
              const childParent = childType && isObjectType(childType) ? childType : undefined;
              const childCost = calculateCost(selection.selectionSet, visited, childParent);

              if (isList) {
                total += childCost * getRequestedPageSize(selection);
              } else {
                total += childCost;
              }
            } else if (selection.kind === Kind.INLINE_FRAGMENT) {
              total += calculateCost(selection.selectionSet, visited, parentType);
            } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
              const fragName = selection.name.value;
              if (!visited.has(fragName) && fragments[fragName]) {
                visited.add(fragName);
                total += calculateCost(fragments[fragName].selectionSet, visited, parentType);
              }
            }
          }
          return total;
        }

        const rootType = schema.getQueryType();
        const cost = calculateCost(operation.selectionSet, new Set(), rootType ?? undefined);
        if (cost >= maxCost) {
          context.reportError(
            new GraphQLError(`Query cost ${cost} exceeds maximum allowed cost of ${maxCost}.`, {
              nodes: [operation],
              extensions: { code: 'QUERY_COST_EXCEEDED', cost },
            }),
          );
        }
      },
    };
  };
}
