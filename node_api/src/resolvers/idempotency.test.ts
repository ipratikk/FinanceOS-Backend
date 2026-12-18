// node_api/src/resolvers/idempotency.test.ts
// Real DB: a retried mutationId applies once and replays its result (task B-S08).
import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import redis from '../services/redisClient';
import { transactionResolvers } from './transaction';

after(async () => {
  await redis.quit();
  await prisma.$disconnect();
});

const rand = () => crypto.randomBytes(6).toString('hex');
const tm = transactionResolvers.Mutation as any;

async function fixture() {
  const bank = await prisma.bank.create({ data: { name: 'ID', code: `ID${rand()}` } });
  const user = await prisma.user.create({ data: { email: `id-${rand()}@example.test` } });
  const ledger = await prisma.ledger.create({
    data: { displayName: 'ID', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: user.id },
  });
  const tx = await prisma.transaction.create({
    data: {
      date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
      ledgerId: ledger.id, sourceFingerprint: `fp-${rand()}`,
    },
  });
  return { bank, user, ledger, tx, ctx: { userId: user.id } as any };
}

async function cleanup(f: Awaited<ReturnType<typeof fixture>>) {
  await prisma.clientMutation.deleteMany({ where: { userId: f.user.id } });
  await prisma.transaction.deleteMany({ where: { ledgerId: f.ledger.id } });
  await prisma.ledger.deleteMany({ where: { id: f.ledger.id } });
  await prisma.user.deleteMany({ where: { id: f.user.id } });
  await prisma.bank.deleteMany({ where: { id: f.bank.id } });
  await prisma.changeEvent.deleteMany({ where: { userId: f.user.id } });
}

test('retried recategorize with same mutationId replays and applies once', async () => {
  const f = await fixture();
  try {
    const mutationId = `m-${rand()}`;
    const args = { transactionId: f.tx.id, category: 'Food', baseRevision: 1, mutationId };
    const first = await tm.recategorize(null, args, f.ctx);
    const second = await tm.recategorize(null, args, f.ctx); // stale baseRevision, would CONFLICT without replay
    assert.equal(first.revision, 2);
    assert.equal(second.revision, 2);
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: f.tx.id } });
    assert.equal(row.revision, 2);
    assert.equal(row.category, 'Food');
  } finally {
    await cleanup(f);
  }
});

test('a different mutationId with a stale baseRevision still conflicts', async () => {
  const f = await fixture();
  try {
    await tm.recategorize(null, { transactionId: f.tx.id, category: 'A', baseRevision: 1, mutationId: `a-${rand()}` }, f.ctx);
    await assert.rejects(
      tm.recategorize(null, { transactionId: f.tx.id, category: 'B', baseRevision: 1, mutationId: `b-${rand()}` }, f.ctx),
      (err: any) => err.extensions?.code === 'CONFLICT',
    );
  } finally {
    await cleanup(f);
  }
});

test('a failed attempt records nothing, so the same mutationId can succeed later', async () => {
  const f = await fixture();
  try {
    await tm.recategorize(null, { transactionId: f.tx.id, category: 'X', baseRevision: 1 }, f.ctx); // revision -> 2
    const mutationId = `r-${rand()}`;
    await assert.rejects(
      tm.recategorize(null, { transactionId: f.tx.id, category: 'Y', baseRevision: 1, mutationId }, f.ctx),
      (err: any) => err.extensions?.code === 'CONFLICT',
    );
    assert.equal(await prisma.clientMutation.count({ where: { userId: f.user.id, mutationId } }), 0);
    const ok = await tm.recategorize(null, { transactionId: f.tx.id, category: 'Y', baseRevision: 2, mutationId }, f.ctx);
    assert.equal(ok.category, 'Y');
    assert.equal(ok.revision, 3);
  } finally {
    await cleanup(f);
  }
});

test('retried deleteTransaction with same mutationId returns true both times', async () => {
  const f = await fixture();
  try {
    const args = { id: f.tx.id, baseRevision: 1, mutationId: `d-${rand()}` };
    assert.equal(await tm.deleteTransaction(null, args, f.ctx), true);
    assert.equal(await tm.deleteTransaction(null, args, f.ctx), true);
  } finally {
    await cleanup(f);
  }
});
