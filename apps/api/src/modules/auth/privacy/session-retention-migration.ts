import type { Connection, Types } from 'mongoose';
import { ServiceUnavailableError } from '../../../core/errors.js';
import { getSessionModel, verifyIdentityIndexes, matchesKey, type RawMongoIndex } from '../../identity/models/index.js';

const LIMIT = 100;
const fail = () => new ServiceUnavailableError('Session retention migration unavailable');
const majority = { readConcern: { level: 'majority' as const }, readPreference: 'primary' as const };
const writes = { writeConcern: { w: 'majority' as const } };
const replay = { status: 'REVOKED', revokedReason: 'SESSION_REPLAY_DETECTED' } as const;
const validDate = (x: unknown): x is Date => x instanceof Date && Number.isFinite(x.getTime());

/** Standalone rehearsal only. Never call during server startup, from HTTP,
 * against Atlas, or with any writer running. An explicit owner-run lock and
 * quiescence are required by the CLI. No restoration of old TTL on failure. */
export async function migrateSessionRetentionBatch(connection: Connection, confirmation: 'exclusive-isolated-maintenance') {
  if (confirmation !== 'exclusive-isolated-maintenance' || connection.readyState !== 1 ||
      connection.name !== 'roundset_test' || !['127.0.0.1', 'localhost'].includes(connection.host)) throw fail();
  const db = connection.db;
  if (!db) throw fail();
  const hello = await db.admin().command({ hello: 1, maxTimeMS: 5000 });
  if (hello.setName !== 'rs0' || !Array.isArray(hello.hosts) ||
      hello.hosts.some((host: unknown) => typeof host !== 'string' || !/^(localhost|127\.0\.0\.1):\d{1,5}$/.test(host))) throw fail();
  const sessions = db.collection<{
    _id: Types.ObjectId; sessionId: string; userId: Types.ObjectId; status: string;
    revokedReason?: string; revokedAt?: Date; absoluteExpiresAt: Date; generation: number;
    physicalDeleteAt?: Date; replayAuditState?: string; replayAuditConfirmedAt?: Date;
    currentRefreshDigest?: string; approxDeviceLabel?: string;
  }>('sessions');
  const indexes = await sessions.indexes() as RawMongoIndex[];
  const isLegacy = (i: RawMongoIndex) => matchesKey(i.key, { absoluteExpiresAt: 1 }) &&
    i.expireAfterSeconds === 0 && !i.partialFilterExpression && !i.sparse && !i.unique;
  const isPhysical = (i: RawMongoIndex) => matchesKey(i.key, { physicalDeleteAt: 1 }) &&
    i.name === 'sessions_physical_ttl_v2' && i.expireAfterSeconds === 0 &&
    !i.partialFilterExpression && !i.sparse && !i.unique;
  if (indexes.some(i => i.expireAfterSeconds !== undefined && !isLegacy(i) && !isPhysical(i))) throw fail();
  const before = await sessions.countDocuments({}, { ...majority, maxTimeMS: 5000 });
  for (const i of indexes.filter(isLegacy)) {
    if (!i.name) throw fail();
    await sessions.dropIndex(i.name, writes);
  }
  // Do not rely on absence of the old index until it has actually disappeared.
  if ((await sessions.indexes() as RawMongoIndex[]).some(i => i.expireAfterSeconds !== undefined && !isPhysical(i))) throw fail();
  const after = await sessions.countDocuments({}, { ...majority, maxTimeMS: 5000 });
  if (before !== after) throw fail(); // Possible TTL race; require operator investigation.
  const legacy = { $or: [
    { ...replay, replayAuditState: { $exists: false } },
    { $nor: [replay], physicalDeleteAt: { $exists: false } },
  ] };
  const rows = await sessions.find(legacy, { ...majority, maxTimeMS: 5000 }).sort({ _id: 1 }).limit(LIMIT + 1).toArray();
  let converted = 0;
  for (const row of rows.slice(0, LIMIT)) {
    if (!validDate(row.absoluteExpiresAt) || !row.sessionId || !row.userId || !Number.isSafeInteger(row.generation) || row.generation < 1) throw fail();
    const held = row.status === replay.status && row.revokedReason === replay.revokedReason;
    if (held && !validDate(row.revokedAt)) throw fail();
    const result = held
      ? await sessions.updateOne({ _id: row._id, ...replay, replayAuditState: { $exists: false },
          absoluteExpiresAt: row.absoluteExpiresAt, revokedAt: row.revokedAt, generation: row.generation },
        { $set: { replayAuditState: 'PENDING' }, $unset: { physicalDeleteAt: '', replayAuditConfirmedAt: '', currentRefreshDigest: '', approxDeviceLabel: '' } }, writes)
      : await sessions.updateOne({ _id: row._id, $nor: [replay], absoluteExpiresAt: row.absoluteExpiresAt, physicalDeleteAt: { $exists: false } },
        { $set: { physicalDeleteAt: row.absoluteExpiresAt } }, writes);
    if (result.modifiedCount !== 1) throw fail();
    converted++;
  }
  if (rows.length > LIMIT) return { converted, more: true };
  // Verify every persisted row shape, not Mongoose defaults on hydrated legacy docs.
  const validNormal = { $and: [
    { $nor: [replay] }, { replayAuditState: { $exists: false }, replayAuditConfirmedAt: { $exists: false } },
    { $expr: { $and: [
      { $eq: [{ $type: '$absoluteExpiresAt' }, 'date'] }, { $eq: ['$physicalDeleteAt', '$absoluteExpiresAt'] },
    ] } },
  ] };
  const minimalReplay = { ...replay, revokedAt: { $type: 'date' as const }, absoluteExpiresAt: { $type: 'date' as const },
    currentRefreshDigest: { $exists: false }, approxDeviceLabel: { $exists: false } };
  const validPending = { ...minimalReplay, replayAuditState: 'PENDING',
    physicalDeleteAt: { $exists: false }, replayAuditConfirmedAt: { $exists: false } };
  const validConfirmed = { ...minimalReplay, replayAuditState: 'CONFIRMED', replayAuditConfirmedAt: { $type: 'date' as const },
    $expr: { $eq: ['$physicalDeleteAt', '$absoluteExpiresAt'] } };
  if (await sessions.findOne({ $nor: [validNormal, validPending, validConfirmed] }, { ...majority, maxTimeMS: 5000, projection: { _id: 1 } })) throw fail();
  await getSessionModel(connection).createIndexes();
  if (!(await verifyIdentityIndexes(connection)).ok) throw fail();
  return { converted, more: false };
}
