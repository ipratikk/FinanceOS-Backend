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
