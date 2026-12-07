import type { ClientSession, Connection } from 'mongoose';
import { getSecurityAuditEventModel, getSessionModel } from '../identity/models/index.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import type { PrivateAuthoritySnapshot } from '../ai/privateAdmission.js';
import { GROQ_MODEL_ID } from '../ai/providers/groqProtocol.js';
import { SanitizedAiError } from '../ai/contracts.js';
import { Types } from 'mongoose';

/** Explicit synthetic grant receipt, distinct from P2 terms acceptance.
 * This is ONLY an isolated fixture authority. No production policy inference
 * or new collection/consent contract is introduced. Runtime already holds the
 * actual P2 user/session write fence in this same transaction. */
export function fixtureProviderAuthority(connection: Connection, policyRevision: string, policyId: string) {
  return async (claims: AccessTokenPayload, tx: ClientSession): Promise<PrivateAuthoritySnapshot> => {
    const denied = () => new SanitizedAiError('AI_PRIVACY_INELIGIBLE', 'Fixture provider consent unavailable');
    if (process.env.NODE_ENV !== 'test' || connection.name !== 'roundset_test' || connection.host !== '127.0.0.1' ||
        !tx.inTransaction() || !policyId.startsWith('fixture-provider-') || !policyRevision) throw denied();
    const grants = await getSecurityAuditEventModel(connection).find({ eventType: 'FIXTURE_PROVIDER_CONSENT_GRANTED',
      targetId: claims.sub, outcome: 'SUCCESS', 'metadata.userId': claims.sub, 'metadata.policyId': policyId,
      'metadata.consentVersion': policyRevision, 'metadata.allowedClasses': ['USER_TRANSCRIPT'] }, null, { session: tx }).limit(2).exec();
    const revoked = await getSecurityAuditEventModel(connection).exists({ eventType: 'FIXTURE_PROVIDER_CONSENT_WITHDRAWN',
      targetId: claims.sub, outcome: 'SUCCESS', 'metadata.policyId': policyId, 'metadata.consentVersion': policyRevision }).session(tx).exec();
    const event = grants[0];
    const session = await getSessionModel(connection).findOne({ userId: new Types.ObjectId(claims.sub),
      sessionId: claims.sid, epochAtIssue: claims.epoch, status: 'ACTIVE',
      idleExpiresAt: { $gt: new Date() }, absoluteExpiresAt: { $gt: new Date() } }, null, { session: tx }).exec();
    if (grants.length !== 1 || !event || revoked || !session) throw denied();
    return { userId: claims.sub, sessionId: claims.sid, sessionEpoch: claims.epoch,
      accountActive: true, sessionActive: true, tokenExpiresAt: claims.exp * 1000,
      sessionExpiresAt: Math.min(session.idleExpiresAt.getTime(), session.absoluteExpiresAt.getTime()),
      providerConsent: { provider: 'GROQ', modelId: GROQ_MODEL_ID, policyRevision,
        consentRevision: event.eventId, allowedClasses: ['USER_TRANSCRIPT'], withdrawn: false } };
  };
}
