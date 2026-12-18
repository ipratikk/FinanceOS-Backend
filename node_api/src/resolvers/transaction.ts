// node_api/src/resolvers/transaction.ts
import { GraphQLError } from 'graphql';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';
import { invalidateLedgerAnalytics } from '../services/analyticsCache';
import { plainRow, revisionConflict, notFound, badInput } from '../services/revisionConflict';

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
      if (filter?.from) where.date = { gte: new Date(filter.from) };
      if (filter?.to) where.date = { ...(where.date as object ?? {}), lte: new Date(filter.to) };
      if (filter?.category) where.category = filter.category;
      if (filter?.minAmount != null) where.amountMinorUnits = { gte: filter.minAmount };
      if (filter?.maxAmount != null) where.amountMinorUnits = { ...(where.amountMinorUnits as object ?? {}), lte: filter.maxAmount };
      return prisma.transaction.findMany({
        where,
        orderBy: { date: 'desc' },
        ...(limit != null ? { take: limit } : {}),
      });
    },
  },
  Mutation: {
    recategorize: async (
      _: unknown,
      { transactionId, category, baseRevision }: { transactionId: string; category: string; baseRevision?: number | null },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      if (!category || category.trim() === '') {
        throw badInput('category must be a non-empty string');
      }
      const data = { category, categorySource: 'MANUAL' as const };

      if (baseRevision == null) {
        // Legacy client (pre-sync): no revision check, tombstones are not editable.
        const owned = await prisma.transaction.findFirst({
          where: { id: transactionId, ledger: { userId }, deletedAt: null },
        });
        if (!owned) throw notFound('Transaction');
        const row = await prisma.transaction.update({ where: { id: transactionId }, data, include: { ledger: true } });
        await invalidateLedgerAnalytics(row.ledgerId);
        return row;
      }

      // Compare-and-set: the revision check and the write are one UPDATE, so two
      // concurrent edits with the same baseRevision cannot both succeed.
      const applied = await prisma.transaction.updateMany({
        where: { id: transactionId, ledger: { userId }, deletedAt: null, revision: baseRevision },
        data,
      });
      if (applied.count === 1) {
        const row = await prisma.transaction.findUniqueOrThrow({ where: { id: transactionId }, include: { ledger: true } });
        await invalidateLedgerAnalytics(row.ledgerId);
        return row;
      }
      const current = await prisma.transaction.findFirst({
        where: { id: transactionId, ledger: { userId } },
      });
      if (!current) throw notFound('Transaction');
      throw revisionConflict(plainRow(current));
    },
    deleteTransaction: async (
      _: unknown,
      { id, baseRevision }: { id: string; baseRevision?: number | null },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      const owned = await prisma.transaction.findFirst({ where: { id, ledger: { userId } } });
      if (!owned) throw notFound('Transaction');
      if (owned.deletedAt) return true; // idempotent: already tombstoned

      // Tombstone, never hard-delete: clients learn of the delete via the change log, and the
      // unique (ledgerId, sourceFingerprint) key keeps a re-import from resurrecting the row.
      const applied = await prisma.transaction.updateMany({
        where: { id, ledger: { userId }, deletedAt: null, ...(baseRevision != null ? { revision: baseRevision } : {}) },
        data: { deletedAt: new Date() },
      });
      if (applied.count === 1) {
        await invalidateLedgerAnalytics(owned.ledgerId);
        return true;
      }
      const current = await prisma.transaction.findFirst({ where: { id, ledger: { userId } } });
      if (!current) throw notFound('Transaction');
      if (current.deletedAt) return true;
      throw revisionConflict(plainRow(current));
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
