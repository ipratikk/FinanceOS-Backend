# Auth (Sign in with Apple & Google) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add native Sign in with Apple / Sign in with Google to node_api, issue self-managed sessions (access JWT + rotating refresh token), and scope all Ledger/Transaction data per authenticated user.

**Architecture:** iOS client performs native sign-in and posts the resulting provider idToken to a GraphQL mutation. node_api verifies the idToken against the provider's JWKS, resolves it to a `User` row (creating one if needed), and issues a short-lived HS256 access JWT plus a rotating, DB-backed refresh token. An Apollo context function extracts both from request headers on every call; resolvers call a `requireAuth` helper and scope all Ledger/Transaction queries to `ctx.userId`.

**Tech Stack:** TypeScript / Node.js, Apollo Server 4, Prisma 5 (Postgres), `jsonwebtoken` (access tokens), `jose` (Apple JWKS verification), `google-auth-library` (Google verification), `ioredis` (single-use idToken tracking, rate limiting) against the existing `REDIS_URL`. Tests use Node's built-in `node:test` + `node:assert` with `t.mock.module` for mocking, matching the existing `passwordCrypto.test.ts` / `upload.test.ts` style.

## Global Constraints

- Access token: JWT, HS256, `JWT_SECRET` (+ optional `JWT_SECRET_PREVIOUS` for rotation), 30 min expiry, payload `{ sub: userId }`. Verification pins `algorithms: ['HS256']` explicitly.
- Refresh token: random 256-bit value, only its SHA-256 hash stored. Sliding expiry 30 days from each rotation, capped by an absolute 90-day ceiling from family creation that rotation never extends.
- Both tokens travel as headers only, never GraphQL arguments: `Authorization: Bearer <accessToken>`, `X-Refresh-Token: <refreshToken>`.
- Every provider idToken is single-use (Redis-tracked) and must carry a `nonce` matching what the backend recomputes.
- Auto-link-by-email is forbidden — an email collision with no identity match rejects with `EMAIL_ALREADY_REGISTERED` rather than creating a session. New accounts require `email_verified === true` on the token.
- All resolvers require auth except `signInWithApple`, `signInWithGoogle`, `refreshAccessToken`, `health`.
- node_api must verify `ledger.userId === ctx.userId` before any call into `services/python.ts` that carries a `ledgerId` — never rely on python_service to enforce ownership, since it has none.
- No placeholders, no TODOs — every step below is complete, runnable code.
- Follow existing repo conventions: resolver files export a plain object merged in `resolvers/index.ts`; tests use `node:test` + `t.mock.module`; Prisma client is the default export of `src/prisma/client.ts`.

---

## Task 1: Prisma schema — User, UserIdentity, RefreshToken, Ledger ownership

**Files:**
- Modify: `node_api/prisma/schema.prisma`
- Create (generated then hand-edited): `node_api/prisma/migrations/<timestamp>_add_auth/migration.sql`

**Interfaces:**
- Produces: `User`, `UserIdentity`, `RefreshToken`, `AuthProvider` Prisma models/enum; `Ledger.userId` (required `String`) + `Ledger.user` relation. All later tasks import these via `@prisma/client` and `prisma.user` / `prisma.userIdentity` / `prisma.refreshToken` / `prisma.ledger`.

- [ ] **Step 1: Edit `node_api/prisma/schema.prisma`**

Add after the `Bank` model and before `enum LedgerKind`:

```prisma
model User {
  id            String         @id @default(uuid())
  email         String         @unique
  createdAt     DateTime       @default(now())
  identities    UserIdentity[]
  refreshTokens RefreshToken[]
  ledgers       Ledger[]
}

model UserIdentity {
  id             String       @id @default(uuid())
  userId         String
  user           User         @relation(fields: [userId], references: [id])
  provider       AuthProvider
  providerUserId String
  email          String
  createdAt      DateTime     @default(now())

  @@unique([provider, providerUserId])
}

model RefreshToken {
  id                String    @id @default(uuid())
  userId            String
  user              User      @relation(fields: [userId], references: [id])
  familyId          String
  deviceLabel       String?
  tokenHash         String    @unique
  expiresAt         DateTime
  absoluteExpiresAt DateTime
  revokedAt         DateTime?
  createdAt         DateTime  @default(now())

  @@index([familyId])
}

enum AuthProvider {
  APPLE
  GOOGLE
}
```

Update `Ledger` to add ownership:

```prisma
model Ledger {
  id           String        @id @default(uuid())
  displayName  String
  kind         LedgerKind
  last4        String?
  bankId       String
  bank         Bank          @relation(fields: [bankId], references: [id])
  userId       String
  user         User          @relation(fields: [userId], references: [id])
  transactions Transaction[]
  createdAt    DateTime      @default(now())
  updatedAt    DateTime      @updatedAt
}
```

- [ ] **Step 2: Generate a migration file without applying it**

Run: `cd node_api && npx prisma migrate dev --create-only --name add_auth`
Expected: creates `node_api/prisma/migrations/<timestamp>_add_auth/migration.sql` containing `CREATE TABLE "User"`, `CREATE TABLE "UserIdentity"`, `CREATE TABLE "RefreshToken"`, `CREATE TYPE "AuthProvider"`, and an `ALTER TABLE "Ledger" ADD COLUMN "userId" TEXT NOT NULL` (this last line will fail to apply as-is against existing rows — fixed in Step 3).

- [ ] **Step 3: Hand-edit the generated migration to truncate pre-auth data first**

Open the generated `migration.sql` and add this as the very first statement, before anything else:

```sql
-- Pre-auth data has no owner; this is pre-launch data so we drop it rather
-- than backfill a placeholder user.
TRUNCATE TABLE "Transaction", "Ledger" RESTART IDENTITY CASCADE;
```

Leave the rest of the generated SQL (table/enum creation, the `ALTER TABLE "Ledger" ADD COLUMN "userId"` and its new foreign key) unchanged — with the tables empty, the `NOT NULL` column addition and the new FK constraint apply cleanly.

- [ ] **Step 4: Apply the migration**

Run: `cd node_api && npx prisma migrate dev`
Expected: `Your database is now in sync with your schema.`

- [ ] **Step 5: Regenerate the Prisma client**

Run: `cd node_api && npx prisma generate`
Expected: `Generated Prisma Client` with no errors.

- [ ] **Step 6: Commit**

```bash
cd node_api && git add prisma/schema.prisma prisma/migrations
git commit -m "feat(auth): add User/UserIdentity/RefreshToken models, scope Ledger to User"
```

---

## Task 2: Access-token service (`jwt.ts`)

**Files:**
- Create: `node_api/src/services/jwt.ts`
- Test: `node_api/src/services/jwt.test.ts`
- Modify: `node_api/package.json` (add `jsonwebtoken`, `@types/jsonwebtoken`)
- Modify: `node_api/.env`, `.env.example` (add `JWT_SECRET`)

**Interfaces:**
- Produces: `signAccessToken(userId: string): string`, `verifyAccessToken(token: string): string | null` (returns `userId` or `null`), `ACCESS_TOKEN_TTL_SECONDS = 1800`. Consumed by Task 10 (`authContext.ts`) and Task 11 (`auth.ts` resolvers).

- [ ] **Step 1: Install dependencies**

Run: `cd node_api && npm install jsonwebtoken && npm install --save-dev @types/jsonwebtoken`
Expected: both added to `package.json`.

- [ ] **Step 2: Add `JWT_SECRET` to env files**

Append to both `node_api/.env` and `.env.example` (repo root):

```
JWT_SECRET=
JWT_SECRET_PREVIOUS=
```

For local dev, set a real value in `node_api/.env`:

Run: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
Copy the output into `node_api/.env` as `JWT_SECRET=<output>`.

- [ ] **Step 3: Write the failing test**

```typescript
// node_api/src/services/jwt.test.ts
import { test } from 'node:test';
import assert from 'node:assert';
import { signAccessToken, verifyAccessToken } from './jwt';

test('signAccessToken produces a token verifyAccessToken resolves back to the same userId', () => {
  process.env.JWT_SECRET = 'test-secret';
  delete process.env.JWT_SECRET_PREVIOUS;
  const token = signAccessToken('user-123');
  assert.strictEqual(verifyAccessToken(token), 'user-123');
});

test('verifyAccessToken returns null for a garbage token', () => {
  process.env.JWT_SECRET = 'test-secret';
  assert.strictEqual(verifyAccessToken('not-a-jwt'), null);
});

test('verifyAccessToken returns null for a token signed with a different secret', () => {
  process.env.JWT_SECRET = 'test-secret';
  const token = signAccessToken('user-123');
  process.env.JWT_SECRET = 'different-secret';
  delete process.env.JWT_SECRET_PREVIOUS;
  assert.strictEqual(verifyAccessToken(token), null);
});

test('verifyAccessToken accepts a token signed with JWT_SECRET_PREVIOUS during rotation', () => {
  process.env.JWT_SECRET = 'old-secret';
  const token = signAccessToken('user-123');
  process.env.JWT_SECRET = 'new-secret';
  process.env.JWT_SECRET_PREVIOUS = 'old-secret';
  assert.strictEqual(verifyAccessToken(token), 'user-123');
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `cd node_api && npm test -- --test-name-pattern=jwt`
Expected: FAIL — `Cannot find module './jwt'`

- [ ] **Step 5: Write the implementation**

```typescript
// node_api/src/services/jwt.ts
import jwt from 'jsonwebtoken';

export const ACCESS_TOKEN_TTL_SECONDS = 30 * 60;

export function signAccessToken(userId: string): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not set');
  return jwt.sign({ sub: userId }, secret, {
    algorithm: 'HS256',
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
  });
}

export function verifyAccessToken(token: string): string | null {
  const secrets = [process.env.JWT_SECRET, process.env.JWT_SECRET_PREVIOUS].filter(
    (s): s is string => Boolean(s),
  );
  for (const secret of secrets) {
    try {
      const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
      if (typeof payload === 'object' && typeof payload.sub === 'string') {
        return payload.sub;
      }
    } catch {
      // try next secret
    }
  }
  return null;
}
```

- [ ] **Step 6: Run test to verify it passes**

Run: `cd node_api && npm test -- --test-name-pattern=jwt`
Expected: PASS (4 tests)

- [ ] **Step 7: Commit**

```bash
cd node_api && git add src/services/jwt.ts src/services/jwt.test.ts package.json package-lock.json ../.env.example .env
git commit -m "feat(auth): add HS256 access-token sign/verify service"
```

---

## Task 3: Redis client + rate limiter

**Files:**
- Create: `node_api/src/services/redisClient.ts`
- Create: `node_api/src/services/rateLimiter.ts`
- Test: `node_api/src/services/rateLimiter.test.ts`
- Modify: `node_api/package.json` (add `ioredis`)

**Interfaces:**
- Produces: default-exported `ioredis` instance from `redisClient.ts`; `enforceRateLimit(key: string, limit: number, windowSeconds: number): Promise<void>` from `rateLimiter.ts` (throws `GraphQLError` code `RATE_LIMITED`). Consumed by Task 4 (replay guard) and Task 11 (auth resolvers).

- [ ] **Step 1: Install dependency**

Run: `cd node_api && npm install ioredis`

- [ ] **Step 2: Write `redisClient.ts`**

```typescript
// node_api/src/services/redisClient.ts
import Redis from 'ioredis';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');

export default redis;
```

- [ ] **Step 3: Write the failing test for the rate limiter**

```typescript
// node_api/src/services/rateLimiter.test.ts
import { test } from 'node:test';
import assert from 'node:assert';

test('enforceRateLimit allows requests under the limit and rejects over it', async (t) => {
  const store = new Map<string, number>();
  const fakeRedis = {
    incr: async (key: string) => {
      const next = (store.get(key) ?? 0) + 1;
      store.set(key, next);
      return next;
    },
    expire: async () => 1,
  };
  t.mock.module('./redisClient.ts', { defaultExport: fakeRedis });
  const { enforceRateLimit } = await import('./rateLimiter');

  await enforceRateLimit('test-key', 2, 60);
  await enforceRateLimit('test-key', 2, 60);
  await assert.rejects(
    () => enforceRateLimit('test-key', 2, 60),
    (err: any) => err.extensions?.code === 'RATE_LIMITED',
  );
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `cd node_api && npm test -- --test-name-pattern=enforceRateLimit`
Expected: FAIL — `Cannot find module './rateLimiter'`

- [ ] **Step 5: Write the implementation**

```typescript
// node_api/src/services/rateLimiter.ts
import { GraphQLError } from 'graphql';
import redis from './redisClient';

export async function enforceRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<void> {
  const redisKey = `ratelimit:${key}`;
  const count = await redis.incr(redisKey);
  if (count === 1) {
    await redis.expire(redisKey, windowSeconds);
  }
  if (count > limit) {
    throw new GraphQLError('Too many requests, please try again later', {
      extensions: { code: 'RATE_LIMITED' },
    });
  }
}
```

- [ ] **Step 6: Run test to verify it passes**

Run: `cd node_api && npm test -- --test-name-pattern=enforceRateLimit`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
cd node_api && git add src/services/redisClient.ts src/services/rateLimiter.ts src/services/rateLimiter.test.ts package.json package-lock.json
git commit -m "feat(auth): add Redis client and per-key rate limiter"
```

---

## Task 4: Single-use idToken replay guard

**Files:**
- Create: `node_api/src/services/tokenReplayGuard.ts`
- Test: `node_api/src/services/tokenReplayGuard.test.ts`

**Interfaces:**
- Consumes: default-exported redis client from `./redisClient`.
- Produces: `consumeIdTokenOnce(idToken: string, expiresAt: Date): Promise<void>` (throws `GraphQLError` code `INVALID_PROVIDER_TOKEN` if the token was already consumed). Consumed by Task 11 (`auth.ts`), called after Apple/Google verification succeeds.

- [ ] **Step 1: Write the failing test**

```typescript
// node_api/src/services/tokenReplayGuard.test.ts
import { test } from 'node:test';
import assert from 'node:assert';

test('consumeIdTokenOnce allows first use and rejects replay', async (t) => {
  const store = new Set<string>();
  const fakeRedis = {
    set: async (key: string, _value: string, ..._rest: unknown[]) => {
      if (store.has(key)) return null; // NX semantics: key exists, no-op
      store.add(key);
      return 'OK';
    },
  };
  t.mock.module('./redisClient.ts', { defaultExport: fakeRedis });
  const { consumeIdTokenOnce } = await import('./tokenReplayGuard');

  const expiresAt = new Date(Date.now() + 60_000);
  await consumeIdTokenOnce('sample-id-token', expiresAt);
  await assert.rejects(
    () => consumeIdTokenOnce('sample-id-token', expiresAt),
    (err: any) => err.extensions?.code === 'INVALID_PROVIDER_TOKEN',
  );
});

test('consumeIdTokenOnce treats a past expiresAt as already-expired but still single-use for 1 second', async (t) => {
  const store = new Set<string>();
  const fakeRedis = {
    set: async (key: string) => {
      if (store.has(key)) return null;
      store.add(key);
      return 'OK';
    },
  };
  t.mock.module('./redisClient.ts', { defaultExport: fakeRedis });
  const { consumeIdTokenOnce } = await import('./tokenReplayGuard');

  const alreadyExpired = new Date(Date.now() - 60_000);
  await consumeIdTokenOnce('another-token', alreadyExpired);
  await assert.rejects(() => consumeIdTokenOnce('another-token', alreadyExpired));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd node_api && npm test -- --test-name-pattern=consumeIdTokenOnce`
Expected: FAIL — `Cannot find module './tokenReplayGuard'`

- [ ] **Step 3: Write the implementation**

```typescript
// node_api/src/services/tokenReplayGuard.ts
import crypto from 'crypto';
import { GraphQLError } from 'graphql';
import redis from './redisClient';

export async function consumeIdTokenOnce(idToken: string, expiresAt: Date): Promise<void> {
  const hash = crypto.createHash('sha256').update(idToken).digest('hex');
  const key = `idtoken:used:${hash}`;
  const ttlSeconds = Math.max(1, Math.ceil((expiresAt.getTime() - Date.now()) / 1000));
  const result = await redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  if (result !== 'OK') {
    throw new GraphQLError('This sign-in token has already been used', {
      extensions: { code: 'INVALID_PROVIDER_TOKEN' },
    });
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd node_api && npm test -- --test-name-pattern=consumeIdTokenOnce`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
cd node_api && git add src/services/tokenReplayGuard.ts src/services/tokenReplayGuard.test.ts
git commit -m "feat(auth): enforce single-use provider idTokens via Redis"
```

---

## Task 5: Apple idToken verification

**Files:**
- Create: `node_api/src/services/providerAuth.ts`
- Create: `node_api/src/services/appleAuth.ts`
- Test: `node_api/src/services/appleAuth.test.ts`
- Modify: `node_api/package.json` (add `jose`)
- Modify: `node_api/.env`, `.env.example` (add `APPLE_SERVICE_ID`)

**Interfaces:**
- Produces: `VerifiedProviderClaims { providerUserId: string; email: string; emailVerified: boolean; expiresAt: Date }` (shared type, in `providerAuth.ts`); `verifyAppleIdToken(idToken: string, nonce: string): Promise<VerifiedProviderClaims>` (throws `GraphQLError` code `INVALID_PROVIDER_TOKEN` on any failure). Consumed by Task 11 (`auth.ts`).

- [ ] **Step 1: Install dependency**

Run: `cd node_api && npm install jose`

- [ ] **Step 2: Add `APPLE_SERVICE_ID` to env files**

Append to `node_api/.env` and `.env.example`:

```
APPLE_SERVICE_ID=
```

- [ ] **Step 3: Write the shared claims type**

```typescript
// node_api/src/services/providerAuth.ts
export interface VerifiedProviderClaims {
  providerUserId: string;
  email: string;
  emailVerified: boolean;
  expiresAt: Date;
}
```

- [ ] **Step 4: Write the failing test**

```typescript
// node_api/src/services/appleAuth.test.ts
import { test } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';

test('verifyAppleIdToken returns claims when signature, issuer, audience and nonce all check out', async (t) => {
  process.env.APPLE_SERVICE_ID = 'com.financeos.app';
  const rawNonce = 'client-generated-nonce';
  const hashedNonce = crypto.createHash('sha256').update(rawNonce).digest('hex');

  const fakeJose = {
    createRemoteJWKSet: () => 'fake-jwks',
    jwtVerify: async () => ({
      payload: {
        sub: 'apple-user-1',
        email: 'person@example.com',
        email_verified: true,
        nonce: hashedNonce,
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
    }),
  };
  t.mock.module('jose', { namedExports: fakeJose });
  const { verifyAppleIdToken } = await import('./appleAuth');

  const claims = await verifyAppleIdToken('fake-apple-id-token', rawNonce);
  assert.strictEqual(claims.providerUserId, 'apple-user-1');
  assert.strictEqual(claims.email, 'person@example.com');
  assert.strictEqual(claims.emailVerified, true);
});

test('verifyAppleIdToken rejects when the nonce does not match', async (t) => {
  process.env.APPLE_SERVICE_ID = 'com.financeos.app';
  const fakeJose = {
    createRemoteJWKSet: () => 'fake-jwks',
    jwtVerify: async () => ({
      payload: {
        sub: 'apple-user-1',
        email: 'person@example.com',
        email_verified: true,
        nonce: 'wrong-hash',
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
    }),
  };
  t.mock.module('jose', { namedExports: fakeJose });
  delete require.cache[require.resolve('./appleAuth')];
  const { verifyAppleIdToken } = await import('./appleAuth');

  await assert.rejects(
    () => verifyAppleIdToken('fake-apple-id-token', 'client-generated-nonce'),
    (err: any) => err.extensions?.code === 'INVALID_PROVIDER_TOKEN',
  );
});

test('verifyAppleIdToken rejects when jose throws (bad signature/issuer/expiry)', async (t) => {
  process.env.APPLE_SERVICE_ID = 'com.financeos.app';
  const fakeJose = {
    createRemoteJWKSet: () => 'fake-jwks',
    jwtVerify: async () => {
      throw new Error('signature verification failed');
    },
  };
  t.mock.module('jose', { namedExports: fakeJose });
  delete require.cache[require.resolve('./appleAuth')];
  const { verifyAppleIdToken } = await import('./appleAuth');

  await assert.rejects(
    () => verifyAppleIdToken('fake-apple-id-token', 'client-generated-nonce'),
    (err: any) => err.extensions?.code === 'INVALID_PROVIDER_TOKEN',
  );
});
```

Note (documented post-implementation): the require.cache clears before the 2nd/3rd
re-imports, and the `exp` field in the mocked payloads, are both required — without
them the 2nd/3rd tests silently pass against a stale cached module, or fail closed
before their assertions run. See Task 5's actual implementation for the verified-working
version.

- [ ] **Step 5: Run test to verify it fails**

Run: `cd node_api && npm test -- --test-name-pattern=verifyAppleIdToken`
Expected: FAIL — `Cannot find module './appleAuth'`

- [ ] **Step 6: Write the implementation**

```typescript
// node_api/src/services/appleAuth.ts
import crypto from 'crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { GraphQLError } from 'graphql';
import { VerifiedProviderClaims } from './providerAuth';

const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_JWKS_URL = new URL('https://appleid.apple.com/auth/keys');

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
function getJwks() {
  if (!jwks) {
    jwks = createRemoteJWKSet(APPLE_JWKS_URL, { cooldownDuration: 5 * 60 * 1000 });
  }
  return jwks;
}

function invalidToken(): never {
  throw new GraphQLError('Invalid Apple sign-in token', {
    extensions: { code: 'INVALID_PROVIDER_TOKEN' },
  });
}

export async function verifyAppleIdToken(
  idToken: string,
  nonce: string,
): Promise<VerifiedProviderClaims> {
  const audience = process.env.APPLE_SERVICE_ID;
  if (!audience) throw new Error('APPLE_SERVICE_ID is not set');

  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, getJwks(), {
      issuer: APPLE_ISSUER,
      audience,
    }));
  } catch {
    invalidToken();
  }

  const expectedNonce = crypto.createHash('sha256').update(nonce).digest('hex');
  if (payload.nonce !== expectedNonce) invalidToken();
  if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') invalidToken();
  if (typeof payload.exp !== 'number') invalidToken();

  return {
    providerUserId: payload.sub,
    email: payload.email,
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
    expiresAt: new Date(payload.exp * 1000),
  };
}
```

- [ ] **Step 7: Run test to verify it passes**

Run: `cd node_api && npm test -- --test-name-pattern=verifyAppleIdToken`
Expected: PASS (3 tests)

- [ ] **Step 8: Commit**

```bash
cd node_api && git add src/services/providerAuth.ts src/services/appleAuth.ts src/services/appleAuth.test.ts package.json package-lock.json ../.env.example .env
git commit -m "feat(auth): verify Apple idTokens against Apple's JWKS with nonce check"
```

---

## Task 6: Google idToken verification

**Files:**
- Create: `node_api/src/services/googleAuth.ts`
- Test: `node_api/src/services/googleAuth.test.ts`
- Modify: `node_api/package.json` (add `google-auth-library`)
- Modify: `node_api/.env`, `.env.example` (add `GOOGLE_CLIENT_ID`)

**Interfaces:**
- Consumes: `VerifiedProviderClaims` from `./providerAuth`.
- Produces: `verifyGoogleIdToken(idToken: string, nonce: string): Promise<VerifiedProviderClaims>` (throws `GraphQLError` code `INVALID_PROVIDER_TOKEN`). Consumed by Task 11 (`auth.ts`).

- [ ] **Step 1: Install dependency**

Run: `cd node_api && npm install google-auth-library`

- [ ] **Step 2: Add `GOOGLE_CLIENT_ID` to env files**

Append to `node_api/.env` and `.env.example`:

```
GOOGLE_CLIENT_ID=
```

- [ ] **Step 3: Write the failing test**

```typescript
// node_api/src/services/googleAuth.test.ts
import { test } from 'node:test';
import assert from 'node:assert';

function fakeOAuth2ClientClass(payload: Record<string, unknown> | null, throwOnVerify = false) {
  return class {
    async verifyIdToken() {
      if (throwOnVerify) throw new Error('invalid token');
      return { getPayload: () => payload };
    }
  };
}

test('verifyGoogleIdToken returns claims when audience and nonce check out', async (t) => {
  process.env.GOOGLE_CLIENT_ID = 'google-client-id';
  t.mock.module('google-auth-library', {
    namedExports: {
      OAuth2Client: fakeOAuth2ClientClass({
        sub: 'google-user-1',
        email: 'person@example.com',
        email_verified: true,
        nonce: 'expected-nonce',
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    },
  });
  const { verifyGoogleIdToken } = await import('./googleAuth');

  const claims = await verifyGoogleIdToken('fake-google-id-token', 'expected-nonce');
  assert.strictEqual(claims.providerUserId, 'google-user-1');
  assert.strictEqual(claims.email, 'person@example.com');
  assert.strictEqual(claims.emailVerified, true);
});

test('verifyGoogleIdToken rejects when nonce does not match', async (t) => {
  process.env.GOOGLE_CLIENT_ID = 'google-client-id';
  t.mock.module('google-auth-library', {
    namedExports: {
      OAuth2Client: fakeOAuth2ClientClass({
        sub: 'google-user-1',
        email: 'person@example.com',
        email_verified: true,
        nonce: 'wrong-nonce',
      }),
    },
  });
  delete require.cache[require.resolve('./googleAuth')];
  const { verifyGoogleIdToken } = await import('./googleAuth');

  await assert.rejects(
    () => verifyGoogleIdToken('fake-google-id-token', 'expected-nonce'),
    (err: any) => err.extensions?.code === 'INVALID_PROVIDER_TOKEN',
  );
});

test('verifyGoogleIdToken rejects when the library throws', async (t) => {
  process.env.GOOGLE_CLIENT_ID = 'google-client-id';
  t.mock.module('google-auth-library', {
    namedExports: { OAuth2Client: fakeOAuth2ClientClass(null, true) },
  });
  delete require.cache[require.resolve('./googleAuth')];
  const { verifyGoogleIdToken } = await import('./googleAuth');

  await assert.rejects(
    () => verifyGoogleIdToken('fake-google-id-token', 'expected-nonce'),
    (err: any) => err.extensions?.code === 'INVALID_PROVIDER_TOKEN',
  );
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `cd node_api && npm test -- --test-name-pattern=verifyGoogleIdToken`
Expected: FAIL — `Cannot find module './googleAuth'`

- [ ] **Step 5: Write the implementation**

```typescript
// node_api/src/services/googleAuth.ts
import { OAuth2Client } from 'google-auth-library';
import { GraphQLError } from 'graphql';
import { VerifiedProviderClaims } from './providerAuth';

function invalidToken(): never {
  throw new GraphQLError('Invalid Google sign-in token', {
    extensions: { code: 'INVALID_PROVIDER_TOKEN' },
  });
}

export async function verifyGoogleIdToken(
  idToken: string,
  nonce: string,
): Promise<VerifiedProviderClaims> {
  const audience = process.env.GOOGLE_CLIENT_ID;
  if (!audience) throw new Error('GOOGLE_CLIENT_ID is not set');

  const client = new OAuth2Client();
  let payload;
  try {
    const ticket = await client.verifyIdToken({ idToken, audience });
    payload = ticket.getPayload();
  } catch {
    invalidToken();
  }

  if (!payload) invalidToken();
  if (payload.nonce !== nonce) invalidToken();
  if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') invalidToken();
  if (typeof payload.exp !== 'number') invalidToken();

  return {
    providerUserId: payload.sub,
    email: payload.email,
    emailVerified: payload.email_verified === true,
    expiresAt: new Date(payload.exp * 1000),
  };
}
```

- [ ] **Step 6: Run test to verify it passes**

Run: `cd node_api && npm test -- --test-name-pattern=verifyGoogleIdToken`
Expected: PASS (3 tests)

- [ ] **Step 7: Commit**

```bash
cd node_api && git add src/services/googleAuth.ts src/services/googleAuth.test.ts package.json package-lock.json ../.env.example .env
git commit -m "feat(auth): verify Google idTokens via google-auth-library with nonce check"
```

---

## Task 7: Identity resolution service

**Files:**
- Create: `node_api/src/services/identityResolution.ts`
- Test: `node_api/src/services/identityResolution.test.ts`

**Interfaces:**
- Consumes: `VerifiedProviderClaims` from `./providerAuth`; Prisma client shape `{ $transaction, user: {...}, userIdentity: {...} }`.
- Produces: `resolveOrCreateUser(prisma, provider: 'APPLE' | 'GOOGLE', claims: VerifiedProviderClaims): Promise<{ id: string; email: string }>` (throws `GraphQLError` codes `EMAIL_ALREADY_REGISTERED` / `UNVERIFIED_EMAIL`). Consumed by Task 11 (`auth.ts`).

- [ ] **Step 1: Write the failing test**

```typescript
// node_api/src/services/identityResolution.test.ts
import { test } from 'node:test';
import assert from 'node:assert';
import { resolveOrCreateUser } from './identityResolution';

function fakePrisma(overrides: Partial<any> = {}) {
  return {
    $transaction: async (fn: (tx: any) => Promise<unknown>) => fn(overrides),
    ...overrides,
  };
}

test('exact identity match returns the existing linked user', async () => {
  const existingUser = { id: 'user-1', email: 'a@example.com' };
  const prisma = fakePrisma({
    userIdentity: {
      findUnique: async () => ({ userId: 'user-1', user: existingUser }),
    },
  });
  const result = await resolveOrCreateUser(prisma as any, 'APPLE', {
    providerUserId: 'apple-1',
    email: 'a@example.com',
    emailVerified: true,
    expiresAt: new Date(),
  });
  assert.deepStrictEqual(result, existingUser);
});

test('email collision with no identity match rejects with EMAIL_ALREADY_REGISTERED', async () => {
  const prisma = fakePrisma({
    userIdentity: { findUnique: async () => null },
    user: { findUnique: async () => ({ id: 'user-2', email: 'b@example.com' }) },
  });
  await assert.rejects(
    () =>
      resolveOrCreateUser(prisma as any, 'GOOGLE', {
        providerUserId: 'google-1',
        email: 'b@example.com',
        emailVerified: true,
        expiresAt: new Date(),
      }),
    (err: any) => err.extensions?.code === 'EMAIL_ALREADY_REGISTERED',
  );
});

test('no match and unverified email rejects with UNVERIFIED_EMAIL', async () => {
  const prisma = fakePrisma({
    userIdentity: { findUnique: async () => null },
    user: { findUnique: async () => null },
  });
  await assert.rejects(
    () =>
      resolveOrCreateUser(prisma as any, 'GOOGLE', {
        providerUserId: 'google-2',
        email: 'c@example.com',
        emailVerified: false,
        expiresAt: new Date(),
      }),
    (err: any) => err.extensions?.code === 'UNVERIFIED_EMAIL',
  );
});

test('no match and verified email creates a new user + identity', async () => {
  const created = { id: 'user-3', email: 'd@example.com' };
  let createdIdentity: any = null;
  const prisma = fakePrisma({
    userIdentity: {
      findUnique: async () => null,
      create: async (args: any) => {
        createdIdentity = args.data;
        return createdIdentity;
      },
    },
    user: {
      findUnique: async () => null,
      create: async () => created,
    },
  });
  const result = await resolveOrCreateUser(prisma as any, 'GOOGLE', {
    providerUserId: 'google-3',
    email: 'd@example.com',
    emailVerified: true,
    expiresAt: new Date(),
  });
  assert.deepStrictEqual(result, created);
  assert.strictEqual(createdIdentity.provider, 'GOOGLE');
  assert.strictEqual(createdIdentity.providerUserId, 'google-3');
  assert.strictEqual(createdIdentity.userId, 'user-3');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd node_api && npm test -- --test-name-pattern=resolveOrCreateUser`
Expected: FAIL — `Cannot find module './identityResolution'`

- [ ] **Step 3: Write the implementation**

```typescript
// node_api/src/services/identityResolution.ts
import { GraphQLError } from 'graphql';
import { VerifiedProviderClaims } from './providerAuth';

interface ResolvedUser {
  id: string;
  email: string;
}

interface IdentityResolutionClient {
  userIdentity: {
    findUnique: (args: unknown) => Promise<{ userId: string; user: ResolvedUser } | null>;
    create: (args: unknown) => Promise<unknown>;
  };
  user: {
    findUnique: (args: unknown) => Promise<ResolvedUser | null>;
    create: (args: unknown) => Promise<ResolvedUser>;
  };
}

interface TransactionalPrisma {
  $transaction: <T>(fn: (tx: IdentityResolutionClient) => Promise<T>) => Promise<T>;
}

export async function resolveOrCreateUser(
  prisma: TransactionalPrisma,
  provider: 'APPLE' | 'GOOGLE',
  claims: VerifiedProviderClaims,
): Promise<ResolvedUser> {
  return prisma.$transaction(async (tx) => {
    const existingIdentity = await tx.userIdentity.findUnique({
      where: { provider_providerUserId: { provider, providerUserId: claims.providerUserId } },
      include: { user: true },
    });
    if (existingIdentity) {
      return existingIdentity.user;
    }

    const emailOwner = await tx.user.findUnique({ where: { email: claims.email } });
    if (emailOwner) {
      throw new GraphQLError(
        'An account already exists for this email. Sign in with your original method, then link this provider from settings.',
        { extensions: { code: 'EMAIL_ALREADY_REGISTERED' } },
      );
    }

    if (!claims.emailVerified) {
      throw new GraphQLError('This provider did not return a verified email', {
        extensions: { code: 'UNVERIFIED_EMAIL' },
      });
    }

    const user = await tx.user.create({ data: { email: claims.email } });
    await tx.userIdentity.create({
      data: {
        userId: user.id,
        provider,
        providerUserId: claims.providerUserId,
        email: claims.email,
      },
    });
    return user;
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd node_api && npm test -- --test-name-pattern=resolveOrCreateUser`
Expected: PASS (4 tests)

- [ ] **Step 5: Commit**

```bash
cd node_api && git add src/services/identityResolution.ts src/services/identityResolution.test.ts
git commit -m "feat(auth): add identity resolution (match / reject-collision / create)"
```

---

## Task 8: Refresh-token service

**Files:**
- Create: `node_api/src/services/refreshTokens.ts`
- Test: `node_api/src/services/refreshTokens.test.ts`

**Interfaces:**
- Consumes: Prisma client shape `{ refreshToken: {...} }`.
- Produces: `issueRefreshFamily(prisma, userId, deviceLabel?): Promise<{ rawToken: string; familyId: string }>`, `rotateRefreshToken(prisma, rawToken): Promise<{ userId: string; rawToken: string }>` (throws `GraphQLError` code `INVALID_REFRESH_TOKEN`), `revokeFamilyByRawToken(prisma, rawToken): Promise<void>`, `revokeAllFamiliesForUser(prisma, userId): Promise<void>`, `revokeFamilyById(prisma, userId, refreshTokenId): Promise<void>` (throws `NOT_FOUND`), `listSessions(prisma, userId, currentRawToken?): Promise<Array<{ id: string; deviceLabel: string | null; createdAt: Date; current: boolean }>>`. Consumed by Task 11 (`auth.ts`).

- [ ] **Step 1: Write the failing test**

```typescript
// node_api/src/services/refreshTokens.test.ts
import { test } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import {
  issueRefreshFamily,
  rotateRefreshToken,
  revokeFamilyByRawToken,
  revokeAllFamiliesForUser,
  revokeFamilyById,
  listSessions,
} from './refreshTokens';

function hashOf(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function fakePrisma() {
  const rows = new Map<string, any>();
  return {
    rows,
    refreshToken: {
      create: async (args: any) => {
        const row = { id: `rt-${rows.size + 1}`, revokedAt: null, ...args.data };
        rows.set(row.id, row);
        return row;
      },
      findUnique: async (args: any) => {
        const byHash = [...rows.values()].find((r) => r.tokenHash === args.where.tokenHash);
        return byHash ?? null;
      },
      findFirst: async (args: any) => {
        return (
          [...rows.values()].find(
            (r) => r.id === args.where.id && r.userId === args.where.userId,
          ) ?? null
        );
      },
      update: async (args: any) => {
        const row = rows.get(args.where.id);
        Object.assign(row, args.data);
        return row;
      },
      updateMany: async (args: any) => {
        let count = 0;
        for (const row of rows.values()) {
          if (row.familyId === args.where.familyId || row.userId === args.where.userId) {
            Object.assign(row, args.data);
            count += 1;
          }
        }
        return { count };
      },
      findMany: async (args: any) => {
        return [...rows.values()].filter((r) => r.userId === args.where.userId && !r.revokedAt);
      },
    },
  };
}

test('issueRefreshFamily then rotateRefreshToken succeeds and revokes the old token', async () => {
  const prisma = fakePrisma();
  const { rawToken, familyId } = await issueRefreshFamily(prisma as any, 'user-1', 'iPhone');
  assert.ok(familyId);

  const rotated = await rotateRefreshToken(prisma as any, rawToken);
  assert.strictEqual(rotated.userId, 'user-1');
  assert.notStrictEqual(rotated.rawToken, rawToken);

  const oldRow = [...prisma.rows.values()].find((r) => r.tokenHash === hashOf(rawToken));
  assert.ok(oldRow.revokedAt);
});

test('rotateRefreshToken rejects an unknown token', async () => {
  const prisma = fakePrisma();
  await assert.rejects(
    () => rotateRefreshToken(prisma as any, 'never-issued'),
    (err: any) => err.extensions?.code === 'INVALID_REFRESH_TOKEN',
  );
});

test('reusing an already-rotated (revoked) token revokes the whole family and rejects', async () => {
  const prisma = fakePrisma();
  const { rawToken } = await issueRefreshFamily(prisma as any, 'user-1');
  const rotated = await rotateRefreshToken(prisma as any, rawToken);

  // Attacker replays the original (now-revoked) token.
  await assert.rejects(
    () => rotateRefreshToken(prisma as any, rawToken),
    (err: any) => err.extensions?.code === 'INVALID_REFRESH_TOKEN',
  );

  // The legitimate rotated token must now also be revoked (whole family nuked).
  await assert.rejects(() => rotateRefreshToken(prisma as any, rotated.rawToken));
});

test('rotateRefreshToken rejects once past absoluteExpiresAt even if expiresAt is fine', async () => {
  const prisma = fakePrisma();
  const { rawToken } = await issueRefreshFamily(prisma as any, 'user-1');
  const row = [...prisma.rows.values()][0];
  row.absoluteExpiresAt = new Date(Date.now() - 1000);

  await assert.rejects(
    () => rotateRefreshToken(prisma as any, rawToken),
    (err: any) => err.extensions?.code === 'INVALID_REFRESH_TOKEN',
  );
});

test('revokeFamilyByRawToken revokes just that family', async () => {
  const prisma = fakePrisma();
  const { rawToken } = await issueRefreshFamily(prisma as any, 'user-1');
  await revokeFamilyByRawToken(prisma as any, rawToken);
  await assert.rejects(() => rotateRefreshToken(prisma as any, rawToken));
});

test('revokeAllFamiliesForUser revokes every session for that user', async () => {
  const prisma = fakePrisma();
  const a = await issueRefreshFamily(prisma as any, 'user-1');
  const b = await issueRefreshFamily(prisma as any, 'user-1');
  await revokeAllFamiliesForUser(prisma as any, 'user-1');
  await assert.rejects(() => rotateRefreshToken(prisma as any, a.rawToken));
  await assert.rejects(() => rotateRefreshToken(prisma as any, b.rawToken));
});

test('revokeFamilyById refuses to revoke a session belonging to a different user', async () => {
  const prisma = fakePrisma();
  await issueRefreshFamily(prisma as any, 'user-1');
  const otherUsersRowId = [...prisma.rows.values()][0].id;
  await assert.rejects(
    () => revokeFamilyById(prisma as any, 'attacker-user', otherUsersRowId),
    (err: any) => err.extensions?.code === 'NOT_FOUND',
  );
});

test('listSessions marks the session matching currentRawToken as current', async () => {
  const prisma = fakePrisma();
  const a = await issueRefreshFamily(prisma as any, 'user-1', 'iPhone');
  await issueRefreshFamily(prisma as any, 'user-1', 'iPad');

  const sessions = await listSessions(prisma as any, 'user-1', a.rawToken);
  assert.strictEqual(sessions.length, 2);
  const current = sessions.filter((s) => s.current);
  assert.strictEqual(current.length, 1);
  assert.strictEqual(current[0].deviceLabel, 'iPhone');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd node_api && npm test -- --test-name-pattern="refresh|rotate|revoke|listSessions"`
Expected: FAIL — `Cannot find module './refreshTokens'`

- [ ] **Step 3: Write the implementation**

```typescript
// node_api/src/services/refreshTokens.ts
import crypto from 'crypto';
import { randomUUID } from 'crypto';
import { GraphQLError } from 'graphql';

const SLIDING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ABSOLUTE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

interface RefreshTokenRow {
  id: string;
  userId: string;
  familyId: string;
  deviceLabel: string | null;
  tokenHash: string;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

interface RefreshTokenClient {
  refreshToken: {
    create: (args: unknown) => Promise<RefreshTokenRow>;
    findUnique: (args: unknown) => Promise<RefreshTokenRow | null>;
    findFirst: (args: unknown) => Promise<RefreshTokenRow | null>;
    update: (args: unknown) => Promise<RefreshTokenRow>;
    updateMany: (args: unknown) => Promise<{ count: number }>;
    findMany: (args: unknown) => Promise<RefreshTokenRow[]>;
  };
}

function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function generateRawToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function invalidRefreshToken(): never {
  throw new GraphQLError('Invalid or expired refresh token', {
    extensions: { code: 'INVALID_REFRESH_TOKEN' },
  });
}

export async function issueRefreshFamily(
  prisma: RefreshTokenClient,
  userId: string,
  deviceLabel?: string,
): Promise<{ rawToken: string; familyId: string }> {
  const rawToken = generateRawToken();
  const familyId = randomUUID();
  const now = Date.now();
  await prisma.refreshToken.create({
    data: {
      userId,
      familyId,
      deviceLabel: deviceLabel ?? null,
      tokenHash: hashToken(rawToken),
      expiresAt: new Date(now + SLIDING_TTL_MS),
      absoluteExpiresAt: new Date(now + ABSOLUTE_TTL_MS),
    },
  });
  return { rawToken, familyId };
}

export async function rotateRefreshToken(
  prisma: RefreshTokenClient,
  rawToken: string,
): Promise<{ userId: string; rawToken: string }> {
  const row = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(rawToken) } });
  if (!row) invalidRefreshToken();

  if (row.revokedAt) {
    // Reuse of an already-rotated token: treat the whole family as compromised.
    await prisma.refreshToken.updateMany({
      where: { familyId: row.familyId },
      data: { revokedAt: new Date() },
    });
    invalidRefreshToken();
  }

  const now = Date.now();
  if (row.expiresAt.getTime() < now || row.absoluteExpiresAt.getTime() < now) {
    invalidRefreshToken();
  }

  await prisma.refreshToken.update({ where: { id: row.id }, data: { revokedAt: new Date() } });

  const newRawToken = generateRawToken();
  const newExpiresAt = new Date(Math.min(now + SLIDING_TTL_MS, row.absoluteExpiresAt.getTime()));
  await prisma.refreshToken.create({
    data: {
      userId: row.userId,
      familyId: row.familyId,
      deviceLabel: row.deviceLabel,
      tokenHash: hashToken(newRawToken),
      expiresAt: newExpiresAt,
      absoluteExpiresAt: row.absoluteExpiresAt,
    },
  });

  return { userId: row.userId, rawToken: newRawToken };
}

export async function revokeFamilyByRawToken(
  prisma: RefreshTokenClient,
  rawToken: string,
): Promise<void> {
  const row = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(rawToken) } });
  if (!row) return;
  await prisma.refreshToken.updateMany({
    where: { familyId: row.familyId },
    data: { revokedAt: new Date() },
  });
}

export async function revokeAllFamiliesForUser(
  prisma: RefreshTokenClient,
  userId: string,
): Promise<void> {
  await prisma.refreshToken.updateMany({ where: { userId }, data: { revokedAt: new Date() } });
}

export async function revokeFamilyById(
  prisma: RefreshTokenClient,
  userId: string,
  refreshTokenId: string,
): Promise<void> {
  const row = await prisma.refreshToken.findFirst({ where: { id: refreshTokenId, userId } });
  if (!row) {
    throw new GraphQLError('Session not found', { extensions: { code: 'NOT_FOUND' } });
  }
  await prisma.refreshToken.updateMany({
    where: { familyId: row.familyId },
    data: { revokedAt: new Date() },
  });
}

export async function listSessions(
  prisma: RefreshTokenClient,
  userId: string,
  currentRawToken?: string,
): Promise<Array<{ id: string; deviceLabel: string | null; createdAt: Date; current: boolean }>> {
  const rows = await prisma.refreshToken.findMany({ where: { userId } });
  const currentHash = currentRawToken ? hashToken(currentRawToken) : null;
  return rows.map((row) => ({
    id: row.id,
    deviceLabel: row.deviceLabel,
    createdAt: row.createdAt,
    current: currentHash !== null && row.tokenHash === currentHash,
  }));
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd node_api && npm test -- --test-name-pattern="refresh|rotate|revoke|listSessions"`
Expected: PASS (8 tests)

- [ ] **Step 5: Commit**

```bash
cd node_api && git add src/services/refreshTokens.ts src/services/refreshTokens.test.ts
git commit -m "feat(auth): add rotating refresh-token service with family-scoped reuse detection"
```

---

## Task 9: GraphQL schema additions

**Files:**
- Modify: `node_api/src/schema/typedefs.graphql`

**Interfaces:**
- Produces: `User`, `AuthPayload`, `Session`, `AuthProvider` GraphQL types; `Query.me`, `Query.mySessions`; `Mutation.signInWithApple/signInWithGoogle/linkIdentity/refreshAccessToken/logout/logoutAllDevices/revokeSession`. Consumed by Task 11 (`auth.ts` resolvers must implement exactly these field names).

- [ ] **Step 1: Add new types after the `Bank` type block**

```graphql
enum AuthProvider {
  APPLE
  GOOGLE
}

type User {
  id: ID!
  email: String!
}

type AuthPayload {
  accessToken: String!
  refreshToken: String!
  user: User!
}

type Session {
  id: ID!
  deviceLabel: String
  createdAt: String!
  current: Boolean!
}
```

- [ ] **Step 2: Extend `Query`**

Change:

```graphql
type Query {
  health: String!
  banks: [Bank!]!
  ledger(id: ID!): Ledger
  ledgers: [Ledger!]!
  transactions(ledgerId: ID, filter: TransactionFilter, limit: Int): [Transaction!]!
  analytics(ledgerId: ID, from: String, to: String): SpendingSummary!
}
```

to:

```graphql
type Query {
  health: String!
  me: User!
  mySessions: [Session!]!
  banks: [Bank!]!
  ledger(id: ID!): Ledger
  ledgers: [Ledger!]!
  transactions(ledgerId: ID, filter: TransactionFilter, limit: Int): [Transaction!]!
  analytics(ledgerId: ID!, from: String, to: String): SpendingSummary!
}
```

(Note `analytics`'s `ledgerId` becomes required — see Task 16 for why.)

- [ ] **Step 3: Extend `Mutation`**

Change:

```graphql
type Mutation {
  uploadStatement(ledgerId: ID!, file: Upload!, password: EncryptedPassword): ImportResult!
  previewStatement(file: Upload!, password: EncryptedPassword): StatementPreview!
  createLedger(input: CreateLedgerInput!): Ledger!
  updateLedger(id: ID!, input: UpdateLedgerInput!): Ledger!
  deleteLedger(id: ID!): Boolean!
  recategorize(transactionId: ID!, category: String!): Transaction!
  deleteTransaction(id: ID!): Boolean!
  createBank(input: CreateBankInput!): Bank!
  clearAllData: Boolean!
}
```

to:

```graphql
type Mutation {
  signInWithApple(idToken: String!, nonce: String!, deviceLabel: String): AuthPayload!
  signInWithGoogle(idToken: String!, nonce: String!, deviceLabel: String): AuthPayload!
  linkIdentity(provider: AuthProvider!, idToken: String!, nonce: String!): User!
  refreshAccessToken: AuthPayload!
  logout: Boolean!
  logoutAllDevices: Boolean!
  revokeSession(id: ID!): Boolean!
  uploadStatement(ledgerId: ID!, file: Upload!, password: EncryptedPassword): ImportResult!
  previewStatement(file: Upload!, password: EncryptedPassword): StatementPreview!
  createLedger(input: CreateLedgerInput!): Ledger!
  updateLedger(id: ID!, input: UpdateLedgerInput!): Ledger!
  deleteLedger(id: ID!): Boolean!
  recategorize(transactionId: ID!, category: String!): Transaction!
  deleteTransaction(id: ID!): Boolean!
  createBank(input: CreateBankInput!): Bank!
  clearAllData: Boolean!
}
```

- [ ] **Step 4: Verify the schema still parses**

Run: `cd node_api && node -e "require('ts-node/register'); const {readFileSync}=require('fs'); const {buildSchema}=require('graphql'); buildSchema(readFileSync('src/schema/typedefs.graphql','utf-8')); console.log('schema OK')"`
Expected: `schema OK`

- [ ] **Step 5: Commit**

```bash
cd node_api && git add src/schema/typedefs.graphql
git commit -m "feat(auth): add GraphQL schema for sign-in, linking, sessions"
```

---

## Task 10: Auth context (`requireAuth`, header extraction) wired into Apollo

**Files:**
- Create: `node_api/src/services/authContext.ts`
- Test: `node_api/src/services/authContext.test.ts`
- Modify: `node_api/src/index.ts`

**Interfaces:**
- Consumes: `verifyAccessToken` from `./jwt`.
- Produces: `interface Context { userId?: string; refreshToken?: string; ip: string }`, `requireAuth(ctx: Context): string` (throws `GraphQLError` code `UNAUTHENTICATED`), `buildContext(params: { req: { headers: Record<string, string | string[] | undefined>; ip?: string } }): Context`. Every resolver task from here on receives `ctx: Context` as its 3rd argument, reads `ctx.ip` directly for rate-limit keys, and calls `requireAuth(ctx)` when auth is required.

- [ ] **Step 1: Write the failing test**

```typescript
// node_api/src/services/authContext.test.ts
import { test } from 'node:test';
import assert from 'node:assert';

test('buildContext extracts userId, refreshToken, and ip', async (t) => {
  t.mock.module('./jwt.ts', {
    namedExports: { verifyAccessToken: (token: string) => (token === 'good-token' ? 'user-1' : null) },
  });
  const { buildContext } = await import('./authContext');

  const ctx = buildContext({
    req: {
      headers: { authorization: 'Bearer good-token', 'x-refresh-token': 'some-refresh' },
      ip: '203.0.113.7',
    },
  });
  assert.strictEqual(ctx.userId, 'user-1');
  assert.strictEqual(ctx.refreshToken, 'some-refresh');
  assert.strictEqual(ctx.ip, '203.0.113.7');
});

test('buildContext leaves userId/refreshToken undefined and falls back to "unknown" ip when absent', async (t) => {
  t.mock.module('./jwt.ts', { namedExports: { verifyAccessToken: () => null } });
  const { buildContext } = await import('./authContext');

  const ctx = buildContext({ req: { headers: {} } });
  assert.strictEqual(ctx.userId, undefined);
  assert.strictEqual(ctx.refreshToken, undefined);
  assert.strictEqual(ctx.ip, 'unknown');
});

test('requireAuth returns userId when present', async () => {
  const { requireAuth } = await import('./authContext');
  assert.strictEqual(requireAuth({ userId: 'user-1', ip: 'unknown' }), 'user-1');
});

test('requireAuth throws UNAUTHENTICATED when userId is missing', async () => {
  const { requireAuth } = await import('./authContext');
  assert.throws(
    () => requireAuth({ ip: 'unknown' }),
    (err: any) => err.extensions?.code === 'UNAUTHENTICATED',
  );
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd node_api && npm test -- --test-name-pattern="buildContext|requireAuth"`
Expected: FAIL — `Cannot find module './authContext'`

- [ ] **Step 3: Write the implementation**

```typescript
// node_api/src/services/authContext.ts
import { GraphQLError } from 'graphql';
import { verifyAccessToken } from './jwt';

export interface Context {
  userId?: string;
  refreshToken?: string;
  ip: string;
}

export function requireAuth(ctx: Context): string {
  if (!ctx.userId) {
    throw new GraphQLError('Authentication required', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
  return ctx.userId;
}

export function buildContext(params: {
  req: { headers: Record<string, string | string[] | undefined>; ip?: string };
}): Context {
  const authHeader = params.req.headers.authorization;
  const bearer = typeof authHeader === 'string' ? authHeader.match(/^Bearer (.+)$/)?.[1] : undefined;
  const userId = bearer ? verifyAccessToken(bearer) ?? undefined : undefined;

  const refreshHeader = params.req.headers['x-refresh-token'];
  const refreshToken = typeof refreshHeader === 'string' ? refreshHeader : undefined;

  return { userId, refreshToken, ip: params.req.ip ?? 'unknown' };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd node_api && npm test -- --test-name-pattern="buildContext|requireAuth"`
Expected: PASS (4 tests)

- [ ] **Step 5: Wire into Apollo — modify `node_api/src/index.ts`**

Change the import block to add:

```typescript
import { buildContext } from './services/authContext';
```

Change the `expressMiddleware(server)` call:

```typescript
    expressMiddleware(server, {
      context: async ({ req }) => buildContext({ req: { headers: req.headers as any, ip: req.ip } }),
    }),
```

- [ ] **Step 6: Commit**

```bash
cd node_api && git add src/services/authContext.ts src/services/authContext.test.ts src/index.ts
git commit -m "feat(auth): wire Bearer/X-Refresh-Token extraction into Apollo context"
```

---

## Task 11: Auth resolvers — sign-in, linking, refresh, logout, sessions

**Files:**
- Create: `node_api/src/resolvers/auth.ts`
- Test: `node_api/src/resolvers/auth.test.ts`
- Modify: `node_api/src/resolvers/index.ts`

**Interfaces:**
- Consumes: `verifyAppleIdToken` (`./services/appleAuth`), `verifyGoogleIdToken` (`./services/googleAuth`), `consumeIdTokenOnce` (`./services/tokenReplayGuard`), `resolveOrCreateUser` (`./services/identityResolution`), `issueRefreshFamily`/`rotateRefreshToken`/`revokeFamilyByRawToken`/`revokeAllFamiliesForUser`/`revokeFamilyById`/`listSessions` (`./services/refreshTokens`), `signAccessToken` (`./services/jwt`), `enforceRateLimit` (`./services/rateLimiter`), `requireAuth`/`Context` (`./services/authContext`), default `prisma` client, `UserIdentity` lookup for `linkIdentity`.
- Produces: `authResolvers` object with `Query.me`/`Query.mySessions`, all seven `Mutation` fields from Task 9's schema, and a `Session.createdAt` field resolver (serializes the `Date` from `listSessions` to an ISO string, matching schema type `String!`). Merged into `resolvers/index.ts`.

- [ ] **Step 1: Write the failing test**

```typescript
// node_api/src/resolvers/auth.test.ts
import { test } from 'node:test';
import assert from 'node:assert';

function baseMocks(overrides: Record<string, unknown> = {}) {
  return {
    '../services/appleAuth.ts': {
      namedExports: {
        verifyAppleIdToken: async () => ({
          providerUserId: 'apple-1',
          email: 'a@example.com',
          emailVerified: true,
          expiresAt: new Date(Date.now() + 3600_000),
        }),
      },
    },
    '../services/tokenReplayGuard.ts': {
      namedExports: { consumeIdTokenOnce: async () => undefined },
    },
    '../services/identityResolution.ts': {
      namedExports: {
        resolveOrCreateUser: async () => ({ id: 'user-1', email: 'a@example.com' }),
      },
    },
    '../services/refreshTokens.ts': {
      namedExports: {
        issueRefreshFamily: async () => ({ rawToken: 'raw-refresh', familyId: 'family-1' }),
      },
    },
    '../services/jwt.ts': {
      namedExports: { signAccessToken: () => 'signed-access-token' },
    },
    '../services/rateLimiter.ts': {
      namedExports: { enforceRateLimit: async () => undefined },
    },
    '../prisma/client.ts': { defaultExport: {} },
    ...overrides,
  };
}

// NOTE: paths are relative to node_api/src/resolvers/auth.test.ts, so
// services (in node_api/src/services/) are '../services/...', not './services/...'.

test('signInWithApple returns an AuthPayload on success', async (t) => {
  for (const [path, mock] of Object.entries(baseMocks())) {
    t.mock.module(path, mock as any);
  }
  const { authResolvers } = await import('./auth');

  const result = await authResolvers.Mutation.signInWithApple(
    null,
    { idToken: 'fake-token', nonce: 'nonce-value', deviceLabel: 'iPhone' },
    { ip: '127.0.0.1' } as any,
  );

  assert.strictEqual(result.accessToken, 'signed-access-token');
  assert.strictEqual(result.refreshToken, 'raw-refresh');
  assert.strictEqual(result.user.id, 'user-1');
});

test('me requires authentication', async (t) => {
  for (const [path, mock] of Object.entries(baseMocks())) {
    t.mock.module(path, mock as any);
  }
  delete require.cache[require.resolve('./auth')];
  const { authResolvers } = await import('./auth');

  await assert.rejects(
    () => authResolvers.Query.me(null, {}, {} as any),
    (err: any) => err.extensions?.code === 'UNAUTHENTICATED',
  );
});

test('me returns the authenticated user', async (t) => {
  const mocks = baseMocks({
    '../prisma/client.ts': {
      defaultExport: { user: { findUniqueOrThrow: async () => ({ id: 'user-1', email: 'a@example.com' }) } },
    },
  });
  for (const [path, mock] of Object.entries(mocks)) {
    t.mock.module(path, mock as any);
  }
  delete require.cache[require.resolve('./auth')];
  const { authResolvers } = await import('./auth');

  const user = await authResolvers.Query.me(null, {}, { userId: 'user-1' } as any);
  assert.strictEqual(user.id, 'user-1');
});

test('refreshAccessToken rejects when no X-Refresh-Token header was sent', async (t) => {
  for (const [path, mock] of Object.entries(baseMocks())) {
    t.mock.module(path, mock as any);
  }
  delete require.cache[require.resolve('./auth')];
  const { authResolvers } = await import('./auth');

  await assert.rejects(
    () => authResolvers.Mutation.refreshAccessToken(null, {}, {} as any),
    (err: any) => err.extensions?.code === 'INVALID_REFRESH_TOKEN',
  );
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd node_api && npm test -- --test-name-pattern="signInWithApple|^me |refreshAccessToken"`
Expected: FAIL — `Cannot find module './auth'`

- [ ] **Step 3: Write the implementation**

```typescript
// node_api/src/resolvers/auth.ts
import { GraphQLError } from 'graphql';
import prisma from '../prisma/client';
import { verifyAppleIdToken } from '../services/appleAuth';
import { verifyGoogleIdToken } from '../services/googleAuth';
import { consumeIdTokenOnce } from '../services/tokenReplayGuard';
import { resolveOrCreateUser } from '../services/identityResolution';
import {
  issueRefreshFamily,
  rotateRefreshToken,
  revokeFamilyByRawToken,
  revokeAllFamiliesForUser,
  revokeFamilyById,
  listSessions,
} from '../services/refreshTokens';
import { signAccessToken } from '../services/jwt';
import { enforceRateLimit } from '../services/rateLimiter';
import { requireAuth, Context } from '../services/authContext';

async function completeSignIn(
  provider: 'APPLE' | 'GOOGLE',
  idToken: string,
  nonce: string,
  deviceLabel: string | undefined,
  claims: { providerUserId: string; email: string; emailVerified: boolean; expiresAt: Date },
) {
  await consumeIdTokenOnce(idToken, claims.expiresAt);
  const user = await resolveOrCreateUser(prisma as any, provider, claims);
  const { rawToken } = await issueRefreshFamily(prisma as any, user.id, deviceLabel);
  return {
    accessToken: signAccessToken(user.id),
    refreshToken: rawToken,
    user,
  };
}

export const authResolvers = {
  Query: {
    me: async (_: unknown, __: unknown, ctx: Context) => {
      const userId = requireAuth(ctx);
      return prisma.user.findUniqueOrThrow({ where: { id: userId } });
    },
    mySessions: async (_: unknown, __: unknown, ctx: Context) => {
      const userId = requireAuth(ctx);
      return listSessions(prisma as any, userId, ctx.refreshToken);
    },
  },
  Mutation: {
    signInWithApple: async (
      _: unknown,
      { idToken, nonce, deviceLabel }: { idToken: string; nonce: string; deviceLabel?: string },
      ctx: Context,
    ) => {
      await enforceRateLimit(`signin:${ctx.ip}`, 20, 3600);
      const claims = await verifyAppleIdToken(idToken, nonce);
      return completeSignIn('APPLE', idToken, nonce, deviceLabel, claims);
    },
    signInWithGoogle: async (
      _: unknown,
      { idToken, nonce, deviceLabel }: { idToken: string; nonce: string; deviceLabel?: string },
      ctx: Context,
    ) => {
      await enforceRateLimit(`signin:${ctx.ip}`, 20, 3600);
      const claims = await verifyGoogleIdToken(idToken, nonce);
      return completeSignIn('GOOGLE', idToken, nonce, deviceLabel, claims);
    },
    linkIdentity: async (
      _: unknown,
      { provider, idToken, nonce }: { provider: 'APPLE' | 'GOOGLE'; idToken: string; nonce: string },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      await enforceRateLimit(`link:${ctx.ip}`, 20, 3600);
      const claims =
        provider === 'APPLE'
          ? await verifyAppleIdToken(idToken, nonce)
          : await verifyGoogleIdToken(idToken, nonce);
      await consumeIdTokenOnce(idToken, claims.expiresAt);

      const existing = await prisma.userIdentity.findUnique({
        where: { provider_providerUserId: { provider, providerUserId: claims.providerUserId } },
      });
      if (existing && existing.userId !== userId) {
        throw new GraphQLError('This provider identity is already linked to another account', {
          extensions: { code: 'IDENTITY_ALREADY_LINKED' },
        });
      }
      if (!existing) {
        await prisma.userIdentity.create({
          data: { userId, provider, providerUserId: claims.providerUserId, email: claims.email },
        });
      }
      return prisma.user.findUniqueOrThrow({ where: { id: userId } });
    },
    refreshAccessToken: async (_: unknown, __: unknown, ctx: Context) => {
      await enforceRateLimit(`refresh:${ctx.refreshToken ?? 'none'}`, 60, 3600);
      if (!ctx.refreshToken) {
        throw new GraphQLError('Missing X-Refresh-Token header', {
          extensions: { code: 'INVALID_REFRESH_TOKEN' },
        });
      }
      const { userId, rawToken } = await rotateRefreshToken(prisma as any, ctx.refreshToken);
      const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
      return { accessToken: signAccessToken(userId), refreshToken: rawToken, user };
    },
    logout: async (_: unknown, __: unknown, ctx: Context) => {
      if (ctx.refreshToken) {
        await revokeFamilyByRawToken(prisma as any, ctx.refreshToken);
      }
      return true;
    },
    logoutAllDevices: async (_: unknown, __: unknown, ctx: Context) => {
      const userId = requireAuth(ctx);
      await revokeAllFamiliesForUser(prisma as any, userId);
      return true;
    },
    revokeSession: async (_: unknown, { id }: { id: string }, ctx: Context) => {
      const userId = requireAuth(ctx);
      await revokeFamilyById(prisma as any, userId, id);
      return true;
    },
  },
  Session: {
    createdAt: (parent: { createdAt: Date | string }) =>
      parent.createdAt instanceof Date ? parent.createdAt.toISOString() : parent.createdAt,
  },
};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd node_api && npm test -- --test-name-pattern="signInWithApple|^me |refreshAccessToken"`
Expected: PASS (4 tests)

- [ ] **Step 5: Wire into `resolvers/index.ts`**

```typescript
// node_api/src/resolvers/index.ts
import { GraphQLUpload } from 'graphql-upload-ts';
import { bankResolvers } from './bank';
import { ledgerResolvers } from './ledger';
import { transactionResolvers } from './transaction';
import { uploadResolvers } from './upload';
import { previewResolvers } from './preview';
import { analyticsResolvers } from './analytics';
import { authResolvers } from './auth';

export const resolvers = {
  Upload: GraphQLUpload,
  Query: {
    health: () => 'ok',
    ...authResolvers.Query,
    ...bankResolvers.Query,
    ...ledgerResolvers.Query,
    ...transactionResolvers.Query,
    ...analyticsResolvers.Query,
  },
  Mutation: {
    ...authResolvers.Mutation,
    ...bankResolvers.Mutation,
    ...ledgerResolvers.Mutation,
    ...transactionResolvers.Mutation,
    ...uploadResolvers.Mutation,
    ...previewResolvers.Mutation,
  },
  Bank: bankResolvers.Bank,
  Ledger: ledgerResolvers.Ledger,
  Transaction: transactionResolvers.Transaction,
  Session: authResolvers.Session,
};
```

- [ ] **Step 6: Commit**

```bash
cd node_api && git add src/resolvers/auth.ts src/resolvers/auth.test.ts src/resolvers/index.ts
git commit -m "feat(auth): add sign-in/link/refresh/logout/session resolvers"
```

---

## Task 12: Scope Ledger resolvers to the authenticated user

**Files:**
- Modify: `node_api/src/resolvers/ledger.ts`

**Interfaces:**
- Consumes: `requireAuth`, `Context` from `../services/authContext`.
- Produces: same resolver shape as before, now all requiring `ctx` as 3rd arg — no new exports for other tasks to consume.

- [ ] **Step 1: Rewrite `ledger.ts`**

```typescript
// node_api/src/resolvers/ledger.ts
import { Prisma } from '@prisma/client';
import { GraphQLError } from 'graphql';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';

export const ledgerResolvers = {
  Query: {
    ledgers: (_: unknown, __: unknown, ctx: Context) => {
      const userId = requireAuth(ctx);
      return prisma.ledger.findMany({ where: { userId }, include: { bank: true } });
    },
    ledger: (_: unknown, { id }: { id: string }, ctx: Context) => {
      const userId = requireAuth(ctx);
      return prisma.ledger.findFirst({ where: { id, userId }, include: { bank: true } });
    },
  },
  Mutation: {
    createLedger: (
      _: unknown,
      { input }: { input: { displayName: string; kind: string; last4?: string; bankId: string } },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      return prisma.ledger.create({
        data: { ...input, userId } as any,
        include: { bank: true },
      });
    },
    updateLedger: async (
      _: unknown,
      { id, input }: { id: string; input: Partial<{ displayName: string; kind: string; last4: string }> },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      const owned = await prisma.ledger.findFirst({ where: { id, userId } });
      if (!owned) {
        throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
      }
      return prisma.ledger.update({ where: { id }, data: input as any, include: { bank: true } });
    },
    deleteLedger: async (_: unknown, { id }: { id: string }, ctx: Context) => {
      const userId = requireAuth(ctx);
      const owned = await prisma.ledger.findFirst({ where: { id, userId } });
      if (!owned) {
        throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
      }
      try {
        await prisma.ledger.delete({ where: { id } });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
          throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
        }
        throw e;
      }
      return true;
    },
  },
  Ledger: {
    bank: (parent: { bankId: string }) =>
      prisma.bank.findUnique({ where: { id: parent.bankId } }),
    transactions: (
      parent: { id: string },
      { filter }: { filter?: { from?: string; to?: string; category?: string; minAmount?: number; maxAmount?: number } },
    ) => {
      const where: Record<string, unknown> = { ledgerId: parent.id };
      if (filter?.from) where.date = { gte: new Date(filter.from) };
      if (filter?.to) where.date = { ...(where.date as object ?? {}), lte: new Date(filter.to) };
      if (filter?.category) where.category = filter.category;
      if (filter?.minAmount != null) where.amountMinorUnits = { gte: filter.minAmount };
      if (filter?.maxAmount != null) where.amountMinorUnits = { ...(where.amountMinorUnits as object ?? {}), lte: filter.maxAmount };
      return prisma.transaction.findMany({ where, orderBy: { date: 'desc' } });
    },
    balance: async (parent: { id: string }) => {
      const result = await prisma.transaction.aggregate({
        where: { ledgerId: parent.id },
        _sum: { amountMinorUnits: true },
      });
      return { value: result._sum.amountMinorUnits ?? 0, currencyCode: 'INR' };
    },
  },
};
```

- [ ] **Step 2: Update the existing test file for the new signature**

`node_api/prisma` has no `ledger.test.ts` today — skip test-file update; this task's ownership-check logic is exercised by Task 18's integration test. Verify the project still typechecks:

Run: `cd node_api && npx tsc --noEmit`
Expected: no errors

- [ ] **Step 3: Commit**

```bash
cd node_api && git add src/resolvers/ledger.ts
git commit -m "feat(auth): scope ledger queries/mutations to the authenticated user"
```

---

## Task 13: Scope Transaction resolvers to the authenticated user

**Files:**
- Modify: `node_api/src/resolvers/transaction.ts`

**Interfaces:**
- Consumes: `requireAuth`, `Context` from `../services/authContext`.

- [ ] **Step 1: Rewrite `transaction.ts`**

```typescript
// node_api/src/resolvers/transaction.ts
import { GraphQLError } from 'graphql';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';

export const transactionResolvers = {
  Query: {
    transactions: async (
      _: unknown,
      { ledgerId, filter, limit }: {
        ledgerId?: string;
        filter?: { from?: string; to?: string; category?: string; minAmount?: number; maxAmount?: number };
        limit?: number;
      },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);

      if (ledgerId) {
        const owned = await prisma.ledger.findFirst({ where: { id: ledgerId, userId } });
        if (!owned) {
          throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
        }
      }

      const where: Record<string, unknown> = ledgerId
        ? { ledgerId }
        : { ledger: { userId } };
      if (filter?.from) where.date = { gte: new Date(filter.from) };
      if (filter?.to) where.date = { ...(where.date as object ?? {}), lte: new Date(filter.to) };
      if (filter?.category) where.category = filter.category;
      if (filter?.minAmount != null) where.amountMinorUnits = { gte: filter.minAmount };
      if (filter?.maxAmount != null) where.amountMinorUnits = { ...(where.amountMinorUnits as object ?? {}), lte: filter.maxAmount };
      return prisma.transaction.findMany({
        where,
        orderBy: { date: 'desc' },
        ...(limit != null ? { take: limit } : {}),
      });
    },
  },
  Mutation: {
    recategorize: async (
      _: unknown,
      { transactionId, category }: { transactionId: string; category: string },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);
      const owned = await prisma.transaction.findFirst({
        where: { id: transactionId, ledger: { userId } },
      });
      if (!owned) {
        throw new GraphQLError('Transaction not found', { extensions: { code: 'NOT_FOUND' } });
      }
      return prisma.transaction.update({
        where: { id: transactionId },
        data: { category },
        include: { ledger: true },
      });
    },
    deleteTransaction: async (_: unknown, { id }: { id: string }, ctx: Context) => {
      const userId = requireAuth(ctx);
      const owned = await prisma.transaction.findFirst({ where: { id, ledger: { userId } } });
      if (!owned) {
        throw new GraphQLError('Transaction not found', { extensions: { code: 'NOT_FOUND' } });
      }
      await prisma.transaction.delete({ where: { id } });
      return true;
    },
  },
  Transaction: {
    date: (parent: { date: Date | string }) =>
      parent.date instanceof Date ? parent.date.toISOString() : parent.date,
    amount: (parent: { amountMinorUnits: number; currencyCode: string }) => ({
      value: parent.amountMinorUnits,
      currencyCode: parent.currencyCode,
    }),
    ledger: (parent: { ledgerId: string }) =>
      prisma.ledger.findUnique({ where: { id: parent.ledgerId }, include: { bank: true } }),
  },
};
```

- [ ] **Step 2: Typecheck**

Run: `cd node_api && npx tsc --noEmit`
Expected: no errors

- [ ] **Step 3: Commit**

```bash
cd node_api && git add src/resolvers/transaction.ts
git commit -m "feat(auth): scope transaction queries/mutations to the authenticated user's ledgers"
```

---

## Task 14: Gate Bank resolvers behind auth, scope `clearAllData`

**Files:**
- Modify: `node_api/src/resolvers/bank.ts`

**Interfaces:**
- Consumes: `requireAuth`, `Context` from `../services/authContext`.

- [ ] **Step 1: Rewrite `bank.ts`**

```typescript
// node_api/src/resolvers/bank.ts
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';

export const bankResolvers = {
  Query: {
    banks: (_: unknown, __: unknown, ctx: Context) => {
      requireAuth(ctx);
      return prisma.bank.findMany();
    },
  },
  Mutation: {
    createBank: (
      _: unknown,
      { input }: { input: { name: string; code: string } },
      ctx: Context,
    ) => {
      requireAuth(ctx);
      return prisma.bank.create({ data: { name: input.name, code: input.code.toUpperCase() } });
    },
    clearAllData: async (_: unknown, __: unknown, ctx: Context) => {
      const userId = requireAuth(ctx);
      await prisma.transaction.deleteMany({ where: { ledger: { userId } } });
      await prisma.ledger.deleteMany({ where: { userId } });
      return true;
    },
  },
  Bank: {
    ledgers: (parent: { id: string }) =>
      prisma.ledger.findMany({ where: { bankId: parent.id } }),
  },
};
```

- [ ] **Step 2: Typecheck**

Run: `cd node_api && npx tsc --noEmit`
Expected: no errors

- [ ] **Step 3: Commit**

```bash
cd node_api && git add src/resolvers/bank.ts
git commit -m "feat(auth): require auth for bank queries, scope clearAllData to caller"
```

---

## Task 15: Scope upload/preview resolvers and enforce ownership before calling python_service

**Files:**
- Modify: `node_api/src/resolvers/upload.ts`
- Modify: `node_api/src/resolvers/preview.ts`
- Modify: `node_api/src/resolvers/upload.test.ts`
- Modify: `node_api/src/resolvers/preview.test.ts`

**Interfaces:**
- Consumes: `requireAuth`, `Context` from `../services/authContext`.

- [ ] **Step 1: Rewrite `upload.ts`**

```typescript
// node_api/src/resolvers/upload.ts
import { GraphQLError } from 'graphql';
import { parseFile, importTransactions } from '../services/python';
import { decryptPassword, EncryptedPassword } from '../services/passwordCrypto';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';

interface FileUpload {
  filename: string;
  mimetype: string;
  encoding: string;
  createReadStream: () => NodeJS.ReadableStream;
}

export const uploadResolvers = {
  Mutation: {
    uploadStatement: async (
      _: unknown,
      {
        ledgerId,
        file,
        password,
      }: { ledgerId: string; file: Promise<FileUpload>; password?: EncryptedPassword },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);

      // Ownership check BEFORE any call into python_service — python_service
      // trusts ledgerId blindly, so this is the only place enforcing it.
      const ledger = await prisma.ledger.findFirst({
        where: { id: ledgerId, userId },
        include: { bank: true },
      });
      if (!ledger) {
        throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
      }

      const { filename, createReadStream } = await file;

      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream();
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', resolve);
        stream.on('error', reject);
      });
      const buffer = Buffer.concat(chunks);

      const plaintextPassword = password ? decryptPassword(password) : undefined;
      const parsed = await parseFile(buffer, filename, undefined, plaintextPassword);
      if (parsed.password_required) {
        throw new Error('Incorrect or missing password for this file');
      }
      const imported = await importTransactions(ledgerId, parsed.transactions);

      return {
        imported: imported.imported,
        duplicates: imported.duplicates,
        errors: imported.errors,
        ledger,
      };
    },
  },
};
```

- [ ] **Step 2: Rewrite `preview.ts`**

```typescript
// node_api/src/resolvers/preview.ts
import { parseFile } from '../services/python';
import { decryptPassword, EncryptedPassword } from '../services/passwordCrypto';
import { requireAuth, Context } from '../services/authContext';

interface FileUpload {
  filename: string;
  mimetype: string;
  encoding: string;
  createReadStream: () => NodeJS.ReadableStream;
}

export const previewResolvers = {
  Mutation: {
    previewStatement: async (
      _: unknown,
      { file, password }: { file: Promise<FileUpload>; password?: EncryptedPassword },
      ctx: Context,
    ) => {
      requireAuth(ctx);

      const { filename, createReadStream } = await file;

      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        const stream = createReadStream();
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', resolve);
        stream.on('error', reject);
      });
      const buffer = Buffer.concat(chunks);

      const plaintextPassword = password ? decryptPassword(password) : undefined;
      const parsed = await parseFile(buffer, filename, undefined, plaintextPassword);

      return {
        bankCode: parsed.bank_code,
        last4: parsed.last4,
        transactionCount: parsed.count,
        passwordRequired: parsed.password_required,
      };
    },
  },
};
```

- [ ] **Step 3: Update the existing preview test to pass an authenticated context**

`node_api/src/resolvers/preview.test.ts` currently calls
`previewResolvers.Mutation.previewStatement(null, { file, password })` with
no third argument — now that `previewStatement` calls `requireAuth(ctx)`,
that would throw a raw `TypeError` reading `.userId` off `undefined` instead
of exercising the real code path. Add the context argument:

```typescript
// node_api/src/resolvers/preview.test.ts
import { test, mock } from 'node:test';
import assert from 'node:assert';

test('previewStatement maps password_required through', async (t) => {
  const pythonService = { parseFile: mock.fn(async () => ({
    bank_code: '',
    count: 0,
    last4: null,
    password_required: true,
    transactions: [],
  })) };
  const passwordCrypto = { decryptPassword: mock.fn(() => 'plaintext-password') };

  t.mock.module('../services/python.ts', { namedExports: pythonService });
  t.mock.module('../services/passwordCrypto.ts', { namedExports: passwordCrypto });
  const { previewResolvers } = await import('./preview');

  const fakeFile = Promise.resolve({
    filename: 'test.pdf',
    mimetype: 'application/pdf',
    encoding: '7bit',
    createReadStream: () => {
      const { Readable } = require('stream');
      return Readable.from([Buffer.from('fake pdf bytes')]);
    },
  });

  const result = await previewResolvers.Mutation.previewStatement(
    null,
    { file: fakeFile, password: { ephemeralPublicKey: 'AA==', ciphertext: 'AA==' } },
    { userId: 'user-1', ip: 'unknown' } as any,
  );

  assert.strictEqual(result.passwordRequired, true);
  assert.strictEqual(passwordCrypto.decryptPassword.mock.calls.length, 1);
});
```

- [ ] **Step 4: Update the existing upload test to authenticate and own the ledger**

```typescript
// node_api/src/resolvers/upload.test.ts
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
```

- [ ] **Step 5: Run tests**

Run: `cd node_api && npm test -- --test-name-pattern="uploadStatement|previewStatement"`
Expected: PASS (3 tests)

- [ ] **Step 6: Commit**

```bash
cd node_api && git add src/resolvers/upload.ts src/resolvers/preview.ts src/resolvers/upload.test.ts src/resolvers/preview.test.ts
git commit -m "feat(auth): require auth on upload/preview, check ledger ownership before python_service"
```

---

## Task 16: Scope analytics resolver, require `ledgerId`

**Files:**
- Modify: `node_api/src/resolvers/analytics.ts`

**Interfaces:**
- Consumes: `requireAuth`, `Context` from `../services/authContext`.

Since `python_service`'s `/analytics` endpoint has no concept of "all ledgers belonging to user X" (it only accepts a single optional `ledger_id`), and teaching it to aggregate an arbitrary list of ledger ids is out of this spec's scope (see the ledger/analytics-flow spec), the aggregate-all-ledgers case is rejected rather than silently returning cross-tenant data. `ledgerId` becomes required (already changed in Task 9's schema).

- [ ] **Step 1: Rewrite `analytics.ts`**

```typescript
// node_api/src/resolvers/analytics.ts
import { GraphQLError } from 'graphql';
import { getAnalytics } from '../services/python';
import prisma from '../prisma/client';
import { requireAuth, Context } from '../services/authContext';

export const analyticsResolvers = {
  Query: {
    analytics: async (
      _: unknown,
      { ledgerId, from, to }: { ledgerId: string; from?: string; to?: string },
      ctx: Context,
    ) => {
      const userId = requireAuth(ctx);

      const owned = await prisma.ledger.findFirst({ where: { id: ledgerId, userId } });
      if (!owned) {
        throw new GraphQLError('Ledger not found', { extensions: { code: 'NOT_FOUND' } });
      }

      return getAnalytics(ledgerId, from, to);
    },
  },
};
```

- [ ] **Step 2: Typecheck**

Run: `cd node_api && npx tsc --noEmit`
Expected: no errors

- [ ] **Step 3: Commit**

```bash
cd node_api && git add src/resolvers/analytics.ts
git commit -m "feat(auth): require ledger ownership for analytics, drop unscoped aggregate query"
```

---

## Task 17: Full test suite + typecheck pass

**Files:** none (verification-only task).

- [ ] **Step 1: Run the full test suite**

Run: `cd node_api && npm test`
Expected: all tests pass, including every test file created/modified in Tasks 2–16.

- [ ] **Step 2: Run the full typecheck**

Run: `cd node_api && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Confirm `.env.example` documents every new variable**

Run: `grep -E "JWT_SECRET|JWT_SECRET_PREVIOUS|APPLE_SERVICE_ID|GOOGLE_CLIENT_ID|REDIS_URL" .env.example`
Expected: all five lines present (REDIS_URL already existed before this plan).

- [ ] **Step 4: Commit (only if any fixes were needed in this task)**

```bash
cd node_api && git add -A
git commit -m "test(auth): fix up full suite after auth changes"
```

If nothing needed fixing, skip this step — there's nothing to commit.

---

## Task 18: End-to-end integration test

**Files:**
- Create: `node_api/src/integration/auth.integration.test.ts`

This is the one test in the plan that talks to a real Postgres + Redis (the same `DATABASE_URL`/`REDIS_URL` used by `npm run migrate:dev`), verifying the full stack wiring works together, not just each unit in isolation. It mocks only the two external identity providers (Apple/Google), since hitting their real JWKS/verification endpoints isn't practical in CI.

**Interfaces:**
- Consumes: `authResolvers` (`../resolvers/auth`), `ledgerResolvers` (`../resolvers/ledger`), real `prisma` client, real `redisClient`.

- [ ] **Step 1: Write the test**

```typescript
// node_api/src/integration/auth.integration.test.ts
import { test } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import prisma from '../prisma/client';
import redis from '../services/redisClient';

test('sign-in -> create ledger -> query -> refresh -> logout, end to end', async (t) => {
  process.env.JWT_SECRET = 'integration-test-secret';

  const rawNonce = 'integration-nonce';
  const hashedNonce = crypto.createHash('sha256').update(rawNonce).digest('hex');
  const fakeClaims = {
    providerUserId: `apple-integration-${Date.now()}`,
    email: `integration-${Date.now()}@example.com`,
    emailVerified: true,
    expiresAt: new Date(Date.now() + 3600_000),
  };

  t.mock.module('../services/appleAuth.ts', {
    namedExports: { verifyAppleIdToken: async () => fakeClaims },
  });

  const { authResolvers } = await import('../resolvers/auth');
  const { ledgerResolvers } = await import('../resolvers/ledger');
  const { bankResolvers } = await import('../resolvers/bank');

  const signInResult = await authResolvers.Mutation.signInWithApple(
    null,
    { idToken: `fake-idtoken-${Date.now()}`, nonce: rawNonce, deviceLabel: 'integration-test' },
    { ip: '127.0.0.1' } as any,
  );
  assert.ok(signInResult.accessToken);
  assert.ok(signInResult.refreshToken);

  const ctx = { userId: signInResult.user.id, refreshToken: signInResult.refreshToken } as any;

  const bank = await bankResolvers.Mutation.createBank(
    null,
    { input: { name: 'Integration Bank', code: `INT${Date.now()}` } },
    ctx,
  );

  const ledger = await ledgerResolvers.Mutation.createLedger(
    null,
    { input: { displayName: 'Test Account', kind: 'BANK_ACCOUNT', bankId: bank.id } },
    ctx,
  );
  assert.strictEqual((ledger as any).userId, signInResult.user.id);

  const ledgers = await ledgerResolvers.Query.ledgers(null, {}, ctx);
  assert.ok((ledgers as any[]).some((l) => l.id === ledger.id));

  const refreshed = await authResolvers.Mutation.refreshAccessToken(null, {}, ctx);
  assert.notStrictEqual(refreshed.refreshToken, signInResult.refreshToken);

  const loggedOut = await authResolvers.Mutation.logout(
    null,
    {},
    { ...ctx, refreshToken: refreshed.refreshToken } as any,
  );
  assert.strictEqual(loggedOut, true);

  // Cleanup so repeated test runs don't accumulate rows.
  await prisma.ledger.deleteMany({ where: { userId: signInResult.user.id } });
  await prisma.bank.deleteMany({ where: { id: bank.id } });
  await prisma.refreshToken.deleteMany({ where: { userId: signInResult.user.id } });
  await prisma.userIdentity.deleteMany({ where: { userId: signInResult.user.id } });
  await prisma.user.deleteMany({ where: { id: signInResult.user.id } });
  await redis.quit();
});
```

- [ ] **Step 2: Run it against a real dev database/Redis**

Ensure `docker compose up -d` (or however Postgres/Redis are run locally) is up, then:

Run: `cd node_api && npx prisma migrate deploy && node --experimental-test-module-mocks --require ts-node/register --test src/integration/auth.integration.test.ts`
Expected: PASS (1 test)

- [ ] **Step 3: Commit**

```bash
cd node_api && git add src/integration/auth.integration.test.ts
git commit -m "test(auth): add end-to-end sign-in/ledger/refresh/logout integration test"
```

---

## Spec Coverage Check

- Native sign-in + idToken verification (Apple + Google) → Tasks 5, 6, 11.
- JWT access token, HS256, 30min, algorithm pinning, secret rotation → Task 2, Operational requirements → Task 2/Task 17.
- Refresh token: sliding + absolute expiry, family-scoped rotation/reuse-detection → Task 8.
- Headers only (no GraphQL token args) → Task 10 (context), Task 9 (schema has no token args on refresh/logout).
- Identity resolution incl. reject-on-collision, unverified-email rejection → Task 7.
- `linkIdentity` (private relay + email-collision path) → Task 11.
- Single-use idToken + nonce replay protection → Tasks 4, 5, 6, 11.
- Rate limiting on sign-in/link/refresh → Task 3, Task 11.
- JWKS refetch throttling → Task 5 (`cooldownDuration`).
- Cross-service ownership boundary (node_api checks before calling python_service) → Task 15 (`uploadStatement`), Task 16 (`analytics`).
- Data scoping (Ledger/Transaction/Bank access, `clearAllData`) → Tasks 12, 13, 14.
- Session listing/revocation (`mySessions`, `revokeSession`, `logoutAllDevices`) → Tasks 8, 11.
- Migration truncating pre-auth data → Task 1.
- Redis dependency for node_api → Task 3.
- Log/APM redaction requirement → operational/deployment note, not code — flag to whoever configures logging/APM when this ships; no application code changes this repo controls.
