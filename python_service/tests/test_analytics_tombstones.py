# Real Postgres: tombstoned transactions must not count in analytics totals (task B-S04).
import os
import uuid
from datetime import datetime

import asyncpg

from analytics.spending import fetch_and_compute

DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/financeos")


async def test_tombstoned_transactions_excluded_from_totals():
    pool = await asyncpg.create_pool(DATABASE_URL)
    user_id = str(uuid.uuid4())
    bank_id = str(uuid.uuid4())
    ledger_id = str(uuid.uuid4())
    try:
        async with pool.acquire() as conn:
            await conn.execute(
                'INSERT INTO "User" (id, email) VALUES ($1, $2)',
                user_id, f"tomb-{uuid.uuid4().hex[:8]}@example.test",
            )
            await conn.execute(
                'INSERT INTO "Bank" (id, name, code) VALUES ($1, $2, $3)',
                bank_id, "Tombstone Bank", f"TOMB{uuid.uuid4().hex[:8]}",
            )
            await conn.execute(
                'INSERT INTO "Ledger" (id, "displayName", kind, "bankId", "userId", "updatedAt") '
                'VALUES ($1, $2, $3, $4, $5, NOW())',
                ledger_id, "Tombstone Ledger", "BANK_ACCOUNT", bank_id, user_id,
            )
            when = datetime(2026, 6, 1)
            for amount, deleted in [(1000, None), (5000, "NOW()")]:  # amount > 0 = spend
                await conn.execute(
                    f'INSERT INTO "Transaction" (id, date, narration, "amountMinorUnits", "ledgerId", '
                    f'"sourceFingerprint", "updatedAt", "deletedAt") '
                    f'VALUES ($1, $2, $3, $4, $5, $6, NOW(), {deleted or "NULL"})',
                    str(uuid.uuid4()), when, "n", amount, ledger_id, f"fp-{uuid.uuid4().hex}",
                )

        summary = await fetch_and_compute(pool, ledger_id, None, None)
        # Only the live 1000 minor-unit spend counts; the tombstoned 5000 row must not add to it.
        assert summary["totalSpend"] == {"value": 1000, "currencyCode": "INR"}
    finally:
        async with pool.acquire() as conn:
            await conn.execute('DELETE FROM "Transaction" WHERE "ledgerId" = $1', ledger_id)
            await conn.execute('DELETE FROM "Ledger" WHERE id = $1', ledger_id)
            await conn.execute('DELETE FROM "Bank" WHERE id = $1', bank_id)
            await conn.execute('DELETE FROM "User" WHERE id = $1', user_id)
        await pool.close()
