import { test } from 'node:test';
import assert from 'node:assert';

test('enforceRateLimit allows requests under the limit and rejects over it', async (t) => {
  const store = new Map<string, number>();
  const fakeRedis = {
    incr: async (key: string) => {
      const next = (store.get(key) ?? 0) + 1;
      store.set(key, next);
      return next;
    },
    expire: async () => 1,
  };
  t.mock.module('./redisClient.ts', { defaultExport: fakeRedis });
  const { enforceRateLimit } = await import('./rateLimiter');

  await enforceRateLimit('test-key', 2, 60);
  await enforceRateLimit('test-key', 2, 60);
  await assert.rejects(
    () => enforceRateLimit('test-key', 2, 60),
    (err: any) => err.extensions?.code === 'RATE_LIMITED',
  );
});
