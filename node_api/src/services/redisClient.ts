import Redis from 'ioredis';

// lazyConnect: no socket until the first command. Importing resolvers must not open Redis.
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true });

export default redis;
