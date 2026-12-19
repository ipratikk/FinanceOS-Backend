import { GraphQLError } from 'graphql';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';
import { plainRow, revisionConflict, notFound } from '../services/revisionConflict';
import { invalidateLedgerAnalytics } from '../services/analyticsCache';
import { applyOnce, isUniqueViolation } from '../services/idempotency';
import { badInput } from '../services/revisionConflict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function idInUse(): GraphQLError {
  return new GraphQLError('Id already in use', { extensions: { code: 'CONFLICT' } });
}
import { encodeCursor, decodeCursor, cursorDate, pageSize } from '../services/pageCursor';

export const ledgerResolvers = {
  Query: {
    ledgers: (_: unknown, __: unknown, ctx: Context) => {
      const userId = requireAuth(ctx);
      return prisma.ledger.findMany({ where: { userId, deletedAt: null }, include: { bank: true } });
    },
    ledger: (_: unknown, { id }: { id: string }, ctx: Context) => {
      const userId = requireAuth(ctx);
      return prisma.ledger.findFirst({ where: { id, userId, deletedAt: null }, include: { bank: true } });
    },
    /** Keyset-paged live ledgers, oldest first (createdAt asc, id asc). */
    ledgersPage: async (_: unknown, { after, limit }: { after?: string; limit?: number }, ctx: Context) => {
      const userId = requireAuth(ctx);
      const size = pageSize(limit);
      const where: Record<string, unknown> = { userId, deletedAt: null };
      if (after) {
        const [createdAt, id] = decodeCursor(after, 2);
        const when = cursorDate(createdAt);
        where.AND = [{ OR: [{ createdAt: { gt: when } }, { createdAt: when, id: { gt: id } }] }];
      }
      const rows = await prisma.ledger.findMany({
        where,
        include: { bank: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: size + 1,
      });
      const hasMore = rows.length > size;
      const items = rows.slice(0, size);
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: hasMore && last ? encodeCursor([last.createdAt.toISOString(), last.id]) : null,
        hasMore,
      };
    },
  },
  Mutation: {
    /**
     * Optional client-generated id (offline create, spec §9). Same id + same user returns the
     * existing ledger; same id owned by someone else is CONFLICT. mutationId replays a retry.
     */
    createLedger: async (
      _: unknown,
      { input, mutationId }: {
        input: { id?: string | null; displayName: string; kind: string; last4?: string; bankId: string };
        mutationId?: string | null;
      },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      const { id, ...fields } = input;
      if (id != null && !UUID_RE.test(id)) throw badInput('id must be a UUID');
      try {
        const { result } = await applyOnce(userId, mutationId, async (db) => {
          if (id) {
            const existing = await db.ledger.findUnique({ where: { id } });
            if (existing) {
              if (existing.userId !== userId) throw idInUse();
              return { entityId: existing.id, ledgerId: existing.id, changed: false };
            }
          }
          const created = await db.ledger.create({
            data: { ...fields, ...(id ? { id } : {}), userId } as any,
          });
          return { entityId: created.id, ledgerId: created.id, changed: true };
        });
        return prisma.ledger.findUniqueOrThrow({ where: { id: result.entityId }, include: { bank: true } });
      } catch (err) {
        // A concurrent create with the same client id won the unique key.
        if (id && isUniqueViolation(err)) {
          const winner = await prisma.ledger.findUnique({ where: { id } });
          if (winner && winner.userId === userId) {
            return prisma.ledger.findUniqueOrThrow({ where: { id }, include: { bank: true } });
          }
          throw idInUse();
        }
        throw err;
      }
    },
    updateLedger: async (
      _: unknown,
      {
        id,
        input,
        baseRevision,
        mutationId,
      }: {
        id: string;
        input: Partial<{ displayName: string; kind: string; last4: string }>;
        baseRevision?: number | null;
        mutationId?: string | null;
      },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      const { result, replayed } = await applyOnce(userId, mutationId, async (db) => {
        if (baseRevision == null) {
          const owned = await db.ledger.findFirst({ where: { id, userId, deletedAt: null } });
          if (!owned) throw notFound('Ledger');
          await db.ledger.update({ where: { id }, data: input as any });
          return { entityId: id, ledgerId: id, changed: true };
        }
        // Compare-and-set, same as recategorize.
        const applied = await db.ledger.updateMany({
          where: { id, userId, deletedAt: null, revision: baseRevision },
          data: input as any,
        });
        if (applied.count === 1) return { entityId: id, ledgerId: id, changed: true };
        const current = await db.ledger.findFirst({ where: { id, userId } });
        if (!current) throw notFound('Ledger');
        throw revisionConflict(plainRow(current));
      });
      const row = await prisma.ledger.findUniqueOrThrow({ where: { id: result.entityId }, include: { bank: true } });
      if (!replayed && result.changed) await invalidateLedgerAnalytics(result.ledgerId);
      return row;
    },
    deleteLedger: async (
      _: unknown,
      { id, baseRevision, mutationId }: { id: string; baseRevision?: number | null; mutationId?: string | null },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      const { result, replayed } = await applyOnce(userId, mutationId, async (db) => {
        // Tombstone the ledger and all its transactions in one DB transaction (spec D-09).
        // The ledger row is the compare-and-set point; a stale baseRevision rolls everything back.
        const now = new Date();
        const applied = await db.ledger.updateMany({
          where: { id, userId, deletedAt: null, ...(baseRevision != null ? { revision: baseRevision } : {}) },
          data: { deletedAt: now },
        });
        if (applied.count === 0) {
          const current = await db.ledger.findFirst({ where: { id, userId } });
          if (!current) throw notFound('Ledger');
          if (current.deletedAt) return { entityId: id, ledgerId: id, changed: false }; // idempotent
          throw revisionConflict(plainRow(current));
        }
        await db.transaction.updateMany({ where: { ledgerId: id, deletedAt: null }, data: { deletedAt: now } });
        return { entityId: id, ledgerId: id, changed: true };
      });
      if (!replayed && result.changed) await invalidateLedgerAnalytics(result.ledgerId);
      return true;
    },
  },
  Ledger: {
    bank: (parent: { bankId: string }) =>
      prisma.bank.findUnique({ where: { id: parent.bankId } }),
    deletedAt: (parent: { deletedAt: Date | null }) => (parent.deletedAt ? parent.deletedAt.toISOString() : null),
    lastStatementAt: async (parent: { id: string }) => {
      const latest = await prisma.statementImport.findFirst({
        where: { ledgerId: parent.id },
        orderBy: { importedAt: 'desc' },
        select: { importedAt: true },
      });
      return latest ? latest.importedAt.toISOString() : null;
    },
    transactions: (
      parent: { id: string },
      { filter }: { filter?: { from?: string; to?: string; category?: string; minAmount?: number; maxAmount?: number } },
    ) => {
      const where: Record<string, unknown> = { ledgerId: parent.id, deletedAt: null };
      if (filter?.from) where.date = { gte: new Date(filter.from) };
      if (filter?.to) where.date = { ...(where.date as object ?? {}), lte: new Date(filter.to) };
      if (filter?.category) where.category = filter.category;
      if (filter?.minAmount != null) where.amountMinorUnits = { gte: filter.minAmount };
      if (filter?.maxAmount != null) where.amountMinorUnits = { ...(where.amountMinorUnits as object ?? {}), lte: filter.maxAmount };
      return prisma.transaction.findMany({ where, orderBy: { date: 'desc' } });
    },
    balance: async (parent: { id: string }) => {
      // Prefer the statement's own closing balance: it includes the opening balance, which the
      // transaction sum does not.
      const latest = await prisma.statementImport.findFirst({
        where: { ledgerId: parent.id, closingBalance: { not: null } },
        orderBy: { closingBalanceAsOf: 'desc' },
      });
      if (latest?.closingBalance != null) {
        return { value: latest.closingBalance, currencyCode: 'INR' };
      }
      // Fallback (no statement with a closing balance): amounts are debit-positive, so the
      // balance is credits minus debits.
      const result = await prisma.transaction.aggregate({
        where: { ledgerId: parent.id, deletedAt: null },
        _sum: { amountMinorUnits: true },
      });
      return { value: -(result._sum.amountMinorUnits ?? 0), currencyCode: 'INR' };
    },
  },
};
