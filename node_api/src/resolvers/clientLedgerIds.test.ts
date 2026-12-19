// node_api/src/resolvers/clientLedgerIds.test.ts
// Real DB: createLedger accepts a client UUID and is idempotent (task B-S14).
import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import { ledgerResolvers } from './ledger';

after(async () => {
  await prisma.$disconnect();
});

const rand = () => crypto.randomBytes(6).toString('hex');
const lm = ledgerResolvers.Mutation as any;

async function fixture() {
  const bank = await prisma.bank.create({ data: { name: 'CI', code: `CI${rand()}` } });
  const user = await prisma.user.create({ data: { email: `ci-${rand()}@example.test` } });
  const other = await prisma.user.create({ data: { email: `ci-o-${rand()}@example.test` } });
  return { bank, user, other, ctx: { userId: user.id } as any, otherCtx: { userId: other.id } as any };
}

async function cleanup(f: Awaited<ReturnType<typeof fixture>>) {
  await prisma.clientMutation.deleteMany({ where: { userId: { in: [f.user.id, f.other.id] } } });
  await prisma.ledger.deleteMany({ where: { userId: { in: [f.user.id, f.other.id] } } });
  await prisma.user.deleteMany({ where: { id: { in: [f.user.id, f.other.id] } } });
  await prisma.bank.deleteMany({ where: { id: f.bank.id } });
}

const input = (f: Awaited<ReturnType<typeof fixture>>, id?: string) => ({
  ...(id ? { id } : {}), displayName: 'Offline', kind: 'BANK_ACCOUNT', bankId: f.bank.id,
});

test('createLedger uses the client UUID when given', async () => {
  const f = await fixture();
  try {
    const id = crypto.randomUUID();
    const made = await lm.createLedger(null, { input: input(f, id) }, f.ctx);
    assert.equal(made.id, id);
    assert.equal(made.userId, f.user.id);
  } finally {
    await cleanup(f);
  }
});

test('createLedger without an id still gets a server id', async () => {
  const f = await fixture();
  try {
    const made = await lm.createLedger(null, { input: input(f) }, f.ctx);
    assert.ok(made.id && made.id.length > 0);
  } finally {
    await cleanup(f);
  }
});

test('same client id from the same user returns the existing ledger, no second row', async () => {
  const f = await fixture();
  try {
    const id = crypto.randomUUID();
    const first = await lm.createLedger(null, { input: input(f, id) }, f.ctx);
    const again = await lm.createLedger(null, { input: input(f, id) }, f.ctx);
    assert.equal(again.id, first.id);
    assert.equal(await prisma.ledger.count({ where: { id } }), 1);
  } finally {
    await cleanup(f);
  }
});

test('client id already owned by another user is CONFLICT and leaves their row alone', async () => {
  const f = await fixture();
  try {
    const id = crypto.randomUUID();
    await lm.createLedger(null, { input: input(f, id) }, f.otherCtx);
    await assert.rejects(
      lm.createLedger(null, { input: { ...input(f, id), displayName: 'Hijack' } }, f.ctx),
      (err: any) => err.extensions?.code === 'CONFLICT',
    );
    const row = await prisma.ledger.findUniqueOrThrow({ where: { id } });
    assert.equal(row.userId, f.other.id);
    assert.equal(row.displayName, 'Offline');
  } finally {
    await cleanup(f);
  }
});

test('a retried createLedger with the same mutationId creates one ledger', async () => {
  const f = await fixture();
  try {
    const id = crypto.randomUUID();
    const mutationId = `cl-${rand()}`;
    const a = await lm.createLedger(null, { input: input(f, id), mutationId }, f.ctx);
    const b = await lm.createLedger(null, { input: input(f, id), mutationId }, f.ctx);
    assert.equal(a.id, id);
    assert.equal(b.id, id);
    assert.equal(await prisma.ledger.count({ where: { userId: f.user.id } }), 1);
  } finally {
    await cleanup(f);
  }
});

test('a malformed client id is BAD_INPUT', async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      lm.createLedger(null, { input: input(f, 'not-a-uuid') }, f.ctx),
      (err: any) => err.extensions?.code === 'BAD_INPUT',
    );
    assert.equal(await prisma.ledger.count({ where: { userId: f.user.id } }), 0);
  } finally {
    await cleanup(f);
  }
});
