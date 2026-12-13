import { randomUUID } from 'node:crypto';
import { Types, type Connection } from 'mongoose';
import {
  getUserModel, getSessionModel, getAuthIdentityModel, getSecurityAuditEventModel,
  getVerificationChallengeModel, getReauthTicketModel, getPendingRegistrationModel,
  getRegistrationAllowlistModel, verifyIdentityIndexes,
} from '../../identity/models/index.js';
import { HttpError, ServiceUnavailableError } from '../../../core/errors.js';
import { runAuthTransaction } from '../transaction.js';
import { replayAuditEvidenceFilter } from '../session/replay-audit-evidence.js';
import { inventoryPurgeDomains, assertNoUnhandledAccountData } from './purge-domain-guard.js';
import { getProcessingConsentModel } from './processing-grant.service.js';

const BOOTSTRAP_EVENT = 'initial-admin-bootstrap-v1';
const majority = { readConcern: { level: 'majority' as const }, readPreference: 'primary' as const };
const conflict = () => new HttpError(409, 'STATE_CONFLICT', 'Operator state conflict');
function id(value: string): Types.ObjectId {
  if (!/^[a-f0-9]{24}$/.test(value)) throw conflict();
  return new Types.ObjectId(value);
}

/** No deployed/Atlas mutations in this ticket. The CLI additionally requires
 * explicit isolated config and exclusive maintenance. No HTTP callers. */
export async function assertIsolatedOperatorDatabase(connection: Connection): Promise<void> {
  if (connection.readyState !== 1 || connection.name !== 'roundset_test' ||
      (connection.host !== '127.0.0.1' && connection.host !== 'localhost')) throw new ServiceUnavailableError('Operator database unavailable');
  const hello = await connection.db?.admin().command({ hello: 1, maxTimeMS: 5000 });
  if (hello?.setName !== 'rs0' || !Array.isArray(hello.hosts) ||
      hello.hosts.some((host: unknown) => typeof host !== 'string' || !/^(localhost|127\.0\.0\.1):\d{1,5}$/.test(host)) ||
      !(await verifyIdentityIndexes(connection)).ok) throw new ServiceUnavailableError('Operator database unavailable');
}

/** Initial bootstrap only. A constant unique audit event serializes even two
 * transactions attempting to promote disjoint users from an empty admin set. */
export async function bootstrapAdmin(connection: Connection, userId: string, reason: 'INITIAL_ADMIN_BOOTSTRAP') {
  if (reason !== 'INITIAL_ADMIN_BOOTSTRAP') throw conflict();
  const target = id(userId);
  await assertIsolatedOperatorDatabase(connection);
  const users = getUserModel(connection), sessions = getSessionModel(connection);
  const audit = getSecurityAuditEventModel(connection);
  await runAuthTransaction(connection, async session => {
    if (await audit.exists({ eventId: BOOTSTRAP_EVENT }).session(session).exec() ||
        await users.exists({ role: 'ADMIN' }).session(session).exec()) throw conflict();
    const user = await users.findOne({ _id: target, role: 'CANDIDATE', accountStatus: 'ACTIVE',
      emailVerifiedAt: { $type: 'date' }, emailNormalized: { $type: 'string' } }, null, { session }).exec();
    if (!user?.emailNormalized || !(await getAuthIdentityModel(connection).exists({ userId: target }).session(session).exec())) throw conflict();
    const changed = await users.updateOne({ _id: target, role: 'CANDIDATE', accountStatus: 'ACTIVE',
      sessionEpoch: user.sessionEpoch, identityVersion: user.identityVersion },
      { $set: { role: 'ADMIN' }, $inc: { sessionEpoch: 1 } }, { session }).exec();
    if (changed.modifiedCount !== 1) throw conflict();
    await sessions.updateMany({ userId: target, status: 'ACTIVE' },
      { $set: { status: 'REVOKED', revokedAt: new Date(), revokedReason: 'ADMIN_BOOTSTRAP' },
        $unset: { currentRefreshDigest: 1 } }, { session }).exec();
    await audit.create([{
      eventId: BOOTSTRAP_EVENT, eventType: 'ADMIN_BOOTSTRAPPED', actorId: 'OPERATOR',
      targetId: userId, requestId: randomUUID(), outcome: 'SUCCESS', reasonCode: reason, at: new Date(),
    }], { session });
  });
}

/** Only injected by synthetic tests; no live adapter is authorized by R1. */
export interface FirebaseCleanupClient {
  revokeRefreshTokens(uid: string): Promise<void>;
  deleteUser(uid: string): Promise<void>;
}

/** Synthetic adapter only: a resolved call must represent settled work, with
 * no hidden requests/retries. A timeout or rejection is never proof of settlement.
 * Do not wire a real provider until that guarantee and legacy state are reviewed. */
async function providerStep(work: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new ServiceUnavailableError('Firebase cleanup unconfirmed')), 5000); }),
    ]);
  } catch {
    // Even a not-found rejection is not proof that an earlier hidden request
    // has settled. The synthetic adapter may explicitly resolve known absence.
    throw new ServiceUnavailableError('Firebase cleanup unconfirmed');
  } finally { if (timer) clearTimeout(timer); }
}

/** The trusted operator MUST run this during exclusive maintenance with all
 * application writers stopped. Only Phase 2 isolated data is supported.
 * Provider side effects are outside the transaction and never retried by it. */
export async function purgePendingAccount(connection: Connection, userId: string, firebase?: FirebaseCleanupClient) {
  const target = id(userId);
  await assertIsolatedOperatorDatabase(connection);
  const users = getUserModel(connection), identities = getAuthIdentityModel(connection), sessions = getSessionModel(connection);
  const audit = getSecurityAuditEventModel(connection);
  const requestId = randomUUID();
  const user = await users.findById(target, null, majority).exec();
  if (user?.accountStatus === 'DELETED') return;
  if (!user || user.accountStatus !== 'PENDING_DELETION' || !user.emailNormalized) throw conflict();
  const email = user.emailNormalized;
  // Do not dispatch even synthetic provider cleanup until all known local
  // account-owned domains are clear. No implicit deletion of later data.
  const domains = await inventoryPurgeDomains(connection);
  const handledDuringPurge = new Set(['processingConsents']);
  await assertNoUnhandledAccountData(connection, target, domains, undefined, handledDuringPurge);
  const provider = await identities.findOne({ userId: target, provider: 'FIREBASE_GOOGLE' }, { subject: 1 }, majority).exec();
  // Never delete a surviving replay marker before its immutable audit exists.
  const replayMarkers = await sessions.find({ userId: target, status: 'REVOKED', revokedReason: 'SESSION_REPLAY_DETECTED' },
    { sessionId: 1, userId: 1, revokedAt: 1, replayAuditState: 1 }, majority).limit(1001).exec();
  if (replayMarkers.length > 1000) throw new ServiceUnavailableError('Replay audit reconciliation required');
  for (const marker of replayMarkers) {
    const evidence = replayAuditEvidenceFilter(marker);
    if (marker.replayAuditState !== 'CONFIRMED' || !evidence || !(await audit.findOne(evidence, { _id: 1 }, majority).exec())) {
      throw new ServiceUnavailableError('Replay audit reconciliation required');
    }
  }
  // A unique, append-only, majority-committed intent is a one-shot fence.
  // Never infer settlement from time, process exit, a new lock, or a retry.
  // A matching confirmation permits local-only retries, not another provider call.
  const intentId = 'firebase-cleanup-intent-v1:' + userId;
  const confirmedId = 'firebase-cleanup-confirmed-v1:' + userId;
  const cleanupFailure = {
    targetId: userId, eventType: 'ACCOUNT_FIREBASE_CLEANUP', outcome: 'FAILURE' as const,
  };
  const intentFilter = {
    eventId: intentId, eventType: 'ACCOUNT_FIREBASE_CLEANUP', targetId: userId,
    outcome: 'SUCCESS' as const, reasonCode: 'SYNTHETIC_CLEANUP_INTENT',
  };
  const confirmationFilter = {
    eventId: confirmedId, eventType: 'ACCOUNT_FIREBASE_CLEANUP', targetId: userId,
    outcome: 'SUCCESS' as const, reasonCode: 'SYNTHETIC_CLEANUP_CONFIRMED',
  };
  const quarantined = () => new ServiceUnavailableError('Firebase cleanup quarantined');
  if (provider) {
    // R1 deliberately supports synthetic settlement only. Existing deployed
    // or pre-R1 provider attempts cannot be certified from local evidence.
    if (process.env.NODE_ENV !== 'test') throw quarantined();
    const shouldSubmit = await runAuthTransaction(connection, async session => {
      const current = await users.findOne({ _id: target, accountStatus: 'PENDING_DELETION',
        emailNormalized: email, identityVersion: user.identityVersion, sessionEpoch: user.sessionEpoch }, null, { session }).exec();
      const actual = await identities.findOne({ userId: target, provider: 'FIREBASE_GOOGLE' }, { subject: 1 }, { session }).exec();
      if (!current || actual?.subject !== provider.subject) throw conflict();
      await assertNoUnhandledAccountData(connection, target, domains, session, handledDuringPurge);
      if (await audit.exists(cleanupFailure).session(session).exec()) throw quarantined();
      const intent = await audit.findOne(intentFilter, { requestId: 1 }, { session }).exec();
      if (intent) {
        if (await audit.exists({ ...confirmationFilter, requestId: intent.requestId }).session(session).exec()) return false;
        throw quarantined();
      }
      if (!firebase) throw new ServiceUnavailableError('Firebase cleanup unavailable');
      // A duplicate-key conflict or unconfirmed commit cannot reach the provider.
      await audit.create([{
        ...intentFilter, actorId: 'OPERATOR', requestId, at: new Date(),
      }], { session });
      return true;
    });
    if (shouldSubmit) {
      if (!firebase) throw quarantined();
      try {
        await providerStep(() => firebase.revokeRefreshTokens(provider.subject));
        await providerStep(() => firebase.deleteUser(provider.subject));
        // Never publish confirmation from a late promise continuation.
        await runAuthTransaction(connection, async session => {
          if (!(await audit.exists({ ...intentFilter, requestId }).session(session).exec())) throw quarantined();
          await audit.create([{
            ...confirmationFilter, actorId: 'OPERATOR', requestId, at: new Date(),
          }], { session });
        });
      } catch {
        // The intent remains a durable quarantine even if this diagnostic
        // audit write fails, or the process dies before reaching this catch.
        await runAuthTransaction(connection, async session => {
          await audit.create([{
            eventId: 'firebase-cleanup-unconfirmed-v1:' + userId,
            eventType: 'ACCOUNT_FIREBASE_CLEANUP', actorId: 'OPERATOR', targetId: userId,
            requestId, outcome: 'FAILURE', reasonCode: 'SYNTHETIC_CLEANUP_UNCONFIRMED', at: new Date(),
          }], { session });
        });
        throw quarantined();
      }
    }
  }
  const finalDomains = await inventoryPurgeDomains(connection);
  await runAuthTransaction(connection, async session => {
    const current = await users.findOne({ _id: target, accountStatus: 'PENDING_DELETION', emailNormalized: email,
      identityVersion: user.identityVersion, sessionEpoch: user.sessionEpoch }, null, { session }).exec();
    if (!current) throw conflict();
    await assertNoUnhandledAccountData(connection, target, finalDomains, session, handledDuringPurge);
    const actualProvider = await identities.findOne({ userId: target, provider: 'FIREBASE_GOOGLE' }, { subject: 1 }, { session }).exec();
    if (actualProvider?.subject !== provider?.subject) throw conflict();
    if (actualProvider) {
      const intent = await audit.findOne(intentFilter, { requestId: 1 }, { session }).exec();
      if (!intent || !(await audit.exists({ ...confirmationFilter, requestId: intent.requestId }).session(session).exec()) ||
          await audit.exists({ targetId: userId, eventType: 'ACCOUNT_FIREBASE_CLEANUP', outcome: 'FAILURE' }).session(session).exec()) {
        throw quarantined();
      }
    }
    // Re-check inside transaction. The account is pending; accepted auth
    // routes cannot create new active sessions or change its identities.
    const markers = await sessions.find({ userId: target, status: 'REVOKED', revokedReason: 'SESSION_REPLAY_DETECTED' },
      { sessionId: 1, userId: 1, revokedAt: 1, replayAuditState: 1 }, { session }).limit(1001).exec();
    if (markers.length > 1000) throw new ServiceUnavailableError('Replay audit reconciliation required');
    for (const marker of markers) {
      const evidence = replayAuditEvidenceFilter(marker);
      if (marker.replayAuditState !== 'CONFIRMED' || !evidence || !(await audit.exists(evidence).session(session).exec())) {
        throw new ServiceUnavailableError('Replay audit reconciliation required');
      }
    }
    await identities.deleteMany({ userId: target }, { session }).exec();
    await sessions.deleteMany({ userId: target }, { session }).exec();
    await getVerificationChallengeModel(connection).deleteMany({ userId: target }, { session }).exec();
    await getReauthTicketModel(connection).deleteMany({ userId: target }, { session }).exec();
    await getPendingRegistrationModel(connection).deleteMany({ emailNormalized: email }, { session }).exec();
    await getRegistrationAllowlistModel(connection).deleteMany({ emailNormalized: email }, { session }).exec();
    await getProcessingConsentModel(connection).deleteMany({ userId: target }, { session }).exec();
    // Verify all scoped domains including processingConsents are now clear before finalizing purge.
    await assertNoUnhandledAccountData(connection, target, finalDomains, session);
    const changed = await users.updateOne({ _id: target, accountStatus: 'PENDING_DELETION', identityVersion: user.identityVersion },
      { $set: { accountStatus: 'DELETED', displayName: 'Deleted account', preferences: {} },
        $unset: { emailNormalized: 1, emailVerifiedAt: 1, phoneE164: 1, phoneVerifiedAt: 1 },
        $inc: { sessionEpoch: 1, identityVersion: 1 } }, { session }).exec();
    if (changed.modifiedCount !== 1) throw conflict();
    await audit.create([{
      eventId: randomUUID(), eventType: 'ACCOUNT_PURGED', actorId: 'OPERATOR', targetId: userId,
      requestId, outcome: 'SUCCESS', at: new Date(), metadata: { firebaseDeletionConfirmed: Boolean(provider) },
    }], { session });
  });
}
