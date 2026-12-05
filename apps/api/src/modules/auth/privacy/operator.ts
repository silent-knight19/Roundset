import { randomUUID } from 'node:crypto';
import { Types, type Connection } from 'mongoose';
import {
  getUserModel, getSessionModel, getAuthIdentityModel, getSecurityAuditEventModel,
  getVerificationChallengeModel, getReauthTicketModel, getPendingRegistrationModel,
  getRegistrationAllowlistModel, verifyIdentityIndexes,
} from '../../identity/models/index.js';
import { HttpError, ServiceUnavailableError } from '../../../core/errors.js';
import { runAuthTransaction } from '../transaction.js';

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

export interface FirebaseCleanupClient {
  revokeRefreshTokens(uid: string): Promise<void>;
  deleteUser(uid: string): Promise<void>;
}

/** One bounded call per step, no blind automatic retry after timeout.
 * On any unconfirmed outcome, keep all ownership mappings. The next explicit
 * operator invocation retries idempotently. Not-found is confirmed absence. */
async function providerStep(work: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new ServiceUnavailableError('Firebase cleanup unconfirmed')), 5000); }),
    ]);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'auth/user-not-found') return;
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
  const provider = await identities.findOne({ userId: target, provider: 'FIREBASE_GOOGLE' }, { subject: 1 }, majority).exec();
  // Never delete a surviving replay marker before its immutable audit exists.
  const replayMarkers = await sessions.find({ userId: target, status: 'REVOKED', revokedReason: 'SESSION_REPLAY_DETECTED' },
    { sessionId: 1 }, majority).limit(1001).exec();
  if (replayMarkers.length > 1000) throw new ServiceUnavailableError('Replay audit reconciliation required');
  for (const marker of replayMarkers) {
    if (!(await audit.findOne({ eventType: 'SESSION_REPLAY_DETECTED', targetId: marker.sessionId }, { _id: 1 }, majority).exec())) {
      throw new ServiceUnavailableError('Replay audit reconciliation required');
    }
  }
  // Confirmed provider removal before local ownership release.
  if (provider) {
    try {
      if (!firebase) throw new ServiceUnavailableError('Firebase cleanup unavailable');
      await providerStep(() => firebase.revokeRefreshTokens(provider.subject));
      await providerStep(() => firebase.deleteUser(provider.subject));
    } catch {
      await runAuthTransaction(connection, async session => {
        await audit.create([{
          eventId: randomUUID(), eventType: 'ACCOUNT_FIREBASE_CLEANUP', actorId: 'OPERATOR', targetId: userId,
          requestId, outcome: 'FAILURE', reasonCode: 'EXTERNAL_CLEANUP_UNCONFIRMED', at: new Date(),
        }], { session });
      });
      throw new ServiceUnavailableError('Firebase cleanup unconfirmed');
    }
  }
  await runAuthTransaction(connection, async session => {
    const current = await users.findOne({ _id: target, accountStatus: 'PENDING_DELETION', emailNormalized: email,
      identityVersion: user.identityVersion, sessionEpoch: user.sessionEpoch }, null, { session }).exec();
    if (!current) throw conflict();
    const actualProvider = await identities.findOne({ userId: target, provider: 'FIREBASE_GOOGLE' }, { subject: 1 }, { session }).exec();
    if (actualProvider?.subject !== provider?.subject) throw conflict();
    // Re-check inside transaction. The account is pending; accepted auth
    // routes cannot create new active sessions or change its identities.
    const markers = await sessions.find({ userId: target, status: 'REVOKED', revokedReason: 'SESSION_REPLAY_DETECTED' },
      { sessionId: 1 }, { session }).limit(1001).exec();
    if (markers.length > 1000) throw new ServiceUnavailableError('Replay audit reconciliation required');
    for (const marker of markers) {
      if (!(await audit.exists({ eventType: 'SESSION_REPLAY_DETECTED', targetId: marker.sessionId }).session(session).exec())) {
        throw new ServiceUnavailableError('Replay audit reconciliation required');
      }
    }
    await identities.deleteMany({ userId: target }, { session }).exec();
    await sessions.deleteMany({ userId: target }, { session }).exec();
    await getVerificationChallengeModel(connection).deleteMany({ userId: target }, { session }).exec();
    await getReauthTicketModel(connection).deleteMany({ userId: target }, { session }).exec();
    await getPendingRegistrationModel(connection).deleteMany({ emailNormalized: email }, { session }).exec();
    await getRegistrationAllowlistModel(connection).deleteMany({ emailNormalized: email }, { session }).exec();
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
