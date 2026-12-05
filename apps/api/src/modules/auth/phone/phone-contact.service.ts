import { randomUUID } from 'node:crypto';
import { Types, type ClientSession, type Connection } from 'mongoose';
import { PhoneE164Schema, PhoneVerifyRequestSchema, type PhoneVerifyRequest } from '@roundset/contracts';
import { isIsolatedMockAuthConfig, type AppConfig } from '../../../config/env.js';
import { HttpError, InvalidInputError, ServiceUnavailableError, UnauthorizedError } from '../../../core/errors.js';
import { getUserModel, getSessionModel, getVerificationChallengeModel, getSecurityAuditEventModel } from '../../identity/models/index.js';
import type { SessionKeyring } from '../session/keyring.js';
import { verifyAccessToken } from '../session/jwt.js';
import type { AccessTokenPayload } from '../session/types.js';
import type { OtpChallengeService } from '../otp/otp.service.js';
import { computeSubjectDigest } from '../otp/crypto.js';
import { OtpInvalidError, type ChallengeSubjectInput } from '../otp/types.js';
import type { AuthRateLimitService } from '../rate-limit/rate-limit.service.js';
import { runAuthTransaction } from '../transaction.js';
import type { SmsSender } from './mock-sms.sender.js';

interface PhoneContactOptions {
  config: AppConfig;
  connection: Connection;
  keyring: SessionKeyring;
  otp: OtpChallengeService;
  rateLimits: AuthRateLimitService;
  hmacSecret: string;
  sender: SmsSender;
}

type PhoneBinding = Extract<ChallengeSubjectInput, { purpose: 'PHONE_VERIFY' }>;
const unavailable = () => new HttpError(503, 'AUTH_PROVIDER_UNAVAILABLE', 'Phone verification is unavailable');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Independent A06 service; phone is a contact only, not a login factor. */
export class PhoneContactService {
  constructor(private readonly options: PhoneContactOptions) {}
  private get users() { return getUserModel(this.options.connection); }
  private get sessions() { return getSessionModel(this.options.connection); }
  private get challenges() { return getVerificationChallengeModel(this.options.connection); }

  private assertMockAvailable(): void {
    const { config, connection, sender } = this.options;
    if (!isIsolatedMockAuthConfig(config) || process.env.NODE_ENV === 'production' ||
        sender.providerName !== 'mock' || connection.readyState !== 1 ||
        connection.name !== 'roundset_test' ||
        !['127.0.0.1', 'localhost'].includes(connection.host ?? '')) throw unavailable();
  }

  private async authenticate(raw: string | undefined): Promise<AccessTokenPayload> {
    this.assertMockAvailable();
    if (!raw || raw.length > 16384 || !raw.startsWith('Bearer ')) throw new UnauthorizedError();
    const claims = await verifyAccessToken(this.options.keyring, raw.slice(7).trim());
    if (!/^[a-f0-9]{24}$/.test(claims.sub) || !UUID.test(claims.sid)) throw new UnauthorizedError();
    return claims;
  }

  private async authority(claims: AccessTokenPayload, session?: ClientSession) {
    const now = new Date();
    if (claims.exp <= Math.floor(now.getTime() / 1000)) throw new UnauthorizedError();
    const userId = new Types.ObjectId(claims.sub);
    const opts = session ? { session } : undefined;
    const user = await this.users.findOne({
      _id: userId, accountStatus: 'ACTIVE', sessionEpoch: claims.epoch,
      emailVerifiedAt: { $type: 'date' }, emailNormalized: { $type: 'string' },
    }, { _id: 1, sessionEpoch: 1, identityVersion: 1, updatedAt: 1 }, opts).exec();
    if (!user) throw new UnauthorizedError();
    const active = await this.sessions.findOne({
      sessionId: claims.sid, userId, status: 'ACTIVE', epochAtIssue: claims.epoch,
      idleExpiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now },
      $expr: { $and: [{ $gt: ['$idleExpiresAt', '$$NOW'] }, { $gt: ['$absoluteExpiresAt', '$$NOW'] }] },
    }, { lastUsedAt: 1 }, opts).exec();
    if (!active || claims.exp <= Math.floor(Date.now() / 1000)) throw new UnauthorizedError();
    return { user, active };
  }

  private binding(userId: Types.ObjectId, phoneE164: string): PhoneBinding {
    return { purpose: 'PHONE_VERIFY', userId, phoneE164 };
  }

  async start(raw: string | undefined, phoneE164: string, ip: string): Promise<void> {
    if (!PhoneE164Schema.safeParse(phoneE164).success) throw new InvalidInputError('Invalid phone contact');
    const claims = await this.authenticate(raw);
    const state = await this.authority(claims);
    const { otp, rateLimits, sender } = this.options;
    await rateLimits.consumeOrThrow('PHONE_START_IP', ip);
    await rateLimits.consumeOrThrow('PHONE_START_USER', claims.sub);
    const binding = this.binding(state.user._id, phoneE164);
    const issued = await otp.issueChallenge(binding);
    // No delivery accepted after a known authority loss. A pending orphan
    // from an interrupted request is unusable and TTL-limited.
    await this.authority(claims);
    this.assertMockAvailable();
    let accepted = false;
    try { accepted = (await sender.sendOtpSms({
      phoneE164, otpCode: issued.otpCode, correlationId: issued.challengeId, generation: issued.generation,
    })).accepted; } catch { /* no raw provider diagnostics */ }
    const recorded = await otp.markDeliveryState(issued.challengeId, issued.generation, accepted ? 'ACCEPTED' : 'FAILED');
    if (!accepted || !recorded) throw unavailable();
  }

  async verify(raw: string | undefined, input: PhoneVerifyRequest, requestId: string) {
    if (!PhoneVerifyRequestSchema.safeParse(input).success) throw new InvalidInputError('Invalid phone verification');
    const claims = await this.authenticate(raw);
    const initial = await this.authority(claims);
    const { connection, otp, hmacSecret } = this.options;
    const binding = this.binding(initial.user._id, input.phoneE164);
    const challenge = await this.challenges.findOne({
      purpose: 'PHONE_VERIFY', subjectDigest: computeSubjectDigest(hmacSecret, binding),
      userId: initial.user._id, state: 'ISSUED', deliveryState: 'ACCEPTED',
      expiresAt: { $gt: new Date() }, $expr: { $gt: ['$expiresAt', '$$NOW'] },
    }, { challengeId: 1, generation: 1 }).exec();
    if (!challenge) throw new OtpInvalidError();
    // Every guess first reserves one of the shared five atomic attempt slots.
    const proof = await otp.claimAndVerifyAttempt(binding, challenge.challengeId, challenge.generation, input.code);
    return runAuthTransaction(connection, async session => {
      this.assertMockAvailable();
      const { user, active } = await this.authority(claims, session);
      if (!user._id.equals(initial.user._id) || user.identityVersion !== initial.user.identityVersion) throw new OtpInvalidError();
      const now = new Date();
      if (claims.exp <= Math.floor(now.getTime() / 1000)) throw new UnauthorizedError();
      // Shared user write serializes contact mutation with account deletion,
      // recovery and role changes. Unique phone index is final cross-user authority.
      const updated = await this.users.updateOne({
        _id: user._id, accountStatus: 'ACTIVE', sessionEpoch: claims.epoch, identityVersion: user.identityVersion,
      }, { $set: { phoneE164: input.phoneE164, phoneVerifiedAt: now,
        updatedAt: new Date(Math.max(now.getTime(), (user.updatedAt?.getTime() ?? 0) + 1)) } },
      { session, timestamps: false, runValidators: true }).exec();
      if (updated.modifiedCount !== 1) throw new OtpInvalidError();
      const sessionNow = new Date();
      if (claims.exp <= Math.floor(sessionNow.getTime() / 1000)) throw new UnauthorizedError();
      const fenced = await this.sessions.updateOne({
        sessionId: claims.sid, userId: user._id, status: 'ACTIVE', epochAtIssue: claims.epoch,
        idleExpiresAt: { $gt: sessionNow }, absoluteExpiresAt: { $gt: sessionNow },
        $expr: { $and: [{ $gt: ['$idleExpiresAt', '$$NOW'] }, { $gt: ['$absoluteExpiresAt', '$$NOW'] }] },
      }, { $set: { lastUsedAt: new Date(Math.max(sessionNow.getTime(), active.lastUsedAt.getTime() + 1)) } }, { session }).exec();
      if (fenced.modifiedCount !== 1) throw new UnauthorizedError();
      await otp.consumeVerifiedChallenge(proof, session);
      await getSecurityAuditEventModel(connection).create([{
        eventId: randomUUID(), eventType: 'PHONE_CONTACT_VERIFIED', actorId: claims.sub,
        targetId: claims.sub, requestId, outcome: 'SUCCESS', reasonCode: 'DEVELOPMENT_MOCK', at: now,
      }], { session });
      return { phoneE164: input.phoneE164, phoneVerifiedAt: now.toISOString() };
    }).catch(error => {
      // Duplicate ownership and competing contact writes do not disclose
      // another account or consume a valid challenge in a failed transaction.
      if (error instanceof HttpError && error.code === 'STATE_CONFLICT') throw new OtpInvalidError();
      throw error;
    });
  }
}
