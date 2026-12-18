import { test } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import {
  issueRefreshFamily,
  rotateRefreshToken,
  revokeFamilyByRawToken,
  revokeAllFamiliesForUser,
  revokeFamilyById,
  listSessions,
} from './refreshTokens';

function hashOf(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function fakePrisma() {
  const rows = new Map<string, any>();
  return {
    rows,
    refreshToken: {
      create: async (args: any) => {
        const row = { id: `rt-${rows.size + 1}`, revokedAt: null, ...args.data };
        rows.set(row.id, row);
        return row;
      },
      findUnique: async (args: any) => {
        const byHash = [...rows.values()].find((r) => r.tokenHash === args.where.tokenHash);
        return byHash ?? null;
      },
      findFirst: async (args: any) => {
        return (
          [...rows.values()].find(
            (r) => r.id === args.where.id && r.userId === args.where.userId,
          ) ?? null
        );
      },
      update: async (args: any) => {
        const row = rows.get(args.where.id);
        Object.assign(row, args.data);
        return row;
      },
      updateMany: async (args: any) => {
        let count = 0;
        for (const row of rows.values()) {
          if (row.familyId === args.where.familyId || row.userId === args.where.userId) {
            Object.assign(row, args.data);
            count += 1;
          }
        }
        return { count };
      },
      findMany: async (args: any) => {
        return [...rows.values()].filter((r) => {
          if (r.userId !== args.where.userId) return false;
          if ('revokedAt' in args.where && args.where.revokedAt === null && r.revokedAt) return false;
          return true;
        });
      },
    },
  };
}

test('issueRefreshFamily then rotateRefreshToken succeeds and revokes the old token', async () => {
  const prisma = fakePrisma();
  const { rawToken, familyId } = await issueRefreshFamily(prisma as any, 'user-1', 'iPhone');
  assert.ok(familyId);

  const rotated = await rotateRefreshToken(prisma as any, rawToken);
  assert.strictEqual(rotated.userId, 'user-1');
  assert.notStrictEqual(rotated.rawToken, rawToken);

  const oldRow = [...prisma.rows.values()].find((r) => r.tokenHash === hashOf(rawToken));
  assert.ok(oldRow.revokedAt);
});

test('rotateRefreshToken rejects an unknown token', async () => {
  const prisma = fakePrisma();
  await assert.rejects(
    () => rotateRefreshToken(prisma as any, 'never-issued'),
    (err: any) => err.extensions?.code === 'INVALID_REFRESH_TOKEN',
  );
});

test('reusing an already-rotated (revoked) token revokes the whole family and rejects', async () => {
  const prisma = fakePrisma();
  const { rawToken } = await issueRefreshFamily(prisma as any, 'user-1');
  const rotated = await rotateRefreshToken(prisma as any, rawToken);

  // Attacker replays the original (now-revoked) token.
  await assert.rejects(
    () => rotateRefreshToken(prisma as any, rawToken),
    (err: any) => err.extensions?.code === 'INVALID_REFRESH_TOKEN',
  );

  // The legitimate rotated token must now also be revoked (whole family nuked).
  await assert.rejects(() => rotateRefreshToken(prisma as any, rotated.rawToken));
});

test('rotateRefreshToken rejects once past absoluteExpiresAt even if expiresAt is fine', async () => {
  const prisma = fakePrisma();
  const { rawToken } = await issueRefreshFamily(prisma as any, 'user-1');
  const row = [...prisma.rows.values()][0];
  row.absoluteExpiresAt = new Date(Date.now() - 1000);

  await assert.rejects(
    () => rotateRefreshToken(prisma as any, rawToken),
    (err: any) => err.extensions?.code === 'INVALID_REFRESH_TOKEN',
  );
});

test('revokeFamilyByRawToken revokes just that family', async () => {
  const prisma = fakePrisma();
  const { rawToken } = await issueRefreshFamily(prisma as any, 'user-1');
  await revokeFamilyByRawToken(prisma as any, rawToken);
  await assert.rejects(() => rotateRefreshToken(prisma as any, rawToken));
});

test('revokeAllFamiliesForUser revokes every session for that user', async () => {
  const prisma = fakePrisma();
  const a = await issueRefreshFamily(prisma as any, 'user-1');
  const b = await issueRefreshFamily(prisma as any, 'user-1');
  await revokeAllFamiliesForUser(prisma as any, 'user-1');
  await assert.rejects(() => rotateRefreshToken(prisma as any, a.rawToken));
  await assert.rejects(() => rotateRefreshToken(prisma as any, b.rawToken));
});

test('revokeFamilyById refuses to revoke a session belonging to a different user', async () => {
  const prisma = fakePrisma();
  await issueRefreshFamily(prisma as any, 'user-1');
  const otherUsersRowId = [...prisma.rows.values()][0].id;
  await assert.rejects(
    () => revokeFamilyById(prisma as any, 'attacker-user', otherUsersRowId),
    (err: any) => err.extensions?.code === 'NOT_FOUND',
  );
});

test('listSessions marks the session matching currentRawToken as current', async () => {
  const prisma = fakePrisma();
  const a = await issueRefreshFamily(prisma as any, 'user-1', 'iPhone');
  await issueRefreshFamily(prisma as any, 'user-1', 'iPad');

  const sessions = await listSessions(prisma as any, 'user-1', a.rawToken);
  assert.strictEqual(sessions.length, 2);
  const current = sessions.filter((s) => s.current);
  assert.strictEqual(current.length, 1);
  assert.strictEqual(current[0].deviceLabel, 'iPhone');
});

test('listSessions excludes revoked families', async () => {
  const prisma = fakePrisma();
  const a = await issueRefreshFamily(prisma as any, 'user-1', 'iPhone');
  const b = await issueRefreshFamily(prisma as any, 'user-1', 'iPad');
  await revokeFamilyByRawToken(prisma as any, a.rawToken);

  const sessions = await listSessions(prisma as any, 'user-1');
  assert.strictEqual(sessions.length, 1);
  assert.strictEqual(sessions[0].deviceLabel, 'iPad');
});
