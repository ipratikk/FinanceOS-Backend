import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';

export const bankResolvers = {
  Query: {
    banks: (_: unknown, __: unknown, ctx: Context) => {
      requireAuth(ctx);
      return prisma.bank.findMany();
    },
  },
  Mutation: {
    createBank: (
      _: unknown,
      { input }: { input: { name: string; code: string } },
      ctx: Context,
    ) => {
      requireAuth(ctx);
      return prisma.bank.create({ data: { name: input.name, code: input.code.toUpperCase() } });
    },
    clearAllData: async (_: unknown, __: unknown, ctx: Context) => {
      const userId = requireAuth(ctx);
      await prisma.transaction.deleteMany({ where: { ledger: { userId } } });
      await prisma.ledger.deleteMany({ where: { userId } });
      return true;
    },
  },
  Bank: {
    // Scoped to the caller: banks are shared across users, ledgers are not.
    ledgers: (parent: { id: string }, _: unknown, ctx: Context) => {
      const userId = requireAuth(ctx);
      return prisma.ledger.findMany({ where: { bankId: parent.id, userId, deletedAt: null } });
    },
  },
};
