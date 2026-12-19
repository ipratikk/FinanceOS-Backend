// node_api/src/resolvers/uploadIdempotency.test.ts
// Real DB, mocked python_service: a retried upload with the same mutationId writes one
// StatementImport row and imports nothing twice (task B-S11).
import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { Readable } from 'stream';
import prisma from '../prisma/client';

after(async () => {
  await prisma.$disconnect();
});

const rand = () => crypto.randomBytes(6).toString('hex');

async function fixture() {
  const bank = await prisma.bank.create({ data: { name: 'UP', code: `UP${rand()}` } });
  const user = await prisma.user.create({ data: { email: `up-${rand()}@example.test` } });
  const ledger = await prisma.ledger.create({
    data: { displayName: 'UP', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: user.id },
  });
  return { bank, user, ledger, ctx: { userId: user.id } as any };
}

async function cleanup(f: Awaited<ReturnType<typeof fixture>>) {
  await prisma.clientMutation.deleteMany({ where: { userId: f.user.id } });
  await prisma.statementImport.deleteMany({ where: { ledgerId: f.ledger.id } });
  await prisma.transaction.deleteMany({ where: { ledgerId: f.ledger.id } });
  await prisma.ledger.deleteMany({ where: { id: f.ledger.id } });
  await prisma.user.deleteMany({ where: { id: f.user.id } });
  await prisma.bank.deleteMany({ where: { id: f.bank.id } });
}

function fakeFile() {
  return Promise.resolve({
    filename: 'stmt.csv',
    mimetype: 'text/csv',
    encoding: '7bit',
    createReadStream: () => Readable.from([Buffer.from('a,b')]),
  });
}

test('retried uploadStatement with the same mutationId imports once and writes one StatementImport', async (t) => {
  let importCalls = 0;
  t.mock.module('../services/python.ts', {
    namedExports: {
      parseFile: async () => ({ bank_code: '', count: 2, last4: null, password_required: false, transactions: [] }),
      importTransactions: async () => {
        importCalls += 1;
        return { imported: 2, duplicates: 0, errors: [] };
      },
    },
  });
  const { uploadResolvers } = await import('./upload');
  const f = await fixture();
  try {
    const mutationId = `up-${rand()}`;
    const args = { ledgerId: f.ledger.id, file: fakeFile(), mutationId };
    const first: any = await uploadResolvers.Mutation.uploadStatement(null, args, f.ctx);
    const second: any = await uploadResolvers.Mutation.uploadStatement(
      null, { ...args, file: fakeFile() }, f.ctx,
    );
    assert.equal(importCalls, 1, 'python import must run once');
    assert.equal(first.imported, 2);
    assert.equal(second.imported, 2, 'replay returns the stored result');
    assert.equal(await prisma.statementImport.count({ where: { ledgerId: f.ledger.id } }), 1);
  } finally {
    await cleanup(f);
  }
});

test('uploads without a mutationId keep the legacy behavior: one row per call', async (t) => {
  t.mock.module('../services/python.ts', {
    namedExports: {
      parseFile: async () => ({ bank_code: '', count: 0, last4: null, password_required: false, transactions: [] }),
      importTransactions: async () => ({ imported: 0, duplicates: 0, errors: [] }),
    },
  });
  const { uploadResolvers } = await import('./upload');
  const f = await fixture();
  try {
    await uploadResolvers.Mutation.uploadStatement(null, { ledgerId: f.ledger.id, file: fakeFile() }, f.ctx);
    await uploadResolvers.Mutation.uploadStatement(null, { ledgerId: f.ledger.id, file: fakeFile() }, f.ctx);
    assert.equal(await prisma.statementImport.count({ where: { ledgerId: f.ledger.id } }), 2);
  } finally {
    await cleanup(f);
  }
});

test('uploadStatement rejects a ledger the caller does not own, before importing', async (t) => {
  t.mock.module('../services/python.ts', {
    namedExports: {
      parseFile: async () => { throw new Error('should not be called'); },
      importTransactions: async () => { throw new Error('should not be called'); },
    },
  });
  const { uploadResolvers } = await import('./upload');
  const f = await fixture();
  const stranger = { userId: `other-${rand()}` } as any;
  try {
    await assert.rejects(
      uploadResolvers.Mutation.uploadStatement(null, { ledgerId: f.ledger.id, file: fakeFile(), mutationId: 'x' }, stranger),
      (err: any) => err.extensions?.code === 'NOT_FOUND',
    );
    assert.equal(await prisma.statementImport.count({ where: { ledgerId: f.ledger.id } }), 0);
  } finally {
    await cleanup(f);
  }
});
