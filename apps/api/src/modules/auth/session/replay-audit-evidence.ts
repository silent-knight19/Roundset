import type { Types } from 'mongoose';

export interface ReplayAuditMarker {
  sessionId: string;
  userId: Types.ObjectId;
  revokedAt?: Date;
}

/** A durable audit must identify the same revocation, not just its session ID.
 * Legacy random event IDs are valid when these immutable fields match. */
export function replayAuditEvidenceFilter(marker: ReplayAuditMarker) {
  if (!(marker.revokedAt instanceof Date) || !Number.isFinite(marker.revokedAt.getTime())) return null;
  return {
    eventType: 'SESSION_REPLAY_DETECTED', targetId: marker.sessionId,
    actorId: String(marker.userId), outcome: 'FAILURE' as const, at: marker.revokedAt,
  };
}
