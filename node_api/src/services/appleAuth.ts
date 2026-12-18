import crypto from 'crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { GraphQLError } from 'graphql';
import { VerifiedProviderClaims } from './providerAuth';

const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_JWKS_URL = new URL('https://appleid.apple.com/auth/keys');

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
function getJwks() {
  if (!jwks) {
    jwks = createRemoteJWKSet(APPLE_JWKS_URL, { cooldownDuration: 5 * 60 * 1000 });
  }
  return jwks;
}

function invalidToken(): never {
  throw new GraphQLError('Invalid Apple sign-in token', {
    extensions: { code: 'INVALID_PROVIDER_TOKEN' },
  });
}

export async function verifyAppleIdToken(
  idToken: string,
  nonce: string,
): Promise<VerifiedProviderClaims> {
  const audience = process.env.APPLE_SERVICE_ID;
  if (!audience) throw new Error('APPLE_SERVICE_ID is not set');

  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, getJwks(), {
      issuer: APPLE_ISSUER,
      audience,
    }));
  } catch {
    invalidToken();
  }

  const expectedNonce = crypto.createHash('sha256').update(nonce).digest('hex');
  if (payload.nonce !== expectedNonce) invalidToken();
  if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') invalidToken();
  if (typeof payload.exp !== 'number') invalidToken();

  return {
    providerUserId: payload.sub,
    email: payload.email,
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
    expiresAt: new Date(payload.exp * 1000),
  };
}
