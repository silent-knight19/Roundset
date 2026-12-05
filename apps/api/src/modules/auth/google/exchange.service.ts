import { randomUUID } from 'node:crypto';
import { Types, type Connection } from 'mongoose';
import { SessionResponseSchema, type GoogleExchangeRequest, type SessionResponse } from '@roundset/contracts';
import type { AppConfig } from '../../../config/env.js';
import { HttpError, ServiceUnavailableError, UnauthorizedError } from '../../../core/errors.js';
import {
  getAuthIdentityModel, getRegistrationAllowlistModel, getSecurityAuditEventModel,
  getSessionModel, getUserModel,
} from '../../identity/models/index.js';
import { runAuthTransaction } from '../transaction.js';
import type { AuthRateLimitService } from '../rate-limit/rate-limit.service.js';
import type { SessionKeyring } from '../session/keyring.js';
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken } from '../session/jwt.js';
import { createRefreshToken } from '../session/refresh.js';
import { createCsrfToken } from '../session/csrf.js';
import { computeSessionLifetimes, computeRemainingCookieTtlSeconds, serializeRefreshCookie, serializeCsrfCookie } from '../session/cookies.js';
import type { FirebaseGoogleVerifier } from './firebase-verifier.js';

export interface GoogleExchangeOptions {
  connection: Connection;
  config: Pick<AppConfig, 'NODE_ENV' | 'POLICY_ID' | 'POLICY_CONSENT_VERSION' | 'REGISTRATION_MODE'>;
  keyring: SessionKeyring;
  verifier: Pick<FirebaseGoogleVerifier, 'verify'>;
  rateLimits: AuthRateLimitService;
}

export interface GoogleExchangeResult {
  sessionResponse: SessionResponse;
  setCookieHeaders: [string, string];
}

function linkRequired(): HttpError {
  return new HttpError(409, 'IDENTITY_LINK_REQUIRED', 'Sign in using your existing account before linking Google');
}

/** Firebase proves a factor; only local durable state grants a Roundset session. */
export class GoogleExchangeService {
  constructor(private readonly options: GoogleExchangeOptions) {}

  async exchange(input: GoogleExchangeRequest, trustedIp: string, requestId: string, isSecure: boolean): Promise<GoogleExchangeResult> {
    const { connection, config, keyring, verifier, rateLimits } = this.options;
    if (connection.readyState !== 1) throw new ServiceUnavailableError('Authentication database unavailable');

    // Persistent IP quota precedes external proof; UID quota follows verified proof.
    await rateLimits.consumeOrThrow('GOOGLE_EXCHANGE_IP', trustedIp);
    const proof = await verifier.verify(input.firebaseIdToken);
    await rateLimits.consumeOrThrow('GOOGLE_EXCHANGE_UID', proof.uid);
    await keyring.ensureInitialized();

    const users = getUserModel(connection);
    const identities = getAuthIdentityModel(connection);
    const allowlist = getRegistrationAllowlistModel(connection);
    const audit = getSecurityAuditEventModel(connection);
    const sessions = getSessionModel(connection);
    const newUserId = new Types.ObjectId();
    const eventId = randomUUID();
    const sessionId = randomUUID();
    const { rawToken, digest } = createRefreshToken(keyring, { sessionId, generation: 1 });
    const csrf = createCsrfToken(keyring, { sessionId });

    const committed = await runAuthTransaction(connection, async session => {
      const now = new Date();
      if (proof.expiresAt <= Math.floor(now.getTime() / 1000)) throw new UnauthorizedError('Invalid Google proof');
      const identity = await identities.findOne({ provider: 'FIREBASE_GOOGLE', subject: proof.uid }, null, { session }).exec();
      let user;
      if (identity) {
        const current = await users.findById(identity.userId, null, { session }).exec();
        if (!current || current.accountStatus !== 'ACTIVE' || !current.emailNormalized || !current.emailVerifiedAt) {
          if (current?.accountStatus === 'SUSPENDED') throw new HttpError(403, 'ACCOUNT_SUSPENDED', 'Account is suspended');
          throw new UnauthorizedError('Account unavailable');
        }
        // Serialize with password reset, unlink, deletion and role/epoch mutations.
        // A changed provider email must never alter the established canonical email.
        const fenceAt = new Date(Math.max(now.getTime(), (current.updatedAt?.getTime() ?? 0) + 1));
        user = await users.findOneAndUpdate({
          _id: current._id, accountStatus: 'ACTIVE', sessionEpoch: current.sessionEpoch,
          identityVersion: current.identityVersion, emailNormalized: current.emailNormalized,
          emailVerifiedAt: { $type: 'date' },
        }, { $set: { updatedAt: fenceAt } }, { session, new: true, timestamps: false }).exec();
        if (!user) throw new UnauthorizedError('Account unavailable');
        const touched = await identities.updateOne({
          _id: identity._id, userId: user._id, provider: 'FIREBASE_GOOGLE', subject: proof.uid,
        }, { $set: { lastUsedAt: now } }, { session }).exec();
        if (touched.matchedCount !== 1) throw new UnauthorizedError('Account unavailable');
      } else {
        // Pending registrations never own canonical email. Only committed users do.
        // No password credential is read, copied or attached on Google provisioning.
        if (await users.exists({ emailNormalized: proof.email }).session(session).exec()) throw linkRequired();
        if (input.consentVersion !== config.POLICY_CONSENT_VERSION) {
          throw new HttpError(400, 'CONSENT_REQUIRED', 'Current consent version is required: ' + config.POLICY_CONSENT_VERSION);
        }
        if (config.REGISTRATION_MODE === 'INVITE_ONLY') {
          const invite = await allowlist.findOneAndUpdate({
            emailNormalized: proof.email, redeemedBy: { $exists: false }, redeemedAt: { $exists: false },
            $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }],
          }, { $set: { redeemedBy: newUserId, redeemedAt: now } }, { session, new: true }).exec();
          if (!invite) throw new HttpError(403, 'REGISTRATION_RESTRICTED', 'Registration is restricted');
        }
        [user] = await users.create([{
          _id: newUserId, emailNormalized: proof.email, emailVerifiedAt: now, displayName: 'Candidate',
          role: 'CANDIDATE', accountStatus: 'ACTIVE', sessionEpoch: 1, identityVersion: 1,
          consentVersion: config.POLICY_CONSENT_VERSION, consentAt: now,
        }], { session });
        if (!user) throw new ServiceUnavailableError('Authentication database unavailable');
        await identities.create([{
          userId: newUserId, provider: 'FIREBASE_GOOGLE', subject: proof.uid, linkedAt: now, lastUsedAt: now,
        }], { session });
        await audit.create([{
          eventId, eventType: 'CONSENT_ACCEPTED', actorId: String(newUserId), targetId: String(newUserId),
          requestId, outcome: 'SUCCESS', at: now,
          metadata: { userId: String(newUserId), policyId: config.POLICY_ID,
            consentVersion: config.POLICY_CONSENT_VERSION, consentAt: now },
        }], { session });
      }

      const lifetimes = computeSessionLifetimes(user.role, now);
      await sessions.create([{
        sessionId, userId: user._id, status: 'ACTIVE', generation: 1, currentRefreshDigest: digest,
        epochAtIssue: user.sessionEpoch, createdAt: now, lastUsedAt: now,
        idleExpiresAt: lifetimes.idleExpiresAt, absoluteExpiresAt: lifetimes.absoluteExpiresAt,
      }], { session });
      // Pure local signing and schema validation happen before commit; no SDK calls in transaction.
      const accessToken = await signAccessToken(keyring, {
        userId: String(user._id), sessionId, epoch: user.sessionEpoch,
      });
      const sessionResponse = SessionResponseSchema.parse({
        data: {
          accessToken, tokenType: 'Bearer', expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
          user: { id: String(user._id), email: user.emailNormalized, emailVerified: true,
            displayName: user.displayName, role: user.role, accountStatus: user.accountStatus },
          session: { id: sessionId, expiresAt: lifetimes.idleExpiresAt.toISOString() },
        },
        meta: { requestId },
      });
      return { sessionResponse, lifetimes };
    }).catch(async (err: unknown) => {
      // Unique indexes arbitrate races. Never auto-link on a duplicate key.
      // A same-UID provisioning race may safely ask the caller to retry explicitly.
      if (err instanceof HttpError && err.code === 'STATE_CONFLICT') {
        const linked = await identities.exists({ provider: 'FIREBASE_GOOGLE', subject: proof.uid }).exec();
        if (!linked && await users.exists({ emailNormalized: proof.email }).exec()) throw linkRequired();
      }
      throw err;
    });

    const cookieOptions = { isProduction: config.NODE_ENV === 'production', isSecure };
    const ttl = computeRemainingCookieTtlSeconds(committed.lifetimes.idleExpiresAt, committed.lifetimes.absoluteExpiresAt);
    return { sessionResponse: committed.sessionResponse, setCookieHeaders: [
      serializeRefreshCookie(rawToken, ttl, cookieOptions), serializeCsrfCookie(csrf, ttl, cookieOptions),
    ] };
  }
}
