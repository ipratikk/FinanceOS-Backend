// node_api/src/resolvers/transaction.ts
import { GraphQLError } from 'graphql';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';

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
      { transactionId, category }: { transactionId: string; category: string },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      const owned = await prisma.transaction.findFirst({
        where: { id: transactionId, ledger: { userId } },
      });
      if (!owned) {
        throw new GraphQLError('Transaction not found', { extensions: { code: 'NOT_FOUND' } });
      }
      return prisma.transaction.update({
        where: { id: transactionId },
        data: { category },
        include: { ledger: true },
      });
    },
    deleteTransaction: async (_: unknown, { id }: { id: string }, ctx: Context) => {
      const userId = requireAuth(ctx);
      const owned = await prisma.transaction.findFirst({ where: { id, ledger: { userId } } });
      if (!owned) {
        throw new GraphQLError('Transaction not found', { extensions: { code: 'NOT_FOUND' } });
      }
      await prisma.transaction.delete({ where: { id } });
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
