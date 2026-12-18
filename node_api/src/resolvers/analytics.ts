import { GraphQLError } from 'graphql';
import { getAnalytics } from '../services/python';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';

export const analyticsResolvers = {
  Query: {
    analytics: async (
      _: unknown,
      { ledgerId, from, to }: { ledgerId: string; from?: string; to?: string },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);

      const owned = await prisma.ledger.findFirst({ where: { id: ledgerId, userId } });
      if (!owned) {
        throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
      }

      return getAnalytics(ledgerId, from, to);
    },
  },
};
