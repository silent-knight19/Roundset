import { randomUUID } from 'node:crypto';
import type { ClientSession, Connection } from 'mongoose';
import { z } from 'zod';
import { FreeInterviewResultDataSchema, type FreeInterviewResultData } from '@roundset/contracts';
import { SanitizedAiError } from '../ai/contracts.js';
import { parseGroupedScoreDetails, aggregateGroupedScore, type GroupedScoreDetails } from './grouped.js';

const id = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 90000);
const scopeSchema = z.object({ userId: id, interviewId: id, completedAt: time,
  stateVersion: z.number().int().nonnegative(), generationEpoch: z.number().int().nonnegative(),
  claimNonce: id }).strict();
export type CompletedEvaluationScope = z.infer<typeof scopeSchema>;
type TerminalResult = FreeInterviewResultData & { status: 'AVAILABLE' | 'UNAVAILABLE' | 'INSUFFICIENT_EVIDENCE' };
interface EvaluationRecord extends CompletedEvaluationScope {
  _id: string; questionId: '__aggregate__'; version: 'restricted-grouped-v1'; operationId: string;
  idempotencyKey: string; expectedVersion: number; deadlineAt: number; claimedAt: number;
  admittedAttemptId?: string; admittedStateVersion?: number; sendStateVersion?: number;
  committedAt?: number; result: FreeInterviewResultData;
  scoreDetails?: GroupedScoreDetails;
}
export type EvaluationClaimResult =
  | { kind: 'CLAIMED'; operationId: string; deadlineAt: number }
  | { kind: 'PENDING'; operationId: string; deadlineAt: number }
  | { kind: 'REPLAY' | 'COMMITTED'; operationId: string; committedAt: number; result: TerminalResult };
const denied = () => new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Evaluation persistence unavailable');
const conflict = () => new SanitizedAiError('AI_OUTPUT_UNSAFE', 'Evaluation state conflict');
const pending = (): FreeInterviewResultData => ({ status: 'PENDING', overallScore: null });
function parseScope(raw: unknown) {
  const p = scopeSchema.safeParse(raw);
  if (!p.success) throw denied();
  return p.data;
}
function terminal(raw: unknown): TerminalResult {
  const p = FreeInterviewResultDataSchema.safeParse(raw);
  if (!p.success || p.data.status === 'PENDING') throw conflict();
  return p.data as TerminalResult;
}

/** Evaluation-owned durable aggregate record, not an interview claim authority.
 * Every mutation MUST run within a caller-owned transaction that has already
 * performed the actual P2 fence and authoritative completed-interview CAS.
 * No provider invocation or HTTP mounting here. */
export class DurableEvaluationStore {
  #connection: Connection;
  #fixture: boolean;
  #now: () => number;
  private constructor(connection: Connection, fixture: boolean, now: () => number) {
    this.#connection = connection; this.#fixture = fixture; this.#now = now;
  }
  static async create(connection: Connection) {
    if (process.env.NODE_ENV === 'test' || connection.name === 'roundset_test') throw denied();
    if (connection.readyState !== 1 || !connection.db) throw denied();
    return this.initialize(connection, false, Date.now);
  }
  static async createProduction(connection: Connection) {
    if (connection.readyState !== 1 || !connection.db) throw denied();
    return this.initialize(connection, false, Date.now);
  }
  static async createReplicaFixture(connection: Connection, now = Date.now) {
    if (process.env.NODE_ENV !== 'test' || connection.name !== 'roundset_test' ||
        connection.host !== '127.0.0.1') throw denied();
    return this.initialize(connection, true, now);
  }
  private static async initialize(connection: Connection, fixture: boolean, now: () => number) {
    if (connection.readyState !== 1 || !connection.db) throw denied();
    const hello = await connection.db.admin().command({ hello: 1 });
    if (!hello.setName || !hello.isWritablePrimary ||
        (fixture && (hello.setName !== 'rs0' || !Array.isArray(hello.hosts) ||
          hello.hosts.some((h: unknown) => typeof h !== 'string' || !/^(localhost|127\.0\.0\.1):\d+$/.test(h))))) throw denied();
    const store = new DurableEvaluationStore(connection, fixture, now);
    await store.rows.createIndex({ interviewId: 1, questionId: 1, version: 1 }, { unique: true });
    await store.rows.createIndex({ operationId: 1 }, { unique: true, partialFilterExpression: { questionId: '__aggregate__', version: 'restricted-grouped-v1' } });
    await store.rows.createIndex({ admittedAttemptId: 1 }, { unique: true, partialFilterExpression: { admittedAttemptId: { $type: 'string' } } });
    return store;
  }
  private get rows() {
    return this.#connection.getClient().db(this.#connection.name).collection<EvaluationRecord>('evaluations');
  }
  #check(session?: ClientSession) {
    if (this.#fixture && process.env.NODE_ENV !== 'test') throw denied();
    if (this.#connection.readyState !== 1 || (session !== undefined && !session.inTransaction())) throw denied();
    const now = time.safeParse(this.#now());
    if (!now.success) throw denied();
    return now.data;
  }
  assertCompositionConnection(connection: Connection): void {
    this.#check();
    if (connection !== this.#connection) throw denied();
  }
  private key(interviewId: string) { return 'free-evaluation-v1:' + interviewId; }
  private replay(row: EvaluationRecord, now: number): EvaluationClaimResult {
    if (row.result.status === 'PENDING') return { kind: 'PENDING', operationId: row.operationId, deadlineAt: row.deadlineAt };
    if (row.committedAt === undefined || row.committedAt > now) throw conflict();
    return { kind: 'REPLAY', operationId: row.operationId, committedAt: row.committedAt, result: terminal(row.result) };
  }
  /** Read existing operation only; no claim, budget or provider approval.
   * Caller has already authorized the completed interview in this session. */
  async lookupInTransaction(userId: string, interviewId: string, completedAt: number,
    idempotencyKey: string, expectedVersion: number, session: ClientSession): Promise<EvaluationClaimResult | null> {
    const now = this.#check(session);
    if (!id.safeParse(userId).success || !id.safeParse(interviewId).success ||
        !time.safeParse(completedAt).success || completedAt > now ||
        !z.string().uuid().safeParse(idempotencyKey).success ||
        !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw denied();
    const existing = await this.rows.findOne({ _id: this.key(interviewId) }, { session });
    if (!existing) return null;
    if (existing.userId !== userId || existing.completedAt !== completedAt ||
        (existing.idempotencyKey === idempotencyKey && existing.expectedVersion !== expectedVersion)) throw conflict();
    return this.replay(existing, now);
  }

  /** Scope must be derived by Chat 2 from the completed interview, never DTOs.
   * Existing operation is replayed even with a different key; same-key changed
   * payload conflicts. One evaluation per completed interview. */
  async claimInTransaction(scopeRaw: CompletedEvaluationScope, idempotencyKey: string,
    expectedVersion: number, session: ClientSession): Promise<EvaluationClaimResult> {
    const now = this.#check(session);
    const scope = parseScope(scopeRaw);
    if (!z.string().uuid().safeParse(idempotencyKey).success ||
        !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || now < scope.completedAt) throw denied();
    const existing = await this.rows.findOne({ _id: this.key(scope.interviewId) }, { session });
    if (existing) {
      if (existing.userId !== scope.userId || existing.completedAt !== scope.completedAt ||
          (existing.idempotencyKey === idempotencyKey && existing.expectedVersion !== expectedVersion)) throw conflict();
      // Expired PENDING is deliberately not automatically re-admitted or overwritten.
      // Caller must reconcile through the current completed-interview publication fence.
      return this.replay(existing, now);
    }
    if (scope.stateVersion !== expectedVersion) throw conflict();
    const operationId = randomUUID();
    const deadlineAt = scope.completedAt + 90000;
    const expired = now >= deadlineAt;
    const result = expired ? terminal({ status: 'UNAVAILABLE', overallScore: null }) : pending();
    await this.rows.insertOne({ ...scope, _id: this.key(scope.interviewId), questionId: '__aggregate__',
      version: 'restricted-grouped-v1', operationId, idempotencyKey, expectedVersion,
      deadlineAt, claimedAt: now, result, ...(expired ? { committedAt: now } : {}) }, { session });
    return expired ? { kind: 'COMMITTED', operationId, committedAt: now, result: terminal(result) }
      : { kind: 'CLAIMED', operationId, deadlineAt };
  }
  /** Called in the SAME transaction as the authoritative attempt-count CAS
   * and provider-account reservation. A mere returned permit is provisional.
   * This binds the one allowed evaluation attempt to the updated claim version.
   * It does not independently authorize or mint a provider permit. */
  async bindAttemptInTransaction(originalRaw: CompletedEvaluationScope, updatedRaw: CompletedEvaluationScope,
    operationId: string, attemptId: string, session: ClientSession): Promise<void> {
    const now = this.#check(session);
    const original = parseScope(originalRaw); const updated = parseScope(updatedRaw);
    if (!id.safeParse(attemptId).success || updated.userId !== original.userId ||
        updated.interviewId !== original.interviewId || updated.completedAt !== original.completedAt ||
        updated.generationEpoch !== original.generationEpoch || updated.claimNonce !== original.claimNonce ||
        updated.stateVersion !== original.stateVersion + 1) throw conflict();
    const write = await this.rows.updateOne({ _id: this.key(original.interviewId), userId: original.userId,
      operationId, completedAt: original.completedAt, generationEpoch: original.generationEpoch,
      claimNonce: original.claimNonce, stateVersion: original.stateVersion, 'result.status': 'PENDING',
      admittedAttemptId: { $exists: false }, deadlineAt: { $gt: now } },
    { $set: { admittedAttemptId: attemptId, admittedStateVersion: updated.stateVersion } }, { session });
    if (write.modifiedCount !== 1) throw conflict();
  }
  /** Called in the SAME fresh authorization + completed-claim write fence +
   * durable send-claim transaction. Advance only once, without a new attempt. */
  async bindSendVersionInTransaction(originalRaw: CompletedEvaluationScope, updatedRaw: CompletedEvaluationScope,
    operationId: string, attemptId: string, session: ClientSession): Promise<void> {
    const now = this.#check(session); const original = parseScope(originalRaw); const updated = parseScope(updatedRaw);
    if (updated.userId !== original.userId || updated.interviewId !== original.interviewId ||
        updated.completedAt !== original.completedAt || updated.generationEpoch !== original.generationEpoch ||
        updated.claimNonce !== original.claimNonce || updated.stateVersion !== original.stateVersion + 1) throw conflict();
    const write = await this.rows.updateOne({ _id: this.key(original.interviewId), userId: original.userId,
      operationId, completedAt: original.completedAt, generationEpoch: original.generationEpoch,
      claimNonce: original.claimNonce, admittedStateVersion: original.stateVersion,
      admittedAttemptId: attemptId, sendStateVersion: { $exists: false },
      'result.status': 'PENDING', deadlineAt: { $gt: now } },
    { $set: { sendStateVersion: updated.stateVersion } }, { session });
    if (write.modifiedCount !== 1) throw conflict();
  }

  /** Only a fenced completed-interview reconciliation may call this. It
   * cannot re-admit, overwrite a terminal result, or produce a score. */
  async expirePendingInTransaction(userId: string, interviewId: string, completedAt: number,
    operationId: string, session: ClientSession): Promise<void> {
    const now = this.#check(session);
    const write = await this.rows.updateOne({ _id: this.key(interviewId), userId, completedAt, operationId,
      'result.status': 'PENDING', deadlineAt: { $lte: now } },
    { $set: { result: { status: 'UNAVAILABLE', overallScore: null }, committedAt: now } }, { session });
    if (write.modifiedCount !== 1) throw conflict();
  }

  /** Caller performs current P2 + completed-interview publication CAS first.
   * The original claim binding is immutable. No stale/future score can publish.
   * An expired claim may only close as UNAVAILABLE. */
  async publishInTransaction(scopeRaw: CompletedEvaluationScope, operationId: string,
    resultRaw: unknown, session: ClientSession, attemptId?: string, detailsRaw?: unknown): Promise<boolean> {
    const now = this.#check(session); const scope = parseScope(scopeRaw);
    const result = terminal(resultRaw);
    // Retaining detailed private evidence is a fixture-only candidate until
    // privacy lifecycle/retention and live publication policy are approved.
    const details = detailsRaw === undefined ? undefined : parseGroupedScoreDetails(detailsRaw);
    if (details && (!this.#fixture || result.status !== 'AVAILABLE' ||
        details.interviewId !== scope.interviewId || details.completedAt !== scope.completedAt ||
        aggregateGroupedScore(details) !== result.overallScore)) throw conflict();
    const row = await this.rows.findOne({ _id: this.key(scope.interviewId), userId: scope.userId,
      operationId, completedAt: scope.completedAt, generationEpoch: scope.generationEpoch,
      claimNonce: scope.claimNonce }, { session });
    if (!row || now < row.claimedAt || (now >= row.deadlineAt && result.status !== 'UNAVAILABLE') ||
        scope.stateVersion !== (row.sendStateVersion ?? row.admittedStateVersion ?? row.stateVersion) ||
        attemptId !== row.admittedAttemptId ||
        (result.status === 'AVAILABLE' && row.admittedAttemptId === undefined)) return false;
    if (details && (row.sendStateVersion === undefined || !attemptId)) return false;
    if (row.result.status !== 'PENDING') return JSON.stringify(terminal(row.result)) === JSON.stringify(result) &&
      JSON.stringify(row.scoreDetails) === JSON.stringify(details);
    if (row.scoreDetails !== undefined) throw conflict();
    const write = await this.rows.updateOne({ _id: row._id, operationId, userId: scope.userId,
      'result.status': 'PENDING', generationEpoch: scope.generationEpoch, claimNonce: scope.claimNonce,
      stateVersion: row.stateVersion, ...(row.admittedAttemptId === undefined ? { admittedAttemptId: { $exists: false } }
        : { admittedAttemptId: row.admittedAttemptId, admittedStateVersion: row.admittedStateVersion }),
      ...(row.sendStateVersion === undefined ? { sendStateVersion: { $exists: false } } : { sendStateVersion: row.sendStateVersion }),
      scoreDetails: { $exists: false } }, { $set: { result, committedAt: now, ...(details ? { scoreDetails: details } : {}) } }, { session });
    return write.modifiedCount === 1;
  }
  /** Isolated report reader. Caller must establish fresh owner, completed state
   * and premium authority in this same transaction before reading private evidence. */
  async reportDetailsForFixture(userId: string, interviewId: string, completedAt: number,
    generationEpoch: number, session: ClientSession): Promise<GroupedScoreDetails | null> {
    const now = this.#check(session);
    if (!this.#fixture || !session.inTransaction() || !id.safeParse(userId).success ||
        !id.safeParse(interviewId).success || !time.safeParse(completedAt).success ||
        !Number.isSafeInteger(generationEpoch)) throw denied();
    const row = await this.rows.findOne({ _id: this.key(interviewId), userId, interviewId,
      completedAt, generationEpoch, questionId: '__aggregate__', version: 'restricted-grouped-v1' },
    { session, projection: { result: 1, scoreDetails: 1, committedAt: 1, admittedAttemptId: 1, sendStateVersion: 1 } });
    if (!row || row.scoreDetails === undefined) return null;
    const result = terminal(row.result);
    const details = parseGroupedScoreDetails(row.scoreDetails);
    if (result.status !== 'AVAILABLE' || !time.safeParse(row.committedAt).success ||
        row.committedAt! < completedAt || row.committedAt! > now ||
        !id.safeParse(row.admittedAttemptId).success || !Number.isSafeInteger(row.sendStateVersion) ||
        details.interviewId !== interviewId || details.completedAt !== completedAt ||
        aggregateGroupedScore(details) !== result.overallScore) throw conflict();
    return details;
  }

  /** Owner-scoped aggregate only; caller must authorize the current completed
   * interview before read. Missing/foreign result is indistinguishable. */
  async resultForOwner(userId: string, interviewId: string, session?: ClientSession): Promise<FreeInterviewResultData> {
    this.#check(session);
    if (!id.safeParse(userId).success || !id.safeParse(interviewId).success) throw denied();
    const row = await this.rows.findOne({ _id: this.key(interviewId), userId }, { session, projection: { result: 1 } });
    return FreeInterviewResultDataSchema.parse(row ? { status: row.result.status, overallScore: row.result.overallScore } : pending());
  }
}
