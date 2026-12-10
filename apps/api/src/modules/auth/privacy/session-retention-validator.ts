import type { Connection } from 'mongoose';
import { ServiceUnavailableError } from '../../../core/errors.js';

const replay = { status: 'REVOKED', revokedReason: 'SESSION_REPLAY_DETECTED' } as const;

/** Exact candidate cross-field shape rule. This does not prove an audit
 * exists: the guarded majority confirmation service still owns release. */
export function sessionRetentionShapes() {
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
  return { $or: [validNormal, validPending, validConfirmed] };
}
const unavailable = () => new ServiceUnavailableError('Session retention validator rehearsal unavailable');

/** Isolated rehearsal only, never startup/Atlas. Existing unrelated
 * validators are not overwritten. All writers must be quiescent. */
export async function installIsolatedRetentionValidator(connection: Connection, confirmation: 'exclusive-isolated-maintenance') {
  if (confirmation !== 'exclusive-isolated-maintenance' || connection.name !== 'roundset_test' ||
      !['127.0.0.1', 'localhost'].includes(connection.host) || connection.readyState !== 1 || !connection.db) throw unavailable();
  const db = connection.db;
  const hello = await db.admin().command({ hello: 1, maxTimeMS: 5000 });
  if (hello.setName !== 'rs0' || hello.isWritablePrimary !== true || !Array.isArray(hello.hosts) ||
      hello.hosts.some((h: unknown) => typeof h !== 'string' || !/^(localhost|127\.0\.0\.1):\d{1,5}$/.test(h))) throw unavailable();
  const list = await db.listCollections({ name: 'sessions' }, { maxTimeMS: 5000 }).toArray();
  const item = list[0];
  if (list.length !== 1 || !item || !('options' in item) || !item.options || item.type !== 'collection') throw unavailable();
  const existing = item.options;
  const validator = sessionRetentionShapes();
  if (existing.validator && Object.keys(existing.validator).length > 0 &&
      JSON.stringify(existing.validator) !== JSON.stringify(validator)) throw unavailable();
  if (await db.collection('sessions').findOne({ $nor: validator.$or },
    { readConcern: { level: 'majority' }, maxTimeMS: 5000, projection: { _id: 1 } })) throw unavailable();
  await db.command({ collMod: 'sessions', validator, validationLevel: 'strict', validationAction: 'error',
    writeConcern: { w: 'majority' }, maxTimeMS: 5000 });
  const [verified] = await db.listCollections({ name: 'sessions' }, { maxTimeMS: 5000 }).toArray();
  if (!verified || !('options' in verified) || !verified.options ||
      JSON.stringify(verified.options.validator) !== JSON.stringify(validator) ||
      verified.options.validationLevel !== 'strict' || verified.options.validationAction !== 'error') throw unavailable();
}
