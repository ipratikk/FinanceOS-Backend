// node_api/src/resolvers/syncContract.test.ts
// Real DB: sync contract edge cases not covered elsewhere (task B-S16, spec §5-§7).
import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import redis from '../services/redisClient';
import { syncResolvers } from './sync';
import { transactionResolvers } from './transaction';
import { ledgerResolvers } from './ledger';

after(async () => {
  await redis.quit();
  await prisma.$disconnect();
});

const rand = () => crypto.randomBytes(6).toString('hex');
const sq = syncResolvers.Query as any;
const tm = transactionResolvers.Mutation as any;
const lm = ledgerResolvers.Mutation as any;

async function owner(label: string) {
  const bank = await prisma.bank.create({ data: { name: `C-${label}`, code: `C${rand()}` } });
  const user = await prisma.user.create({ data: { email: `contract-${rand()}@example.test` } });
  const ledger = await prisma.ledger.create({
    data: { displayName: label, kind: 'BANK_ACCOUNT', bankId: bank.id, userId: user.id },
  });
  return { bank, user, ledger, ctx: { userId: user.id } as any };
}

async function tx(ledgerId: string) {
  return prisma.transaction.create({
    data: {
      date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
      ledgerId, sourceFingerprint: `fp-${rand()}`,
    },
  });
}

async function cleanup(f: Awaited<ReturnType<typeof owner>>) {
  await prisma.clientMutation.deleteMany({ where: { userId: f.user.id } });
  await prisma.changeEvent.deleteMany({ where: { userId: f.user.id } });
  await prisma.transaction.deleteMany({ where: { ledgerId: f.ledger.id } });
  await prisma.ledger.deleteMany({ where: { id: f.ledger.id } });
  await prisma.user.deleteMany({ where: { id: f.user.id } });
  await prisma.bank.deleteMany({ where: { id: f.bank.id } });
}

test('re-reading the same changes cursor returns the same events and cursor', async () => {
  const f = await owner('replay');
  try {
    await tx(f.ledger.id);
    await tx(f.ledger.id);
    const first = await sq.changes(null, { after: null, limit: 1000 }, f.ctx);
    const cursor = first.changes[0].seq;
    const a = await sq.changes(null, { after: cursor, limit: 1000 }, f.ctx);
    const b = await sq.changes(null, { after: cursor, limit: 1000 }, f.ctx);
    assert.deepEqual(a.changes, b.changes);
    assert.equal(a.nextCursor, b.nextCursor);
    assert.equal(a.headCursor, b.headCursor);
  } finally {
    await cleanup(f);
  }
});

test('a mutationId is scoped per user: the same string from another user still applies', async () => {
  const a = await owner('mutA');
  const b = await owner('mutB');
  try {
    const shared = `shared-${rand()}`;
    const ta = await tx(a.ledger.id);
    const tb = await tx(b.ledger.id);
    const ra = await tm.recategorize(null, { transactionId: ta.id, category: 'A', baseRevision: 1, mutationId: shared }, a.ctx);
    const rb = await tm.recategorize(null, { transactionId: tb.id, category: 'B', baseRevision: 1, mutationId: shared }, b.ctx);
    assert.equal(ra.category, 'A');
    assert.equal(rb.category, 'B', 'user B must not replay user A\'s stored result');
    assert.equal(rb.revision, 2);
  } finally {
    await cleanup(a);
    await cleanup(b);
  }
});

test('deleteLedger emits one DELETE event per row: the ledger and each transaction', async () => {
  const f = await owner('cascade');
  try {
    const t1 = await tx(f.ledger.id);
    const t2 = await tx(f.ledger.id);
    await prisma.changeEvent.deleteMany({ where: { userId: f.user.id } });
    await lm.deleteLedger(null, { id: f.ledger.id }, f.ctx);
    const events = await prisma.changeEvent.findMany({ where: { userId: f.user.id, operation: 'DELETE' } });
    const ids = events.map((e) => e.entityId).sort();
    assert.deepEqual(ids, [f.ledger.id, t1.id, t2.id].sort());
    assert.equal(new Set(ids).size, ids.length, 'one event per row, no duplicates');
  } finally {
    await cleanup(f);
  }
});

test('two concurrent updateLedger calls with the same baseRevision: exactly one applies', async () => {
  const f = await owner('casLedger');
  try {
    const results = await Promise.allSettled([
      lm.updateLedger(null, { id: f.ledger.id, input: { displayName: 'X' }, baseRevision: 1 }, f.ctx),
      lm.updateLedger(null, { id: f.ledger.id, input: { displayName: 'Y' }, baseRevision: 1 }, f.ctx),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    assert.equal((lost[0].reason as any).extensions?.code, 'CONFLICT');
    const row = await prisma.ledger.findUniqueOrThrow({ where: { id: f.ledger.id } });
    assert.equal(row.revision, 2);
  } finally {
    await cleanup(f);
  }
});
