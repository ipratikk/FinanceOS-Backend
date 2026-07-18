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
