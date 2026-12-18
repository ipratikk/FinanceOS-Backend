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
  id                String    @id @default(uuid())
  userId            String
  user              User      @relation(fields: [userId], references: [id])
  familyId          String    // groups all tokens descended from one sign-in
  deviceLabel       String?   // client-supplied, e.g. "iPhone 15" — for session listing
  tokenHash         String    @unique
  expiresAt         DateTime  // per-token (sliding) expiry, refreshed on rotation
  absoluteExpiresAt DateTime  // fixed ceiling from family creation, NEVER extended
  revokedAt         DateTime?
  createdAt         DateTime  @default(now())

  @@index([familyId])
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

type Session {
  id: ID!
  deviceLabel: String
  createdAt: String!
  current: Boolean!
}

extend type Query {
  me: User!
  mySessions: [Session!]!
}

extend type Mutation {
  signInWithApple(idToken: String!, nonce: String!, deviceLabel: String): AuthPayload!
  signInWithGoogle(idToken: String!, nonce: String!, deviceLabel: String): AuthPayload!
  linkIdentity(provider: AuthProvider!, idToken: String!, nonce: String!): User!
  refreshAccessToken: AuthPayload!   # refresh token comes from X-Refresh-Token header
  logout: Boolean!                  # revokes the refresh token from X-Refresh-Token header
  logoutAllDevices: Boolean!        # revokes every refresh-token family for the caller
  revokeSession(id: ID!): Boolean!  # revoke one specific refresh-token family
}
```

`nonce` is the raw, client-generated nonce created before the native sign-in
request (Apple: the request's nonce is `sha256(rawNonce)`; Google: the raw
nonce is used directly). The backend recomputes and compares it against the
`nonce` claim inside the verified idToken — see "Replay protection" below.

## Identity resolution (signInWithApple / signInWithGoogle)

Given a verified `{ provider, providerUserId, email, emailVerified }` from
the idToken:

1. **Exact identity match**: `UserIdentity` row exists for
   `(provider, providerUserId)` → log into that identity's `User`.
2. **Email collision, no identity match**: a `User` already exists with this
   exact `email` → **do not auto-link and do not issue a session.** Reject
   with `GraphQLError` code `EMAIL_ALREADY_REGISTERED`. The client shows
   "An account already exists for this email — sign in with your original
   method, then link this provider from settings" and directs the user to
   `linkIdentity` once they're authenticated via their original provider.
   This closes the email-recycling account-takeover path: linking now always
   requires proof of ownership of the *existing* account (an active session
   obtained through it), never just a matching claim from a new token.
3. **No match at all**: require `emailVerified === true` on the token claims
   — if false, reject with code `UNVERIFIED_EMAIL` rather than creating an
   account off an unverified address. Otherwise create a new `User` (using
   the token's email) + `UserIdentity` row.

All steps run in a single DB transaction to avoid duplicate-user races on
concurrent sign-ins.

## Manual linking (linkIdentity) — the only path that merges providers

`linkIdentity` is now the sole mechanism for attaching a second provider to
an account — covering both Apple private-relay users (whose relay email
never matches a Google account) and same-email users (who get routed here
by the `EMAIL_ALREADY_REGISTERED` rejection above). Requires the caller to
already be authenticated (valid access token):

1. Verify the new provider's `idToken` + `nonce` → `{ providerUserId, email }`.
2. If `(provider, providerUserId)` already belongs to a **different**
   existing `User` → error (`GraphQLError`, code `IDENTITY_ALREADY_LINKED`) —
   refuse to steal another account's identity.
3. Otherwise create a new `UserIdentity` row attached to the **caller's**
   `User`.

Because linking now always requires an active session on the target
account, there is no code path where a bare provider-token claim alone
grants access to an account other than the one that token's identity was
originally created under.

## Token mechanics

- **Access token**: JWT, HS256, signed with `JWT_SECRET` env var, 30 min
  expiry, payload `{ sub: userId }`. Verification pins
  `algorithms: ['HS256']` explicitly (never accept `alg: none` or a
  different algorithm).
- **Refresh token**: random 256-bit value returned to the client once; only
  its SHA-256 hash is stored (`RefreshToken.tokenHash`). Each token belongs
  to a `familyId` created at sign-in.
  - **Sliding expiry**: `expiresAt` = 30 days from issuance/rotation.
  - **Absolute cap**: `absoluteExpiresAt` is fixed at family creation (90
    days) and never extended by rotation — `refreshAccessToken` rejects once
    `now > absoluteExpiresAt` regardless of how recently the token was
    rotated, forcing a full re-sign-in at that point. This closes the gap
    where an attacker holding a stolen token could stay authenticated
    indefinitely by rotating it forever.
  - **Rotation**: every `refreshAccessToken` call revokes the presented
    token (`revokedAt = now()`) and issues a new one in the same family
    (same `familyId`/`absoluteExpiresAt`).
  - **Reuse detection**: presenting an already-revoked token → revoke the
    *entire family* immediately (all devices/sessions descended from that
    sign-in), forcing re-authentication. Scoped to the family, not the
    user's other independent sessions, so a compromise on one device doesn't
    needlessly log out sessions from an unrelated sign-in.
- Both tokens travel as headers, never as GraphQL arguments:
  `Authorization: Bearer <accessToken>`, `X-Refresh-Token: <refreshToken>`.
  This keeps secrets out of GraphQL variables, which are commonly logged
  verbatim by APM/tracing tools (Apollo Studio, Sentry breadcrumbs, request
  loggers) — headers are the conventional thing such tooling redacts. See
  "Operational requirements" below for redacting this custom header too.

## Replay protection (provider idTokens)

A verified Apple/Google idToken is itself a bearer credential until it
expires (~1hr). If one is intercepted in transit or via a compromised
client, it could otherwise be replayed straight to `signInWithApple` /
`signInWithGoogle` to mint a session. Two layers close this:

1. **Single-use enforcement (primary, required)**: on each successful
   verification, record a hash of the idToken in Redis with a TTL matching
   its remaining `exp`. Any subsequent attempt to exchange the same idToken
   is rejected outright (`INVALID_PROVIDER_TOKEN`), regardless of nonce.
   This fully closes the "captured token replayed to our backend" window —
   an idToken is now good for exactly one session-exchange, ever.
2. **Nonce binding (defense in depth)**: the client generates a random raw
   nonce before the native sign-in request (embedding `sha256(nonce)` for
   Apple, the raw nonce for Google) and sends the raw nonce alongside the
   idToken. The backend recomputes and compares it against the token's
   `nonce` claim. This additionally proves the caller is the same client
   that initiated the original authorization, guarding against token
   substitution between clients even within the pre-expiry window.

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

## Session management

`mySessions` lists the caller's refresh-token families (`deviceLabel`,
`createdAt`, whether it's the family backing the current request) without
exposing token hashes. `revokeSession(id)` revokes one family by id (its
`RefreshToken.id`), letting a user respond to a single suspected-compromised
device without logging out every session via `logoutAllDevices`.

## Cross-service authorization boundary

`python_service` has no authentication of its own — `/parse`, `/import`, and
`/analytics` all trust whatever `ledger_id` they're given. This spec's
ownership checks live entirely in node_api's resolvers, so it is a hard
requirement that **node_api verifies `ledger.userId === ctx.userId` before
making any call into `services/python.ts` that carries a `ledgerId`**
(`importTransactions`, `getAnalytics`), not after. Without this, any
authenticated user could read or write another user's ledger data simply by
supplying its ID, since python_service itself won't stop them.

This also means python_service's network exposure is part of this system's
security boundary: it must only be reachable from node_api (private
network / localhost), never directly from the internet, since it has no
per-request authorization of its own.

## Rate limiting

`signInWithApple`, `signInWithGoogle`, `refreshAccessToken`, and
`linkIdentity` get per-IP rate limits (e.g. 20 req/hour for sign-in and
link, 60 req/hour for refresh) to bound credential-stuffing-style abuse and
JWKS-amplification attempts (below). Exceeding the limit returns a standard
`GraphQLError` (code `RATE_LIMITED`), not a silent drop.

## Provider token verification

- **Apple**: verify JWT signature against Apple's JWKS
  (`https://appleid.apple.com/auth/keys`), check `iss === 'https://appleid.apple.com'`,
  `aud` matches the app's Services ID / bundle ID, `exp` not passed. Extract
  `sub` (providerUserId), `email`, `email_verified`, `nonce`.
- **Google**: `google-auth-library`'s `OAuth2Client.verifyIdToken` with
  `audience: GOOGLE_CLIENT_ID`. Extract `sub`, `email`, `email_verified`, `nonce`.
- JWKS is cached (24h TTL). On an unknown `kid`, refetch at most once per 5
  minutes regardless of request volume — an attacker sending tokens with
  bogus `kid` values must not be able to force a JWKS fetch per request
  (amplification/DoS vector against Apple/Google's endpoints).
- New env vars: `JWT_SECRET`, `JWT_SECRET_PREVIOUS` (optional, see rotation
  below), `APPLE_SERVICE_ID` (aud), `GOOGLE_CLIENT_ID`.

## Operational requirements

- **New node_api dependency: Redis client.** node_api has no Redis client
  today (only python_service does, for analytics caching). Single-use
  idToken tracking and JWKS refetch throttling need one — reuse the same
  Redis instance python_service already talks to rather than standing up a
  second one.
- **Log/APM redaction**: explicitly configure redaction for both
  `Authorization` and `X-Refresh-Token` headers in whatever request-logging
  / tracing tooling is deployed — custom header names are less likely to be
  covered by a tool's default redaction list than the standard
  `Authorization` header.
- **`JWT_SECRET` rotation**: support an optional `JWT_SECRET_PREVIOUS`.
  Tokens are signed with `JWT_SECRET` only; verification tries `JWT_SECRET`
  first, then `JWT_SECRET_PREVIOUS` if present, so a secret can be rotated
  without instantly invalidating every outstanding access token (30 min
  natural expiry drains the old secret's tokens within one rotation
  window).

## Error handling

- Invalid/expired/already-consumed idToken from provider, or nonce
  mismatch → `GraphQLError` code `INVALID_PROVIDER_TOKEN`.
- Unverified email on new-account creation → `UNVERIFIED_EMAIL`.
- Email matches an existing account but no identity match →
  `EMAIL_ALREADY_REGISTERED` (no session issued; direct user to sign in via
  original provider + `linkIdentity`).
- `linkIdentity` conflict (identity already belongs to another user) →
  `IDENTITY_ALREADY_LINKED`.
- Expired (sliding or absolute) / revoked / reused refresh token →
  `GraphQLError` code `INVALID_REFRESH_TOKEN`; reuse of an already-revoked
  token additionally revokes the entire token family.
- Rate limit exceeded → `RATE_LIMITED`.
- Ownership mismatch on ledger/transaction access → `NOT_FOUND`.

## Testing

- Unit tests for identity resolution (all 3 branches, including
  `EMAIL_ALREADY_REGISTERED` and `UNVERIFIED_EMAIL` rejections) and
  `linkIdentity` (success + conflict) using fake verified-token inputs (mock
  the Apple/Google verification functions, not the network calls).
- Unit tests for idToken single-use enforcement (second exchange of the same
  token is rejected) and nonce mismatch rejection.
- Unit tests for refresh rotation: normal rotation, reuse-detection revokes
  the whole family (not other families for the same user), sliding expiry
  rejected, absolute cap rejected even immediately after a fresh rotation.
- Resolver-level tests confirming ledger/transaction queries are scoped to
  `ctx.userId`, cross-user access returns `NOT_FOUND`, and that
  `importTransactions`/`getAnalytics` calls into python_service are only
  reached after an ownership check.
- Integration test for the full sign-in → authenticated query → refresh →
  logout cycle against a test DB.
- Rate-limit tests for sign-in/refresh/link mutations.
