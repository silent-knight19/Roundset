import { z } from 'zod';
import { EmailNormalizedSchema } from '@roundset/contracts';
import { HttpError, ServiceUnavailableError, UnauthorizedError } from '../../../core/errors.js';

const MAX_TOKEN_LENGTH = 16_384;
const MAX_PROVIDER_IN_FLIGHT = 2;
const PROVIDER_DEADLINE_MS = 5000;
const INVALID_PROOF_CODES = new Set([
  'auth/argument-error', 'auth/invalid-id-token', 'auth/id-token-expired',
  'auth/id-token-revoked', 'auth/user-disabled', 'auth/user-not-found',
]);

/** The production-capable port is supplied only by Firebase Admin getAuth().
 * Unit tests inject synthetic decoded values; no HTTP caller can supply them. */
export interface FirebaseIdTokenClient {
  verifyIdToken(token: string, checkRevoked: true): Promise<unknown>;
}

const verifiedClaims = z.object({
  uid: z.string().min(1).max(128).refine(v => v.trim() === v),
  sub: z.string().min(1).max(128),
  aud: z.string(),
  iss: z.string(),
  email: EmailNormalizedSchema.pipe(z.string().email()),
  email_verified: z.literal(true),
  auth_time: z.number().int().positive(),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
  firebase: z.object({ sign_in_provider: z.literal('google.com'), tenant: z.undefined().optional() }),
});

export interface VerifiedGoogleProof {
  readonly uid: string;
  readonly email: string;
  readonly authTime: number;
  readonly expiresAt: number;
}

function unavailable(): HttpError {
  return new HttpError(503, 'AUTH_PROVIDER_UNAVAILABLE', 'Google authentication is unavailable');
}

/** Bounded calls retain their slot until the actual SDK promise settles.
 * A deadline never releases a slot for unfinished external work. */
export class FirebaseGoogleVerifier {
  private active = 0;
  constructor(private readonly client: FirebaseIdTokenClient, private readonly projectId: string) {
    if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) throw new Error('Invalid Firebase project configuration');
  }

  async verify(token: string): Promise<VerifiedGoogleProof> {
    if (!token || token.length > MAX_TOKEN_LENGTH || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) {
      throw new UnauthorizedError('Invalid Google proof');
    }
    if (process.env.FIREBASE_AUTH_EMULATOR_HOST) throw unavailable();
    if (this.active >= MAX_PROVIDER_IN_FLIGHT) throw new ServiceUnavailableError('Google verification capacity exhausted');

    this.active += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = Promise.resolve().then(() => this.client.verifyIdToken(token, true)).finally(() => { this.active -= 1; });
    let decoded: unknown;
    try {
      decoded = await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(unavailable()), PROVIDER_DEADLINE_MS); }),
      ]);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      if (typeof code === 'string' && INVALID_PROOF_CODES.has(code)) throw new UnauthorizedError('Invalid Google proof');
      throw unavailable();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    const claims = verifiedClaims.safeParse(decoded);
    const now = Math.floor(Date.now() / 1000);
    if (!claims.success || claims.data.aud !== this.projectId ||
        claims.data.iss !== 'https://securetoken.google.com/' + this.projectId ||
        claims.data.uid !== claims.data.sub || claims.data.exp <= now ||
        claims.data.iat > now + 30 || claims.data.auth_time > now + 30 ||
        claims.data.auth_time > claims.data.iat + 30) {
      throw new UnauthorizedError('Invalid Google proof');
    }
    return Object.freeze({
      uid: claims.data.uid, email: claims.data.email,
      authTime: claims.data.auth_time, expiresAt: claims.data.exp,
    });
  }

  /** Reusable step-up proof; a fresh token iat alone is not reauthentication. */
  async verifyFresh(token: string): Promise<VerifiedGoogleProof> {
    const proof = await this.verify(token);
    const age = Math.floor(Date.now() / 1000) - proof.authTime;
    if (age > 300 || age < -30) throw new HttpError(403, 'REAUTH_REQUIRED', 'Recent Google authentication is required');
    return proof;
  }
}
