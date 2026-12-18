// node_api/src/services/revisionConflict.ts
// Optimistic-concurrency helpers for sync mutations (spec §6).
import { GraphQLError } from 'graphql';

/** Turn a Prisma row into a plain JSON-safe object: Dates become ISO strings, relations are dropped. */
export function plainRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) out[key] = value.toISOString();
    else if (value === null || typeof value !== 'object') out[key] = value;
  }
  return out;
}

/** The caller's baseRevision is stale (or the row was tombstoned). Nothing was written. */
export function revisionConflict(current: Record<string, unknown>): GraphQLError {
  return new GraphQLError('Revision conflict: the record changed since your last sync', {
    extensions: {
      code: 'CONFLICT',
      currentRevision: current.revision,
      current,
    },
  });
}

export function notFound(entity: string): GraphQLError {
  return new GraphQLError(`${entity} not found`, { extensions: { code: 'NOT_FOUND' } });
}

export function badInput(message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: 'BAD_INPUT' } });
}
