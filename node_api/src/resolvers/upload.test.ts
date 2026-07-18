import { test } from 'node:test';
import assert from 'node:assert';

test('uploadStatement throws when password_required comes back true', async (t) => {
  const pythonService = {
    parseFile: async () => ({
      bank_code: '',
      count: 0,
      last4: null,
      password_required: true,
      transactions: [],
    }),
    importTransactions: async () => {
      throw new Error('should not be called');
    },
  };
  const passwordCrypto = { decryptPassword: () => 'plaintext-password' };
  const prismaMock = {
    ledger: { findFirst: async () => ({ id: 'fake-id', userId: 'user-1' }) },
  };

  t.mock.module('../services/python.ts', { namedExports: pythonService });
  t.mock.module('../services/passwordCrypto.ts', { namedExports: passwordCrypto });
  t.mock.module('../prisma/client.ts', { defaultExport: prismaMock });
  const { uploadResolvers } = await import('./upload');

  const fakeFile = Promise.resolve({
    filename: 'test.pdf',
    mimetype: 'application/pdf',
    encoding: '7bit',
    createReadStream: () => {
      const { Readable } = require('stream');
      return Readable.from([Buffer.from('fake pdf bytes')]);
    },
  });

  await assert.rejects(
    uploadResolvers.Mutation.uploadStatement(
      null,
      { ledgerId: 'fake-id', file: fakeFile, password: { ephemeralPublicKey: 'AA==', ciphertext: 'AA==' } },
      { userId: 'user-1' } as any,
    ),
  );
});

test('uploadStatement rejects before touching python_service when the caller does not own the ledger', async (t) => {
  const pythonService = {
    parseFile: async () => {
      throw new Error('should not be called');
    },
    importTransactions: async () => {
      throw new Error('should not be called');
    },
  };
  const prismaMock = { ledger: { findFirst: async () => null } };

  t.mock.module('../services/python.ts', { namedExports: pythonService });
  t.mock.module('../prisma/client.ts', { defaultExport: prismaMock });
  delete require.cache[require.resolve('./upload')];
  const { uploadResolvers } = await import('./upload');

  const fakeFile = Promise.resolve({
    filename: 'test.pdf',
    mimetype: 'application/pdf',
    encoding: '7bit',
    createReadStream: () => {
      const { Readable } = require('stream');
      return Readable.from([Buffer.from('fake pdf bytes')]);
    },
  });

  await assert.rejects(
    () =>
      uploadResolvers.Mutation.uploadStatement(
        null,
        { ledgerId: 'someone-elses-ledger', file: fakeFile },
        { userId: 'user-1' } as any,
      ),
    (err: any) => err.extensions?.code === 'NOT_FOUND',
  );
});
