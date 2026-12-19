# FinanceOS API Reference

> Auto-generated 2026-12-19 05:36 UTC from `node_api/src/schema/typedefs.graphql`. Do not edit manually.

## Endpoint

| Protocol | URL |
|----------|-----|
| GraphQL | `POST http://localhost:4000/graphql` |
| Health check | `GET http://localhost:4000/health` |

> All GraphQL operations go to `POST /graphql`. Send JSON body `{"query": "..."}` or use a GraphQL client.

## Money

All monetary values use the `Money` type: `{ value: Int!, currencyCode: CurrencyCode! }`. `value` is in **minor units** (paise for INR, cents for USD/EUR/GBP). Divide by 100 for display.

---

## Queries

### `health`
_Returns server status string._

**Returns:** `String!`

### `me`

**Returns:** `User!`

### `mySessions`

**Returns:** `[Session!]!`

### `banks`
_List all banks._

**Returns:** `[Bank!]!`

### `ledger`
_Fetch single ledger by ID._

**Arguments:**

- `id: ID!`

**Returns:** `Ledger`

### `ledgers`
_List all ledgers across all banks._

**Returns:** `[Ledger!]!`

### `transactions`
_List transactions, optionally filtered by ledger and/or criteria._

**Arguments:**

- `ledgerId: ID`
- `filter: TransactionFilter`
- `limit: Int`

**Returns:** `[Transaction!]!`

### `"Omit ledgerId for totals across all of the caller's live ledgers. from/to are ISO dates."`

**Returns:** ``

### `analytics`
_Spending summary for a date range, optionally scoped to a ledger._

**Arguments:**

- `ledgerId: ID`
- `from: String`
- `to: String`

**Returns:** `SpendingSummary!`

### `"Change feed for the caller, ordered by seq. Omit after for the beginning. limit: 1-1000, default 500."`

**Returns:** ``

### `changes`

**Arguments:**

- `after: String`
- `limit: Int`

**Returns:** `ChangePage!`

### `"Owner-scoped fetch for sync replicas. Includes tombstoned rows. Max 500 ids."`

**Returns:** ``

### `ledgersByIds`

**Arguments:**

- `ids: [ID!]!`

**Returns:** `[Ledger!]!`

### `transactionsByIds`

**Arguments:**

- `ids: [ID!]!`

**Returns:** `[Transaction!]!`

### `"Keyset-paged transactions, newest first. Pass nextCursor as after. limit 1-1000, default 500. Tombstones excluded."`

**Returns:** ``

### `transactionsPage`

**Arguments:**

- `ledgerId: ID`
- `filter: TransactionFilter`
- `after: String`
- `limit: Int`

**Returns:** `TransactionPage!`

### `"Keyset-paged live ledgers, oldest first. Pass nextCursor as after. limit 1-1000, default 500."`

**Returns:** ``

### `ledgersPage`

**Arguments:**

- `after: String`
- `limit: Int`

**Returns:** `LedgerPage!`

---

## Mutations

### `signInWithApple`

**Arguments:**

- `idToken: String!`
- `nonce: String!`
- `deviceLabel: String`

**Returns:** `AuthPayload!`

### `signInWithGoogle`

**Arguments:**

- `idToken: String!`
- `nonce: String!`
- `deviceLabel: String`

**Returns:** `AuthPayload!`

### `linkIdentity`

**Arguments:**

- `provider: AuthProvider!`
- `idToken: String!`
- `nonce: String!`

**Returns:** `User!`

### `refreshAccessToken`

**Returns:** `AuthPayload!`

### `logout`

**Returns:** `Boolean!`

### `logoutAllDevices`

**Returns:** `Boolean!`

### `revokeSession`

**Arguments:**

- `id: ID!`

**Returns:** `Boolean!`

### `uploadStatement`
_Upload a bank statement file (PDF or CSV) to import transactions. Uses `multipart/form-data`._

**Arguments:**

- `ledgerId: ID!`
- `file: Upload!`
- `password: EncryptedPassword`
- `mutationId: ID`

**Returns:** `ImportResult!`

### `previewStatement`

**Arguments:**

- `file: Upload!`
- `password: EncryptedPassword`

**Returns:** `StatementPreview!`

### `createLedger`
_Create a new ledger under an existing bank._

**Arguments:**

- `input: CreateLedgerInput!`
- `mutationId: ID`

**Returns:** `Ledger!`

### `"baseRevision: revision the client last saw. Stale value returns CONFLICT with extensions.current."`

**Returns:** ``

### `updateLedger`
_Update ledger display name, kind, or last4._

**Arguments:**

- `id: ID!`
- `input: UpdateLedgerInput!`
- `baseRevision: Int`
- `mutationId: ID`

**Returns:** `Ledger!`

### `deleteLedger`
_Delete a ledger and all its transactions._

**Arguments:**

- `id: ID!`
- `baseRevision: Int`
- `mutationId: ID`

**Returns:** `Boolean!`

### `recategorize`
_Override the category on a transaction._

**Arguments:**

- `transactionId: ID!`
- `category: String!`
- `baseRevision: Int`
- `mutationId: ID`

**Returns:** `Transaction!`

### `deleteTransaction`
_Delete a single transaction by ID._

**Arguments:**

- `id: ID!`
- `baseRevision: Int`
- `mutationId: ID`

**Returns:** `Boolean!`

### `createBank`
_Register a new bank._

**Arguments:**

- `input: CreateBankInput!`

**Returns:** `Bank!`

### `clearAllData`
_Wipe all banks, ledgers, and transactions. Irreversible._

**Returns:** `Boolean!`

---

## Types

### `Money`

| Field | Type |
|-------|------|
| `value` | `Int!` |
| `currencyCode` | `CurrencyCode!` |

### `Bank`

| Field | Type |
|-------|------|
| `id` | `ID!` |
| `name` | `String!` |
| `code` | `String!` |
| `ledgers` | `[Ledger!]!` |

### `User`

| Field | Type |
|-------|------|
| `id` | `ID!` |
| `email` | `String!` |

### `AuthPayload`

| Field | Type |
|-------|------|
| `accessToken` | `String!` |
| `refreshToken` | `String!` |
| `user` | `User!` |

### `Session`

| Field | Type |
|-------|------|
| `id` | `ID!` |
| `deviceLabel` | `String` |
| `createdAt` | `String!` |
| `current` | `Boolean!` |

### `Ledger`

| Field | Type |
|-------|------|
| `id` | `ID!` |
| `displayName` | `String!` |
| `kind` | `LedgerKind!` |
| `last4` | `String` |
| `bank` | `Bank!` |
| `transactions` | `[Transaction!]!` |
| `balance` | `Money!` |
| `"ISO timestamp of the most recent successful statement upload, or null if none."` | `` |
| `lastStatementAt` | `String` |
| `"Sync revision. Starts at 1 and increments on every write."` | `` |
| `revision` | `Int!` |
| `"ISO timestamp when the ledger was tombstoned, or null if live."` | `` |
| `deletedAt` | `String` |

### `Transaction`

| Field | Type |
|-------|------|
| `id` | `ID!` |
| `date` | `String!` |
| `narration` | `String!` |
| `amount` | `Money!` |
| `ledger` | `Ledger!` |
| `category` | `String` |
| `merchant` | `String` |
| `sourceFingerprint` | `String!` |
| `"Sync revision. Starts at 1 and increments on every write."` | `` |
| `revision` | `Int!` |
| `updatedAt` | `String!` |
| `"ISO timestamp when the transaction was tombstoned, or null if live."` | `` |
| `deletedAt` | `String` |
| `categorySource` | `CategorySource!` |

### `ChangeEvent`

| Field | Type |
|-------|------|
| `seq` | `String!` |
| `entityType` | `EntityType!` |
| `entityId` | `ID!` |
| `operation` | `ChangeOp!` |
| `revision` | `Int!` |

### `ChangePage`

| Field | Type |
|-------|------|
| `changes` | `[ChangeEvent!]!` |
| `"Last seq returned, or the request cursor when the page is empty."` | `` |
| `nextCursor` | `String!` |
| `"Latest seq for the caller at request time. Use after a full resync."` | `` |
| `headCursor` | `String!` |
| `hasMore` | `Boolean!` |

### `SpendingSummary`

| Field | Type |
|-------|------|
| `totalSpend` | `Money!` |
| `totalIncome` | `Money!` |
| `netFlow` | `Money!` |
| `byCategory` | `[CategoryBreakdown!]!` |
| `byMonth` | `[MonthlyBreakdown!]!` |

### `CategoryBreakdown`

| Field | Type |
|-------|------|
| `category` | `String!` |
| `amount` | `Money!` |
| `count` | `Int!` |

### `MonthlyBreakdown`

| Field | Type |
|-------|------|
| `month` | `String!` |
| `spend` | `Money!` |
| `income` | `Money!` |

### `ImportResult`

| Field | Type |
|-------|------|
| `imported` | `Int!` |
| `duplicates` | `Int!` |
| `errors` | `[String!]!` |
| `ledger` | `Ledger!` |

### `StatementPreview`

| Field | Type |
|-------|------|
| `bankCode` | `String!` |
| `last4` | `String` |
| `transactionCount` | `Int!` |
| `passwordRequired` | `Boolean!` |

### `TransactionPage`

| Field | Type |
|-------|------|
| `items` | `[Transaction!]!` |
| `"Null when hasMore is false."` | `` |
| `nextCursor` | `String` |
| `hasMore` | `Boolean!` |

### `LedgerPage`

| Field | Type |
|-------|------|
| `items` | `[Ledger!]!` |
| `"Null when hasMore is false."` | `` |
| `nextCursor` | `String` |
| `hasMore` | `Boolean!` |

---

## Input Types

### `EncryptedPassword`

| Field | Type |
|-------|------|
| `ephemeralPublicKey` | `String!` |
| `ciphertext` | `String!` |

### `TransactionFilter`

| Field | Type |
|-------|------|
| `from` | `String` |
| `to` | `String` |
| `category` | `String` |
| `minAmount` | `Int` |
| `maxAmount` | `Int` |

### `CreateLedgerInput`

| Field | Type |
|-------|------|
| `"Client-generated UUID for offline create. Omit to let the server assign one."` | `` |
| `id` | `ID` |
| `displayName` | `String!` |
| `kind` | `LedgerKind!` |
| `last4` | `String` |
| `bankId` | `ID!` |

### `UpdateLedgerInput`

| Field | Type |
|-------|------|
| `displayName` | `String` |
| `kind` | `LedgerKind` |
| `last4` | `String` |

### `CreateBankInput`

| Field | Type |
|-------|------|
| `name` | `String!` |
| `code` | `String!` |

---

## Enums

### `CurrencyCode`

- `INR`
- `USD`
- `EUR`
- `GBP`

### `AuthProvider`

- `APPLE`
- `GOOGLE`

### `LedgerKind`

- `BANK_ACCOUNT`
- `CREDIT_CARD`
- `LOAN`
- `WALLET`
- `CRYPTO`
- `INVESTMENT`

### `CategorySource`

- `MANUAL`
- `AUTOMATIC`
- `IMPORTED`

### `EntityType`

- `LEDGER`
- `TRANSACTION`

### `ChangeOp`

- `UPSERT`
- `DELETE`

---

## Scalars

- `Upload` — file upload via multipart/form-data (used in `uploadStatement`)

