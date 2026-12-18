// node_api/src/resolvers/sync.ts
// Sync read API (spec 2026-12-19-sync-design.md §5). Owner-scoped throughout.
import { GraphQLError } from 'graphql';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;
const MAX_IDS = 500;
const CURSOR_PATTERN = /^\d{1,19}$/;

function badInput(message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: 'BAD_INPUT' } });
}

function cursorExpired(): GraphQLError {
  return new GraphQLError('Sync cursor is invalid or expired; perform a full resync', {
    extensions: { code: 'CURSOR_EXPIRED' },
  });
}

/** Missing cursor means the beginning of the feed (seq 0). Anything else must be a non-negative integer string. */
function parseCursor(after: string | null | undefined): bigint {
  if (after == null || after === '') return BigInt(0);
  if (!CURSOR_PATTERN.test(after)) throw cursorExpired();
  return BigInt(after);
}

export const syncResolvers = {
  Query: {
    changes: async (
      _: unknown,
      { after, limit }: { after?: string | null; limit?: number | null },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      const size = limit ?? DEFAULT_LIMIT;
      if (!Number.isInteger(size) || size < 1 || size > MAX_LIMIT) {
        throw badInput(`limit must be an integer between 1 and ${MAX_LIMIT}`);
      }
      const afterSeq = parseCursor(after);

      // Head is read before the page so a resync that starts from headCursor cannot miss events.
      const head = await prisma.changeEvent.aggregate({ where: { userId }, _max: { seq: true } });

      // Fetch one extra row to learn whether another page exists without a second query.
      const rows = await prisma.changeEvent.findMany({
        where: { userId, seq: { gt: afterSeq } },
        orderBy: { seq: 'asc' },
        take: size + 1,
      });
      const hasMore = rows.length > size;
      const page = hasMore ? rows.slice(0, size) : rows;
      const nextCursor = page.length > 0 ? page[page.length - 1].seq.toString() : afterSeq.toString();

      return {
        changes: page.map((e) => ({
          seq: e.seq.toString(),
          entityType: e.entityType,
          entityId: e.entityId,
          operation: e.operation,
          revision: e.revision,
        })),
        nextCursor,
        headCursor: (head._max.seq ?? BigInt(0)).toString(),
        hasMore,
      };
    },

    ledgersByIds: async (_: unknown, { ids }: { ids: string[] }, ctx: Context) => {
      const userId = requireAuth(ctx);
      if (ids.length > MAX_IDS) throw badInput(`At most ${MAX_IDS} ids per request`);
      if (ids.length === 0) return [];
      // Tombstones are included so clients can apply deletes.
      return prisma.ledger.findMany({ where: { id: { in: ids }, userId }, include: { bank: true } });
    },

    transactionsByIds: async (_: unknown, { ids }: { ids: string[] }, ctx: Context) => {
      const userId = requireAuth(ctx);
      if (ids.length > MAX_IDS) throw badInput(`At most ${MAX_IDS} ids per request`);
      if (ids.length === 0) return [];
      return prisma.transaction.findMany({ where: { id: { in: ids }, ledger: { userId } } });
    },
  },
};
