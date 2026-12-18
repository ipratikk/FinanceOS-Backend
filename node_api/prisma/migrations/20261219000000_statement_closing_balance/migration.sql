-- Closing balance columns were added to schema.prisma (f5d2403) without a migration.
-- IF NOT EXISTS keeps this a no-op on databases where they were already pushed.
ALTER TABLE "StatementImport" ADD COLUMN IF NOT EXISTS "closingBalance" INTEGER,
ADD COLUMN IF NOT EXISTS "closingBalanceAsOf" TIMESTAMP(3);
