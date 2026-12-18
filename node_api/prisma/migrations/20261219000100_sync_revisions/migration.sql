-- Sync foundation (spec: 2026-12-19-sync-design.md §3). Additive only.

-- CreateEnum
CREATE TYPE "CategorySource" AS ENUM ('MANUAL', 'AUTOMATIC', 'IMPORTED');

-- AlterTable: Ledger
ALTER TABLE "Ledger" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN "deletedAt" TIMESTAMP(3);

-- AlterTable: Transaction
ALTER TABLE "Transaction" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN "deletedAt" TIMESTAMP(3),
ADD COLUMN "categorySource" "CategorySource" NOT NULL DEFAULT 'IMPORTED';

-- Backfill: updatedAt starts equal to createdAt for existing rows (spec §3 notes)
UPDATE "Transaction" SET "updatedAt" = "createdAt";

-- CreateIndex
CREATE INDEX "Transaction_ledgerId_deletedAt_idx" ON "Transaction"("ledgerId", "deletedAt");
