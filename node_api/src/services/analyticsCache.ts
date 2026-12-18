// node_api/src/services/analyticsCache.ts
// Drops cached analytics for a ledger after a write (task B-S10).
// python_service writes keys `analytics:<ledgerId>:<from>:<to>` and `analytics:all:...` with a
// 5-minute TTL and only invalidates on /import. Node writes must invalidate too.
import redis from './redisClient';

async function deleteByPattern(pattern: string): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

/**
 * Called after the DB write has committed. A Redis failure is logged, not thrown: the write
 * already happened, and the cache TTL bounds how long a stale value can be served.
 */
export async function invalidateLedgerAnalytics(ledgerId: string): Promise<void> {
  try {
    await deleteByPattern(`analytics:${ledgerId}:*`);
    await deleteByPattern('analytics:all:*');
  } catch (err) {
    console.warn('analytics cache invalidation failed; entries expire by TTL', err);
  }
}
