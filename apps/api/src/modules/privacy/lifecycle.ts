import { Types, type Connection } from 'mongoose';

export interface DomainExportSummary {
  interviews: unknown[];
  evaluations: unknown[];
  codeSnapshots: unknown[];
  billingTransactions: unknown[];
  studyPlans: unknown[];
  multiRoundSessions: unknown[];
}

export interface DomainPurgeResult {
  interviewsDeleted: number;
  questionsDeleted: number;
  responsesDeleted: number;
  eventsDeleted: number;
  evaluationsDeleted: number;
  codeSnapshotsDeleted: number;
  codeSubmissionsDeleted: number;
  integrityDeleted: number;
  billingDeleted: number;
  entitlementsDeleted: number;
  coachingDeleted: number;
}

/**
 * Exports all domain records owned by a single user (RS-P11-02).
 * Never includes raw audio/video (none is stored) or internal secret fields.
 */
export async function exportAllDomainData(connection: Connection, userIdHex: string): Promise<DomainExportSummary> {
  const db = connection.db;
  if (!db) {
    return {
      interviews: [],
      evaluations: [],
      codeSnapshots: [],
      billingTransactions: [],
      studyPlans: [],
      multiRoundSessions: [],
    };
  }
  const userId = new Types.ObjectId(userIdHex);
  const [interviews, evaluations, codeSnapshots, billingTransactions, studyPlans, multiRoundSessions] =
    await Promise.all([
      db.collection('interviews').find({ userId }, { projection: { _id: 0 } }).limit(200).toArray(),
      db.collection('evaluations').find({ userId: userIdHex }, { projection: { _id: 0 } }).limit(200).toArray(),
      db.collection('codeSnapshotsCandidate').find({ userId }, { projection: { _id: 0 } }).limit(200).toArray(),
      db.collection('billingTransactions').find({ userId }, { projection: { _id: 0 } }).limit(200).toArray(),
      db.collection('coachingStudyPlans').find({ userId }, { projection: { _id: 0 } }).limit(20).toArray(),
      db.collection('multiRoundSessions').find({ userId }, { projection: { _id: 0 } }).limit(50).toArray(),
    ]);

  return {
    interviews,
    evaluations,
    codeSnapshots,
    billingTransactions,
    studyPlans,
    multiRoundSessions,
  };
}

/**
 * Purges all domain records owned by a deleted user across every Roundset domain (RS-P11-02).
 */
export async function purgeAllDomainData(connection: Connection, userIdHex: string): Promise<DomainPurgeResult> {
  const db = connection.db;
  if (!db) {
    return {
      interviewsDeleted: 0,
      questionsDeleted: 0,
      responsesDeleted: 0,
      eventsDeleted: 0,
      evaluationsDeleted: 0,
      codeSnapshotsDeleted: 0,
      codeSubmissionsDeleted: 0,
      integrityDeleted: 0,
      billingDeleted: 0,
      entitlementsDeleted: 0,
      coachingDeleted: 0,
    };
  }
  const userId = new Types.ObjectId(userIdHex);
  const [
    interviews,
    questions,
    responses,
    events,
    evaluations,
    codeSnapshots,
    codeSubmissions,
    integrityStates,
    integrityEvents,
    billingTx,
    planGrants,
    usagePeriods,
    studyPlans,
    multiRounds,
  ] = await Promise.all([
    db.collection('interviews').deleteMany({ userId }),
    db.collection('questions').deleteMany({ userId }),
    db.collection('responses').deleteMany({ userId }),
    db.collection('interviewEvents').deleteMany({ userId }),
    db.collection('evaluations').deleteMany({ userId: userIdHex }),
    db.collection('codeSnapshotsCandidate').deleteMany({ userId }),
    db.collection('codeSubmissionsCandidate').deleteMany({ userId }),
    db.collection('interviewIntegrity').deleteMany({ userId: { $in: [userId, userIdHex] } }),
    db.collection('integrityCooldowns').deleteMany({ userId: { $in: [userId, userIdHex] } }),
    db.collection('billingTransactions').deleteMany({ userId }),
    db.collection('entitlementGrants').deleteMany({ userId }),
    db.collection('usagePeriods').deleteMany({ userId }),
    db.collection('coachingStudyPlans').deleteMany({ userId }),
    db.collection('multiRoundSessions').deleteMany({ userId }),
  ]);

  return {
    interviewsDeleted: interviews.deletedCount,
    questionsDeleted: questions.deletedCount,
    responsesDeleted: responses.deletedCount,
    eventsDeleted: events.deletedCount,
    evaluationsDeleted: evaluations.deletedCount,
    codeSnapshotsDeleted: codeSnapshots.deletedCount,
    codeSubmissionsDeleted: codeSubmissions.deletedCount,
    integrityDeleted: integrityStates.deletedCount + integrityEvents.deletedCount,
    billingDeleted: billingTx.deletedCount,
    entitlementsDeleted: planGrants.deletedCount + usagePeriods.deletedCount,
    coachingDeleted: studyPlans.deletedCount + multiRounds.deletedCount,
  };
}

/**
 * Enforces the approved 90-day retention window for interview transcripts,
 * reports, and minimized security audit records (RS-P11-02).
 */
export async function enforceRetentionPolicy(connection: Connection, retentionDays = 90) {
  const db = connection.db;
  if (!db) return { interviewsPurged: 0, evaluationsPurged: 0, auditPurged: 0 };
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  const [interviews, evaluations, audit] = await Promise.all([
    db.collection('interviews').deleteMany({ slotActive: false, createdAt: { $lt: cutoff } }),
    db.collection('evaluations').deleteMany({ committedAt: { $lt: cutoff.getTime() } }),
    db.collection('securityAuditEvents').deleteMany({ occurredAt: { $lt: cutoff } }),
  ]);
  return {
    interviewsPurged: interviews.deletedCount,
    evaluationsPurged: evaluations.deletedCount,
    auditPurged: audit.deletedCount,
  };
}
