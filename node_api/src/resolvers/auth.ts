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
