export interface VerifiedProviderClaims {
  providerUserId: string;
  email: string;
  emailVerified: boolean;
  expiresAt: Date;
}
