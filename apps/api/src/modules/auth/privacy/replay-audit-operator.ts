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

/** Isolated, exclusive maintenance only. No HTTP routes or provider calls.
 * A majority-visible matching audit and confirmed hold release
 * are the completion boundary. No pending marker can expire physically. */
export async function reconcileReplayAuditBatch(
  connection: Connection,
  service: Pick<SessionService, 'reconcileReplayAuditForSession'>
): Promise<ReplayAuditBatchReport> {
  await assertIsolatedOperatorDatabase(connection);
  const audit = getSecurityAuditEventModel(connection);
  const markers = await getSessionModel(connection).find({
    replayAuditState: 'PENDING',
  }, { _id: 0, sessionId: 1, userId: 1, revokedAt: 1, absoluteExpiresAt: 1 },
  { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: READ_LIMIT_MS })
    .sort({ absoluteExpiresAt: 1, sessionId: 1 }).limit(BATCH_LIMIT + 1).lean<ReplayMarker[]>().exec();

  const report: ReplayAuditBatchReport = {
    scanned: Math.min(markers.length, BATCH_LIMIT), confirmed: 0, failed: 0,
    more: markers.length > BATCH_LIMIT, oldestFailedAgeMs: null, shortestFailedTtlMs: null,
  };
  for (const marker of markers.slice(0, BATCH_LIMIT)) {
    let released = false;
    try {
      await service.reconcileReplayAuditForSession(marker.sessionId, randomUUID());
      released = true;
    } catch {
      // An ambiguous acknowledgement may still have committed. Read only;
      // do not retry the operation or infer success from the exception.
    }
    try {
      const evidence = replayAuditEvidenceFilter(marker);
      const persisted = evidence && await audit.findOne(evidence, { _id: 1 }, {
        readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: READ_LIMIT_MS,
      }).exec();
      const confirmed = persisted && await getSessionModel(connection).findOne({
        sessionId: marker.sessionId, userId: marker.userId, revokedAt: marker.revokedAt,
        replayAuditState: 'CONFIRMED', physicalDeleteAt: marker.absoluteExpiresAt,
      }, { _id: 1 }, { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: READ_LIMIT_MS }).exec();
      // An acknowledged release may already have passed physical TTL. An
      // unacknowledged release plus absence alone is not proof.
      if (persisted && (confirmed || (released && marker.absoluteExpiresAt.getTime() <= Date.now()))) {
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
