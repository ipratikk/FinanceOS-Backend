import { GraphQLError } from 'graphql';
import { parseFile, importTransactions, ParsedTransaction } from '../services/python';

/** Closing balance printed on the statement's latest-dated row (ties resolve to the later row). */
function latestClosingBalance(
  transactions: ParsedTransaction[],
): { balance: number; asOf: Date } | null {
  let best: { balance: number; asOf: Date } | null = null;
  for (const t of transactions) {
    if (t.closingBalanceMinorUnits == null) continue;
    const asOf = new Date(t.postedAt);
    if (!best || asOf.getTime() >= best.asOf.getTime()) {
      best = { balance: t.closingBalanceMinorUnits, asOf };
    }
  }
  return best;
}
import { decryptPassword, EncryptedPassword } from '../services/passwordCrypto';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';
import { findRecorded, isUniqueViolation } from '../services/idempotency';
import { Prisma } from '@prisma/client';

interface FileUpload {
  filename: string;
  mimetype: string;
  encoding: string;
  createReadStream: () => NodeJS.ReadableStream;
}

export const uploadResolvers = {
  Mutation: {
    uploadStatement: async (
      _: unknown,
      {
        ledgerId,
        file,
        password,
        mutationId,
      }: { ledgerId: string; file: Promise<FileUpload>; password?: EncryptedPassword; mutationId?: string | null },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);

      // Ownership check BEFORE any call into python_service — python_service
      // trusts ledgerId blindly, so this is the only place enforcing it.
      const ledger = await prisma.ledger.findFirst({
        where: { id: ledgerId, userId },
        include: { bank: true },
      });
      if (!ledger) {
        throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
      }

      // Replay: this mutationId already imported. Return the stored result, import nothing.
      const prior = mutationId ? await findRecorded(userId, mutationId) : null;
      if (prior) return { ...prior, ledger };

      const { filename, createReadStream } = await file;

      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream();
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', resolve);
        stream.on('error', reject);
      });
      const buffer = Buffer.concat(chunks);

      const plaintextPassword = password ? decryptPassword(password) : undefined;
      const parsed = await parseFile(buffer, filename, undefined, plaintextPassword);
      if (parsed.password_required) {
        throw new Error('Incorrect or missing password for this file');
      }
      // Python commits transactions itself; its unique key makes a retry of this call safe.
      // It runs outside the DB transaction below so a slow import does not hold one open.
      const imported = await importTransactions(ledgerId, parsed.transactions);
      const closing = latestClosingBalance(parsed.transactions);
      const result = { imported: imported.imported, duplicates: imported.duplicates, errors: imported.errors };

      // StatementImport and the mutation record commit together: one history row per mutationId.
      try {
        await prisma.$transaction(async (db) => {
          await db.statementImport.create({
            data: {
              ledgerId,
              imported: result.imported,
              duplicates: result.duplicates,
              closingBalance: closing?.balance ?? null,
              closingBalanceAsOf: closing?.asOf ?? null,
            },
          });
          if (mutationId) {
            await db.clientMutation.create({
              data: { userId, mutationId, resultJson: result as unknown as Prisma.InputJsonValue },
            });
          }
        });
      } catch (err) {
        // A concurrent request with the same mutationId committed first: replay its result.
        const winner = mutationId && isUniqueViolation(err) ? await findRecorded(userId, mutationId) : null;
        if (winner) return { ...winner, ledger };
        throw err;
      }

      return { ...result, ledger };
    },
  },
};
