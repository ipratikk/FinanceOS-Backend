import { GraphQLError } from 'graphql';
import redis from './redisClient';

export async function enforceRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<void> {
  const redisKey = `ratelimit:${key}`;
  const count = await redis.incr(redisKey);
  if (count === 1) {
    await redis.expire(redisKey, windowSeconds);
  }
  if (count > limit) {
    throw new GraphQLError('Too many requests, please try again later', {
      extensions: { code: 'RATE_LIMITED' },
    });
  }
}
