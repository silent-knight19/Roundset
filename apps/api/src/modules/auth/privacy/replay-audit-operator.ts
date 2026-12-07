import { randomUUID } from 'node:crypto';
import type { Connection } from 'mongoose';
import { getSessionModel, getSecurityAuditEventModel } from '../../identity/models/index.js';
import type { SessionService } from '../session/session.service.js';
import { replayAuditEvidenceFilter, type ReplayAuditMarker } from '../session/replay-audit-evidence.js';
import { assertIsolatedOperatorDatabase } from './operator.js';

const BATCH_LIMIT = 100;
const READ_LIMIT_MS = 5000;
interface ReplayMarker extends ReplayAuditMarker {
  absoluteExpiresAt: Date;
}
export interface ReplayAuditBatchReport {
  scanned: number;
  confirmed: number;
  failed: number;
  more: boolean;
  oldestFailedAgeMs: number | null;
  shortestFailedTtlMs: number | null;
}

/** Isolated, exclusive maintenance only. No HTTP routes, provider calls,
 * session mutations, or retention changes. A majority-visible audit, not
 * completion of the write promise, is the confirmation boundary.
 * Previously audited markers cannot starve subsequent batches. */
export async function reconcileReplayAuditBatch(
  connection: Connection,
  service: Pick<SessionService, 'reconcileReplayAuditForSession'>
): Promise<ReplayAuditBatchReport> {
  await assertIsolatedOperatorDatabase(connection);
  const audit = getSecurityAuditEventModel(connection);
  const markers = await getSessionModel(connection).aggregate<ReplayMarker>([
    { $match: { status: 'REVOKED', revokedReason: 'SESSION_REPLAY_DETECTED' } },
    { $sort: { absoluteExpiresAt: 1, _id: 1 } },
    { $lookup: { from: audit.collection.name, localField: 'sessionId', foreignField: 'targetId',
      let: { owner: { $toString: '$userId' }, revokedAt: '$revokedAt' },
      pipeline: [{ $match: { eventType: 'SESSION_REPLAY_DETECTED', outcome: 'FAILURE',
        $expr: { $and: [
          { $eq: [{ $type: '$$revokedAt' }, 'date'] },
          { $eq: ['$actorId', '$$owner'] },
          { $eq: ['$at', '$$revokedAt'] },
        ] },
      } }, { $limit: 1 }, { $project: { _id: 1 } }],
      as: 'existingAudit' } },
    { $match: { 'existingAudit.0': { $exists: false } } },
    { $limit: BATCH_LIMIT + 1 },
    { $project: { _id: 0, sessionId: 1, userId: 1, revokedAt: 1, absoluteExpiresAt: 1 } },
  ]).read('primary').readConcern('majority').option({ maxTimeMS: READ_LIMIT_MS }).exec();

  const report: ReplayAuditBatchReport = {
    scanned: Math.min(markers.length, BATCH_LIMIT), confirmed: 0, failed: 0,
    more: markers.length > BATCH_LIMIT, oldestFailedAgeMs: null, shortestFailedTtlMs: null,
  };
  for (const marker of markers.slice(0, BATCH_LIMIT)) {
    try {
      await service.reconcileReplayAuditForSession(marker.sessionId, randomUUID());
    } catch {
      // An ambiguous acknowledgement may still have committed. Read only;
      // do not retry the operation or infer success from the exception.
    }
    try {
      const evidence = replayAuditEvidenceFilter(marker);
      const persisted = evidence && await audit.findOne(evidence, { _id: 1 }, {
        readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: READ_LIMIT_MS,
      }).exec();
      if (persisted) {
        report.confirmed++;
        continue;
      }
    } catch {
      // Unverified durability is failure, not a successful reconciliation.
    }
    report.failed++;
    const now = Date.now();
    if (marker.revokedAt instanceof Date && Number.isFinite(marker.revokedAt.getTime())) {
      const age = Math.max(0, now - marker.revokedAt.getTime());
      report.oldestFailedAgeMs = Math.max(report.oldestFailedAgeMs ?? 0, age);
    }
    if (marker.absoluteExpiresAt instanceof Date && Number.isFinite(marker.absoluteExpiresAt.getTime())) {
      const ttl = marker.absoluteExpiresAt.getTime() - now;
      report.shortestFailedTtlMs = Math.min(report.shortestFailedTtlMs ?? ttl, ttl);
    }
  }
  return report;
}
