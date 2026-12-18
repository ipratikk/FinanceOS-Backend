import { test } from 'node:test';
import assert from 'node:assert';

test('buildContext extracts userId, refreshToken, and ip', async (t) => {
  t.mock.module('./jwt.ts', {
    namedExports: { verifyAccessToken: (token: string) => (token === 'good-token' ? 'user-1' : null) },
  });
  const { buildContext } = await import('./authContext');

  const ctx = buildContext({
    req: {
      headers: { authorization: 'Bearer good-token', 'x-refresh-token': 'some-refresh' },
      ip: '203.0.113.7',
    },
  });
  assert.strictEqual(ctx.userId, 'user-1');
  assert.strictEqual(ctx.refreshToken, 'some-refresh');
  assert.strictEqual(ctx.ip, '203.0.113.7');
});

test('buildContext leaves userId/refreshToken undefined and falls back to "unknown" ip when absent', async (t) => {
  t.mock.module('./jwt.ts', { namedExports: { verifyAccessToken: () => null } });
  const { buildContext } = await import('./authContext');

  const ctx = buildContext({ req: { headers: {} } });
  assert.strictEqual(ctx.userId, undefined);
  assert.strictEqual(ctx.refreshToken, undefined);
  assert.strictEqual(ctx.ip, 'unknown');
});

test('requireAuth returns userId when present', async () => {
  const { requireAuth } = await import('./authContext');
  assert.strictEqual(requireAuth({ userId: 'user-1', ip: 'unknown' }), 'user-1');
});

test('requireAuth throws UNAUTHENTICATED when userId is missing', async () => {
  const { requireAuth } = await import('./authContext');
  assert.throws(
    () => requireAuth({ ip: 'unknown' }),
    (err: any) => err.extensions?.code === 'UNAUTHENTICATED',
  );
});
