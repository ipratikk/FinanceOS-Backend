// node_api/src/integration/changeLog.test.ts
import { test } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';

const rand = () => crypto.randomBytes(6).toString('hex');

async function fixture() {
  const bank = await prisma.bank.create({ data: { name: 'CL', code: `CL${rand()}` } });
  const user = await prisma.user.create({ data: { email: `cl-${rand()}@example.test` } });
  const ledger = await prisma.ledger.create({
    data: { displayName: 'CL', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: user.id },
  });
  return { bank, user, ledger };
}

async function eventsFor(userId: string) {
  return prisma.changeEvent.findMany({ where: { userId }, orderBy: { seq: 'asc' } });
}

async function cleanup(userId: string, ledgerId: string, bankId: string) {
  await prisma.transaction.deleteMany({ where: { ledgerId } });
  await prisma.ledger.deleteMany({ where: { id: ledgerId } });
  await prisma.refreshToken.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.bank.deleteMany({ where: { id: bankId } });
  await prisma.changeEvent.deleteMany({ where: { userId } });
}

test('ledger insert writes one UPSERT at revision 1', async () => {
  const { bank, user, ledger } = await fixture();
  try {
    const events = await eventsFor(user.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].entityType, 'LEDGER');
    assert.equal(events[0].entityId, ledger.id);
    assert.equal(events[0].operation, 'UPSERT');
    assert.equal(events[0].revision, 1);
    assert.equal(ledger.revision, 1);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});

test('transaction insert logs under the ledger owner', async () => {
  const { bank, user, ledger } = await fixture();
  try {
    const tx = await prisma.transaction.create({
      data: {
        date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
        ledgerId: ledger.id, sourceFingerprint: `fp-${rand()}`,
      },
    });
    const events = (await eventsFor(user.id)).filter((e) => e.entityType === 'TRANSACTION');
    assert.equal(events.length, 1);
    assert.equal(events[0].entityId, tx.id);
    assert.equal(events[0].operation, 'UPSERT');
    assert.equal(events[0].revision, 1);
    assert.equal(tx.revision, 1);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});

test('update bumps revision by one and logs UPSERT', async () => {
  const { bank, user, ledger } = await fixture();
  try {
    const tx = await prisma.transaction.create({
      data: {
        date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
        ledgerId: ledger.id, sourceFingerprint: `fp-${rand()}`,
      },
    });
    const updated = await prisma.transaction.update({ where: { id: tx.id }, data: { category: 'Food' } });
    assert.equal(updated.revision, 2);
    const last = (await eventsFor(user.id)).filter((e) => e.entityId === tx.id).pop();
    assert.equal(last?.operation, 'UPSERT');
    assert.equal(last?.revision, 2);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});

test('tombstone logs DELETE; restore logs UPSERT', async () => {
  const { bank, user, ledger } = await fixture();
  try {
    const tx = await prisma.transaction.create({
      data: {
        date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
        ledgerId: ledger.id, sourceFingerprint: `fp-${rand()}`,
      },
    });
    await prisma.transaction.update({ where: { id: tx.id }, data: { deletedAt: new Date() } });
    let ops = (await eventsFor(user.id)).filter((e) => e.entityId === tx.id).map((e) => e.operation);
    assert.deepEqual(ops, ['UPSERT', 'DELETE']);

    // A second write to an already-tombstoned row is not a new delete.
    await prisma.transaction.update({ where: { id: tx.id }, data: { category: 'Misc' } });
    ops = (await eventsFor(user.id)).filter((e) => e.entityId === tx.id).map((e) => e.operation);
    assert.deepEqual(ops, ['UPSERT', 'DELETE', 'UPSERT']);

    await prisma.transaction.update({ where: { id: tx.id }, data: { deletedAt: null } });
    ops = (await eventsFor(user.id)).filter((e) => e.entityId === tx.id).map((e) => e.operation);
    assert.deepEqual(ops, ['UPSERT', 'DELETE', 'UPSERT', 'UPSERT']);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});

test('hard delete logs DELETE with last revision', async () => {
  const { bank, user, ledger } = await fixture();
  try {
    const tx = await prisma.transaction.create({
      data: {
        date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
        ledgerId: ledger.id, sourceFingerprint: `fp-${rand()}`,
      },
    });
    await prisma.transaction.update({ where: { id: tx.id }, data: { category: 'Food' } });
    await prisma.transaction.delete({ where: { id: tx.id } });
    const last = (await eventsFor(user.id)).filter((e) => e.entityId === tx.id).pop();
    assert.equal(last?.operation, 'DELETE');
    assert.equal(last?.revision, 2);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});

test('raw SQL insert that hits the unique key writes no event (python import path)', async () => {
  const { bank, user, ledger } = await fixture();
  try {
    const fp = `fp-${rand()}`;
    const insert = () => prisma.$executeRawUnsafe(
      `INSERT INTO "Transaction" (id, date, narration, "amountMinorUnits", "currencyCode", "ledgerId",
         category, merchant, "sourceFingerprint", "createdAt")
       VALUES ($1, NOW(), 'raw', -50, 'INR', $2, NULL, NULL, $3, NOW())
       ON CONFLICT ("ledgerId", "sourceFingerprint") DO NOTHING`,
      `TX-${rand()}`, ledger.id, fp,
    );
    assert.equal(await insert(), 1);
    assert.equal(await insert(), 0);
    const txEvents = (await eventsFor(user.id)).filter((e) => e.entityType === 'TRANSACTION');
    assert.equal(txEvents.length, 1);
    assert.equal(txEvents[0].operation, 'UPSERT');
    assert.equal(txEvents[0].revision, 1);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});

test('change events are strictly ordered by seq per user', async () => {
  const { bank, user, ledger } = await fixture();
  try {
    for (let i = 0; i < 3; i += 1) {
      await prisma.transaction.create({
        data: {
          date: new Date('2026-06-01'), narration: 'n', amountMinorUnits: -100,
          ledgerId: ledger.id, sourceFingerprint: `fp-${rand()}`,
        },
      });
    }
    const seqs = (await eventsFor(user.id)).map((e) => e.seq);
    const sorted = [...seqs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(seqs, sorted);
    assert.equal(new Set(seqs.map(String)).size, seqs.length);
  } finally {
    await cleanup(user.id, ledger.id, bank.id);
  }
});
