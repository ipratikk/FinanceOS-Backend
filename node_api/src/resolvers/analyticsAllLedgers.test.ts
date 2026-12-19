// node_api/src/resolvers/analyticsAllLedgers.test.ts
// analytics without ledgerId: merged across the caller's live ledgers only (python mocked, DB real).
import { test, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import { mergeSummaries, emptySummary, SpendingSummaryJson } from '../services/analyticsMerge';

after(async () => {
  await prisma.$disconnect();
});

const rand = () => crypto.randomBytes(6).toString('hex');

function summary(spend: number, income: number, category: string, month: string): SpendingSummaryJson {
  return {
    totalSpend: { value: spend, currencyCode: 'INR' },
    totalIncome: { value: income, currencyCode: 'INR' },
    netFlow: { value: income - spend, currencyCode: 'INR' },
    byCategory: spend > 0 ? [{ category, amount: { value: spend, currencyCode: 'INR' }, count: 1 }] : [],
    byMonth: [{ month, spend: { value: spend, currencyCode: 'INR' }, income: { value: income, currencyCode: 'INR' } }],
  };
}

test('mergeSummaries sums totals, merges keys, and orders like python', () => {
  const merged = mergeSummaries([
    summary(1000, 0, 'Food', '2026-05'),
    {
      totalSpend: { value: 1500, currencyCode: 'INR' },
      totalIncome: { value: 200, currencyCode: 'INR' },
      netFlow: { value: -1300, currencyCode: 'INR' },
      byCategory: [
        { category: 'Travel', amount: { value: 1500, currencyCode: 'INR' }, count: 2 },
        { category: 'Food', amount: { value: 500, currencyCode: 'INR' }, count: 1 },
      ],
      byMonth: [
        { month: '2026-06', spend: { value: 1500, currencyCode: 'INR' }, income: { value: 200, currencyCode: 'INR' } },
        { month: '2026-05', spend: { value: 500, currencyCode: 'INR' }, income: { value: 0, currencyCode: 'INR' } },
      ],
    },
  ]);
  assert.equal(merged.totalSpend.value, 2500);
  assert.equal(merged.totalIncome.value, 200);
  assert.equal(merged.netFlow.value, -2300);
  // Food: 1000 + 500 = 1500 (count 2); Travel 1500 (count 2). Ties keep insertion order; both 1500.
  const food = merged.byCategory.find((c) => c.category === 'Food')!;
  assert.equal(food.amount.value, 1500);
  assert.equal(food.count, 2);
  assert.deepEqual(merged.byMonth.map((m) => m.month), ['2026-05', '2026-06']);
  assert.equal(merged.byMonth[0].spend.value, 1500);
});

test('mergeSummaries with no parts returns zeros', () => {
  assert.deepEqual(mergeSummaries([]), emptySummary());
});

test('analytics without ledgerId merges only the caller\'s live ledgers', async (t) => {
  const bank = await prisma.bank.create({ data: { name: 'AL', code: `AL${rand()}` } });
  const me = await prisma.user.create({ data: { email: `al-${rand()}@example.test` } });
  const other = await prisma.user.create({ data: { email: `al-o-${rand()}@example.test` } });
  const l1 = await prisma.ledger.create({ data: { displayName: 'L1', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: me.id } });
  const l2 = await prisma.ledger.create({ data: { displayName: 'L2', kind: 'CREDIT_CARD', bankId: bank.id, userId: me.id } });
  const dead = await prisma.ledger.create({
    data: { displayName: 'Dead', kind: 'WALLET', bankId: bank.id, userId: me.id, deletedAt: new Date() },
  });
  const theirs = await prisma.ledger.create({ data: { displayName: 'O', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: other.id } });

  const canned: Record<string, SpendingSummaryJson> = {
    [l1.id]: summary(1000, 0, 'Food', '2026-06'),
    [l2.id]: summary(500, 300, 'Food', '2026-06'),
    [dead.id]: summary(9999, 0, 'Food', '2026-06'),
    [theirs.id]: summary(7000, 0, 'Travel', '2026-06'),
  };
  const requested: string[] = [];
  t.mock.module('../services/python.ts', {
    namedExports: {
      getAnalytics: async (ledgerId: string) => { requested.push(ledgerId); return canned[ledgerId]; },
    },
  });
  const { analyticsResolvers } = await import('./analytics');
  const q = analyticsResolvers.Query as any;
  try {
    const result = await q.analytics(null, {}, { userId: me.id });
    assert.deepEqual(requested.sort(), [l1.id, l2.id].sort(), 'only live ledgers of the caller are asked');
    assert.equal(result.totalSpend.value, 1500);
    assert.equal(result.totalIncome.value, 300);
    assert.equal(result.netFlow.value, -1200);
  } finally {
    await prisma.ledger.deleteMany({ where: { id: { in: [l1.id, l2.id, dead.id, theirs.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [me.id, other.id] } } });
    await prisma.bank.deleteMany({ where: { id: bank.id } });
  }
});

test('analytics with a ledgerId that is not the caller\'s is NOT_FOUND and never calls python', async (t) => {
  const bank = await prisma.bank.create({ data: { name: 'AN', code: `AN${rand()}` } });
  const me = await prisma.user.create({ data: { email: `an-${rand()}@example.test` } });
  const other = await prisma.user.create({ data: { email: `an-o-${rand()}@example.test` } });
  const theirs = await prisma.ledger.create({ data: { displayName: 'O', kind: 'BANK_ACCOUNT', bankId: bank.id, userId: other.id } });
  let called = false;
  t.mock.module('../services/python.ts', {
    namedExports: { getAnalytics: async () => { called = true; return emptySummary(); } },
  });
  const { analyticsResolvers } = await import('./analytics');
  const q = analyticsResolvers.Query as any;
  try {
    await assert.rejects(
      q.analytics(null, { ledgerId: theirs.id }, { userId: me.id }),
      (err: any) => err.extensions?.code === 'NOT_FOUND',
    );
    assert.equal(called, false);
  } finally {
    await prisma.ledger.deleteMany({ where: { id: theirs.id } });
    await prisma.user.deleteMany({ where: { id: { in: [me.id, other.id] } } });
    await prisma.bank.deleteMany({ where: { id: bank.id } });
  }
});

test('a user with no live ledgers gets zeros and python is never called', async (t) => {
  const me = await prisma.user.create({ data: { email: `ez-${rand()}@example.test` } });
  let called = false;
  t.mock.module('../services/python.ts', {
    namedExports: { getAnalytics: async () => { called = true; return emptySummary(); } },
  });
  const { analyticsResolvers } = await import('./analytics');
  const q = analyticsResolvers.Query as any;
  try {
    const result = await q.analytics(null, {}, { userId: me.id });
    assert.deepEqual(result, emptySummary());
    assert.equal(called, false);
  } finally {
    await prisma.user.deleteMany({ where: { id: me.id } });
  }
});
