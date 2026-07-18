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
