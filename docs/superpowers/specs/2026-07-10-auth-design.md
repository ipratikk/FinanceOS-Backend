# Auth Design — Sign in with Apple & Google

## Context

FinanceOS-Backend (node_api GraphQL + python_service parsing) currently has no
authentication and no concept of a user. `Ledger`/`Transaction` are global
(single-tenant). This spec covers adding native Sign in with Apple / Sign in
with Google for the iOS client, issuing sessions, and scoping existing data
per user.

Out of scope (separate specs): supported-banks/cards catalog endpoints,
richer statement metadata extraction, ledger-create/dedupe/import flow
changes. Those build on top of this once auth lands.

## Flow

Client does the sign-in natively (`ASAuthorizationController` /
Google Sign-In SDK) and sends the resulting identity token (JWT) to the
backend for verification — no server-driven OAuth redirect.

```
iOS app --idToken--> signInWithApple(idToken) / signInWithGoogle(idToken)
                           |
                    verify against provider JWKS (Apple/Google public keys)
                           |
                    resolve to a User (see "Identity resolution")
                           |
                    issue accessToken (JWT) + refreshToken
                           |
iOS app <--AuthPayload{accessToken, refreshToken, user}--
```

Subsequent requests: `Authorization: Bearer <accessToken>` header.
Refresh: `X-Refresh-Token: <refreshToken>` header + argument-less
`refreshAccessToken` mutation.

## Data model (Prisma additions)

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
  email          String       // snapshot of the email claim at link time
  createdAt      DateTime     @default(now())

  @@unique([provider, providerUserId])
}

model RefreshToken {
  id        String    @id @default(uuid())
  userId    String
  user      User      @relation(fields: [userId], references: [id])
  tokenHash String    @unique
  expiresAt DateTime
  revokedAt DateTime?
  createdAt DateTime  @default(now())
}

enum AuthProvider {
  APPLE
  GOOGLE
}
```

`Ledger` gets a required `userId String` + `user User @relation(...)`.
`Transaction` ownership is implicit via `ledger.userId` (no direct column).
`Bank` stays global/unowned — it's an institution catalog, not user data.

### Migration note

Existing `Ledger`/`Transaction` rows predate auth and have no owner. Since
this is pre-launch data, the migration truncates `Transaction` and `Ledger`
before adding the required `userId` column (no placeholder-user backfill).

## GraphQL schema additions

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

extend type Query {
  me: User!
}

extend type Mutation {
  signInWithApple(idToken: String!): AuthPayload!
  signInWithGoogle(idToken: String!): AuthPayload!
  linkIdentity(provider: AuthProvider!, idToken: String!): User!
  refreshAccessToken: AuthPayload!   # refresh token comes from X-Refresh-Token header
  logout: Boolean!                  # revokes the refresh token from X-Refresh-Token header
  logoutAllDevices: Boolean!        # revokes all of the caller's refresh tokens
}
```

## Identity resolution (signInWithApple / signInWithGoogle)

Given a verified `{ provider, providerUserId, email }` from the idToken:

1. **Exact identity match**: `UserIdentity` row exists for
   `(provider, providerUserId)` → log into that identity's `User`.
2. **Auto-link by email**: no identity match, but a `User` exists with this
   exact `email` → create a new `UserIdentity` row pointing at that existing
   `User` (this is what makes "same email on Apple and Google" land in one
   account). Only applies when the email actually matches — Apple private
   relay emails (`@privaterelay.appleid.com`) are unique per app-install and
   won't match a Google account's real email, so this path naturally doesn't
   fire for relay users.
3. **No match at all**: create a new `User` (using the token's email) +
   `UserIdentity` row.

All three steps run in a single DB transaction to avoid duplicate-user races
on concurrent sign-ins.

## Manual linking (linkIdentity) — covers Apple private relay

For a user who signed up via Apple with a private-relay email and later
wants to add Google (or vice versa), auto-link-by-email won't trigger since
the emails don't match. `linkIdentity` requires the caller to already be
authenticated (valid access token):

1. Verify the new provider's `idToken` → `{ providerUserId, email }`.
2. If `(provider, providerUserId)` already belongs to a **different**
   existing `User` → error (`GraphQLError`, code `IDENTITY_ALREADY_LINKED`) —
   refuse to steal another account's identity.
3. Otherwise create a new `UserIdentity` row attached to the **caller's**
   `User`.

## Token mechanics

- **Access token**: JWT, HS256, signed with `JWT_SECRET` env var, 30 min
  expiry, payload `{ sub: userId }`.
- **Refresh token**: random 256-bit value returned to the client once; only
  its SHA-256 hash is stored (`RefreshToken.tokenHash`), 90-day expiry.
  Rotated on every use — `refreshAccessToken` revokes the presented token
  (`revokedAt = now()`) and issues a brand new one, so a stolen-then-reused
  refresh token is detectable (reuse of a revoked token → revoke the whole
  chain / all of the user's refresh tokens as a precaution).
- Both tokens travel as headers, never as GraphQL arguments:
  `Authorization: Bearer <accessToken>`, `X-Refresh-Token: <refreshToken>`.
  This keeps secrets out of GraphQL variables, which are commonly logged
  verbatim by APM/tracing tools (Apollo Studio, Sentry breadcrumbs, request
  loggers) — headers are the conventional thing such tooling redacts.

## Authorization wiring

Apollo context function reads both headers off the request:

```ts
context: async ({ req }) => {
  const accessToken = bearerFrom(req.headers.authorization);
  const refreshToken = req.headers['x-refresh-token'];
  const userId = accessToken ? verifyAccessToken(accessToken) : undefined;
  return { userId, refreshToken };
}
```

`requireAuth(ctx)` helper throws `GraphQLError('Unauthenticated', { extensions: { code: 'UNAUTHENTICATED' } })` when `ctx.userId` is missing.

- **Public** (no auth required): `signInWithApple`, `signInWithGoogle`,
  `refreshAccessToken`, `health`.
- **Everything else requires auth**, including `banks` / `createBank` (any
  signed-in user can read/add to the global Bank catalog — the catalog
  itself isn't per-user, just the *access* to it is gated).
- **Ledger/Transaction resolvers** filter by `ctx.userId`: list queries add
  `where: { userId: ctx.userId }`; fetch-by-id resolvers (`ledger(id)`,
  `updateLedger`, `deleteLedger`, `uploadStatement`, `recategorize`,
  `deleteTransaction`) load the row, check `row.userId === ctx.userId`, and
  throw `NOT_FOUND` (not `FORBIDDEN`) on mismatch — avoids confirming another
  user's ledger ID exists.
- **clearAllData** deletes only the caller's own `Ledger`/`Transaction` rows
  (`where: { userId: ctx.userId }`), not the whole table.

## Provider token verification

- **Apple**: verify JWT signature against Apple's JWKS
  (`https://appleid.apple.com/auth/keys`), check `iss === 'https://appleid.apple.com'`,
  `aud` matches the app's Services ID / bundle ID, `exp` not passed. Extract
  `sub` (providerUserId) and `email`.
- **Google**: `google-auth-library`'s `OAuth2Client.verifyIdToken` with
  `audience: GOOGLE_CLIENT_ID`. Extract `sub` and `email`.
- New env vars: `JWT_SECRET`, `APPLE_SERVICE_ID` (aud), `GOOGLE_CLIENT_ID`.

## Error handling

- Invalid/expired idToken from provider → `GraphQLError` code
  `INVALID_PROVIDER_TOKEN`.
- Expired/revoked/reused refresh token → `GraphQLError` code
  `INVALID_REFRESH_TOKEN`; reused-after-revocation additionally revokes all
  of that user's refresh tokens.
- `linkIdentity` conflict (identity already belongs to another user) →
  `IDENTITY_ALREADY_LINKED`.
- Ownership mismatch on ledger/transaction access → `NOT_FOUND`.

## Testing

- Unit tests for identity resolution (all 3 branches) and `linkIdentity`
  (success + conflict) using fake verified-token inputs (mock the
  Apple/Google verification functions, not the network calls).
- Unit tests for refresh rotation (normal rotation, reuse-detection revokes
  chain, expiry rejected).
- Resolver-level tests confirming ledger/transaction queries are scoped to
  `ctx.userId` and cross-user access returns `NOT_FOUND`.
- Integration test for the full sign-in → authenticated query → refresh →
  logout cycle against a test DB.
