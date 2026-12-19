// node_api/src/resolvers/paging.test.ts
// Real DB: keyset paging for transactionsPage and ledgersPage (task B-S15).
import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import { transactionResolvers } from './transaction';
import { ledgerResolvers } from './ledger';

after(async () => {
  await prisma.$disconnect();
});

const rand = () => crypto.randomBytes(6).toString('hex');
const tq = transactionResolvers.Query as any;
const lq = ledgerResolvers.Query as any;

async function fixture() {
  const bank = await prisma.bank.create({ data: { name: 'PG', code: `PG${rand()}` } });
  const user = await prisma.user.create({ data: { email: `pg-${rand()}@example.test` } });
  const other = await prisma.user.create({ data: { email: `pg-o-${rand()}@example.test` } });
  const ledger = await prisma.ledger.create({
    data: { displayName: 'PG', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: user.id },
  });
  const otherLedger = await prisma.ledger.create({
    data: { displayName: 'PGO', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: other.id },
  });
  return { bank, user, other, ledger, otherLedger, ctx: { userId: user.id } as any };
}

async function cleanup(f: Awaited<ReturnType<typeof fixture>>) {
  await prisma.transaction.deleteMany({ where: { ledgerId: { in: [f.ledger.id, f.otherLedger.id] } } });
  await prisma.ledger.deleteMany({ where: { id: { in: [f.ledger.id, f.otherLedger.id] } } });
  await prisma.user.deleteMany({ where: { id: { in: [f.user.id, f.other.id] } } });
  await prisma.bank.deleteMany({ where: { id: f.bank.id } });
}

async function addTxn(ledgerId: string, date: string, deleted = false) {
  return prisma.transaction.create({
    data: {
      date: new Date(date), narration: 'p', amountMinorUnits: 100, ledgerId,
      sourceFingerprint: `fp-${rand()}`, deletedAt: deleted ? new Date() : null,
    },
  });
}

async function drain(fetchPage: (after?: string) => Promise<any>) {
  const ids: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await fetchPage(cursor);
    ids.push(...page.items.map((i: any) => i.id));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
    assert.ok(pages < 50, 'paging must terminate');
  } while (cursor);
  return ids;
}

test('transactionsPage walks every row once, newest first, with same-date ties broken by id', async () => {
  const f = await fixture();
  try {
    const made = [
      await addTxn(f.ledger.id, '2026-06-10'),
      await addTxn(f.ledger.id, '2026-06-10'),
      await addTxn(f.ledger.id, '2026-06-10'),
      await addTxn(f.ledger.id, '2026-05-01'),
      await addTxn(f.ledger.id, '2026-07-01'),
    ];
    const expected = [...made].sort((a, b) => {
      const d = b.date.getTime() - a.date.getTime();
      return d !== 0 ? d : (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    }).map((t) => t.id);

    const ids = await drain((after) => tq.transactionsPage(null, { ledgerId: f.ledger.id, limit: 2, after }, f.ctx));
    assert.deepEqual(ids, expected);
    assert.equal(new Set(ids).size, made.length, 'no duplicates');
  } finally {
    await cleanup(f);
  }
});

test('transactionsPage: last page has hasMore false and no nextCursor; tombstones excluded', async () => {
  const f = await fixture();
  try {
    await addTxn(f.ledger.id, '2026-06-10');
    await addTxn(f.ledger.id, '2026-06-09', true);
    const page = await tq.transactionsPage(null, { ledgerId: f.ledger.id, limit: 5 }, f.ctx);
    assert.equal(page.items.length, 1);
    assert.equal(page.hasMore, false);
    assert.equal(page.nextCursor, null);
  } finally {
    await cleanup(f);
  }
});

test('transactionsPage applies filters across pages', async () => {
  const f = await fixture();
  try {
    await addTxn(f.ledger.id, '2026-06-01');
    await addTxn(f.ledger.id, '2026-06-02');
    await addTxn(f.ledger.id, '2026-01-02');
    const ids = await drain((after) => tq.transactionsPage(
      null, { ledgerId: f.ledger.id, filter: { from: '2026-06-01', to: '2026-06-30' }, limit: 1, after }, f.ctx,
    ));
    assert.equal(ids.length, 2);
  } finally {
    await cleanup(f);
  }
});

test('transactionsPage: another user\'s ledger is NOT_FOUND; no ledgerId pages only own rows', async () => {
  const f = await fixture();
  try {
    await addTxn(f.otherLedger.id, '2026-06-01');
    await addTxn(f.ledger.id, '2026-06-01');
    await assert.rejects(
      tq.transactionsPage(null, { ledgerId: f.otherLedger.id }, f.ctx),
      (err: any) => err.extensions?.code === 'NOT_FOUND',
    );
    const ids = await drain((after) => tq.transactionsPage(null, { limit: 10, after }, f.ctx));
    assert.equal(ids.length, 1);
  } finally {
    await cleanup(f);
  }
});

test('paging rejects bad cursors and out-of-range limits with BAD_INPUT', async () => {
  const f = await fixture();
  try {
    const bad = async (fn: () => Promise<unknown>) => assert.rejects(fn, (e: any) => e.extensions?.code === 'BAD_INPUT');
    await bad(() => tq.transactionsPage(null, { ledgerId: f.ledger.id, after: 'not-a-cursor' }, f.ctx));
    await bad(() => tq.transactionsPage(null, { ledgerId: f.ledger.id, after: Buffer.from('["x"]').toString('base64url') }, f.ctx));
    await bad(() => tq.transactionsPage(null, { ledgerId: f.ledger.id, limit: 0 }, f.ctx));
    await bad(() => tq.transactionsPage(null, { ledgerId: f.ledger.id, limit: 1001 }, f.ctx));
    await bad(() => lq.ledgersPage(null, { limit: 2.5 }, f.ctx));
  } finally {
    await cleanup(f);
  }
});

test('ledgersPage pages the caller\'s live ledgers only, oldest first', async () => {
  const f = await fixture();
  try {
    const a = await prisma.ledger.create({
      data: { displayName: 'A', kind: 'BANK_ACCOUNT', bankId: f.bank.id, userId: f.user.id },
    });
    const b = await prisma.ledger.create({
      data: { displayName: 'B', kind: 'CREDIT_CARD', bankId: f.bank.id, userId: f.user.id },
    });
    await prisma.ledger.create({
      data: { displayName: 'Gone', kind: 'WALLET', bankId: f.bank.id, userId: f.user.id, deletedAt: new Date() },
    });
    const ids = await drain((after) => lq.ledgersPage(null, { limit: 1, after }, f.ctx));
    assert.ok(ids.includes(f.ledger.id) && ids.includes(a.id) && ids.includes(b.id));
    assert.ok(!ids.includes(f.otherLedger.id), 'other user\'s ledger excluded');
    assert.equal(ids.length, 3, 'tombstoned ledger excluded');
    assert.equal(new Set(ids).size, ids.length, 'no duplicates');
    await prisma.ledger.deleteMany({ where: { displayName: { in: ['A', 'B', 'Gone'] }, userId: f.user.id } });
  } finally {
    await cleanup(f);
  }
});
