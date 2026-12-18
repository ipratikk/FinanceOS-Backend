import { OAuth2Client } from 'google-auth-library';
import { GraphQLError } from 'graphql';
import { VerifiedProviderClaims } from './providerAuth';

function invalidToken(): never {
  throw new GraphQLError('Invalid Google sign-in token', {
    extensions: { code: 'INVALID_PROVIDER_TOKEN' },
  });
}

export async function verifyGoogleIdToken(
  idToken: string,
  nonce: string,
): Promise<VerifiedProviderClaims> {
  const audience = process.env.GOOGLE_CLIENT_ID;
  if (!audience) throw new Error('GOOGLE_CLIENT_ID is not set');

  const client = new OAuth2Client();
  let payload;
  try {
    const ticket = await client.verifyIdToken({ idToken, audience });
    payload = ticket.getPayload();
  } catch {
    invalidToken();
  }

  if (!payload) invalidToken();
  if (payload.nonce !== nonce) invalidToken();
  if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') invalidToken();
  if (typeof payload.exp !== 'number') invalidToken();

  return {
    providerUserId: payload.sub,
    email: payload.email,
    emailVerified: payload.email_verified === true,
    expiresAt: new Date(payload.exp * 1000),
  };
}
