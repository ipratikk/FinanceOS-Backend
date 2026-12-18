// node_api/src/resolvers/tombstones.test.ts
// Real-DB tests for tombstone deletes (spec §3, §5, §6; tasks B-S07, B-S09, B-S12).
import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import redis from '../services/redisClient';
import { transactionResolvers } from './transaction';
import { ledgerResolvers } from './ledger';
import { syncResolvers } from './sync';

// Mutations invalidate the analytics cache, which opens a Redis connection. Close it so the process exits.
after(async () => {
  await redis.quit();
  await prisma.$disconnect();
});

const rand = () => crypto.randomBytes(6).toString('hex');
const tm = transactionResolvers.Mutation as any;
const lm = ledgerResolvers.Mutation as any;
const lq = ledgerResolvers.Query as any;
const sq = syncResolvers.Query as any;

async function fixture(label: string, txCount = 2) {
  const bank = await prisma.bank.create({ data: { name: `T-${label}`, code: `T${rand()}` } });
  const user = await prisma.user.create({ data: { email: `tomb-${rand()}@example.test` } });
  const ledger = await prisma.ledger.create({
    data: { displayName: label, kind: 'BANK_ACCOUNT', bankId: bank.id, userId: user.id },
  });
  const txs = [];
  for (let i = 0; i < txCount; i += 1) {
    txs.push(await prisma.transaction.create({
      data: {
        date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
        ledgerId: ledger.id, sourceFingerprint: `fp-${rand()}`,
      },
    }));
  }
  return { bank, user, ledger, txs, ctx: { userId: user.id } as any };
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

test('deleteTransaction tombstones: row kept, hidden from lists, DELETE event logged', async () => {
  const f = await fixture('tx');
  try {
    const [tx] = f.txs;
    assert.equal(await tm.deleteTransaction(null, { id: tx.id }, f.ctx), true);
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: tx.id } });
    assert.ok(row.deletedAt instanceof Date);
    const listed = await (ledgerResolvers as any).Ledger.transactions({ id: f.ledger.id }, {}, f.ctx);
    assert.equal(listed.length, 1);
    const ids = (await sq.transactionsByIds(null, { ids: [tx.id] }, f.ctx)).map((t: any) => t.id);
    assert.deepEqual(ids, [tx.id]);
    const last = await prisma.changeEvent.findFirst({
      where: { userId: f.user.id, entityId: tx.id }, orderBy: { seq: 'desc' },
    });
    assert.equal(last?.operation, 'DELETE');
    assert.equal(last?.revision, 2);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('deleteTransaction is idempotent: second call succeeds without a new event', async () => {
  const f = await fixture('idem');
  try {
    const [tx] = f.txs;
    await tm.deleteTransaction(null, { id: tx.id }, f.ctx);
    const before = await prisma.changeEvent.count({ where: { userId: f.user.id } });
    assert.equal(await tm.deleteTransaction(null, { id: tx.id, baseRevision: 1 }, f.ctx), true);
    assert.equal(await prisma.changeEvent.count({ where: { userId: f.user.id } }), before);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('deleteTransaction with stale baseRevision on a live row is CONFLICT and does not delete', async () => {
  const f = await fixture('stale');
  try {
    const [tx] = f.txs;
    await tm.recategorize(null, { transactionId: tx.id, category: 'Food' }, f.ctx); // revision -> 2
    const err = await errorOf(tm.deleteTransaction(null, { id: tx.id, baseRevision: 1 }, f.ctx));
    assert.equal(err?.extensions?.code, 'CONFLICT');
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: tx.id } });
    assert.equal(row.deletedAt, null);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('deleteTransaction by another user is NOT_FOUND', async () => {
  const f = await fixture('foreign');
  const other = await prisma.user.create({ data: { email: `tomb-other-${rand()}@example.test` } });
  try {
    const err = await errorOf(tm.deleteTransaction(null, { id: f.txs[0].id }, { userId: other.id }));
    assert.equal(err?.extensions?.code, 'NOT_FOUND');
  } finally {
    await prisma.user.deleteMany({ where: { id: other.id } });
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('deleteLedger tombstones the ledger and all its transactions (no P2003)', async () => {
  const f = await fixture('ledger', 3);
  try {
    assert.equal(await lm.deleteLedger(null, { id: f.ledger.id }, f.ctx), true);
    const ledgerRow = await prisma.ledger.findUniqueOrThrow({ where: { id: f.ledger.id } });
    assert.ok(ledgerRow.deletedAt instanceof Date);
    const live = await prisma.transaction.count({ where: { ledgerId: f.ledger.id, deletedAt: null } });
    assert.equal(live, 0);
    const deleteEvents = await prisma.changeEvent.count({
      where: { userId: f.user.id, operation: 'DELETE', entityType: 'TRANSACTION' },
    });
    assert.equal(deleteEvents, 3);
    assert.equal(await lq.ledger(null, { id: f.ledger.id }, f.ctx), null);
    assert.deepEqual(await lq.ledgers(null, null, f.ctx), []);
    const replica = await sq.ledgersByIds(null, { ids: [f.ledger.id] }, f.ctx);
    assert.equal(replica.length, 1);
    assert.ok(replica[0].deletedAt instanceof Date);
    // idempotent
    assert.equal(await lm.deleteLedger(null, { id: f.ledger.id }, f.ctx), true);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('deleteLedger with stale baseRevision is CONFLICT and rolls back all tombstones', async () => {
  const f = await fixture('ledgerstale', 2);
  try {
    await lm.updateLedger(null, { id: f.ledger.id, input: { displayName: 'New' }, baseRevision: 1 }, f.ctx); // -> 2
    const err = await errorOf(lm.deleteLedger(null, { id: f.ledger.id, baseRevision: 1 }, f.ctx));
    assert.equal(err?.extensions?.code, 'CONFLICT');
    const ledgerRow = await prisma.ledger.findUniqueOrThrow({ where: { id: f.ledger.id } });
    assert.equal(ledgerRow.deletedAt, null);
    assert.equal(await prisma.transaction.count({ where: { ledgerId: f.ledger.id, deletedAt: null } }), 2);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});

test('a tombstoned transaction blocks re-import of the same fingerprint (no resurrection)', async () => {
  const f = await fixture('dedup', 1);
  try {
    const [tx] = f.txs;
    await tm.deleteTransaction(null, { id: tx.id }, f.ctx);
    const inserted = await prisma.$executeRawUnsafe(
      `INSERT INTO "Transaction" (id, date, narration, "amountMinorUnits", "currencyCode", "ledgerId",
         category, merchant, "sourceFingerprint", "createdAt")
       VALUES ($1, NOW(), 'again', -100, 'INR', $2, NULL, NULL, $3, NOW())
       ON CONFLICT ("ledgerId", "sourceFingerprint") DO NOTHING`,
      `TX-${rand()}`, f.ledger.id, tx.sourceFingerprint,
    );
    assert.equal(inserted, 0);
    assert.equal(await prisma.transaction.count({ where: { ledgerId: f.ledger.id } }), 1);
  } finally {
    await cleanup(f.user.id, f.ledger.id, f.bank.id);
  }
});
