// node_api/src/resolvers/ledgerTransactionReads.test.ts
// Real DB: read paths for banks, ledgers and transactions are owner-scoped and hide tombstones (task B-S13).
import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import redis from '../services/redisClient';
import { bankResolvers } from './bank';
import { ledgerResolvers } from './ledger';
import { transactionResolvers } from './transaction';

after(async () => {
  await redis.quit();
  await prisma.$disconnect();
});

const rand = () => crypto.randomBytes(6).toString('hex');
const bq = bankResolvers as any;
const lq = ledgerResolvers as any;
const tq = transactionResolvers as any;

async function user() {
  return prisma.user.create({ data: { email: `rd-${rand()}@example.test` } });
}

async function fixture() {
  const bank = await prisma.bank.create({ data: { name: 'RD', code: `RD${rand()}` } });
  const owner = await user();
  const stranger = await user();
  const ledger = await prisma.ledger.create({
    data: { displayName: 'Mine', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: owner.id, last4: '4321' },
  });
  const strangerLedger = await prisma.ledger.create({
    data: { displayName: 'Theirs', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: stranger.id },
  });
  return { bank, owner, stranger, ledger, strangerLedger, ownerCtx: { userId: owner.id } as any };
}

async function txn(ledgerId: string, fields: Partial<{ date: string; amount: number; category: string | null; deleted: boolean }> = {}) {
  return prisma.transaction.create({
    data: {
      date: new Date(fields.date ?? '2026-06-10'),
      narration: 'n',
      amountMinorUnits: fields.amount ?? 1000,
      category: fields.category === undefined ? null : fields.category,
      ledgerId,
      sourceFingerprint: `fp-${rand()}`,
      deletedAt: fields.deleted ? new Date() : null,
    },
  });
}

async function cleanup(f: Awaited<ReturnType<typeof fixture>>) {
  await prisma.changeEvent.deleteMany({ where: { userId: { in: [f.owner.id, f.stranger.id] } } });
  await prisma.statementImport.deleteMany({ where: { ledgerId: { in: [f.ledger.id, f.strangerLedger.id] } } });
  await prisma.transaction.deleteMany({ where: { ledgerId: { in: [f.ledger.id, f.strangerLedger.id] } } });
  await prisma.ledger.deleteMany({ where: { id: { in: [f.ledger.id, f.strangerLedger.id] } } });
  await prisma.user.deleteMany({ where: { id: { in: [f.owner.id, f.stranger.id] } } });
  await prisma.bank.deleteMany({ where: { id: f.bank.id } });
}

test('ledgers and ledger(id) return only the caller\'s live ledgers', async () => {
  const f = await fixture();
  try {
    const dead = await prisma.ledger.create({
      data: { displayName: 'Dead', kind: 'BANK_ACCOUNT', bankId: f.bank.id, userId: f.owner.id, deletedAt: new Date() },
    });
    const list = await lq.Query.ledgers(null, {}, f.ownerCtx);
    assert.deepEqual(list.map((l: any) => l.id), [f.ledger.id]);
    assert.equal(await lq.Query.ledger(null, { id: f.strangerLedger.id }, f.ownerCtx), null);
    assert.equal(await lq.Query.ledger(null, { id: dead.id }, f.ownerCtx), null);
    assert.equal((await lq.Query.ledger(null, { id: f.ledger.id }, f.ownerCtx)).displayName, 'Mine');
  } finally {
    await prisma.ledger.deleteMany({ where: { bankId: f.bank.id, displayName: 'Dead' } });
    await cleanup(f);
  }
});

test('Bank.ledgers shows the caller only their own ledgers, not other users\' under the same bank', async () => {
  const f = await fixture();
  try {
    const mine = await bq.Bank.ledgers({ id: f.bank.id }, {}, f.ownerCtx);
    assert.deepEqual(mine.map((l: any) => l.id), [f.ledger.id]);
    const theirs = await bq.Bank.ledgers({ id: f.bank.id }, {}, { userId: f.stranger.id });
    assert.deepEqual(theirs.map((l: any) => l.id), [f.strangerLedger.id]);
    // Resolver throws synchronously on missing auth.
    assert.throws(() => bq.Bank.ledgers({ id: f.bank.id }, {}, {}), (err: any) => err.extensions?.code === 'UNAUTHENTICATED');
  } finally {
    await cleanup(f);
  }
});

test('transactions query: ownership, tombstones and filters', async () => {
  const f = await fixture();
  try {
    const jan = await txn(f.ledger.id, { date: '2026-01-15', amount: 500, category: 'Food' });
    const jun = await txn(f.ledger.id, { date: '2026-06-10', amount: 2000, category: 'Travel' });
    await txn(f.ledger.id, { date: '2026-06-11', amount: 9000, category: 'Travel', deleted: true });
    await txn(f.strangerLedger.id, { date: '2026-06-10', amount: 7000 });

    const all = await tq.Query.transactions(null, { ledgerId: f.ledger.id }, f.ownerCtx);
    assert.deepEqual(all.map((t: any) => t.id).sort(), [jan.id, jun.id].sort(), 'tombstone hidden');

    const byCat = await tq.Query.transactions(null, { ledgerId: f.ledger.id, filter: { category: 'Food' } }, f.ownerCtx);
    assert.deepEqual(byCat.map((t: any) => t.id), [jan.id]);

    const byDate = await tq.Query.transactions(
      null, { ledgerId: f.ledger.id, filter: { from: '2026-06-01', to: '2026-06-30' } }, f.ownerCtx,
    );
    assert.deepEqual(byDate.map((t: any) => t.id), [jun.id]);

    const byAmount = await tq.Query.transactions(
      null, { ledgerId: f.ledger.id, filter: { minAmount: 1000, maxAmount: 3000 } }, f.ownerCtx,
    );
    assert.deepEqual(byAmount.map((t: any) => t.id), [jun.id]);

    const limited = await tq.Query.transactions(null, { ledgerId: f.ledger.id, limit: 1 }, f.ownerCtx);
    assert.equal(limited.length, 1);
    assert.equal(limited[0].id, jun.id, 'newest first');

    const everything = await tq.Query.transactions(null, {}, f.ownerCtx);
    assert.deepEqual(everything.map((t: any) => t.id).sort(), [jan.id, jun.id].sort(), 'no ledgerId: own ledgers only');
  } finally {
    await cleanup(f);
  }
});

test('transactions query rejects another user\'s ledger with NOT_FOUND', async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      tq.Query.transactions(null, { ledgerId: f.strangerLedger.id }, f.ownerCtx),
      (err: any) => err.extensions?.code === 'NOT_FOUND',
    );
  } finally {
    await cleanup(f);
  }
});

test('Ledger.balance prefers the statement closing balance, else credits minus debits', async () => {
  const f = await fixture();
  try {
    await txn(f.ledger.id, { amount: 1000 });   // debit (spend)
    await txn(f.ledger.id, { amount: -4000 });  // credit (income)
    const fallback = await lq.Ledger.balance({ id: f.ledger.id });
    assert.deepEqual(fallback, { value: 3000, currencyCode: 'INR' });

    await prisma.statementImport.create({
      data: {
        ledgerId: f.ledger.id, imported: 2, duplicates: 0,
        closingBalance: 123456, closingBalanceAsOf: new Date('2026-06-30'),
      },
    });
    const fromStatement = await lq.Ledger.balance({ id: f.ledger.id });
    assert.deepEqual(fromStatement, { value: 123456, currencyCode: 'INR' });
  } finally {
    await cleanup(f);
  }
});

test('Ledger.transactions applies filters and hides tombstones', async () => {
  const f = await fixture();
  try {
    const keep = await txn(f.ledger.id, { amount: 800, category: 'Food' });
    await txn(f.ledger.id, { amount: 800, category: 'Food', deleted: true });
    await txn(f.ledger.id, { amount: 50, category: 'Food' });
    const rows = await lq.Ledger.transactions({ id: f.ledger.id }, { filter: { minAmount: 100 } });
    assert.deepEqual(rows.map((t: any) => t.id), [keep.id]);
  } finally {
    await cleanup(f);
  }
});

test('Transaction field resolvers: amount object, ISO dates, ledger lookup', async () => {
  const f = await fixture();
  try {
    const t = await txn(f.ledger.id, { date: '2026-06-10', amount: 2500 });
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: t.id } });
    assert.deepEqual(tq.Transaction.amount(row), { value: 2500, currencyCode: 'INR' });
    assert.equal(tq.Transaction.date(row), row.date.toISOString());
    assert.equal(tq.Transaction.deletedAt(row), null);
    const ledger = await tq.Transaction.ledger(row);
    assert.equal(ledger.id, f.ledger.id);
  } finally {
    await cleanup(f);
  }
});

test('createBank normalises the code to upper case and requires auth', async () => {
  const code = `cb${rand()}`;
  const made = await bq.Mutation.createBank(null, { input: { name: 'Made', code } }, { userId: 'anyone' });
  try {
    assert.equal(made.code, code.toUpperCase());
    assert.throws(
      () => bq.Mutation.createBank(null, { input: { name: 'x', code: 'y' } }, {}),
      (err: any) => err.extensions?.code === 'UNAUTHENTICATED',
    );
  } finally {
    await prisma.bank.deleteMany({ where: { id: made.id } });
  }
});

test('createLedger stamps the caller as owner', async () => {
  const f = await fixture();
  try {
    const made = await lq.Mutation.createLedger(
      null, { input: { displayName: 'New', kind: 'CREDIT_CARD', bankId: f.bank.id, last4: '9999' } }, f.ownerCtx,
    );
    assert.equal(made.userId, f.owner.id);
    assert.equal(made.bank.id, f.bank.id);
    await prisma.ledger.deleteMany({ where: { id: made.id } });
  } finally {
    await cleanup(f);
  }
});
