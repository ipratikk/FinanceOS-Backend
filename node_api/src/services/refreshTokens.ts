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
  const rows = await prisma.refreshToken.findMany({ where: { userId, revokedAt: null } });
  const currentHash = currentRawToken ? hashToken(currentRawToken) : null;
  return rows.map((row) => ({
    id: row.id,
    deviceLabel: row.deviceLabel,
    createdAt: row.createdAt,
    current: currentHash !== null && row.tokenHash === currentHash,
  }));
}
