import type { Connection } from 'mongoose';
import { performance } from 'node:perf_hooks';
import { getAuthOperationModel } from '../../identity/models/index.js';
import { assertIsolatedOperatorDatabase } from './operator.js';
import { ServiceUnavailableError } from '../../../core/errors.js';

const LIMIT = 100;
const majority = { readConcern: { level: 'majority' as const }, readPreference: 'primary' as const, maxTimeMS: 5000 };
const fail = () => new ServiceUnavailableError('Operation reservation maintenance unavailable');

/** Existing candidate retention duration only. No new policy, provider call
 * or public route. Only expired RESERVED rows; no TTL on live reservations.
 * The same record is the serialization point for domain commit and cancel. */
export async function closeExpiredAccountOperations(connection: Connection) {
  const start = performance.now();
  await assertIsolatedOperatorDatabase(connection);
  const db = connection.db;
  if (!db) throw fail();
  const hello = await db.admin().command({ hello: 1, maxTimeMS: 5000 });
  const now = hello.localTime;
  if (hello.isWritablePrimary !== true || !(now instanceof Date) || !Number.isFinite(now.getTime())) throw fail();
  const operations = getAuthOperationModel(connection);
  const filter = { state: 'RESERVED' as const, expiresAt: { $lte: now } };
  const candidates = await operations.find(filter, { _id: 1, operationId: 1, userId: 1, expiresAt: 1 }, majority)
    .sort({ expiresAt: 1 }).limit(LIMIT + 1).lean().exec();
  const report = { scanned: 0, cancelled: 0, alreadyTerminal: 0, failed: 0, more: candidates.length > LIMIT };
  for (const row of candidates.slice(0, LIMIT)) {
    if (performance.now() - start >= 45_000) { report.more = true; break; }
    report.scanned++;
    try {
      // Database clock also governs receipt timestamps. A stale snapshot
      // cannot cancel a live or already committed reservation.
      const changed = await db.collection('authOperations').updateOne({
        _id: row._id, operationId: row.operationId, userId: row.userId,
        state: 'RESERVED', expiresAt: row.expiresAt, $expr: { $lte: ['$expiresAt', '$$NOW'] },
      }, [{ $set: {
        state: 'CANCELLED', resolvedAt: '$$NOW',
        physicalDeleteAt: { $dateAdd: { startDate: '$$NOW', unit: 'hour', amount: 24 } },
      } }], { writeConcern: { w: 'majority' }, maxTimeMS: 5000 });
      if (changed.modifiedCount === 1) { report.cancelled++; continue; }
    } catch {
      // Read only after uncertainty; never repeat a write based on timeout.
    }
    try {
      const terminal = await operations.findOne({
        _id: row._id, operationId: row.operationId, userId: row.userId,
        state: { $in: ['COMMITTED', 'CANCELLED'] },
        resolvedAt: { $type: 'date' }, physicalDeleteAt: { $type: 'date' },
        $expr: { $eq: ['$physicalDeleteAt', { $dateAdd: { startDate: '$resolvedAt', unit: 'hour', amount: 24 } }] },
      }, { _id: 1 }, majority).lean().exec();
      if (terminal) { report.alreadyTerminal++; continue; }
    } catch { /* no confirmed terminal receipt */ }
    report.failed++;
  }
  if (await operations.findOne(filter, { _id: 1 }, majority).lean().exec()) report.more = true;
  return report;
}
