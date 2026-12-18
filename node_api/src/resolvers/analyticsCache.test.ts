// node_api/src/resolvers/analyticsCache.test.ts
// Real Redis + DB: writes must drop cached analytics for that ledger only (task B-S10).
import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import redis from '../services/redisClient';
import { transactionResolvers } from './transaction';
import { ledgerResolvers } from './ledger';

after(async () => {
  await redis.quit();
  await prisma.$disconnect();
});

const rand = () => crypto.randomBytes(6).toString('hex');
const tm = transactionResolvers.Mutation as any;
const lm = ledgerResolvers.Mutation as any;

async function fixture() {
  const bank = await prisma.bank.create({ data: { name: 'AC', code: `AC${rand()}` } });
  const user = await prisma.user.create({ data: { email: `ac-${rand()}@example.test` } });
  const ledger = await prisma.ledger.create({
    data: { displayName: 'AC', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: user.id },
  });
  const tx = await prisma.transaction.create({
    data: {
      date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
      ledgerId: ledger.id, sourceFingerprint: `fp-${rand()}`,
    },
  });
  return { bank, user, ledger, tx, ctx: { userId: user.id } as any };
}

async function cleanup(userId: string, ledgerId: string, bankId: string, extraKeys: string[]) {
  await prisma.transaction.deleteMany({ where: { ledgerId } });
  await prisma.ledger.deleteMany({ where: { id: ledgerId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.bank.deleteMany({ where: { id: bankId } });
  await prisma.changeEvent.deleteMany({ where: { userId } });
  if (extraKeys.length) await redis.del(...extraKeys);
}

test('recategorize drops this ledger analytics and leaves other ledgers alone', async () => {
  const f = await fixture();
  const other = `other-${rand()}`;
  const mine = `analytics:${f.ledger.id}:2026-01-01:2026-12-31`;
  const theirs = `analytics:${other}::`;
  try {
    await redis.set(mine, '{"stale":true}', 'EX', 300);
    await redis.set(theirs, '{"keep":true}', 'EX', 300);
    await tm.recategorize(null, { transactionId: f.tx.id, category: 'Food', baseRevision: 1 }, f.ctx);
    assert.equal(await redis.get(mine), null);
    assert.equal(await redis.get(theirs), '{"keep":true}');
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id, [theirs]);
  }
});

test('deleteTransaction and updateLedger also invalidate', async () => {
  const f = await fixture();
  const key = `analytics:${f.ledger.id}::`;
  try {
    await redis.set(key, '{"stale":1}', 'EX', 300);
    await lm.updateLedger(null, { id: f.ledger.id, input: { displayName: 'Z' } }, f.ctx);
    assert.equal(await redis.get(key), null);

    await redis.set(key, '{"stale":2}', 'EX', 300);
    await tm.deleteTransaction(null, { id: f.tx.id }, f.ctx);
    assert.equal(await redis.get(key), null);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id, []);
  }
});

test('a no-op idempotent delete does not touch the cache', async () => {
  const f = await fixture();
  const key = `analytics:${f.ledger.id}::`;
  try {
    await tm.deleteTransaction(null, { id: f.tx.id }, f.ctx);
    await redis.set(key, '{"fresh":true}', 'EX', 300);
    await tm.deleteTransaction(null, { id: f.tx.id }, f.ctx); // already tombstoned: no write
    assert.equal(await redis.get(key), '{"fresh":true}');
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id, [key]);
  }
});

test('deleteLedger invalidates after the cascade commits', async () => {
  const f = await fixture();
  const key = `analytics:${f.ledger.id}:x:y`;
  try {
    await redis.set(key, '{"stale":true}', 'EX', 300);
    assert.equal(await lm.deleteLedger(null, { id: f.ledger.id }, f.ctx), true);
    assert.equal(await redis.get(key), null);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id, []);
  }
});
