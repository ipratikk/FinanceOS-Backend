import { test } from 'node:test';
import assert from 'node:assert';

function fakeOAuth2ClientClass(payload: Record<string, unknown> | null, throwOnVerify = false) {
  return class {
    async verifyIdToken() {
      if (throwOnVerify) throw new Error('invalid token');
      return { getPayload: () => payload };
    }
  };
}

test('verifyGoogleIdToken returns claims when audience and nonce check out', async (t) => {
  process.env.GOOGLE_CLIENT_ID = 'google-client-id';
  t.mock.module('google-auth-library', {
    namedExports: {
      OAuth2Client: fakeOAuth2ClientClass({
        sub: 'google-user-1',
        email: 'person@example.com',
        email_verified: true,
        nonce: 'expected-nonce',
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    },
  });
  const { verifyGoogleIdToken } = await import('./googleAuth');

  const claims = await verifyGoogleIdToken('fake-google-id-token', 'expected-nonce');
  assert.strictEqual(claims.providerUserId, 'google-user-1');
  assert.strictEqual(claims.email, 'person@example.com');
  assert.strictEqual(claims.emailVerified, true);
});

test('verifyGoogleIdToken rejects when nonce does not match', async (t) => {
  process.env.GOOGLE_CLIENT_ID = 'google-client-id';
  t.mock.module('google-auth-library', {
    namedExports: {
      OAuth2Client: fakeOAuth2ClientClass({
        sub: 'google-user-1',
        email: 'person@example.com',
        email_verified: true,
        nonce: 'wrong-nonce',
      }),
    },
  });
  delete require.cache[require.resolve('./googleAuth')];
  const { verifyGoogleIdToken } = await import('./googleAuth');

  await assert.rejects(
    () => verifyGoogleIdToken('fake-google-id-token', 'expected-nonce'),
    (err: any) => err.extensions?.code === 'INVALID_PROVIDER_TOKEN',
  );
});

test('verifyGoogleIdToken rejects when the library throws', async (t) => {
  process.env.GOOGLE_CLIENT_ID = 'google-client-id';
  t.mock.module('google-auth-library', {
    namedExports: { OAuth2Client: fakeOAuth2ClientClass(null, true) },
  });
  delete require.cache[require.resolve('./googleAuth')];
  const { verifyGoogleIdToken } = await import('./googleAuth');

  await assert.rejects(
    () => verifyGoogleIdToken('fake-google-id-token', 'expected-nonce'),
    (err: any) => err.extensions?.code === 'INVALID_PROVIDER_TOKEN',
  );
});
