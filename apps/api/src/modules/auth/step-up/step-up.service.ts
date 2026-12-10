import { randomBytes, randomUUID } from 'node:crypto';
import { Types, type ClientSession, type Connection } from 'mongoose';
import {
  isValidReauthActionRule, type AuthProvider, type ReauthAction, type ReauthMethod,
  type ReauthRequest, type PasswordChangeRequest, type LinkGoogleRequest,
  type LinkPasswordRequest, type LinkPasswordStartRequest, type UnlinkIdentityRequest,
  type PatchMeRequest, type UserIdentityProfile, type DeleteAccountRequest, ConsentAuditEventMetadataSchema,
  hasControlCharacters, type AccountExportDescriptor, type AccountExportPage,
  AccountOperationReserveSchema, type AccountOperationReserve, type AccountOperationStatus, type AccountOperationAction,
} from '@roundset/contracts';
import { HttpError, InvalidInputError, NotFoundError, ServiceUnavailableError, UnauthorizedError } from '../../../core/errors.js';
import {
  getUserModel, getSessionModel, getAuthIdentityModel, getReauthTicketModel,
  getVerificationChallengeModel, getSecurityAuditEventModel, getAuthExportSnapshotModel, getAuthOperationModel, type IAuthOperation,
} from '../../identity/models/index.js';
import type { SessionKeyring } from '../session/keyring.js';
import { verifyAccessToken } from '../session/jwt.js';
import type { AccessTokenPayload } from '../session/types.js';
import { runAuthTransaction } from '../transaction.js';
import { fenceAuthorizedMutation } from '../authorizationFence.js';
import type { PasswordService } from '../password/password.service.js';
import { PasswordHashPolicyError } from '../password/types.js';
import type { FirebaseGoogleVerifier, VerifiedGoogleProof } from '../google/firebase-verifier.js';
import type { AuthRateLimitService } from '../rate-limit/rate-limit.service.js';
import type { OtpChallengeService } from '../otp/otp.service.js';
import { OtpInvalidError, type ChallengeSubjectInput, type VerifiedOtpChallengeProof } from '../otp/types.js';
import { computeDomainHmac, computeSubjectDigest } from '../otp/crypto.js';
import type { EmailSender } from '../email/types.js';
import { encodeExportCursor, decodeExportCursor } from '../privacy/export-cursor.js';

const TTL = 300_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type LinkBinding = Extract<ChallengeSubjectInput, { purpose: 'LINK_PASSWORD' }>;

export interface StepUpOptions {
  connection: Connection;
  keyring: SessionKeyring;
  passwords: PasswordService;
  rateLimits: AuthRateLimitService;
  otp: OtpChallengeService;
  emailSender: EmailSender | null;
  hmacSecret: string;
  google?: Pick<FirebaseGoogleVerifier, 'verifyFresh'>;
}
function required(): HttpError { return new HttpError(403, 'REAUTH_REQUIRED', 'Recent authentication is required'); }
function conflict(): HttpError { return new HttpError(409, 'STATE_CONFLICT', 'Identity state conflict'); }
function alreadyLinked(): HttpError { return new HttpError(409, 'IDENTITY_ALREADY_LINKED', 'Identity already linked'); }
function fresh(proof: VerifiedGoogleProof): boolean {
  const now = Math.floor(Date.now() / 1000);
  return proof.expiresAt > now && now - proof.authTime <= 300 && proof.authTime <= now + 30;
}

/** All protected writes use an actual shared user write and session fence.
 * Tickets are never trusted from a JWT, request body or mutable in-memory proof. */
export class StepUpService {
  constructor(private readonly options: StepUpOptions) {}
  private get users() { return getUserModel(this.options.connection); }
  private get sessions() { return getSessionModel(this.options.connection); }
  private get identities() { return getAuthIdentityModel(this.options.connection); }
  private get tickets() { return getReauthTicketModel(this.options.connection); }
  private get operations() { return getAuthOperationModel(this.options.connection); }

  async authenticate(raw: string | undefined): Promise<AccessTokenPayload> {
    if (!raw || raw.length > 16384 || !raw.startsWith('Bearer ')) throw new UnauthorizedError();
    if (this.options.connection.readyState !== 1) throw new ServiceUnavailableError();
    const claims = await verifyAccessToken(this.options.keyring, raw.slice(7).trim());
    if (!/^[a-f0-9]{24}$/.test(claims.sub) || !UUID.test(claims.sid)) throw new UnauthorizedError();
    await this.authority(claims);
    return claims;
  }

  private async authority(claims: AccessTokenPayload, session?: ClientSession) {
    const now = new Date();
    if (claims.exp <= Math.floor(now.getTime() / 1000)) throw new UnauthorizedError();
    const userId = new Types.ObjectId(claims.sub);
    const opts = session ? { session } : undefined;
    const user = await this.users.findOne({
      _id: userId, accountStatus: 'ACTIVE', sessionEpoch: claims.epoch,
      emailVerifiedAt: { $type: 'date' },
    }, null, opts).exec();
    if (!user?.emailNormalized) throw new UnauthorizedError();
    const active = await this.sessions.findOne({
      sessionId: claims.sid, userId, status: 'ACTIVE', epochAtIssue: claims.epoch,
      idleExpiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now },
    }, null, opts).exec();
    if (!active) throw new UnauthorizedError();
    // Credential hashes are not part of the general authorization context.
    // Only PASSWORD proof verification may retrieve an encoded credential.
    const factors = await this.identities.find({ userId }, { _id: 1, provider: 1, subject: 1 }, opts).exec();
    return { user, active, factors, email: user.emailNormalized };
  }

  private async checkAction(claims: AccessTokenPayload, state: Awaited<ReturnType<StepUpService['authority']>>,
    action: ReauthAction, target: string | null, method: ReauthMethod, session?: ClientSession) {
    if (!isValidReauthActionRule(action, target, method)) throw required();
    const factor = state.factors.find(x => x.provider === method);
    if (!factor || (method === 'PASSWORD' && factor.subject !== state.email)) throw required();
    if (method === 'PASSWORD' && !(await this.identities.exists({
      _id: factor._id, userId: state.user._id, provider: 'PASSWORD', subject: state.email,
      passwordHash: { $type: 'string', $ne: '' },
    }).session(session ?? null).exec())) throw required();
    if (action === 'LINK_GOOGLE' && state.factors.some(x => x.provider === 'FIREBASE_GOOGLE')) throw alreadyLinked();
    if (action === 'LINK_PASSWORD' && state.factors.some(x => x.provider === 'PASSWORD')) throw alreadyLinked();
    if (action === 'UNLINK_IDENTITY' && (state.factors.length < 2 || !state.factors.some(x => x.provider === target))) throw conflict();
    if (action === 'REVOKE_OTHER_SESSION') {
      if (!target || !UUID.test(target) || target === claims.sid ||
          !(await this.sessions.exists({ sessionId: target, userId: state.user._id }).session(session ?? null).exec())) throw new NotFoundError();
    }
    if (action === 'DELETE_ACCOUNT' && state.user.role === 'ADMIN') {
      if (await this.users.countDocuments({ role: 'ADMIN', accountStatus: 'ACTIVE' }).session(session ?? null).exec() <= 1) throw conflict();
    }
    return factor;
  }

  private async fence(claims: AccessTokenPayload, state: Awaited<ReturnType<StepUpService['authority']>>,
    session: ClientSession, identityChange = false, revoke = false) {
    await fenceAuthorizedMutation(this.options.connection, claims, session, null, {
      identityVersion: state.user.identityVersion, email: state.email,
    });
    // Stronger action-specific mutation stays owned by StepUpService.
    if (identityChange) {
      const changed = await this.users.updateOne({
        _id: state.user._id, accountStatus: 'ACTIVE', identityVersion: state.user.identityVersion,
        sessionEpoch: claims.epoch, emailNormalized: state.email, emailVerifiedAt: { $type: 'date' },
      }, { $inc: { identityVersion: 1, ...(revoke ? { sessionEpoch: 1 } : {}) } },
      { session, timestamps: false }).exec();
      if (changed.modifiedCount !== 1) throw conflict();
    }
  }

  private operationStatus(row: IAuthOperation): AccountOperationStatus {
    return { operationId: row.operationId, action: row.action, state: row.state, expiresAt: row.expiresAt.toISOString(),
      ...(row.resolvedAt ? { resolvedAt: row.resolvedAt.toISOString() } : {}) };
  }

  async reserveAccountOperation(claims: AccessTokenPayload, input: AccountOperationReserve, ip: string): Promise<AccountOperationStatus> {
    const parsed = AccountOperationReserveSchema.safeParse(input);
    if (!parsed.success) throw new InvalidInputError('Invalid operation target');
    await this.options.rateLimits.consumeOrThrow('AUTH_OP_RESERVE_IP', ip);
    await this.options.rateLimits.consumeOrThrow('AUTH_OP_RESERVE_USER', claims.sub);
    await this.options.rateLimits.consumeOrThrow('AUTH_OP_RESERVE_GLOBAL', 'GLOBAL');
    const operationId = randomUUID();
    return runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      await this.fence(claims, state, session);
      if (input.action === 'REVOKE_SESSION' &&
          !(await this.sessions.exists({ userId: state.user._id, sessionId: input.target }).session(session).exec())) throw new NotFoundError();
      if (input.action === 'UNLINK_IDENTITY' && (state.factors.length < 2 || !state.factors.some(f => f.provider === input.target))) throw conflict();
      if (input.action === 'CHANGE_PASSWORD' && !state.factors.some(f => f.provider === 'PASSWORD')) throw required();
      if (input.action === 'LINK_GOOGLE' && state.factors.some(f => f.provider === 'FIREBASE_GOOGLE')) throw alreadyLinked();
      if (input.action === 'LINK_PASSWORD_COMPLETE' && state.factors.some(f => f.provider === 'PASSWORD')) throw alreadyLinked();
      const now = new Date();
      // Expiry alone is not a receipt. This transaction explicitly fences
      // an expired reservation against any late transaction before replacement.
      await this.operations.updateMany({ userId: state.user._id, state: 'RESERVED', expiresAt: { $lte: now },
        $expr: { $lte: ['$expiresAt', '$NOW'] } }, {
        $set: { state: 'CANCELLED', resolvedAt: now, physicalDeleteAt: new Date(now.getTime() + 24 * 60 * 60_000) },
      }, { session }).exec();
      if (await this.operations.exists({ userId: state.user._id, state: 'RESERVED' }).session(session).exec()) throw conflict();
      if (await this.operations.countDocuments({ userId: state.user._id }).session(session).maxTimeMS(5000).exec() >= 100) throw conflict();
      const [row] = await this.operations.create([{
        operationId, userId: state.user._id, initiatingSessionId: claims.sid,
        action: input.action, ...(input.target === undefined ? {} : { target: input.target }),
        expectedSessionEpoch: claims.epoch, expectedIdentityVersion: state.user.identityVersion,
        state: 'RESERVED', reservedAt: now, expiresAt: new Date(now.getTime() + TTL),
      }], { session });
      if (!row) throw new ServiceUnavailableError('Operation reservation unavailable');
      return this.operationStatus(row);
    });
  }

  async readAccountOperation(claims: AccessTokenPayload, operationId: string, ip: string): Promise<AccountOperationStatus> {
    if (!UUID.test(operationId)) throw new NotFoundError();
    await this.options.rateLimits.consumeOrThrow('AUTH_OP_STATUS_IP', ip);
    await this.options.rateLimits.consumeOrThrow('AUTH_OP_STATUS_USER', claims.sub);
    return runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      const row = await this.operations.findOne({ operationId, userId: state.user._id }, null, { session }).exec();
      if (!row) throw new NotFoundError();
      return this.operationStatus(row);
    });
  }

  async cancelAccountOperation(claims: AccessTokenPayload, operationId: string, ip: string): Promise<AccountOperationStatus> {
    if (!UUID.test(operationId)) throw new NotFoundError();
    await this.options.rateLimits.consumeOrThrow('AUTH_OP_STATUS_IP', ip);
    await this.options.rateLimits.consumeOrThrow('AUTH_OP_STATUS_USER', claims.sub);
    return runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      await this.fence(claims, state, session);
      const now = new Date();
      const closed = await this.operations.findOneAndUpdate({ operationId, userId: state.user._id, state: 'RESERVED' },
        { $set: { state: 'CANCELLED', resolvedAt: now, physicalDeleteAt: new Date(now.getTime() + 24 * 60 * 60_000) } },
        { session, new: true }).exec();
      if (closed) return this.operationStatus(closed);
      const row = await this.operations.findOne({ operationId, userId: state.user._id }, null, { session }).exec();
      if (!row) throw new NotFoundError();
      if (row.state === 'RESERVED') throw conflict();
      return this.operationStatus(row);
    });
  }

  /** Called INSIDE the same transaction as the domain write and proof
   * consumption, after the live user/session fence. No receipt on rollback. */
  private async commitAccountOperation(claims: AccessTokenPayload, state: Awaited<ReturnType<StepUpService['authority']>>,
    session: ClientSession, action: AccountOperationAction, target: string | undefined, operationId: string | undefined) {
    if (!operationId) {
      // Compatibility only while no unresolved reservation exists. The
      // candidate rollout must enforce required IDs per migrated action.
      if (await this.operations.exists({ userId: state.user._id, state: 'RESERVED' }).session(session).exec()) throw conflict();
      return;
    }
    if (!UUID.test(operationId)) throw new InvalidInputError('Invalid operation identifier');
    const now = new Date();
    const changed = await this.operations.updateOne({
      operationId, userId: state.user._id, initiatingSessionId: claims.sid, action,
      ...(target === undefined ? { target: { $exists: false } } : { target }),
      state: 'RESERVED', expectedSessionEpoch: claims.epoch, expectedIdentityVersion: state.user.identityVersion,
      expiresAt: { $gt: now }, $expr: { $gt: ['$expiresAt', '$NOW'] },
    }, { $set: { state: 'COMMITTED', resolvedAt: now, physicalDeleteAt: new Date(now.getTime() + 24 * 60 * 60_000) } }, { session }).exec();
    if (changed.modifiedCount !== 1) throw conflict();
  }

  private digest(raw: string): string {
    if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) throw required();
    return computeDomainHmac(this.options.hmacSecret, ['REAUTH_TICKET_V1', raw]);
  }

  private async verifyGoogle(token: string): Promise<VerifiedGoogleProof> {
    if (!this.options.google) throw new HttpError(503, 'AUTH_PROVIDER_UNAVAILABLE', 'Google authentication is unavailable');
    try {
      const proof = await this.options.google.verifyFresh(token);
      if (!fresh(proof)) throw required();
      return proof;
    } catch (err) {
      if (err instanceof HttpError && err.statusCode === 503) throw err;
      throw required();
    }
  }

  async reauth(claims: AccessTokenPayload, input: ReauthRequest, ip: string) {
    const { connection, rateLimits, passwords } = this.options;
    await rateLimits.consumeOrThrow('REAUTH_IP', ip);
    await rateLimits.consumeOrThrow('REAUTH_USER', claims.sub);
    const target = input.target ?? null;
    const initial = await this.authority(claims);
    const factor = await this.checkAction(claims, initial, input.action, target, input.method);
    let googleProof: VerifiedGoogleProof | undefined;
    let provenCredentialHash: string | undefined;
    if (input.method === 'PASSWORD') {
      const credential = await this.identities.findOne({ _id: factor._id, userId: initial.user._id,
        provider: 'PASSWORD', subject: initial.email }, { passwordHash: 1 }).exec();
      if (!credential?.passwordHash) throw required();
      provenCredentialHash = credential.passwordHash;
      try {
        if (!(await passwords.verifyPassword(input.password, provenCredentialHash))) throw required();
      } catch (err) {
        if (err instanceof PasswordHashPolicyError) throw required();
        throw err;
      }
    } else {
      googleProof = await this.verifyGoogle(input.firebaseIdToken);
      if (googleProof.uid !== factor.subject) throw required();
    }
    const raw = randomBytes(32).toString('base64url');
    const ticketDigest = this.digest(raw);
    // One fixed expiry across retries. Never extend step-up on a retry.
    const expiresAt = new Date(Date.now() + TTL);
    await runAuthTransaction(connection, async session => {
      const state = await this.authority(claims, session);
      if (state.user.identityVersion !== initial.user.identityVersion || state.email !== initial.email ||
          expiresAt.getTime() <= Date.now() || (googleProof && !fresh(googleProof))) throw required();
      const current = await this.checkAction(claims, state, input.action, target, input.method, session);
      if (!current._id.equals(factor._id) || current.subject !== factor.subject) throw required();
      if (input.method === 'PASSWORD' && (!provenCredentialHash || !(await this.identities.exists({
        _id: current._id, userId: state.user._id, provider: 'PASSWORD', subject: state.email,
        passwordHash: provenCredentialHash,
      }).session(session).exec()))) throw required();
      await this.fence(claims, state, session);
      if (expiresAt.getTime() <= Date.now() || (googleProof && !fresh(googleProof))) throw required();
      await this.tickets.create([{
        ticketDigest, userId: state.user._id, sessionId: claims.sid, action: input.action,
        target, methodUsed: input.method, sessionEpochAtIssue: state.user.sessionEpoch,
        identityVersionAtIssue: state.user.identityVersion, expiresAt,
      }], { session });
    });
    return { reauthTicket: raw, expiresAt: expiresAt.toISOString() };
  }

  private async ticket(claims: AccessTokenPayload, raw: string, action: ReauthAction,
    target: string | null, session?: ClientSession) {
    const state = await this.authority(claims, session);
    const ticketDigest = this.digest(raw);
    const filter = {
      ticketDigest, userId: state.user._id, sessionId: claims.sid, action, target,
      sessionEpochAtIssue: claims.epoch, identityVersionAtIssue: state.user.identityVersion,
      consumedAt: { $exists: false }, expiresAt: { $gt: new Date() },
    };
    const ticket = await this.tickets.findOne(filter, null, session ? { session } : undefined).exec();
    if (!ticket) throw required();
    await this.checkAction(claims, state, action, target, ticket.methodUsed, session);
    return { state, ticket, filter, ticketDigest };
  }

  private async consume(context: Awaited<ReturnType<StepUpService['ticket']>>, session: ClientSession) {
    const consumed = await this.tickets.updateOne({
      ...context.filter, _id: context.ticket._id, methodUsed: context.ticket.methodUsed,
      expiresAt: { $gt: new Date() },
    }, { $set: { consumedAt: new Date() } }, { session }).exec();
    if (consumed.modifiedCount !== 1) throw required();
  }

  private async revokeAll(userId: Types.ObjectId, reason: string, session: ClientSession) {
    await this.sessions.updateMany({ userId, status: 'ACTIVE' }, {
      $set: { status: 'REVOKED', revokedAt: new Date(), revokedReason: reason },
      $unset: { currentRefreshDigest: 1 },
    }, { session }).exec();
  }

  private async audit(userId: Types.ObjectId, eventType: string, requestId: string, session: ClientSession) {
    await getSecurityAuditEventModel(this.options.connection).create([{
      eventId: randomUUID(), eventType, actorId: String(userId), targetId: String(userId),
      requestId, outcome: 'SUCCESS', at: new Date(),
    }], { session });
  }

  private profile(state: Awaited<ReturnType<StepUpService['authority']>>): UserIdentityProfile {
    const u = state.user;
    return {
      id: String(u._id), email: state.email, emailVerified: Boolean(u.emailVerifiedAt),
      displayName: u.displayName, role: u.role, accountStatus: u.accountStatus,
      linkedProviders: state.factors.map(f => f.provider), consentVersion: u.consentVersion,
      preferences: {
        language: u.preferences?.language, reducedMotion: u.preferences?.reducedMotion, timezone: u.preferences?.timezone,
      },
      ...(u.phoneVerifiedAt ? { phoneVerifiedAt: u.phoneVerifiedAt.toISOString() } : {}),
      ...(u.createdAt ? { createdAt: u.createdAt.toISOString() } : {}),
    };
  }

  async getProfile(claims: AccessTokenPayload) {
    return runAuthTransaction(this.options.connection, async session => this.profile(await this.authority(claims, session)));
  }

  async patchProfile(claims: AccessTokenPayload, input: PatchMeRequest, operationId?: string) {
    const displayName = input.displayName?.trim();
    if (input.displayName !== undefined && (!displayName || hasControlCharacters(input.displayName))) {
      throw new InvalidInputError('Invalid display name');
    }
    return runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      await this.fence(claims, state, session);
      await this.commitAccountOperation(claims, state, session, 'PATCH_PROFILE', undefined, operationId);
      // Build only explicitly allowed dotted paths; never spread client keys into a DB update.
      const changes: Record<string, string | boolean> = {};
      if (displayName !== undefined) changes.displayName = displayName;
      if (input.preferences?.language !== undefined) changes['preferences.language'] = input.preferences.language;
      if (input.preferences?.reducedMotion !== undefined) changes['preferences.reducedMotion'] = input.preferences.reducedMotion;
      if (input.preferences?.timezone !== undefined) changes['preferences.timezone'] = input.preferences.timezone;
      if (Object.keys(changes).length) await this.users.updateOne({ _id: state.user._id }, { $set: changes }, { session, runValidators: true }).exec();
      return this.profile(await this.authority(claims, session));
    });
  }

  async acceptConsent(claims: AccessTokenPayload, consentVersion: string,
    policy: { id: string; version: string }, requestId: string, operationId?: string) {
    if (consentVersion !== policy.version) throw new HttpError(400, 'CONSENT_REQUIRED', 'Current consent version is required');
    return runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      await this.fence(claims, state, session);
      await this.commitAccountOperation(claims, state, session, 'ACCEPT_CONSENT', undefined, operationId);
      const consentAt = new Date();
      const userId = String(state.user._id);
      await this.users.updateOne({ _id: state.user._id }, { $set: { consentVersion: policy.version, consentAt }, $inc: { consentExportRevision: 1 } }, { session }).exec();
      await getSecurityAuditEventModel(this.options.connection).create([{
        eventId: randomUUID(), eventType: 'CONSENT_ACCEPTED', actorId: userId, targetId: userId,
        requestId, outcome: 'SUCCESS', at: consentAt,
        metadata: { userId, policyId: policy.id, consentVersion: policy.version, consentAt },
      }], { session });
      return { consentVersion: policy.version, consentAt: consentAt.toISOString() };
    });
  }

  async listSessions(claims: AccessTokenPayload) {
    return runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      const now = new Date();
      const rows = await this.sessions.find({
        userId: state.user._id, status: 'ACTIVE', epochAtIssue: claims.epoch,
        idleExpiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now },
      }, { sessionId: 1, createdAt: 1, lastUsedAt: 1, approxDeviceLabel: 1 }, { session })
        .sort({ lastUsedAt: -1 }).limit(1001).exec();
      if (rows.length > 1000) throw new ServiceUnavailableError('Session list capacity exceeded');
      return { sessions: rows.map(row => ({
        id: row.sessionId, createdAt: row.createdAt.toISOString(), lastUsedAt: row.lastUsedAt.toISOString(),
        isCurrent: row.sessionId === claims.sid, ...(row.approxDeviceLabel ? { approxDeviceLabel: row.approxDeviceLabel } : {}),
      })) };
    });
  }

  async revokeDevice(claims: AccessTokenPayload, target: string, raw: string | undefined, requestId: string, operationId?: string): Promise<boolean> {
    if (!UUID.test(target)) throw new NotFoundError();
    const self = target === claims.sid;
    await runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      const owned = await this.sessions.exists({ sessionId: target, userId: state.user._id }).session(session).exec();
      // Ownership before ticket validation, with identical missing/foreign response.
      if (!owned) throw new NotFoundError();
      const proof = self ? undefined : await this.ticket(claims, raw ?? '', 'REVOKE_OTHER_SESSION', target, session);
      await this.fence(claims, state, session);
      await this.commitAccountOperation(claims, state, session, 'REVOKE_SESSION', target, operationId);
      if (proof) await this.consume(proof, session);
      await this.sessions.updateOne({ sessionId: target, userId: state.user._id, status: 'ACTIVE' }, {
        $set: { status: 'REVOKED', revokedAt: new Date(), revokedReason: 'DEVICE_REVOKED' },
        $unset: { currentRefreshDigest: 1 },
      }, { session }).exec();
      await getSecurityAuditEventModel(this.options.connection).create([{
        eventId: randomUUID(), eventType: 'DEVICE_REVOKED', actorId: String(state.user._id), targetId: target,
        requestId, outcome: 'SUCCESS', at: new Date(),
      }], { session });
    });
    return self;
  }

  async exportData(claims: AccessTokenPayload, ip: string) {
    await this.options.rateLimits.consumeOrThrow('DATA_EXPORT_IP', ip);
    await this.options.rateLimits.consumeOrThrow('DATA_EXPORT_USER', claims.sub);
    return runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      const userId = String(state.user._id);
      const records = await getSecurityAuditEventModel(this.options.connection).find({
        eventType: 'CONSENT_ACCEPTED', targetId: userId, 'metadata.userId': userId, outcome: 'SUCCESS',
      }, { eventId: 1, metadata: 1 }, { session }).sort({ at: 1, eventId: 1 }).limit(1001).exec();
      // Fail rather than silently truncate privacy history. Operator-assisted
      // complete export is a release requirement if this bounded path overflows.
      if (records.length > 1000) throw new ServiceUnavailableError('Complete export requires operator assistance');
      const consentHistory = records.map(record => {
        const m = ConsentAuditEventMetadataSchema.safeParse(record.metadata);
        if (!m.success || m.data.userId !== userId) throw new ServiceUnavailableError('Consent history unavailable');
        return { eventId: record.eventId, userId, policyId: m.data.policyId, consentVersion: m.data.consentVersion,
          consentAt: (m.data.consentAt instanceof Date ? m.data.consentAt : new Date(m.data.consentAt)).toISOString() };
      });
      return { identityProfile: this.profile(state), linkedProviderTypes: state.factors.map(f => f.provider),
        consentHistory, accountStatus: state.user.accountStatus, exportedAt: new Date().toISOString() };
    });
  }

  // Candidate export snapshots are invalidated (never silently truncated)
  // by a consent append, count change, profile change, session or identity change.
  private exportProfileDigest(profile: UserIdentityProfile): string {
    return computeDomainHmac(this.options.hmacSecret, ['ACCOUNT_EXPORT_PROFILE_V2',
      JSON.stringify({ ...profile, linkedProviders: [...profile.linkedProviders].sort() })]);
  }

  private consentExportFilter(userId: string) {
    return { eventType: 'CONSENT_ACCEPTED', targetId: userId, outcome: 'SUCCESS' as const };
  }

  async startAccountExport(claims: AccessTokenPayload, ip: string): Promise<AccountExportDescriptor> {
    await this.options.rateLimits.consumeOrThrow('DATA_EXPORT_IP', ip);
    await this.options.rateLimits.consumeOrThrow('DATA_EXPORT_USER', claims.sub);
    const exportId = randomUUID();
    return runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      await this.fence(claims, state, session);
      const snapshots = getAuthExportSnapshotModel(this.options.connection);
      const now = new Date();
      const current = await snapshots.findOne({ userId: state.user._id }, null, { session }).exec();
      if (current && current.expiresAt > now) throw conflict();
      if (current) await snapshots.deleteOne({ _id: current._id, expiresAt: { $lte: now } }, { session }).exec();
      const totalRecords = await getSecurityAuditEventModel(this.options.connection)
        .countDocuments(this.consentExportFilter(claims.sub)).session(session).maxTimeMS(5000).exec();
      if (totalRecords > 10000) throw new ServiceUnavailableError('Complete export requires operator assistance');
      const identityProfile = this.profile(state);
      const expiresAt = new Date(now.getTime() + 15 * 60_000);
      await snapshots.create([{
        exportId, userId: state.user._id, sessionId: claims.sid, epoch: claims.epoch,
        identityVersion: state.user.identityVersion, consentRevision: state.user.consentExportRevision ?? 0,
        profileDigest: this.exportProfileDigest(identityProfile), totalRecords, createdAt: now, expiresAt,
      }], { session });
      return { exportId, expiresAt: expiresAt.toISOString(), exportedAt: now.toISOString(), totalRecords,
        identityProfile, linkedProviderTypes: identityProfile.linkedProviders, accountStatus: 'ACTIVE' };
    });
  }

  async readAccountExportPage(claims: AccessTokenPayload, exportId: string, rawCursor: string | undefined, ip: string): Promise<AccountExportPage> {
    if (!UUID.test(exportId)) throw new NotFoundError();
    await this.options.rateLimits.consumeOrThrow('DATA_EXPORT_PAGE_IP', ip);
    await this.options.rateLimits.consumeOrThrow('DATA_EXPORT_PAGE_USER', claims.sub);
    return runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      const snapshot = await getAuthExportSnapshotModel(this.options.connection).findOne({
        exportId, userId: state.user._id, sessionId: claims.sid, epoch: claims.epoch,
        expiresAt: { $gt: new Date() },
      }, null, { session }).exec();
      if (!snapshot) throw new NotFoundError();
      if (snapshot.identityVersion !== state.user.identityVersion ||
          snapshot.consentRevision !== (state.user.consentExportRevision ?? 0) ||
          snapshot.profileDigest !== this.exportProfileDigest(this.profile(state))) throw conflict();
      const audit = getSecurityAuditEventModel(this.options.connection);
      const filter = this.consentExportFilter(claims.sub);
      if (await audit.countDocuments(filter).session(session).maxTimeMS(5000).exec() !== snapshot.totalRecords) throw conflict();
      const cursor = rawCursor ? decodeExportCursor(this.options.hmacSecret, exportId, claims.sub, claims.sid, rawCursor) : null;
      const offset = cursor?.offset ?? 0;
      if (offset > snapshot.totalRecords || (cursor && offset >= snapshot.totalRecords)) throw conflict();
      const records = await audit.find({ ...filter, ...(cursor ? { $or: [
        { at: { $gt: new Date(cursor.at) } },
        { at: new Date(cursor.at), eventId: { $gt: cursor.eventId } },
      ] } : {}) }, { eventId: 1, at: 1, actorId: 1, metadata: 1 }, { session, maxTimeMS: 5000 })
        .sort({ at: 1, eventId: 1 }).limit(100).exec();
      const expected = Math.min(100, snapshot.totalRecords - offset);
      if (records.length !== expected) throw conflict();
      const consentHistory = records.map(record => {
        const m = ConsentAuditEventMetadataSchema.safeParse(record.metadata);
        if (!m.success || m.data.userId !== claims.sub || record.actorId !== claims.sub ||
            record.eventId.length > 256 || !Number.isFinite(record.at.getTime())) throw new ServiceUnavailableError('Consent history unavailable');
        return { eventId: record.eventId, userId: claims.sub, policyId: m.data.policyId, consentVersion: m.data.consentVersion,
          consentAt: (m.data.consentAt instanceof Date ? m.data.consentAt : new Date(m.data.consentAt)).toISOString() };
      });
      const done = offset + consentHistory.length === snapshot.totalRecords;
      const last = records[records.length - 1];
      if (!done && !last) throw conflict();
      const data = { exportId, offset, totalRecords: snapshot.totalRecords, consentHistory, done,
        nextCursor: !done && last ? encodeExportCursor(this.options.hmacSecret, exportId, claims.sub, claims.sid,
          { at: last.at.toISOString(), eventId: last.eventId, offset: offset + records.length }) : null };
      if (Buffer.byteLength(JSON.stringify(data), 'utf8') > 250 * 1024) throw new ServiceUnavailableError('Export page exceeds capacity');
      return data;
    });
  }

  async cancelAccountExport(claims: AccessTokenPayload, exportId: string, ip: string): Promise<void> {
    if (!UUID.test(exportId)) throw new NotFoundError();
    await this.options.rateLimits.consumeOrThrow('DATA_EXPORT_PAGE_IP', ip);
    await this.options.rateLimits.consumeOrThrow('DATA_EXPORT_PAGE_USER', claims.sub);
    await runAuthTransaction(this.options.connection, async session => {
      const state = await this.authority(claims, session);
      await this.fence(claims, state, session);
      const result = await getAuthExportSnapshotModel(this.options.connection).deleteOne({
        exportId, userId: state.user._id, sessionId: claims.sid, epoch: claims.epoch,
      }, { session }).exec();
      if (result.deletedCount !== 1) throw new NotFoundError();
    });
  }

  async requestDeletion(claims: AccessTokenPayload, input: DeleteAccountRequest, requestId: string, operationId?: string) {
    if (input.confirmation !== 'DELETE MY ACCOUNT') throw new InvalidInputError('Explicit confirmation required');
    return runAuthTransaction(this.options.connection, async session => {
      const proof = await this.ticket(claims, input.reauthTicket, 'DELETE_ACCOUNT', null, session);
      const { state } = proof;
      if (state.user.role === 'ADMIN') {
        // All active-admin removals must contend on the same deterministic
        // first active administrator, not simply count from a snapshot.
        const admins = await this.users.find({ role: 'ADMIN', accountStatus: 'ACTIVE' },
          { _id: 1, updatedAt: 1 }, { session }).sort({ _id: 1 }).limit(2).exec();
        if (admins.length < 2) throw conflict();
        const anchor = admins[0]!;
        if (!anchor._id.equals(state.user._id)) {
          const locked = await this.users.updateOne({ _id: anchor._id, role: 'ADMIN', accountStatus: 'ACTIVE' },
            { $set: { updatedAt: new Date(Math.max(Date.now(), (anchor.updatedAt?.getTime() ?? 0) + 1)) } },
            { session, timestamps: false }).exec();
          if (locked.modifiedCount !== 1) throw conflict();
        }
      }
      await this.fence(claims, state, session, true, true);
      await this.commitAccountOperation(claims, state, session, 'DELETE_ACCOUNT', undefined, operationId);
      await this.consume(proof, session);
      const requestedAt = new Date();
      const changed = await this.users.updateOne({ _id: state.user._id, accountStatus: 'ACTIVE',
        sessionEpoch: claims.epoch + 1, identityVersion: state.user.identityVersion + 1 },
        { $set: { accountStatus: 'PENDING_DELETION' } }, { session }).exec();
      if (changed.modifiedCount !== 1) throw conflict();
      await this.revokeAll(state.user._id, 'ACCOUNT_DELETION', session);
      await getAuthExportSnapshotModel(this.options.connection).deleteMany({ userId: state.user._id }, { session }).exec();
      const userId = String(state.user._id);
      // Durable operator work marker: never remove UID/email ownership here.
      await getSecurityAuditEventModel(this.options.connection).create([{
        eventId: randomUUID(), eventType: 'ACCOUNT_DELETION_REQUESTED', actorId: userId, targetId: userId,
        requestId, outcome: 'SUCCESS', at: requestedAt,
        metadata: { firebaseCleanupRequired: state.factors.some(f => f.provider === 'FIREBASE_GOOGLE') },
      }], { session });
      return { status: 'PENDING_DELETION' as const, requestedAt: requestedAt.toISOString() };
    });
  }

  async changePassword(claims: AccessTokenPayload, input: PasswordChangeRequest, requestId: string, operationId?: string): Promise<void> {
    await this.ticket(claims, input.reauthTicket, 'CHANGE_PASSWORD', null);
    const passwordHash = await this.options.passwords.hashPassword(input.newPassword);
    await runAuthTransaction(this.options.connection, async session => {
      const ctx = await this.ticket(claims, input.reauthTicket, 'CHANGE_PASSWORD', null, session);
      await this.fence(claims, ctx.state, session, true, true);
      await this.commitAccountOperation(claims, ctx.state, session, 'CHANGE_PASSWORD', undefined, operationId);
      await this.consume(ctx, session);
      const result = await this.identities.updateOne({ userId: ctx.state.user._id, provider: 'PASSWORD',
        subject: ctx.state.email }, { $set: { passwordHash } }, { session }).exec();
      if (result.matchedCount !== 1) throw conflict();
      await this.revokeAll(ctx.state.user._id, 'PASSWORD_CHANGE', session);
      await this.audit(ctx.state.user._id, 'PASSWORD_CHANGED', requestId, session);
    });
  }

  async linkGoogle(claims: AccessTokenPayload, input: LinkGoogleRequest, requestId: string, operationId?: string) {
    await this.ticket(claims, input.reauthTicket, 'LINK_GOOGLE', null);
    const proof = await this.verifyGoogle(input.firebaseIdToken);
    return runAuthTransaction(this.options.connection, async session => {
      const ctx = await this.ticket(claims, input.reauthTicket, 'LINK_GOOGLE', null, session);
      if (!fresh(proof) || proof.email !== ctx.state.email) throw required();
      if (await this.identities.exists({ provider: 'FIREBASE_GOOGLE', subject: proof.uid }).session(session).exec()) throw alreadyLinked();
      await this.fence(claims, ctx.state, session, true);
      await this.commitAccountOperation(claims, ctx.state, session, 'LINK_GOOGLE', undefined, operationId);
      if (!fresh(proof)) throw required();
      await this.consume(ctx, session);
      const now = new Date();
      await this.identities.create([{ userId: ctx.state.user._id, provider: 'FIREBASE_GOOGLE',
        subject: proof.uid, linkedAt: now, lastUsedAt: now }], { session });
      await this.audit(ctx.state.user._id, 'GOOGLE_LINKED', requestId, session);
      return { provider: 'FIREBASE_GOOGLE' as const, linkedAt: now.toISOString() };
    });
  }

  private async linkBinding(claims: AccessTokenPayload, ticketValue: string): Promise<LinkBinding> {
    // Validate the action-bound capability, but do not propagate the returned
    // credential/ticket authorization context into the OTP subject builder.
    await this.ticket(claims, ticketValue, 'LINK_PASSWORD', null);
    const state = await this.authority(claims);
    const ticketDigest = this.digest(ticketValue);
    return { purpose: 'LINK_PASSWORD', emailNormalized: state.email, userId: state.user._id,
      sessionId: claims.sid, reauthTicketDigest: ticketDigest };
  }

  async startLinkPassword(claims: AccessTokenPayload, input: LinkPasswordStartRequest, ip: string): Promise<void> {
    const { otp, rateLimits, emailSender } = this.options;
    if (!emailSender) throw new ServiceUnavailableError('Email verification is unavailable');
    await rateLimits.consumeOrThrow('LINK_PASSWORD_IP', ip);
    await rateLimits.consumeOrThrow('LINK_PASSWORD_USER', claims.sub);
    const binding = await this.linkBinding(claims, input.reauthTicket);
    if (await this.operations.exists({ userId: binding.userId, state: 'RESERVED' }).exec()) throw conflict();
    const issued = await otp.issueChallenge(binding);
    // Check ticket/authority once more before external delivery. A subsequent
    // state change cannot authorize completion: ticket/version/OTP bind there.
    await this.ticket(claims, input.reauthTicket, 'LINK_PASSWORD', null);
    let accepted = false;
    try {
      accepted = (await emailSender.sendOtpEmail({ purpose: 'LINK_PASSWORD', toEmail: binding.emailNormalized,
        otpCode: issued.otpCode, correlationId: issued.challengeId, generation: issued.generation })).accepted;
    } catch { /* fail closed */ }
    const recorded = await otp.markDeliveryState(issued.challengeId, issued.generation, accepted ? 'ACCEPTED' : 'FAILED');
    if (!accepted || !recorded) throw new HttpError(503, 'AUTH_PROVIDER_UNAVAILABLE', 'Email verification is unavailable');
  }

  async linkPassword(claims: AccessTokenPayload, input: LinkPasswordRequest, requestId: string, operationId?: string) {
    const { connection, otp, hmacSecret, passwords } = this.options;
    const binding = await this.linkBinding(claims, input.reauthTicket);
    const challenge = await getVerificationChallengeModel(connection).findOne({
      purpose: 'LINK_PASSWORD', subjectDigest: computeSubjectDigest(hmacSecret, binding),
      userId: binding.userId, sessionId: binding.sessionId, reauthTicketDigest: binding.reauthTicketDigest,
      state: 'ISSUED', deliveryState: 'ACCEPTED', expiresAt: { $gt: new Date() },
    }).exec();
    if (!challenge) throw new OtpInvalidError();
    const proof: VerifiedOtpChallengeProof = await otp.claimAndVerifyAttempt(binding, challenge.challengeId, challenge.generation, input.emailCode);
    const passwordHash = await passwords.hashPassword(input.newPassword);
    return runAuthTransaction(connection, async session => {
      const ctx = await this.ticket(claims, input.reauthTicket, 'LINK_PASSWORD', null, session);
      await this.fence(claims, ctx.state, session, true);
      await this.commitAccountOperation(claims, ctx.state, session, 'LINK_PASSWORD_COMPLETE', undefined, operationId);
      await this.consume(ctx, session);
      await otp.consumeVerifiedChallenge(proof, session);
      const now = new Date();
      await this.identities.create([{ userId: ctx.state.user._id, provider: 'PASSWORD',
        subject: ctx.state.email, passwordHash, linkedAt: now, lastUsedAt: now }], { session });
      await this.audit(ctx.state.user._id, 'PASSWORD_LINKED', requestId, session);
      return { provider: 'PASSWORD' as const, linkedAt: now.toISOString() };
    });
  }

  async unlink(claims: AccessTokenPayload, provider: AuthProvider, input: UnlinkIdentityRequest, requestId: string, operationId?: string): Promise<void> {
    await runAuthTransaction(this.options.connection, async session => {
      const ctx = await this.ticket(claims, input.reauthTicket, 'UNLINK_IDENTITY', provider, session);
      await this.fence(claims, ctx.state, session, true, true);
      await this.commitAccountOperation(claims, ctx.state, session, 'UNLINK_IDENTITY', provider, operationId);
      await this.consume(ctx, session);
      const result = await this.identities.deleteOne({ userId: ctx.state.user._id, provider }, { session }).exec();
      if (result.deletedCount !== 1) throw conflict();
      await this.revokeAll(ctx.state.user._id, 'IDENTITY_UNLINK', session);
      await this.audit(ctx.state.user._id, 'IDENTITY_UNLINKED', requestId, session);
    });
  }
}
