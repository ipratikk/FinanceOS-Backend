import { test } from 'node:test';
import assert from 'node:assert';
import { resolveOrCreateUser } from './identityResolution';

function fakePrisma(overrides: Partial<any> = {}) {
  return {
    $transaction: async (fn: (tx: any) => Promise<unknown>) => fn(overrides),
    ...overrides,
  };
}

test('exact identity match returns the existing linked user', async () => {
  const existingUser = { id: 'user-1', email: 'a@example.com' };
  const prisma = fakePrisma({
    userIdentity: {
      findUnique: async () => ({ userId: 'user-1', user: existingUser }),
    },
  });
  const result = await resolveOrCreateUser(prisma as any, 'APPLE', {
    providerUserId: 'apple-1',
    email: 'a@example.com',
    emailVerified: true,
    expiresAt: new Date(),
  });
  assert.deepStrictEqual(result, existingUser);
});

test('email collision with no identity match rejects with EMAIL_ALREADY_REGISTERED', async () => {
  const prisma = fakePrisma({
    userIdentity: { findUnique: async () => null },
    user: { findUnique: async () => ({ id: 'user-2', email: 'b@example.com' }) },
  });
  await assert.rejects(
    () =>
      resolveOrCreateUser(prisma as any, 'GOOGLE', {
        providerUserId: 'google-1',
        email: 'b@example.com',
        emailVerified: true,
        expiresAt: new Date(),
      }),
    (err: any) => err.extensions?.code === 'EMAIL_ALREADY_REGISTERED',
  );
});

test('no match and unverified email rejects with UNVERIFIED_EMAIL', async () => {
  const prisma = fakePrisma({
    userIdentity: { findUnique: async () => null },
    user: { findUnique: async () => null },
  });
  await assert.rejects(
    () =>
      resolveOrCreateUser(prisma as any, 'GOOGLE', {
        providerUserId: 'google-2',
        email: 'c@example.com',
        emailVerified: false,
        expiresAt: new Date(),
      }),
    (err: any) => err.extensions?.code === 'UNVERIFIED_EMAIL',
  );
});

test('no match and verified email creates a new user + identity', async () => {
  const created = { id: 'user-3', email: 'd@example.com' };
  let createdIdentity: any = null;
  const prisma = fakePrisma({
    userIdentity: {
      findUnique: async () => null,
      create: async (args: any) => {
        createdIdentity = args.data;
        return createdIdentity;
      },
    },
    user: {
      findUnique: async () => null,
      create: async () => created,
    },
  });
  const result = await resolveOrCreateUser(prisma as any, 'GOOGLE', {
    providerUserId: 'google-3',
    email: 'd@example.com',
    emailVerified: true,
    expiresAt: new Date(),
  });
  assert.deepStrictEqual(result, created);
  assert.strictEqual(createdIdentity.provider, 'GOOGLE');
  assert.strictEqual(createdIdentity.providerUserId, 'google-3');
  assert.strictEqual(createdIdentity.userId, 'user-3');
});
