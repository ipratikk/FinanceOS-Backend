-- Sync change log (spec: 2026-12-19-sync-design.md §4, decision D-06: triggers).
-- Every write to Ledger/Transaction bumps revision and appends a ChangeEvent,
-- including writes that bypass Prisma (python_service raw SQL).

-- CreateEnum
CREATE TYPE "EntityType" AS ENUM ('LEDGER', 'TRANSACTION');
CREATE TYPE "ChangeOp" AS ENUM ('UPSERT', 'DELETE');

-- CreateTable
CREATE TABLE "ChangeEvent" (
    "seq" BIGSERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "entityType" "EntityType" NOT NULL,
    "entityId" TEXT NOT NULL,
    "operation" "ChangeOp" NOT NULL,
    "revision" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChangeEvent_pkey" PRIMARY KEY ("seq")
);

-- CreateIndex
CREATE INDEX "ChangeEvent_userId_seq_idx" ON "ChangeEvent"("userId", "seq");
CREATE INDEX "ChangeEvent_createdAt_idx" ON "ChangeEvent"("createdAt");

-- Revision + updatedAt: BEFORE trigger so the row stored carries the new revision.
CREATE OR REPLACE FUNCTION sync_bump_revision() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."revision" := 1;
  ELSE
    NEW."revision" := OLD."revision" + 1;
    NEW."updatedAt" := CURRENT_TIMESTAMP;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Change event: AFTER trigger, sees the final stored row.
-- Tombstone (deletedAt NULL -> NOT NULL) is logged as DELETE; restore as UPSERT.
CREATE OR REPLACE FUNCTION sync_log_ledger() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO "ChangeEvent" ("userId", "entityType", "entityId", "operation", "revision")
    VALUES (OLD."userId", 'LEDGER', OLD."id", 'DELETE', OLD."revision");
    RETURN NULL;
  END IF;
  INSERT INTO "ChangeEvent" ("userId", "entityType", "entityId", "operation", "revision")
  VALUES (
    NEW."userId", 'LEDGER', NEW."id",
    CASE WHEN TG_OP = 'UPDATE' AND OLD."deletedAt" IS NULL AND NEW."deletedAt" IS NOT NULL
         THEN 'DELETE'::"ChangeOp" ELSE 'UPSERT'::"ChangeOp" END,
    NEW."revision"
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION sync_log_transaction() RETURNS trigger AS $$
DECLARE
  owner_id TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT "userId" INTO owner_id FROM "Ledger" WHERE "id" = OLD."ledgerId";
    INSERT INTO "ChangeEvent" ("userId", "entityType", "entityId", "operation", "revision")
    VALUES (owner_id, 'TRANSACTION', OLD."id", 'DELETE', OLD."revision");
    RETURN NULL;
  END IF;
  SELECT "userId" INTO owner_id FROM "Ledger" WHERE "id" = NEW."ledgerId";
  INSERT INTO "ChangeEvent" ("userId", "entityType", "entityId", "operation", "revision")
  VALUES (
    owner_id, 'TRANSACTION', NEW."id",
    CASE WHEN TG_OP = 'UPDATE' AND OLD."deletedAt" IS NULL AND NEW."deletedAt" IS NOT NULL
         THEN 'DELETE'::"ChangeOp" ELSE 'UPSERT'::"ChangeOp" END,
    NEW."revision"
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ledger_sync_before" BEFORE INSERT OR UPDATE ON "Ledger"
  FOR EACH ROW EXECUTE FUNCTION sync_bump_revision();
CREATE TRIGGER "ledger_sync_after" AFTER INSERT OR UPDATE OR DELETE ON "Ledger"
  FOR EACH ROW EXECUTE FUNCTION sync_log_ledger();

CREATE TRIGGER "transaction_sync_before" BEFORE INSERT OR UPDATE ON "Transaction"
  FOR EACH ROW EXECUTE FUNCTION sync_bump_revision();
CREATE TRIGGER "transaction_sync_after" AFTER INSERT OR UPDATE OR DELETE ON "Transaction"
  FOR EACH ROW EXECUTE FUNCTION sync_log_transaction();
