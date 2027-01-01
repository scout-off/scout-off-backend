/**
 * GraphQL endpoint factory.
 *
 * Creates a graphql-yoga handler and mounts it on the Express app at /graphql.
 *
 * Security controls:
 *   - Depth limiting: queries deeper than MAX_DEPTH levels are rejected (DoS guard)
 *     Implemented as a custom GraphQL validation rule using the standard
 *     `graphql` ValidationContext API — no external plugin required.
 *   - Introspection: disabled in production (NODE_ENV=production)
 *   - Auth: extracted in context; resolvers enforce it per-field
 *
 * The endpoint is mounted alongside the REST API (not replacing it).
 */

import { createYoga, createSchema, type Plugin } from 'graphql-yoga';
import { useValidationRule } from '@envelop/core';
import { Application, Request, Response, NextFunction, RequestHandler } from 'express';
import { GraphQLError, visit } from 'graphql';
import { optionalAuth } from '../middleware/auth';
import { rateLimit, walletRateLimit } from '../middleware/rateLimit';
import { isFeatureEnabled, GRAPHQL_ENABLED } from '../services/featureFlags';
import { typeDefs } from './schema';
import { resolvers } from './resolvers';
import { createContext } from './context';
import { createDepthLimitRule, createQueryCostRule, MAX_DEPTH, MAX_QUERY_COST } from './validation';
import { logger } from '../utils/logger';
import { createPersistedOperationsPlugin } from './persisted-operations';

// ─── Production introspection-blocking plugin ────────────────────────────────

/**
 * graphql-yoga plugin that intercepts execution and returns an error for
 * introspection queries (__schema / __type) when running in production.
 *
 * Uses the `onExecute` lifecycle hook + `setResultAndStopExecution` to short-
 * circuit execution before any resolver runs — the cleanest approach for this
 * version of graphql-yoga that doesn't require an external depth-limit package.
 */
export function createBlockIntrospectionPlugin(): Plugin {
  return {
    onExecute({ args, setResultAndStopExecution }) {
      const document = args?.document;
      if (!document) return;

      let containsIntrospection = false;
      visit(document, {
        Field(node) {
          if (node.name.value === '__schema' || node.name.value === '__type') {
            containsIntrospection = true;
            return false;
          }
          return undefined;
        },
      });

      if (containsIntrospection) {
        setResultAndStopExecution({
          errors: [
            new GraphQLError('GraphQL introspection is disabled in production.', {
              extensions: { code: 'INTROSPECTION_DISABLED' },
            }),
          ],
        });
      }
    },
  };
}

// ─── Mount ────────────────────────────────────────────────────────────────────

/**
 * Creates and mounts the GraphQL endpoint on `app` at `/graphql`.
 * Call this from `src/app.ts` after all other middleware is set up.
 */
export function mountGraphQL(app: Application): void {
  // eslint-disable-next-line no-restricted-properties -- read at call time so tests can switch environments
  const isProduction = process.env.NODE_ENV === 'production';
  const graphqlIpRateLimit = rateLimit({ name: 'graphql' });
  const graphqlWalletRateLimit = walletRateLimit({ name: 'graphql' });

  // Persisted operations plugin is always enabled (controls both dev and prod modes)
  const plugins = [
    useValidationRule(createDepthLimitRule(MAX_DEPTH)),
    createPersistedOperationsPlugin(),
    ...(isProduction ? [createBlockIntrospectionPlugin()] : []),
  ];

  const yoga = createYoga({
    schema: createSchema({
      typeDefs,
      resolvers,
    }),
    context: createContext,
    // Depth limiting + query-cost limiting via @envelop/core useValidationRule
    // (shared rule implementations in src/graphql/validation.ts); introspection
    // blocking via onExecute plugin.
    plugins: [
      useValidationRule(createDepthLimitRule(MAX_DEPTH)),
      useValidationRule(createQueryCostRule(MAX_QUERY_COST)),
      ...(isProduction ? [createBlockIntrospectionPlugin()] : []),
    ],
    // graphql-yoga manages its own /graphql path
    graphqlEndpoint: '/graphql',
    // Log errors (graphql-yoga catches them internally)
    maskedErrors: isProduction,
    logging: {
      debug: (...args) => logger.debug(args),
      info: (...args) => logger.info(args),
      warn: (...args) => logger.warn(args),
      error: (...args) => logger.error(args),
    },
  });

  // Dynamic per-request feature-flag guard (#1126). The /graphql endpoint is
  // served only when `graphql_enabled` is on; otherwise it 404s exactly like an
  // unmounted route. Served from the in-process flag cache (driver-agnostic); a toggle via setFeatureFlag() applies on the next request, no restart.
  app.use(
    '/graphql',
    optionalAuth,
    graphqlIpRateLimit,
    graphqlWalletRateLimit,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!(await isFeatureEnabled(GRAPHQL_ENABLED))) {
          res.status(404).json({ success: false, error: 'Not Found', code: 'NOT_FOUND' });
          return;
        }
        next();
      } catch (err) {
        next(err);
      }
    },
  );

  // graphql-yoga returns a standard request handler compatible with Express
  app.use('/graphql', yoga as unknown as RequestHandler);

  logger.info(
    `[graphql] endpoint mounted at /graphql (introspection=${!isProduction}, maxDepth=${MAX_DEPTH}, maxQueryCost=${MAX_QUERY_COST}, flag=${GRAPHQL_ENABLED})`,
  );
}
