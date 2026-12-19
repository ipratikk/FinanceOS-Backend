// node_api/src/services/idempotency.ts
// Runs a client mutation at most once per (userId, mutationId) (spec §6, task B-S08).
// The work and the ClientMutation record commit in one DB transaction, so they succeed or fail together.
// CONFLICT and other errors roll back and store nothing: the client may retry with the same mutationId.
import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';

export interface MutationResult {
  entityId: string;
  ledgerId: string;
  /** false for no-op writes (already tombstoned): skip cache invalidation. */
  changed: boolean;
}

// Derived from the extended client so it matches what prisma.$transaction passes in.
type Db = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

export async function applyOnce(
  userId: string,
  mutationId: string | null | undefined,
  work: (db: Db) => Promise<MutationResult>,
): Promise<{ result: MutationResult; replayed: boolean }> {
  const run = () => prisma.$transaction(
    async (db) => {
      if (mutationId) {
        const prior = await db.clientMutation.findUnique({
          where: { userId_mutationId: { userId, mutationId } },
        });
        if (prior) return { result: prior.resultJson as unknown as MutationResult, replayed: true };
      }
      const result = await work(db);
      if (mutationId) {
        await db.clientMutation.create({
          data: { userId, mutationId, resultJson: result as unknown as Prisma.InputJsonValue },
        });
      }
      return { result, replayed: false };
    },
    { timeout: 15000 },
  );

  try {
    return await run();
  } catch (err) {
    // A concurrent request with the same mutationId won the race: replay its result.
    if (mutationId && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const prior = await prisma.clientMutation.findUnique({
        where: { userId_mutationId: { userId, mutationId } },
      });
      if (prior) return { result: prior.resultJson as unknown as MutationResult, replayed: true };
    }
    throw err;
  }
}

/** Stored result for a mutation this user already applied, or null. */
export async function findRecorded(userId: string, mutationId: string): Promise<MutationResult | null> {
  const prior = await prisma.clientMutation.findUnique({ where: { userId_mutationId: { userId, mutationId } } });
  return prior ? (prior.resultJson as unknown as MutationResult) : null;
}

/** True when err is a unique-key violation (P2002), e.g. a concurrent request won the race. */
export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}
