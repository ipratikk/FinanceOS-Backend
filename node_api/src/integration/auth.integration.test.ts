// node_api/src/integration/auth.integration.test.ts
import { test } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import redis from '../services/redisClient';

test('sign-in -> create ledger -> query -> refresh -> logout, end to end', async (t) => {
  process.env.JWT_SECRET = 'integration-test-secret';

  const rawNonce = 'integration-nonce';
  const hashedNonce = crypto.createHash('sha256').update(rawNonce).digest('hex');
  const fakeClaims = {
    providerUserId: `apple-integration-${Date.now()}`,
    email: `integration-${Date.now()}@example.com`,
    emailVerified: true,
    expiresAt: new Date(Date.now() + 3600_000),
  };

  t.mock.module('../services/appleAuth.ts', {
    namedExports: { verifyAppleIdToken: async () => fakeClaims },
  });

  const { authResolvers } = await import('../resolvers/auth');
  const { ledgerResolvers } = await import('../resolvers/ledger');
  const { bankResolvers } = await import('../resolvers/bank');

  const signInResult = await authResolvers.Mutation.signInWithApple(
    null,
    { idToken: `fake-idtoken-${Date.now()}`, nonce: rawNonce, deviceLabel: 'integration-test' },
    { ip: '127.0.0.1' } as any,
  );
  assert.ok(signInResult.accessToken);
  assert.ok(signInResult.refreshToken);

  const ctx = { userId: signInResult.user.id, refreshToken: signInResult.refreshToken } as any;

  const bank = await bankResolvers.Mutation.createBank(
    null,
    { input: { name: 'Integration Bank', code: `INT${Date.now()}` } },
    ctx,
  );

  const ledger = await ledgerResolvers.Mutation.createLedger(
    null,
    { input: { displayName: 'Test Account', kind: 'BANK_ACCOUNT', bankId: bank.id } },
    ctx,
  );
  assert.strictEqual((ledger as any).userId, signInResult.user.id);

  const ledgers = await ledgerResolvers.Query.ledgers(null, {}, ctx);
  assert.ok((ledgers as any[]).some((l) => l.id === ledger.id));

  const refreshed = await authResolvers.Mutation.refreshAccessToken(null, {}, ctx);
  assert.notStrictEqual(refreshed.refreshToken, signInResult.refreshToken);

  const loggedOut = await authResolvers.Mutation.logout(
    null,
    {},
    { ...ctx, refreshToken: refreshed.refreshToken } as any,
  );
  assert.strictEqual(loggedOut, true);

  // Cleanup so repeated test runs don't accumulate rows.
  await prisma.ledger.deleteMany({ where: { userId: signInResult.user.id } });
  await prisma.bank.deleteMany({ where: { id: bank.id } });
  await prisma.refreshToken.deleteMany({ where: { userId: signInResult.user.id } });
  await prisma.userIdentity.deleteMany({ where: { userId: signInResult.user.id } });
  await prisma.user.deleteMany({ where: { id: signInResult.user.id } });
  await redis.quit();
});
