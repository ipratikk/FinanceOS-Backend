import { test } from 'node:test';
import assert from 'node:assert';

function baseMocks(overrides: Record<string, unknown> = {}) {
  return {
    '../services/appleAuth.ts': {
      namedExports: {
        verifyAppleIdToken: async () => ({
          providerUserId: 'apple-1',
          email: 'a@example.com',
          emailVerified: true,
          expiresAt: new Date(Date.now() + 3600_000),
        }),
      },
    },
    '../services/tokenReplayGuard.ts': {
      namedExports: { consumeIdTokenOnce: async () => undefined },
    },
    '../services/identityResolution.ts': {
      namedExports: {
        resolveOrCreateUser: async () => ({ id: 'user-1', email: 'a@example.com' }),
      },
    },
    '../services/refreshTokens.ts': {
      namedExports: {
        issueRefreshFamily: async () => ({ rawToken: 'raw-refresh', familyId: 'family-1' }),
      },
    },
    '../services/jwt.ts': {
      namedExports: { signAccessToken: () => 'signed-access-token' },
    },
    '../services/rateLimiter.ts': {
      namedExports: { enforceRateLimit: async () => undefined },
    },
    '../prisma/client.ts': { defaultExport: {} },
    ...overrides,
  };
}

test('signInWithApple returns an AuthPayload on success', async (t) => {
  for (const [path, mock] of Object.entries(baseMocks())) {
    t.mock.module(path, mock as any);
  }
  const { authResolvers } = await import('./auth');

  const result = await authResolvers.Mutation.signInWithApple(
    null,
    { idToken: 'fake-token', nonce: 'nonce-value', deviceLabel: 'iPhone' },
    { ip: '127.0.0.1' } as any,
  );

  assert.strictEqual(result.accessToken, 'signed-access-token');
  assert.strictEqual(result.refreshToken, 'raw-refresh');
  assert.strictEqual(result.user.id, 'user-1');
});

test('me requires authentication', async (t) => {
  for (const [path, mock] of Object.entries(baseMocks())) {
    t.mock.module(path, mock as any);
  }
  delete require.cache[require.resolve('./auth')];
  const { authResolvers } = await import('./auth');

  await assert.rejects(
    () => authResolvers.Query.me(null, {}, {} as any),
    (err: any) => err.extensions?.code === 'UNAUTHENTICATED',
  );
});

test('me returns the authenticated user', async (t) => {
  const mocks = baseMocks({
    '../prisma/client.ts': {
      defaultExport: { user: { findUniqueOrThrow: async () => ({ id: 'user-1', email: 'a@example.com' }) } },
    },
  });
  for (const [path, mock] of Object.entries(mocks)) {
    t.mock.module(path, mock as any);
  }
  delete require.cache[require.resolve('./auth')];
  const { authResolvers } = await import('./auth');

  const user = await authResolvers.Query.me(null, {}, { userId: 'user-1' } as any);
  assert.strictEqual(user.id, 'user-1');
});

test('refreshAccessToken rejects when no X-Refresh-Token header was sent', async (t) => {
  for (const [path, mock] of Object.entries(baseMocks())) {
    t.mock.module(path, mock as any);
  }
  delete require.cache[require.resolve('./auth')];
  const { authResolvers } = await import('./auth');

  await assert.rejects(
    () => authResolvers.Mutation.refreshAccessToken(null, {}, {} as any),
    (err: any) => err.extensions?.code === 'INVALID_REFRESH_TOKEN',
  );
});
