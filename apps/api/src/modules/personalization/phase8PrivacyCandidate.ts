import { Types, type Connection } from 'mongoose';
import { HttpError, ServiceUnavailableError } from '../../core/errors.js';
import type { RequiredConsent } from '../auth/authorizationFence.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { runAuthTransaction } from '../auth/transaction.js';
import { assertIsolatedOperatorDatabase } from '../auth/privacy/operator.js';
import { inventoryPurgeDomains } from '../auth/privacy/purge-domain-guard.js';
import { getUserModel, getSessionModel } from '../identity/models/index.js';
import { CodeSnapshotCandidate } from '../interview/codeSnapshotCandidate.js';
import { PersonalizationSourceLifecycleCandidate } from './sourceLifecycleCandidate.js';

const unavailable = () => new ServiceUnavailableError('Phase 8 privacy candidate unavailable');
const conflict = () => new HttpError(409, 'STATE_CONFLICT', 'Phase 8 privacy candidate state conflict');
const domains = ['codeSubmissionsCandidate', 'codeSnapshotsCandidate', 'personalizationSourcesCandidate'] as const;
function isolated(conn: Connection) {
  if (process.env.NODE_ENV !== 'test' || conn.name !== 'roundset_test' ||
      conn.host !== '127.0.0.1' || conn.readyState !== 1 || !conn.db) throw unavailable();
  return conn.db;
}

/** One snapshot transaction; no premium dependency, cached export or HTTP
 * endpoint. Complete only for the three existing Phase 8 fixture domains. */
export async function exportPhase8OwnedCandidate(conn: Connection, consent: RequiredConsent,
  code: CodeSnapshotCandidate, sources: PersonalizationSourceLifecycleCandidate, claims: AccessTokenPayload) {
  isolated(conn);
  code.assertComposition(conn, consent);
  sources.assertComposition(conn, consent);
  return runAuthTransaction(conn, async tx => {
    const codeTurns = await code.exportOwnedCodeInTransaction(claims, tx);
    const summaries = await sources.exportOwnedInTransaction(claims, tx);
    // The valid schemas use BSON ObjectId. Refuse a partial export if a
    // malformed/legacy string-owner record would otherwise be omitted.
    const db = isolated(conn);
    for (const name of domains) {
      if (await db.collection(name).findOne({ userId: claims.sub },
        { session: tx, maxTimeMS: 5000, projection: { _id: 1 } })) throw unavailable();
    }
    const result = { schemaVersion: 'Phase8OwnedExportCandidate.v1' as const,
      scope: 'PHASE8_DOMAINS_ONLY' as const, codeTurns, summaries };
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 5 * 1024 * 1024) throw unavailable();
    return result;
  });
}

/** Trusted isolated maintenance rehearsal only. Caller has stopped writers
 * and obtained the existing account deletion transition; never invoke from
 * an HTTP route. No live retention policy, external cleanup, identity release
 * or account-deleted marker. Existing general purge guard stays authoritative.
 */
export async function purgePendingPhase8Candidate(conn: Connection, owner: string,
  confirmation: 'DISPOSABLE_PHASE8_PURGE_REHEARSAL') {
  const db = isolated(conn);
  if (confirmation !== 'DISPOSABLE_PHASE8_PURGE_REHEARSAL' || !/^[a-f0-9]{24}$/.test(owner)) throw conflict();
  await assertIsolatedOperatorDatabase(conn);
  const inventory = await inventoryPurgeDomains(conn);
  const userId = new Types.ObjectId(owner);
  const users = getUserModel(conn), sessions = getSessionModel(conn);
  return runAuthTransaction(conn, async tx => {
    const current = await users.findOne({ _id: userId, accountStatus: 'PENDING_DELETION' }, null, { session: tx }).exec();
    if (!current || await sessions.exists({ userId, status: 'ACTIVE' }).session(tx).exec()) throw conflict();
    const changed = await users.updateOne({ _id: userId, accountStatus: 'PENDING_DELETION',
      sessionEpoch: current.sessionEpoch, identityVersion: current.identityVersion },
    { $set: { updatedAt: new Date(Math.max(Date.now(), (current.updatedAt?.getTime() ?? 0) + 1)) } },
    { session: tx, timestamps: false }).exec();
    if (changed.modifiedCount !== 1) throw conflict();
    const filter = { userId: { $in: [userId, owner] } };
    const counts = { codeSubmissionsCandidate: 0, codeSnapshotsCandidate: 0, personalizationSourcesCandidate: 0 };
    // Preflight every bounded collection before any delete. The same user
    // fence serializes all existing candidate writers. No unrelated domains.
    for (const name of domains) {
      if (!inventory.has(name)) continue;
      const count = await db.collection(name).countDocuments(filter, { session: tx, maxTimeMS: 5000 });
      if (count > 1000) throw unavailable();
      counts[name] = count;
    }
    for (const name of domains) {
      if (!inventory.has(name)) continue;
      const result = await db.collection(name).deleteMany(filter, { session: tx });
      if (result.deletedCount !== counts[name] ||
          await db.collection(name).findOne(filter, { session: tx, maxTimeMS: 5000, projection: { _id: 1 } }))
        throw unavailable();
    }
    return { scope: 'PHASE8_DOMAINS_ONLY' as const, removed: counts, accountPurged: false as const };
  });
}
