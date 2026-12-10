import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ServiceUnavailableError } from '../../../core/errors.js';
import type { Connection } from 'mongoose';
import { getSessionModel, getSecurityAuditEventModel } from '../../identity/models/index.js';
import type { SessionService } from '../session/session.service.js';
import { replayAuditEvidenceFilter, type ReplayAuditMarker } from '../session/replay-audit-evidence.js';
import { assertIsolatedOperatorDatabase } from './operator.js';

const BATCH_LIMIT = 100;
const READ_LIMIT_MS = 5000;
const SWEEP_BUDGET_MS = 60_000;
const MIN_REMAINING_MS = 15_000;
export interface ReplayAuditContinuation { absoluteExpiresAt: string; sessionId: string }
export function parseReplayAuditContinuation(raw: unknown): ReplayAuditContinuation | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== 2 ||
      !('absoluteExpiresAt' in raw) || typeof raw.absoluteExpiresAt !== 'string' ||
      !('sessionId' in raw) || typeof raw.sessionId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.sessionId)) throw new ServiceUnavailableError('Invalid recovery continuation');
  const date = new Date(raw.absoluteExpiresAt);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== raw.absoluteExpiresAt) throw new ServiceUnavailableError('Invalid recovery continuation');
  return { absoluteExpiresAt: raw.absoluteExpiresAt, sessionId: raw.sessionId };
}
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
  /** Local scheduling hint only; never emit in aggregate logs. */
  continuation: ReplayAuditContinuation | null;
  pending: boolean;
}

/** Isolated, exclusive maintenance only. No HTTP routes or provider calls.
 * A majority-visible matching audit and confirmed hold release
 * are the completion boundary. No pending marker can expire physically. */
export async function reconcileReplayAuditBatch(
  connection: Connection,
  service: Pick<SessionService, 'reconcileReplayAuditForSession'>,
  after: ReplayAuditContinuation | null = null
): Promise<ReplayAuditBatchReport> {
  const started = performance.now();
  const cursor = parseReplayAuditContinuation(after);
  await assertIsolatedOperatorDatabase(connection);
  const audit = getSecurityAuditEventModel(connection);
  const markers = await getSessionModel(connection).find({
    replayAuditState: 'PENDING',
    ...(cursor ? { $or: [
      { absoluteExpiresAt: { $gt: new Date(cursor.absoluteExpiresAt) } },
      { absoluteExpiresAt: new Date(cursor.absoluteExpiresAt), sessionId: { $gt: cursor.sessionId } },
    ] } : {}),
  }, { _id: 0, sessionId: 1, userId: 1, revokedAt: 1, absoluteExpiresAt: 1 },
  { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: READ_LIMIT_MS })
    .sort({ absoluteExpiresAt: 1, sessionId: 1 }).limit(BATCH_LIMIT + 1).lean<ReplayMarker[]>().exec();

  const report: ReplayAuditBatchReport = {
    scanned: 0, confirmed: 0, failed: 0,
    more: markers.length > BATCH_LIMIT, oldestFailedAgeMs: null, shortestFailedTtlMs: null,
    continuation: cursor, pending: false,
  };
  for (const marker of markers.slice(0, BATCH_LIMIT)) {
    // Do not race an outstanding mutation against a timer: its actual
    // settlement must be observed before another invocation can proceed.
    if (performance.now() - started >= SWEEP_BUDGET_MS - MIN_REMAINING_MS) { report.more = true; break; }
    report.continuation = parseReplayAuditContinuation({ absoluteExpiresAt: marker.absoluteExpiresAt.toISOString(), sessionId: marker.sessionId });
    report.scanned++;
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
  // End of ordered sweep: next invocation starts at the oldest marker.
  // Failed records remain pending; no continuation is authority to release.
  if (!report.more) report.continuation = null;
  report.pending = !!await getSessionModel(connection).findOne({ replayAuditState: 'PENDING' }, { _id: 1 },
    { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: READ_LIMIT_MS }).lean().exec();
  return report;
}
