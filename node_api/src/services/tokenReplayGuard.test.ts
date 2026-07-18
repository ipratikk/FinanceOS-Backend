import { test } from 'node:test';
import assert from 'node:assert';

test('consumeIdTokenOnce allows first use and rejects replay', async (t) => {
  const store = new Set<string>();
  const fakeRedis = {
    set: async (key: string, _value: string, ..._rest: unknown[]) => {
      if (store.has(key)) return null; // NX semantics: key exists, no-op
      store.add(key);
      return 'OK';
    },
  };
  t.mock.module('./redisClient.ts', { defaultExport: fakeRedis });
  const { consumeIdTokenOnce } = await import('./tokenReplayGuard');

  const expiresAt = new Date(Date.now() + 60_000);
  await consumeIdTokenOnce('sample-id-token', expiresAt);
  await assert.rejects(
    () => consumeIdTokenOnce('sample-id-token', expiresAt),
    (err: any) => err.extensions?.code === 'INVALID_PROVIDER_TOKEN',
  );
});

test('consumeIdTokenOnce treats a past expiresAt as already-expired but still single-use for 1 second', async (t) => {
  const store = new Set<string>();
  const fakeRedis = {
    set: async (key: string) => {
      if (store.has(key)) return null;
      store.add(key);
      return 'OK';
    },
  };
  t.mock.module('./redisClient.ts', { defaultExport: fakeRedis });
  const { consumeIdTokenOnce } = await import('./tokenReplayGuard');

  const alreadyExpired = new Date(Date.now() - 60_000);
  await consumeIdTokenOnce('another-token', alreadyExpired);
  await assert.rejects(() => consumeIdTokenOnce('another-token', alreadyExpired));
});
