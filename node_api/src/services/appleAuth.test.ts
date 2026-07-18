import { test } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';

test('verifyAppleIdToken returns claims when signature, issuer, audience and nonce all check out', async (t) => {
  process.env.APPLE_SERVICE_ID = 'com.financeos.app';
  const rawNonce = 'client-generated-nonce';
  const hashedNonce = crypto.createHash('sha256').update(rawNonce).digest('hex');

  const fakeJose = {
    createRemoteJWKSet: () => 'fake-jwks',
    jwtVerify: async () => ({
      payload: {
        sub: 'apple-user-1',
        email: 'person@example.com',
        email_verified: true,
        nonce: hashedNonce,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
    }),
  };
  t.mock.module('jose', { namedExports: fakeJose });
  const { verifyAppleIdToken } = await import('./appleAuth');

  const claims = await verifyAppleIdToken('fake-apple-id-token', rawNonce);
  assert.strictEqual(claims.providerUserId, 'apple-user-1');
  assert.strictEqual(claims.email, 'person@example.com');
  assert.strictEqual(claims.emailVerified, true);
});

test('verifyAppleIdToken rejects when the nonce does not match', async (t) => {
  process.env.APPLE_SERVICE_ID = 'com.financeos.app';
  const fakeJose = {
    createRemoteJWKSet: () => 'fake-jwks',
    jwtVerify: async () => ({
      payload: {
        sub: 'apple-user-1',
        email: 'person@example.com',
        email_verified: true,
        nonce: 'wrong-hash',
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
    }),
  };
  t.mock.module('jose', { namedExports: fakeJose });
  delete require.cache[require.resolve('./appleAuth')];
  const { verifyAppleIdToken } = await import('./appleAuth');

  await assert.rejects(
    () => verifyAppleIdToken('fake-apple-id-token', 'client-generated-nonce'),
    (err: any) => err.extensions?.code === 'INVALID_PROVIDER_TOKEN',
  );
});

test('verifyAppleIdToken rejects when jose throws (bad signature/issuer/expiry)', async (t) => {
  process.env.APPLE_SERVICE_ID = 'com.financeos.app';
  const fakeJose = {
    createRemoteJWKSet: () => 'fake-jwks',
    jwtVerify: async () => {
      throw new Error('signature verification failed');
    },
  };
  t.mock.module('jose', { namedExports: fakeJose });
  delete require.cache[require.resolve('./appleAuth')];
  const { verifyAppleIdToken } = await import('./appleAuth');

  await assert.rejects(
    () => verifyAppleIdToken('fake-apple-id-token', 'client-generated-nonce'),
    (err: any) => err.extensions?.code === 'INVALID_PROVIDER_TOKEN',
  );
});
