import crypto from 'crypto';
import { GraphQLError } from 'graphql';
import redis from './redisClient';

export async function consumeIdTokenOnce(idToken: string, expiresAt: Date): Promise<void> {
  const hash = crypto.createHash('sha256').update(idToken).digest('hex');
  const key = `idtoken:used:${hash}`;
  const ttlSeconds = Math.max(1, Math.ceil((expiresAt.getTime() - Date.now()) / 1000));
  const result = await redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  if (result !== 'OK') {
    throw new GraphQLError('This sign-in token has already been used', {
      extensions: { code: 'INVALID_PROVIDER_TOKEN' },
    });
  }
}
