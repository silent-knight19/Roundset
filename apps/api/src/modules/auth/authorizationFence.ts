import { Types, type ClientSession, type Connection } from 'mongoose';
import { HttpError, ServiceUnavailableError, UnauthorizedError } from '../../core/errors.js';
import { getUserModel, getSessionModel, getSecurityAuditEventModel } from '../identity/models/index.js';
import type { AccessTokenPayload } from './session/types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RequiredConsent {
  readonly policyId: string;
  readonly version: string;
}

interface ExpectedIdentity {
  readonly identityVersion: number;
  readonly email: string;
}

function assertClaims(claims: AccessTokenPayload): void {
  if (!claims || !/^[a-f0-9]{24}$/.test(claims.sub) || !UUID.test(claims.sid) ||
      !Number.isSafeInteger(claims.epoch) || claims.epoch < 1 ||
      !Number.isFinite(claims.exp) || claims.exp <= Math.floor(Date.now() / 1000)) {
    throw new UnauthorizedError();
  }
}

function consentRequired(): HttpError {
  return new HttpError(403, 'CONSENT_REQUIRED', 'Current consent is required');
}

function conflict(): HttpError {
  return new HttpError(409, 'STATE_CONFLICT', 'Identity state conflict');
}

/**
 * For trusted server callers holding cryptographically verified access claims.
 * Never pass claims, expected identity or required consent from a request DTO.
 * Requires a live transaction on the supplied connection; the caller owns all
 * commit/abort/retry decisions and MUST abort on any rejection. A successful
 * return is not a commit receipt and is not authorization for external egress.
 * null explicitly means no additional consent prerequisite (P2 account actions).
 * This checks existing P2 consent only, not provider-specific egress consent.
 */
export async function fenceAuthorizedMutation(
  connection: Connection,
  claims: AccessTokenPayload,
  session: ClientSession,
  requiredConsent: RequiredConsent | null,
  expectedIdentity?: ExpectedIdentity,
): Promise<void> {
  assertClaims(claims);
  if (!session?.inTransaction() || connection.readyState !== 1) {
    throw new ServiceUnavailableError('Active authorization transaction required');
  }
  if (requiredConsent !== null && (!requiredConsent ||
      typeof requiredConsent.policyId !== 'string' || !requiredConsent.policyId.trim() ||
      typeof requiredConsent.version !== 'string' || !requiredConsent.version.trim())) {
    throw consentRequired();
  }

  const users = getUserModel(connection);
  const sessions = getSessionModel(connection);
  const userId = new Types.ObjectId(claims.sub);
  const user = await users.findOne({
    _id: userId, accountStatus: 'ACTIVE', sessionEpoch: claims.epoch,
    emailVerifiedAt: { $type: 'date' },
  }, null, { session }).exec();
  if (!user?.emailNormalized) throw new UnauthorizedError();
  if (expectedIdentity && (user.identityVersion !== expectedIdentity.identityVersion ||
      user.emailNormalized !== expectedIdentity.email)) throw conflict();

  const now = new Date();
  const active = await sessions.findOne({
    sessionId: claims.sid, userId, status: 'ACTIVE', epochAtIssue: claims.epoch,
    idleExpiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now },
  }, null, { session }).exec();
  if (!active) throw new UnauthorizedError();

  if (requiredConsent !== null) {
    if (user.consentVersion !== requiredConsent.version ||
        !(user.consentAt instanceof Date) || !Number.isFinite(user.consentAt.getTime()) ||
        user.consentAt.getTime() > now.getTime()) throw consentRequired();
    const receipt = await getSecurityAuditEventModel(connection).exists({
      eventType: 'CONSENT_ACCEPTED', targetId: claims.sub, outcome: 'SUCCESS',
      'metadata.userId': claims.sub, 'metadata.policyId': requiredConsent.policyId,
      'metadata.consentVersion': requiredConsent.version,
      'metadata.consentAt': { $in: [user.consentAt, user.consentAt.toISOString()] },
    }).session(session).exec();
    if (!receipt) throw consentRequired();
  }

  assertClaims(claims);
  // A real write, not a snapshot check or a potentially optimized no-op.
  // Account status, identity changes and consent updates contend on this row.
  const userWrite = await users.updateOne({
    _id: userId, accountStatus: 'ACTIVE', identityVersion: user.identityVersion,
    sessionEpoch: claims.epoch, emailNormalized: user.emailNormalized,
    emailVerifiedAt: { $type: 'date' },
    ...(requiredConsent !== null ? { consentVersion: requiredConsent.version, consentAt: user.consentAt } : {}),
  }, {
    $set: { updatedAt: new Date(Math.max(Date.now(), (user.updatedAt?.getTime() ?? 0) + 1)) },
  }, { session, timestamps: false }).exec();
  if (userWrite.modifiedCount !== 1) throw conflict();

  assertClaims(claims);
  const sessionNow = new Date();
  const sessionWrite = await sessions.updateOne({
    sessionId: claims.sid, userId, status: 'ACTIVE', epochAtIssue: claims.epoch,
    idleExpiresAt: { $gt: sessionNow }, absoluteExpiresAt: { $gt: sessionNow },
  }, {
    $set: { lastUsedAt: new Date(Math.max(sessionNow.getTime(), active.lastUsedAt.getTime() + 1)) },
  }, { session }).exec();
  if (sessionWrite.modifiedCount !== 1) throw new UnauthorizedError();
}
