// node_api/src/resolvers/revisions.test.ts
// Real-DB tests for revision checks on mutations (spec §6). Needs migrations applied.
import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import redis from '../services/redisClient';
import { transactionResolvers } from './transaction';
import { ledgerResolvers } from './ledger';

// Mutations invalidate the analytics cache, which opens a Redis connection. Close it so the process exits.
after(async () => {
  await redis.quit();
  await prisma.$disconnect();
});

const rand = () => crypto.randomBytes(6).toString('hex');
const tm = transactionResolvers.Mutation as any;
const lm = ledgerResolvers.Mutation as any;

async function fixture(label: string) {
  const bank = await prisma.bank.create({ data: { name: `R-${label}`, code: `R${rand()}` } });
  const user = await prisma.user.create({ data: { email: `rev-${rand()}@example.test` } });
  const ledger = await prisma.ledger.create({
    data: { displayName: label, kind: 'BANK_ACCOUNT', bankId: bank.id, userId: user.id },
  });
  const tx = await prisma.transaction.create({
    data: {
      date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
      ledgerId: ledger.id, sourceFingerprint: `fp-${rand()}`,
    },
  });
  return { bank, user, ledger, tx, ctx: { userId: user.id } as any };
}

async function cleanup(userId: string, ledgerId: string, bankId: string) {
  await prisma.transaction.deleteMany({ where: { ledgerId } });
  await prisma.ledger.deleteMany({ where: { id: ledgerId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.bank.deleteMany({ where: { id: bankId } });
  await prisma.changeEvent.deleteMany({ where: { userId } });
}

async function errorOf(p: Promise<unknown>): Promise<any> {
  try { await p; return null; } catch (e: any) { return e; }
}

test('recategorize with matching baseRevision applies, bumps revision, marks MANUAL', async () => {
  const f = await fixture('ok');
  try {
    const out = await tm.recategorize(null, { transactionId: f.tx.id, category: 'Food', baseRevision: 1 }, f.ctx);
    assert.equal(out.category, 'Food');
    assert.equal(out.revision, 2);
    assert.equal(out.categorySource, 'MANUAL');
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('recategorize with stale baseRevision returns CONFLICT, writes nothing', async () => {
  const f = await fixture('stale');
  try {
    await tm.recategorize(null, { transactionId: f.tx.id, category: 'Food' }, f.ctx); // revision -> 2
    const before = await prisma.changeEvent.count({ where: { userId: f.user.id } });
    const err = await errorOf(tm.recategorize(null, { transactionId: f.tx.id, category: 'Travel', baseRevision: 1 }, f.ctx));
    assert.equal(err?.extensions?.code, 'CONFLICT');
    assert.equal(err.extensions.currentRevision, 2);
    assert.equal(err.extensions.current.category, 'Food');
    assert.equal(err.extensions.current.revision, 2);
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: f.tx.id } });
    assert.equal(row.category, 'Food');
    assert.equal(await prisma.changeEvent.count({ where: { userId: f.user.id } }), before);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('concurrent recategorize with the same baseRevision: exactly one wins', async () => {
  const f = await fixture('race');
  try {
    const attempts = await Promise.allSettled([
      tm.recategorize(null, { transactionId: f.tx.id, category: 'A', baseRevision: 1 }, f.ctx),
      tm.recategorize(null, { transactionId: f.tx.id, category: 'B', baseRevision: 1 }, f.ctx),
    ]);
    const fulfilled = attempts.filter((a) => a.status === 'fulfilled');
    const rejected = attempts.filter((a) => a.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal((rejected[0].reason as any).extensions.code, 'CONFLICT');
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: f.tx.id } });
    assert.equal(row.revision, 2);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('tombstoned transaction with matching baseRevision is a CONFLICT (delete beats edit)', async () => {
  const f = await fixture('tomb');
  try {
    await prisma.transaction.update({ where: { id: f.tx.id }, data: { deletedAt: new Date() } }); // revision -> 2
    const err = await errorOf(tm.recategorize(null, { transactionId: f.tx.id, category: 'X', baseRevision: 2 }, f.ctx));
    assert.equal(err?.extensions?.code, 'CONFLICT');
    assert.ok(err.extensions.current.deletedAt);
    // Legacy path (no baseRevision) treats tombstones as not found.
    const legacy = await errorOf(tm.recategorize(null, { transactionId: f.tx.id, category: 'X' }, f.ctx));
    assert.equal(legacy?.extensions?.code, 'NOT_FOUND');
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('another user gets NOT_FOUND, not CONFLICT', async () => {
  const f = await fixture('owner');
  const other = await prisma.user.create({ data: { email: `rev-other-${rand()}@example.test` } });
  try {
    const err = await errorOf(tm.recategorize(null, { transactionId: f.tx.id, category: 'X', baseRevision: 1 }, { userId: other.id }));
    assert.equal(err?.extensions?.code, 'NOT_FOUND');
  } finally {
    await prisma.user.deleteMany({ where: { id: other.id } });
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('empty category is BAD_INPUT', async () => {
  const f = await fixture('empty');
  try {
    const err = await errorOf(tm.recategorize(null, { transactionId: f.tx.id, category: '  ', baseRevision: 1 }, f.ctx));
    assert.equal(err?.extensions?.code, 'BAD_INPUT');
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('updateLedger: matching baseRevision applies; stale returns CONFLICT with current', async () => {
  const f = await fixture('ledger');
  try {
    const ok = await lm.updateLedger(null, { id: f.ledger.id, input: { displayName: 'Renamed' }, baseRevision: 1 }, f.ctx);
    assert.equal(ok.displayName, 'Renamed');
    assert.equal(ok.revision, 2);
    const err = await errorOf(lm.updateLedger(null, { id: f.ledger.id, input: { displayName: 'Stale' }, baseRevision: 1 }, f.ctx));
    assert.equal(err?.extensions?.code, 'CONFLICT');
    assert.equal(err.extensions.current.displayName, 'Renamed');
    assert.equal(err.extensions.currentRevision, 2);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});
