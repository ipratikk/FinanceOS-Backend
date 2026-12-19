// node_api/src/resolvers/transaction.ts
import { GraphQLError } from 'graphql';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';
import { invalidateLedgerAnalytics } from '../services/analyticsCache';
import { applyOnce } from '../services/idempotency';
import { encodeCursor, decodeCursor, cursorDate, pageSize } from '../services/pageCursor';
import { plainRow, revisionConflict, notFound, badInput } from '../services/revisionConflict';

type TransactionFilterInput = {
  from?: string; to?: string; category?: string; minAmount?: number; maxAmount?: number;
};

function applyTransactionFilter(where: Record<string, unknown>, filter?: TransactionFilterInput): void {
  if (filter?.from) where.date = { gte: new Date(filter.from) };
  if (filter?.to) where.date = { ...(where.date as object ?? {}), lte: new Date(filter.to) };
  if (filter?.category) where.category = filter.category;
  if (filter?.minAmount != null) where.amountMinorUnits = { gte: filter.minAmount };
  if (filter?.maxAmount != null) where.amountMinorUnits = { ...(where.amountMinorUnits as object ?? {}), lte: filter.maxAmount };
}

export const transactionResolvers = {
  Query: {
    transactions: async (
      _: unknown,
      { ledgerId, filter, limit }: {
        ledgerId?: string;
        filter?: { from?: string; to?: string; category?: string; minAmount?: number; maxAmount?: number };
        limit?: number;
      },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);

      if (ledgerId) {
        const owned = await prisma.ledger.findFirst({ where: { id: ledgerId, userId, deletedAt: null } });
        if (!owned) {
          throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
        }
      }

      const where: Record<string, unknown> = ledgerId
        ? { ledgerId, deletedAt: null }
        : { ledger: { userId }, deletedAt: null };
      applyTransactionFilter(where, filter);
      return prisma.transaction.findMany({
        where,
        orderBy: { date: 'desc' },
        ...(limit != null ? { take: limit } : {}),
      });
    },
    /** Keyset-paged list, newest first (date desc, id desc). Tombstones excluded. */
    transactionsPage: async (
      _: unknown,
      { ledgerId, filter, after, limit }: {
        ledgerId?: string;
        filter?: TransactionFilterInput;
        after?: string;
        limit?: number;
      },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      const size = pageSize(limit);
      if (ledgerId) {
        const owned = await prisma.ledger.findFirst({ where: { id: ledgerId, userId, deletedAt: null } });
        if (!owned) throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
      }
      const where: Record<string, unknown> = ledgerId
        ? { ledgerId, deletedAt: null }
        : { ledger: { userId }, deletedAt: null };
      applyTransactionFilter(where, filter);
      if (after) {
        const [date, id] = decodeCursor(after, 2);
        const when = cursorDate(date);
        where.AND = [{ OR: [{ date: { lt: when } }, { date: when, id: { lt: id } }] }];
      }
      const rows = await prisma.transaction.findMany({
        where,
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        take: size + 1,
      });
      const hasMore = rows.length > size;
      const items = rows.slice(0, size);
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: hasMore && last ? encodeCursor([last.date.toISOString(), last.id]) : null,
        hasMore,
      };
    },
  },
  Mutation: {
    recategorize: async (
      _: unknown,
      {
        transactionId,
        category,
        baseRevision,
        mutationId,
      }: { transactionId: string; category: string; baseRevision?: number | null; mutationId?: string | null },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      if (!category || category.trim() === '') {
        throw badInput('category must be a non-empty string');
      }
      const data = { category, categorySource: 'MANUAL' as const };

      const { result, replayed } = await applyOnce(userId, mutationId, async (db) => {
        if (baseRevision == null) {
          // Legacy client (pre-sync): no revision check; tombstones are not editable.
          const owned = await db.transaction.findFirst({
            where: { id: transactionId, ledger: { userId }, deletedAt: null },
          });
          if (!owned) throw notFound('Transaction');
          await db.transaction.update({ where: { id: transactionId }, data });
          return { entityId: transactionId, ledgerId: owned.ledgerId, changed: true };
        }
        // Compare-and-set: the revision check and the write are one UPDATE.
        const applied = await db.transaction.updateMany({
          where: { id: transactionId, ledger: { userId }, deletedAt: null, revision: baseRevision },
          data,
        });
        if (applied.count === 1) {
          const row = await db.transaction.findUniqueOrThrow({ where: { id: transactionId } });
          return { entityId: transactionId, ledgerId: row.ledgerId, changed: true };
        }
        const current = await db.transaction.findFirst({ where: { id: transactionId, ledger: { userId } } });
        if (!current) throw notFound('Transaction');
        throw revisionConflict(plainRow(current));
      });

      const row = await prisma.transaction.findUniqueOrThrow({
        where: { id: result.entityId },
        include: { ledger: true },
      });
      if (!replayed && result.changed) await invalidateLedgerAnalytics(result.ledgerId);
      return row;
    },
    deleteTransaction: async (
      _: unknown,
      { id, baseRevision, mutationId }: { id: string; baseRevision?: number | null; mutationId?: string | null },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      const { result, replayed } = await applyOnce(userId, mutationId, async (db) => {
        const owned = await db.transaction.findFirst({ where: { id, ledger: { userId } } });
        if (!owned) throw notFound('Transaction');
        if (owned.deletedAt) return { entityId: id, ledgerId: owned.ledgerId, changed: false }; // idempotent
        // Tombstone, never hard-delete: clients learn of the delete via the change log.
        const applied = await db.transaction.updateMany({
          where: { id, ledger: { userId }, deletedAt: null, ...(baseRevision != null ? { revision: baseRevision } : {}) },
          data: { deletedAt: new Date() },
        });
        if (applied.count === 1) return { entityId: id, ledgerId: owned.ledgerId, changed: true };
        const current = await db.transaction.findFirst({ where: { id, ledger: { userId } } });
        if (!current) throw notFound('Transaction');
        if (current.deletedAt) return { entityId: id, ledgerId: current.ledgerId, changed: false };
        throw revisionConflict(plainRow(current));
      });
      if (!replayed && result.changed) await invalidateLedgerAnalytics(result.ledgerId);
      return true;
    },
  },
  Transaction: {
    date: (parent: { date: Date | string }) =>
      parent.date instanceof Date ? parent.date.toISOString() : parent.date,
    amount: (parent: { amountMinorUnits: number; currencyCode: string }) => ({
      value: parent.amountMinorUnits,
      currencyCode: parent.currencyCode,
    }),
    ledger: (parent: { ledgerId: string }) =>
      prisma.ledger.findUnique({ where: { id: parent.ledgerId }, include: { bank: true } }),
    updatedAt: (parent: { updatedAt: Date }) => parent.updatedAt.toISOString(),
    deletedAt: (parent: { deletedAt: Date | null }) => (parent.deletedAt ? parent.deletedAt.toISOString() : null),
  },
};
