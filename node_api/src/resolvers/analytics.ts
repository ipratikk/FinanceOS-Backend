import { GraphQLError } from 'graphql';
import { getAnalytics } from '../services/python';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';
import { mergeSummaries, SpendingSummaryJson } from '../services/analyticsMerge';

export const analyticsResolvers = {
  Query: {
    /**
     * ledgerId given: that ledger's summary (must be owned and live).
     * ledgerId omitted: summary across all of the caller's live ledgers, merged here.
     * Python is always called with a concrete ledger id, so no unscoped aggregate is ever computed.
     */
    analytics: async (
      _: unknown,
      { ledgerId, from, to }: { ledgerId?: string | null; from?: string; to?: string },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);

      if (ledgerId) {
        const owned = await prisma.ledger.findFirst({ where: { id: ledgerId, userId, deletedAt: null } });
        if (!owned) {
          throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
        }
        return getAnalytics(ledgerId, from, to);
      }

      const ledgers = await prisma.ledger.findMany({
        where: { userId, deletedAt: null },
        select: { id: true },
      });
      const parts = await Promise.all(
        ledgers.map((l) => getAnalytics(l.id, from, to) as Promise<SpendingSummaryJson>),
      );
      return mergeSummaries(parts);
    },
  },
};
