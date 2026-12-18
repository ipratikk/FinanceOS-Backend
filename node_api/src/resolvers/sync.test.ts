// node_api/src/resolvers/sync.test.ts
// Real-DB tests for the sync read API. Requires migrations applied (see change-log tests).
import { test } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import { syncResolvers } from './sync';
import { ledgerResolvers } from './ledger';

const rand = () => crypto.randomBytes(6).toString('hex');
const q = syncResolvers.Query as any;
const lq = ledgerResolvers.Query as any;

async function fixture(label: string) {
  const bank = await prisma.bank.create({ data: { name: `S-${label}`, code: `S${rand()}` } });
  const user = await prisma.user.create({ data: { email: `sync-${rand()}@example.test` } });
  const ledger = await prisma.ledger.create({
    data: { displayName: label, kind: 'BANK_ACCOUNT', bankId: bank.id, userId: user.id },
  });
  return { bank, user, ledger, ctx: { userId: user.id } as any };
}

async function addTx(ledgerId: string, n = 1) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push(await prisma.transaction.create({
      data: {
        date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
        ledgerId, sourceFingerprint: `fp-${rand()}`,
      },
    }));
  }
  return out;
}

async function cleanup(userId: string, ledgerId: string, bankId: string) {
  await prisma.transaction.deleteMany({ where: { ledgerId } });
  await prisma.ledger.deleteMany({ where: { id: ledgerId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.bank.deleteMany({ where: { id: bankId } });
  await prisma.changeEvent.deleteMany({ where: { userId } });
}

async function codeOf(p: Promise<unknown>) {
  try { await p; return null; } catch (e: any) { return e.extensions?.code ?? e.message; }
}

test('changes returns own events in seq order with head and nextCursor', async () => {
  const { bank, user, ledger, ctx } = await fixture('order');
  try {
    await addTx(ledger.id, 2);
    const page = await q.changes(null, { after: null, limit: 100 }, ctx);
    assert.equal(page.hasMore, false);
    assert.equal(page.changes.length, 3); // ledger + 2 transactions
    const seqs = page.changes.map((c: any) => BigInt(c.seq));
    assert.ok(seqs.every((s: bigint, i: number) => i === 0 || s > seqs[i - 1]));
    assert.equal(page.nextCursor, page.changes[2].seq);
    assert.equal(page.headCursor, page.nextCursor);
    assert.equal(page.changes[0].entityType, 'LEDGER');
    assert.equal(page.changes[1].entityType, 'TRANSACTION');
    assert.equal(page.changes[1].revision, 1);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});

test('paging with limit covers every event exactly once', async () => {
  const { bank, user, ledger, ctx } = await fixture('page');
  try {
    await addTx(ledger.id, 4); // 5 events total
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const page: any = await q.changes(null, { after: cursor, limit: 2 }, ctx);
      pages += 1;
      seen.push(...page.changes.map((c: any) => c.seq));
      cursor = page.nextCursor;
      if (!page.hasMore) break;
      assert.ok(pages < 10, 'paging did not terminate');
    }
    assert.equal(pages, 3);
    assert.equal(seen.length, 5);
    assert.equal(new Set(seen).size, 5);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});

test('after equal to head returns empty page and keeps the cursor', async () => {
  const { bank, user, ledger, ctx } = await fixture('head');
  try {
    await addTx(ledger.id, 1);
    const first = await q.changes(null, { after: null, limit: 100 }, ctx);
    const again = await q.changes(null, { after: first.headCursor, limit: 100 }, ctx);
    assert.deepEqual(again.changes, []);
    assert.equal(again.hasMore, false);
    assert.equal(again.nextCursor, first.headCursor);
    assert.equal(again.headCursor, first.headCursor);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});

test('changes never shows another user events', async () => {
  const a = await fixture('ua');
  const b = await fixture('ub');
  try {
    await addTx(a.ledger.id, 2);
    const pageB = await q.changes(null, { after: null, limit: 100 }, b.ctx);
    assert.ok(pageB.changes.every((c: any) => c.entityId === b.ledger.id || c.entityType === 'TRANSACTION'));
    assert.ok(!pageB.changes.some((c: any) => c.entityId === a.ledger.id));
    const pageA = await q.changes(null, { after: null, limit: 100 }, a.ctx);
    assert.ok(pageA.changes.length >= 3);
  } finally {
    await cleanup(a.user.id, a.ledger.id, a.bank.id);
    await cleanup(b.user.id, b.ledger.id, b.bank.id);
  }
});

test('invalid cursor and out-of-range limit are rejected', async () => {
  const { bank, user, ledger, ctx } = await fixture('bad');
  try {
    assert.equal(await codeOf(q.changes(null, { after: 'abc', limit: 10 }, ctx)), 'CURSOR_EXPIRED');
    assert.equal(await codeOf(q.changes(null, { after: '-1', limit: 10 }, ctx)), 'CURSOR_EXPIRED');
    assert.equal(await codeOf(q.changes(null, { after: null, limit: 0 }, ctx)), 'BAD_INPUT');
    assert.equal(await codeOf(q.changes(null, { after: null, limit: 1001 }, ctx)), 'BAD_INPUT');
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});

test('ledgersByIds and transactionsByIds are owner-scoped and include tombstones', async () => {
  const a = await fixture('own');
  const b = await fixture('other');
  try {
    const [tx] = await addTx(a.ledger.id, 1);
    await prisma.transaction.update({ where: { id: tx.id }, data: { deletedAt: new Date() } });

    const ownLedgers = await q.ledgersByIds(null, { ids: [a.ledger.id, b.ledger.id] }, a.ctx);
    assert.deepEqual(ownLedgers.map((l: any) => l.id), [a.ledger.id]);

    const ownTx = await q.transactionsByIds(null, { ids: [tx.id] }, a.ctx);
    assert.equal(ownTx.length, 1);
    assert.ok(ownTx[0].deletedAt instanceof Date);

    const foreignTx = await q.transactionsByIds(null, { ids: [tx.id] }, b.ctx);
    assert.deepEqual(foreignTx, []);

    assert.deepEqual(await q.ledgersByIds(null, { ids: [] }, a.ctx), []);
    assert.equal(await codeOf(q.ledgersByIds(null, { ids: Array(501).fill('x') }, a.ctx)), 'BAD_INPUT');
  } finally {
    await cleanup(a.user.id, a.ledger.id, a.bank.id);
    await cleanup(b.user.id, b.ledger.id, b.bank.id);
  }
});

test('normal reads hide tombstoned ledgers and transactions', async () => {
  const { bank, user, ledger, ctx } = await fixture('hide');
  try {
    const [tx] = await addTx(ledger.id, 2);
    await prisma.transaction.update({ where: { id: tx.id }, data: { deletedAt: new Date() } });
    const list = await lq.ledgers(null, null, ctx);
    assert.equal(list.length, 1);
    const txs = await (ledgerResolvers as any).Ledger.transactions({ id: ledger.id }, {}, ctx);
    assert.equal(txs.length, 1);

    await prisma.ledger.update({ where: { id: ledger.id }, data: { deletedAt: new Date() } });
    assert.equal(await lq.ledger(null, { id: ledger.id }, ctx), null);
    assert.deepEqual(await lq.ledgers(null, null, ctx), []);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});
