// node_api/src/services/analyticsMerge.ts
// Combines per-ledger SpendingSummary results from python_service into one summary (task: analytics
// across all of a user's ledgers). Node only ever asks python for one ledger at a time, so the
// python cache stays per ledger and invalidation (B-S10) stays correct.

export interface Money {
  value: number;
  currencyCode: string;
}

export interface SpendingSummaryJson {
  totalSpend: Money;
  totalIncome: Money;
  netFlow: Money;
  byCategory: { category: string; amount: Money; count: number }[];
  byMonth: { month: string; spend: Money; income: Money }[];
}

const EMPTY_MONEY = (currencyCode = 'INR'): Money => ({ value: 0, currencyCode });

export function emptySummary(): SpendingSummaryJson {
  return {
    totalSpend: EMPTY_MONEY(),
    totalIncome: EMPTY_MONEY(),
    netFlow: EMPTY_MONEY(),
    byCategory: [],
    byMonth: [],
  };
}

/** Sums summaries: totals add, categories and months merge by key, netFlow = income - spend. */
export function mergeSummaries(parts: SpendingSummaryJson[]): SpendingSummaryJson {
  if (parts.length === 0) return emptySummary();
  const currencyCode = parts[0].totalSpend.currencyCode;

  let spend = 0;
  let income = 0;
  const categories = new Map<string, { amount: number; count: number }>();
  const months = new Map<string, { spend: number; income: number }>();

  for (const p of parts) {
    spend += p.totalSpend.value;
    income += p.totalIncome.value;
    for (const c of p.byCategory) {
      const acc = categories.get(c.category) ?? { amount: 0, count: 0 };
      acc.amount += c.amount.value;
      acc.count += c.count;
      categories.set(c.category, acc);
    }
    for (const m of p.byMonth) {
      const acc = months.get(m.month) ?? { spend: 0, income: 0 };
      acc.spend += m.spend.value;
      acc.income += m.income.value;
      months.set(m.month, acc);
    }
  }

  return {
    totalSpend: { value: spend, currencyCode },
    totalIncome: { value: income, currencyCode },
    netFlow: { value: income - spend, currencyCode },
    // Same ordering python uses: categories by amount desc, months ascending.
    byCategory: [...categories.entries()]
      .sort((a, b) => b[1].amount - a[1].amount)
      .map(([category, v]) => ({ category, amount: { value: v.amount, currencyCode }, count: v.count })),
    byMonth: [...months.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([month, v]) => ({
        month,
        spend: { value: v.spend, currencyCode },
        income: { value: v.income, currencyCode },
      })),
  };
}
