-- Client mutation idempotency (spec §6, task B-S08). Pruned after the retention window (D-07).

-- CreateTable
CREATE TABLE "ClientMutation" (
    "userId" TEXT NOT NULL,
    "mutationId" TEXT NOT NULL,
    "resultJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClientMutation_pkey" PRIMARY KEY ("userId","mutationId")
);

-- CreateIndex
CREATE INDEX "ClientMutation_createdAt_idx" ON "ClientMutation"("createdAt");
