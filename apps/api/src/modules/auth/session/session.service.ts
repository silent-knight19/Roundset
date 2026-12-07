import crypto from 'node:crypto';
import { Types, type Connection } from 'mongoose';
import { runAuthTransaction, AuthCommitUnconfirmedError } from '../transaction.js';
import { createSessionIndexReadiness, type SessionIndexReadiness } from './readiness.js';
import type { AppConfig } from '../../../config/env.js';
import { SessionKeyring } from './keyring.js';
import { replayAuditEvidenceFilter } from './replay-audit-evidence.js';
import {
  signAccessToken,
  verifyAccessToken,
  ACCESS_TOKEN_TTL_SECONDS,
} from './jwt.js';
import {
  createRefreshToken,
  parseRefreshToken,
  verifyRefreshTokenMac,
  computeRefreshDigest,
} from './refresh.js';
import {
  createCsrfToken,
  verifyCsrfRequest,
} from './csrf.js';
import {
  computeSessionLifetimes,
  computeRemainingCookieTtlSeconds,
  serializeRefreshCookie,
  serializeCsrfCookie,
  ADMIN_IDLE_TTL_SECONDS,
  CANDIDATE_IDLE_TTL_SECONDS,
} from './cookies.js';
import {
  getSessionModel,
  getUserModel,
  getSecurityAuditEventModel,
  type ISession,
  type IUser,
} from '../../identity/models/index.js';
import {
  UnauthorizedError,
  SessionReplayError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
} from '../../../core/errors.js';
import type {
  SessionResponse,
  AuthMetaResponse,
} from '@roundset/contracts';

export class SessionService {
  private readonly assertReady: () => Promise<void>;
  private readonly ownedReadiness?: SessionIndexReadiness;

  constructor(
    private readonly config: AppConfig,
    public readonly keyring: SessionKeyring,
    private readonly conn?: Connection,
    assertReady?: () => Promise<void>
  ) {
    // Test fixtures may inject a readiness boundary. Every non-test runtime
    // checks the identity indexes, independently of email/Google availability.
    if (!assertReady && config.NODE_ENV !== 'test') {
      this.ownedReadiness = createSessionIndexReadiness(this.conn ?? getSessionModel().db);
    }
    this.assertReady = assertReady ?? this.ownedReadiness ?? (async () => undefined);
  }

  public dispose(): void {
    this.ownedReadiness?.dispose();
  }

  private get sessionModel() {
    return getSessionModel(this.conn);
  }

  private get userModel() {
    return getUserModel(this.conn);
  }

  private get auditEventModel() {
    return getSecurityAuditEventModel(this.conn);
  }

  public getMeta(requestId: string): AuthMetaResponse {
    if (!this.config.POLICY_ID || !this.config.POLICY_CONSENT_VERSION) {
      throw new Error('Policy metadata configuration is missing');
    }

    return {
      data: {
        activePolicyId: this.config.POLICY_ID,
        activeConsentVersion: this.config.POLICY_CONSENT_VERSION,
        registrationMode: this.config.REGISTRATION_MODE,
      },
      meta: { requestId },
    };
  }

  public async rotateSession(options: {
    rawRefreshToken?: string;
    csrfHeader?: string;
    csrfCookie?: string;
    bearerToken?: string;
    isSecure?: boolean;
    requestId: string;
  }): Promise<{
    sessionResponse: SessionResponse;
    setCookieHeaders: [string, string];
  }> {
    await this.keyring.ensureInitialized();
    const { rawRefreshToken, csrfHeader, csrfCookie: incomingCsrfCookie, bearerToken, isSecure, requestId } = options;

    if (!rawRefreshToken) {
      throw new UnauthorizedError('Refresh token is required');
    }

    const parsed = parseRefreshToken(rawRefreshToken);
    if (!parsed) {
      throw new UnauthorizedError('Malformed refresh token');
    }

    // 1. Verify Refresh Token MAC. If invalid, reject immediately without revoking or auditing.
    if (!verifyRefreshTokenMac(this.keyring, parsed)) {
      throw new UnauthorizedError('Invalid refresh token MAC');
    }

    // 2. Verify CSRF Token (header matches cookie, valid MAC, and bound to parsed.sid)
    const isCsrfValid = verifyCsrfRequest(
      this.keyring,
      csrfHeader,
      incomingCsrfCookie,
      parsed.sid
    );
    if (!isCsrfValid) {
      throw new ForbiddenError('Invalid CSRF token');
    }

    // Reject conflicting valid credentials before any session read or mutation.
    if (bearerToken) await this.assertCookieBearerAgreement(bearerToken, parsed.sid);

    // 3. Compute Refresh Digest
    const digestKey = this.keyring.getRefreshDigestKey(parsed.kid);
    if (!digestKey) {
      throw new UnauthorizedError(`Unknown refresh digest key ID: ${parsed.kid}`);
    }
    const currentRefreshDigest = computeRefreshDigest(digestKey, rawRefreshToken);

    await this.assertReady();

    // 4. Retrieve session from database
    const session = await this.sessionModel.findOne({ sessionId: parsed.sid });
    if (!session) {
      throw new UnauthorizedError('Session not found');
    }

    // If session is already revoked or expired, fail closed without replay panic
    if (session.status !== 'ACTIVE') {
      throw new UnauthorizedError(`Session is ${session.status.toLowerCase()}`);
    }

    const observedAt = new Date();
    if (observedAt >= session.absoluteExpiresAt || observedAt >= session.idleExpiresAt) {
      throw new UnauthorizedError('Session has expired');
    }

    // 5. Retrieve user from database
    const user = await this.userModel.findById(session.userId);
    if (!user) {
      throw new UnauthorizedError('User not found');
    }

    if (user.accountStatus !== 'ACTIVE') {
      throw new UnauthorizedError(`User account is ${user.accountStatus.toLowerCase()}`);
    }

    if (user.sessionEpoch !== session.epochAtIssue) {
      throw new UnauthorizedError('Session epoch mismatch');
    }

    // Recheck expiry after the asynchronous principal lookup, before classifying anomalies.
    const classifiedAt = new Date();
    if (classifiedAt >= session.idleExpiresAt || classifiedAt >= session.absoluteExpiresAt) {
      throw new UnauthorizedError('Session has expired');
    }

    // A MAC-authenticated older generation must revoke the active family.
    if (session.generation > parsed.generation) {
      await this.rejectStaleRefresh(session, parsed.generation, requestId);
    }

    if (
      session.generation !== parsed.generation ||
      session.currentRefreshDigest !== currentRefreshDigest
    ) {
      await this.auditRefreshInconsistency(
        session,
        session.generation < parsed.generation ? 'FUTURE_GENERATION' : 'DIGEST_MISMATCH',
        requestId
      );
      throw new UnauthorizedError('Refresh token generation or digest mismatch');
    }

    // 7. Atomic Compare-And-Swap (CAS) to install single successor
    const nextGen = session.generation + 1;
    const { rawToken: nextRawToken, digest: nextDigest } = createRefreshToken(
      this.keyring,
      { sessionId: parsed.sid, generation: nextGen }
    );

    const isCandidate = user.role === 'CANDIDATE';
    const idleTtlSeconds = isCandidate
      ? CANDIDATE_IDLE_TTL_SECONDS
      : ADMIN_IDLE_TTL_SECONDS;

    // Re-sample after asynchronous principal lookup, just before the CAS.
    const now = new Date();
    if (now >= session.idleExpiresAt || now >= session.absoluteExpiresAt) throw new UnauthorizedError('Session has expired');
    const prospectiveIdle = new Date(now.getTime() + idleTtlSeconds * 1000);
    const newIdleExpiresAt =
      prospectiveIdle.getTime() > session.absoluteExpiresAt.getTime()
        ? session.absoluteExpiresAt
        : prospectiveIdle;

    const updatedSession = await this.sessionModel.findOneAndUpdate(
      {
        sessionId: parsed.sid,
        status: 'ACTIVE',
        generation: parsed.generation,
        currentRefreshDigest,
        epochAtIssue: user.sessionEpoch,
        idleExpiresAt: { $gt: now },
        absoluteExpiresAt: { $gt: now },
        // The server-side clock also fences delay after dispatch to MongoDB.
        $expr: { $and: [
          { $gt: ['$idleExpiresAt', '$$NOW'] },
          { $gt: ['$absoluteExpiresAt', '$$NOW'] },
        ] },
      },
      {
        $set: {
          generation: nextGen,
          currentRefreshDigest: nextDigest,
          idleExpiresAt: newIdleExpiresAt,
          lastUsedAt: now,
        },
      },
      { new: true }
    );

    if (!updatedSession) {
      // A concurrent winner may have advanced this session after our initial
      // read. Classify the losing request against durable state, not timing.
      // Never retry the rotation or issue a second successor.
      const latest = await this.sessionModel.findOne({ sessionId: parsed.sid });
      if (latest && latest.status === 'ACTIVE' &&
          String(latest.userId) === String(session.userId) &&
          latest.epochAtIssue === session.epochAtIssue &&
          latest.generation > parsed.generation) {
        const latestUser = await this.userModel.findById(latest.userId);
        if (latestUser?.accountStatus === 'ACTIVE' &&
            latestUser.sessionEpoch === latest.epochAtIssue &&
            new Date() < latest.idleExpiresAt && new Date() < latest.absoluteExpiresAt) {
          await this.rejectStaleRefresh(latest, parsed.generation, requestId);
        }
      }
      throw new UnauthorizedError('Concurrent refresh race or session state modified');
    }

    // Never issue credentials for an absolute lifetime that has already ended.
    if (new Date() >= session.absoluteExpiresAt || new Date() >= newIdleExpiresAt) {
      throw new UnauthorizedError('Session has expired');
    }

    // 8. Issue new signed Access JWT
    const accessToken = await signAccessToken(this.keyring, {
      userId: String(user._id),
      sessionId: parsed.sid,
      epoch: user.sessionEpoch,
    });

    // 9. Issue new session-bound CSRF token
    const nextCsrfToken = createCsrfToken(this.keyring, {
      sessionId: parsed.sid,
    });

    // 10. Compute remaining cookie lifetime aligned with session idle bounded by absolute expiry
    const remainingSeconds = computeRemainingCookieTtlSeconds(
      newIdleExpiresAt,
      session.absoluteExpiresAt,
      new Date()
    );
    if (remainingSeconds <= 0) throw new UnauthorizedError('Session has expired');

    const cookieOptions = {
      isSecure,
      isProduction: this.config.NODE_ENV === 'production',
    };

    const refreshCookie = serializeRefreshCookie(
      nextRawToken,
      remainingSeconds,
      cookieOptions
    );
    const csrfCookie = serializeCsrfCookie(
      nextCsrfToken,
      remainingSeconds,
      cookieOptions
    );

    const sessionResponse: SessionResponse = {
      data: {
        accessToken,
        tokenType: 'Bearer',
        expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
        user: {
          id: String(user._id),
          email: user.emailNormalized ?? '',
          emailVerified: Boolean(user.emailVerifiedAt),
          displayName: user.displayName,
          role: user.role,
          accountStatus: user.accountStatus,
        },
        session: {
          id: parsed.sid,
          expiresAt: newIdleExpiresAt.toISOString(),
        },
      },
      meta: { requestId },
    };

    return {
      sessionResponse,
      setCookieHeaders: [refreshCookie, csrfCookie],
    };
  }

  /** At most one immutable anomaly event per observed generation and reason.
   * No credentials, digests or attacker-supplied generation enter audit storage.
   */
  private async auditRefreshInconsistency(
    session: ISession,
    reasonCode: 'FUTURE_GENERATION' | 'DIGEST_MISMATCH',
    requestId: string
  ): Promise<void> {
    try {
      await this.auditEventModel.create({
        eventId: 'session-inconsistency:' + session.sessionId + ':' + session.generation + ':' + reasonCode,
        eventType: 'SESSION_REFRESH_INCONSISTENCY',
        actorId: String(session.userId),
        targetId: session.sessionId,
        requestId,
        outcome: 'FAILURE',
        reasonCode,
        at: new Date(),
        metadata: { currentGeneration: session.generation },
      });
    } catch (error) {
      // The deterministic ID bounds repeated reports of the same anomaly.
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) return;
      throw new ServiceUnavailableError('Security audit unavailable');
    }
  }

  /**
   * Called only after refresh MAC, CSRF, principal and epoch validation.
   * Only the request that actually revokes the still-active family writes
   * the replay audit. A concurrent logout/revocation/expiry is a normal 401.
   */
  private async rejectStaleRefresh(
    session: ISession,
    tokenGeneration: number,
    requestId: string
  ): Promise<never> {
    const at = new Date();
    const revoked = await this.sessionModel.findOneAndUpdate(
      {
        sessionId: session.sessionId,
        userId: session.userId,
        status: 'ACTIVE',
        epochAtIssue: session.epochAtIssue,
        generation: { $gt: tokenGeneration },
        idleExpiresAt: { $gt: at },
        absoluteExpiresAt: { $gt: at },
        $expr: { $and: [
          { $gt: ['$idleExpiresAt', '$$NOW'] },
          { $gt: ['$absoluteExpiresAt', '$$NOW'] },
        ] },
      },
      {
        $set: {
          status: 'REVOKED',
          revokedAt: at,
          revokedReason: 'SESSION_REPLAY_DETECTED',
          replayAuditState: 'PENDING',
        },
        $unset: { physicalDeleteAt: 1, currentRefreshDigest: 1, approxDeviceLabel: 1, replayAuditConfirmedAt: 1 },
      },
      { new: true, writeConcern: { w: 'majority' } }
    );
    if (!revoked) {
      throw new UnauthorizedError('Session state modified');
    }

    // Use the winning revocation post-image, not the earlier read: another
    // valid rotation can advance the generation before this conditional write.
    if (!(revoked.revokedAt instanceof Date) || !Number.isFinite(revoked.revokedAt.getTime())) {
      throw new ServiceUnavailableError('Session revoked; security audit unavailable');
    }
    try {
      await this.auditEventModel.create({
        eventId: this.replayAuditId(session.sessionId),
        eventType: 'SESSION_REPLAY_DETECTED',
        actorId: String(session.userId),
        targetId: session.sessionId,
        requestId,
        outcome: 'FAILURE',
        reasonCode: 'STALE_GENERATION_REPLAY',
        at: revoked.revokedAt,
        metadata: { tokenGeneration, currentGeneration: revoked.generation },
      });
    } catch {
      // Do not roll back a revocation because audit storage is unavailable.
      // The durable revokedReason/revokedAt marker allows later reconciliation.
      throw new ServiceUnavailableError('Session revoked; security audit unavailable');
    }

    try { await this.confirmReplayHold(revoked); }
    catch { throw new ServiceUnavailableError('Session revoked; security audit hold release unavailable'); }
    throw new SessionReplayError('Session replay detected');
  }

  /** No TTL release on unconfirmed audit, ambiguous CAS, or missing marker.
   * Logical expiry and terminal revocation remain unchanged. */
  private async confirmReplayHold(marker: ISession): Promise<void> {
    const evidence = replayAuditEvidenceFilter(marker);
    const majority = { readConcern: { level: 'majority' as const }, readPreference: 'primary' as const };
    if (!evidence || !(await this.auditEventModel.findOne(evidence, { _id: 1 }, majority).exec())) {
      throw new ServiceUnavailableError('Security audit reconciliation unavailable');
    }
    const identity = {
      sessionId: marker.sessionId, userId: marker.userId, status: 'REVOKED' as const,
      revokedReason: 'SESSION_REPLAY_DETECTED', revokedAt: marker.revokedAt,
      generation: marker.generation,
    };
    try {
      const result = await this.sessionModel.updateOne({ ...identity, replayAuditState: 'PENDING' }, {
        $set: { replayAuditState: 'CONFIRMED', physicalDeleteAt: marker.absoluteExpiresAt },
        $currentDate: { replayAuditConfirmedAt: true },
      }, { writeConcern: { w: 'majority' } }).exec();
      if (result.modifiedCount === 1) return;
    } catch {
      // Never repeat a potentially committed release; resolve by read only.
    }
    const current = await this.sessionModel.findOne({
      ...identity, replayAuditState: 'CONFIRMED', physicalDeleteAt: marker.absoluteExpiresAt,
      replayAuditConfirmedAt: { $type: 'date' },
    }, { _id: 1 }, majority).exec();
    if (!current) throw new ServiceUnavailableError('Security audit hold release unconfirmed');
  }

  private replayAuditId(sessionId: string): string {
    return 'session-replay:' + sessionId;
  }

  /** Trusted operator-only recovery. Never mount as an HTTP route.
   * Invoke after the original operation has settled. Pending evidence has no physical TTL.
   * Existing legacy records and concurrent recovery attempts are idempotent.
   */
  public async reconcileReplayAuditForSession(sessionId: string, requestId: string): Promise<void> {
    await this.assertReady();
    const majority = { readConcern: { level: 'majority' as const }, readPreference: 'primary' as const };
    const session = await this.sessionModel.findOne({
      sessionId, status: 'REVOKED', revokedReason: 'SESSION_REPLAY_DETECTED',
    }, null, majority).exec();
    if (!session || session.status !== 'REVOKED' || session.revokedReason !== 'SESSION_REPLAY_DETECTED' || !session.revokedAt) {
      throw new NotFoundError('Replay revocation marker not found');
    }
    const filter = replayAuditEvidenceFilter(session);
    if (!filter) throw new NotFoundError('Replay revocation marker not found');
    const persisted = () => this.auditEventModel.findOne(filter, { _id: 1 }, majority).exec();
    try {
      // Legacy records used random event IDs. Only durable visibility confirms
      // completion, including when the deterministic insert races or times out.
      if (!(await persisted())) await this.auditEventModel.create({
        eventId: this.replayAuditId(session.sessionId),
        eventType: 'SESSION_REPLAY_DETECTED',
        actorId: String(session.userId), targetId: session.sessionId,
        requestId, outcome: 'FAILURE', reasonCode: 'STALE_GENERATION_REPLAY',
        at: session.revokedAt,
        metadata: { currentGeneration: session.generation, reconciled: true },
      });
    } catch {
      // A write may have committed even when its acknowledgement was lost.
      // Reconcile by read only, never repeat the insert here.
    }
    try {
      if (session.replayAuditState === 'CONFIRMED') {
        if (await persisted()) return;
      } else {
        await this.confirmReplayHold(session);
        return;
      }
    } catch {
      // Unconfirmed audit durability or hold release is not successful recovery.
    }
    throw new ServiceUnavailableError('Security audit reconciliation unavailable');
  }

  private async assertCookieBearerAgreement(
    bearerToken: string, sid: string, mismatchMessage = 'Cookie and Bearer session mismatch'
  ): Promise<void> {
    let bearer;
    try { bearer = await verifyAccessToken(this.keyring, bearerToken); }
    catch (error) {
      if (error instanceof UnauthorizedError) return; // Invalid/expired bearer cannot establish a second identity.
      throw error;
    }
    if (bearer.exp <= Math.floor(Date.now() / 1000)) return;
    if (bearer.sid !== sid) throw new ForbiddenError(mismatchMessage);
  }

  public async logout(options: {
    rawRefreshToken?: string;
    csrfHeader?: string;
    csrfCookie?: string;
    bearerToken?: string;
    isSecure?: boolean;
    requestId: string;
  }): Promise<{ clearCookies: boolean }> {
    await this.keyring.ensureInitialized();
    const { rawRefreshToken, csrfHeader, csrfCookie, bearerToken } = options;

    let targetSessionId: string | null = null;

    if (rawRefreshToken) {
      const parsed = parseRefreshToken(rawRefreshToken);
      if (!parsed || !verifyRefreshTokenMac(this.keyring, parsed)) {
        throw new UnauthorizedError('Invalid refresh token');
      }

      const isCsrfValid = verifyCsrfRequest(
        this.keyring,
        csrfHeader,
        csrfCookie,
        parsed.sid
      );
      if (!isCsrfValid) {
        throw new ForbiddenError('Invalid CSRF token for logout');
      }

      targetSessionId = parsed.sid;

      // Use identical expiry/credential agreement semantics for cookie-primary operations.
      if (bearerToken) await this.assertCookieBearerAgreement(bearerToken, targetSessionId, 'Logout credential and session mismatch');
    } else if (bearerToken) {
      // JWT clock tolerance must not authorize an already expired Bearer-only logout.
      const bearerPayload = await verifyAccessToken(this.keyring, bearerToken);
      if (bearerPayload.exp <= Math.floor(Date.now() / 1000)) throw new UnauthorizedError('Access token has expired');
      targetSessionId = bearerPayload.sid;
    } else {
      throw new UnauthorizedError('Authentication credentials required for logout');
    }

    // The readiness check depends only on MongoDB/indexes, never a provider or step-up.
    await this.assertReady();
    // Revoke target session only if currently ACTIVE to preserve terminal status and revokedReason
    const session = await this.sessionModel.findOne({ sessionId: targetSessionId });
    if (!session) {
      // Nonexistent target session returns 404
      throw new NotFoundError('Session not found');
    }

    if (session.status === 'ACTIVE') {
      await this.sessionModel.updateOne(
        { sessionId: targetSessionId, status: 'ACTIVE' },
        {
          $set: {
            status: 'REVOKED',
            revokedAt: new Date(),
            revokedReason: 'USER_LOGOUT',
          },
        }
      );
    }

    return { clearCookies: Boolean(rawRefreshToken) };
  }

  public async logoutAll(options: {
    bearerToken?: string;
    requestId: string;
  }): Promise<void> {
    await this.keyring.ensureInitialized();
    const { bearerToken } = options;

    if (!bearerToken) {
      throw new UnauthorizedError('Bearer access token required for logout-all');
    }

    const payload = await verifyAccessToken(this.keyring, bearerToken);
    await this.assertReady();
    const connection = this.conn ?? this.sessionModel.db;
    if (!connection || typeof connection.startSession !== 'function') {
      throw new ServiceUnavailableError('Database transactions are not available');
    }
    try {
      await runAuthTransaction(connection, async clientSession => {
        const user = await this.userModel.findById(payload.sub, null, { session: clientSession });
        if (!user || user.accountStatus !== 'ACTIVE' || user.sessionEpoch !== payload.epoch) {
          throw new UnauthorizedError('User or session epoch is invalid');
        }
        const now = new Date();
        if (payload.exp <= Math.floor(now.getTime() / 1000)) throw new UnauthorizedError('Access token has expired');
        // Fence the initiating session against logout/replay before the shared user epoch write.
        const fenceResult = await this.sessionModel.updateOne({
          sessionId: payload.sid, userId: user._id, status: 'ACTIVE', epochAtIssue: payload.epoch,
          idleExpiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now },
        }, { $set: { status: 'REVOKED', revokedAt: now, revokedReason: 'LOGOUT_ALL' },
          $unset: { currentRefreshDigest: 1 } }, { session: clientSession });
        if (fenceResult.matchedCount !== 1) throw new UnauthorizedError('Session is not active or write-fence rejected');
        const updateResult = await this.userModel.updateOne({
          _id: user._id, sessionEpoch: payload.epoch, accountStatus: 'ACTIVE',
        }, { $inc: { sessionEpoch: 1 } }, { session: clientSession });
        if (updateResult.modifiedCount !== 1) throw new UnauthorizedError('Concurrent update or session epoch mismatch');
        await this.sessionModel.updateMany({ userId: user._id, status: 'ACTIVE' }, {
          $set: { status: 'REVOKED', revokedAt: now, revokedReason: 'LOGOUT_ALL' },
          $unset: { currentRefreshDigest: 1 },
        }, { session: clientSession });
      });
    } catch (error) {
      // Only an ambiguous commit permits reconciliation. Never replay the mutation.
      if (error instanceof AuthCommitUnconfirmedError && /^[a-f0-9]{24}$/i.test(payload.sub) &&
          await this.reconcileLogoutAllCommit(new Types.ObjectId(payload.sub), payload.sid, payload.epoch)) return;
      throw error;
    }
  }

  private async reconcileLogoutAllCommit(
    userId: Types.ObjectId,
    sessionId: string,
    originalEpoch: number
  ): Promise<boolean> {
    try {
      // The three predicates are monotonic under approved auth mutations:
      // epochs only increase, revocation is terminal, and old epochs cannot issue sessions.
      // Do not equate local primary visibility after a lost commit ack with durability.
      const majority = { readConcern: { level: 'majority' as const }, readPreference: 'primary' as const };
      const freshUser = await this.userModel.findById(userId, null, majority);
      if (!freshUser || freshUser.sessionEpoch < originalEpoch + 1) {
        return false;
      }

      const initiatingSession = await this.sessionModel.findOne({ sessionId }, null, majority);
      if (
        !initiatingSession ||
        String(initiatingSession.userId) !== String(userId) ||
        initiatingSession.epochAtIssue !== originalEpoch ||
        initiatingSession.status !== 'REVOKED' ||
        initiatingSession.revokedReason !== 'LOGOUT_ALL'
      ) {
        return false;
      }

      const activeRemainingSessions = await this.sessionModel.countDocuments({
        userId,
        status: 'ACTIVE',
        epochAtIssue: { $lte: originalEpoch },
      }, majority);

      if (activeRemainingSessions > 0) {
        return false;
      }

      return true;
    } catch {
      return false;
    }
  }

  /**
   * Test fixture generator for creating a valid persistent user + active session.
   * R6: Strictly forbidden in production environments.
   */
  public async createSessionFixture(params: {
    userId?: Types.ObjectId;
    role?: 'CANDIDATE' | 'ADMIN';
    emailNormalized?: string;
    accountStatus?: 'ACTIVE' | 'SUSPENDED' | 'PENDING_DELETION' | 'DELETED';
    sessionEpoch?: number;
    sessionId?: string;
    now?: Date;
  }): Promise<{
    user: IUser;
    session: ISession;
    accessToken: string;
    rawRefreshToken: string;
    csrfToken: string;
    setCookieHeaders: [string, string];
  }> {
    if (this.config.NODE_ENV === 'production') {
      throw new Error('createSessionFixture is strictly prohibited in production environment');
    }
    await this.keyring.ensureInitialized();
    const now = params.now ?? new Date();
    const role = params.role ?? 'CANDIDATE';
    const email = params.emailNormalized ?? `user_${crypto.randomUUID().slice(0, 8)}@example.com`;
    const sessionEpoch = params.sessionEpoch ?? 1;

    let user: IUser | null = null;
    if (params.userId) {
      user = await this.userModel.findById(params.userId);
    }
    if (!user) {
      user = await this.userModel.create({
        emailNormalized: email,
        emailVerifiedAt: now,
        displayName: 'Test User',
        role,
        accountStatus: params.accountStatus ?? 'ACTIVE',
        sessionEpoch,
        identityVersion: 1,
        preferences: { language: 'en', reducedMotion: false, timezone: 'UTC' },
        consentVersion: this.config.POLICY_CONSENT_VERSION,
        consentAt: now,
      });
    }

    const sessionId = params.sessionId ?? crypto.randomUUID();
    const { rawToken: rawRefreshToken, digest } = createRefreshToken(this.keyring, {
      sessionId,
      generation: 1,
    });

    const lifetimes = computeSessionLifetimes(role, now);

    const session = await this.sessionModel.create({
      sessionId,
      userId: user._id,
      status: 'ACTIVE',
      generation: 1,
      currentRefreshDigest: digest,
      epochAtIssue: sessionEpoch,
      createdAt: now,
      lastUsedAt: now,
      idleExpiresAt: lifetimes.idleExpiresAt,
      absoluteExpiresAt: lifetimes.absoluteExpiresAt,
    });

    const accessToken = await signAccessToken(this.keyring, {
      userId: String(user._id),
      sessionId,
      epoch: sessionEpoch,
    });

    const csrfToken = createCsrfToken(this.keyring, { sessionId });
    const remainingSeconds = computeRemainingCookieTtlSeconds(
      lifetimes.idleExpiresAt,
      lifetimes.absoluteExpiresAt,
      now
    );

    const cookieOptions = {
      isSecure: false,
      isProduction: false,
    };

    const refreshCookie = serializeRefreshCookie(rawRefreshToken, remainingSeconds, cookieOptions);
    const csrfCookie = serializeCsrfCookie(csrfToken, remainingSeconds, cookieOptions);

    return {
      user,
      session,
      accessToken,
      rawRefreshToken,
      csrfToken,
      setCookieHeaders: [refreshCookie, csrfCookie],
    };
  }
}
