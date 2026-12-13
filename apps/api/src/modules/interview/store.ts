import { Types, type ClientSession, type Connection } from 'mongoose';
import { InterviewResourceIdSchema, INTERVIEW_MVP_POLICY as P } from '@roundset/contracts';
import type { InterviewClaimSnapshot, PrivateAdmissionTransactionPorts } from '../ai/privateAdmission.js';
import { HttpError, ServiceUnavailableError } from '../../core/errors.js';
import { resolvePersistedGenerationSources } from './fixtureGeneration.js';
import { RestrictedLocalInterviewCapability } from './localCapability.js';
import { InterviewRecordSchema, QuestionRecordSchema, ResponseRecordSchema, InterviewEventSchema,
  IdempotencyRecordSchema, type InterviewRecord, type QuestionRecord, type ResponseRecord,
  type InterviewEvent, type IdempotencyRecord } from './storageSchemas.js';

type Index = { key: Record<string, 1 | -1>; unique?: boolean; partialFilterExpression?: { slotActive: true } };
const indexes: Record<string, Index[]> = {
  interviews: [
    { key: { interviewId: 1 }, unique: true },
    { key: { userId: 1 }, unique: true, partialFilterExpression: { slotActive: true } },
    { key: { userId: 1, createdAt: -1, interviewId: -1 } },
    { key: { status: 1, reservationExpiresAt: 1 } }, { key: { status: 1, effectiveDeadlineAt: 1 } },
  ],
  questions: [
    { key: { interviewId: 1, questionId: 1 }, unique: true },
    { key: { interviewId: 1, operationId: 1 }, unique: true },
    { key: { interviewId: 1, turnId: 1 }, unique: true },
  ],
  responses: [{ key: { interviewId: 1, turnId: 1 }, unique: true }],
  interviewEvents: [{ key: { interviewId: 1, publicSequence: 1 }, unique: true }],
  idempotencyRecords: [{ key: { userId: 1, route: 1, resource: 1, keyHash: 1 }, unique: true }],
};
function unavailable(): never { throw new ServiceUnavailableError('Interview persistence unavailable'); }
function conflict(): never { throw new HttpError(409, 'INTERVIEW_STATE_CONFLICT', 'Interview state conflict'); }
function missing(): never { throw new HttpError(404, 'NOT_FOUND', 'Interview not found'); }
function scope(userId: string, interviewId: string) {
  if (typeof userId !== 'string' || !/^[a-f0-9]{24}$/.test(userId) ||
      typeof interviewId !== 'string' || !InterviewResourceIdSchema.safeParse(interviewId).success) missing();
  return { userId: new Types.ObjectId(userId), interviewId };
}
function withoutMongoId<T extends { _id: Types.ObjectId }>(row: T) {
  const { _id: _mongoId, ...data } = row;
  return data;
}

/**
 * D-01 storage unit only. Explicit initialization in isolated tests, not
 * registered in the application. Future accepted controller must own the P2
 * and P3 fences, transaction lifecycle, claim and deadline decisions.
 * No write method is reachable from HTTP or starts/commits a transaction.
 */
export class InterviewStore {
  private ready = false;
  constructor(
    private readonly connection: Connection,
    private readonly local?: RestrictedLocalInterviewCapability,
    private readonly allowRuntime = false,
  ) {}
  private assertMode() {
    if (this.local) {
      if (!(this.local instanceof RestrictedLocalInterviewCapability) || this.local.connection !== this.connection) unavailable();
      this.local.assert();
    } else if (!this.allowRuntime && process.env.NODE_ENV !== 'test') unavailable();
  }
  private db() {
    if (this.connection.readyState !== 1 || !this.connection.db) unavailable();
    return this.connection.db;
  }
  private collection<T extends object>(name: string) {
    return this.db().collection<T>(name);
  }
  async initialize(): Promise<void> {
    this.assertMode();
    this.ready = false;
    const db = this.db();
    const existing = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const [name, required] of Object.entries(indexes)) {
      if (!existing.some(x => x.name === name)) await db.createCollection(name);
      const collection = db.collection(name);
      for (const index of required) await collection.createIndex(index.key, {
        unique: index.unique ?? false,
        ...(index.partialFilterExpression ? { partialFilterExpression: index.partialFilterExpression } : {}),
      });
      const actual = await collection.listIndexes().toArray();
      for (const index of required) {
        if (!actual.some(x => JSON.stringify(x.key) === JSON.stringify(index.key) &&
            (x.unique === true) === (index.unique === true) && !x.sparse && !x.collation &&
            x.expireAfterSeconds === undefined &&
            JSON.stringify(x.partialFilterExpression ?? null) === JSON.stringify(index.partialFilterExpression ?? null))) unavailable();
      }
      // A foreign TTL or unexpected unique constraint is not silently accepted.
      if (actual.some(x => x.expireAfterSeconds !== undefined || (x.unique === true &&
          x.name !== '_id_' && !required.some(i => i.unique && JSON.stringify(i.key) === JSON.stringify(x.key))))) unavailable();
    }
    this.ready = true;
  }
  private transaction(tx: ClientSession): void {
    this.assertMode();
    if (!this.ready || !tx.inTransaction()) unavailable();
  }
  async insert(row: InterviewRecord, tx: ClientSession): Promise<void> {
    this.transaction(tx);
    const parsed = InterviewRecordSchema.parse(row);
    if (parsed.status !== 'PREFLIGHT' || parsed.stateVersion !== 0 || parsed.publicSequence !== 0 ||
        parsed.generationEpoch !== 0 || parsed.attemptsUsedTotal !== 0 || parsed.generationNeeded !== null ||
        parsed.claim !== null || parsed.planSnapshot !== null) conflict();
    await this.collection<InterviewRecord>('interviews').insertOne(parsed, { session: tx });
  }
  async get(userId: string, interviewId: string, tx: ClientSession): Promise<InterviewRecord> {
    this.transaction(tx);
    const row = await this.collection<InterviewRecord>('interviews').findOne(scope(userId, interviewId), { session: tx });
    if (!row) missing();
    return InterviewRecordSchema.parse(withoutMongoId(row));
  }
  async getActive(userId: string, tx: ClientSession): Promise<InterviewRecord | null> {
    this.transaction(tx);
    const owner = scope(userId, 'active').userId;
    const row = await this.collection<InterviewRecord>('interviews').findOne({ userId: owner, slotActive: true }, { session: tx });
    return row ? InterviewRecordSchema.parse(withoutMongoId(row)) : null;
  }
  /** Replace the authoritative row only at the exact observed version.
   * This is storage CAS, NOT a lifecycle authorization decision. */
  async replace(expected: InterviewRecord, next: InterviewRecord, tx: ClientSession): Promise<void> {
    this.transaction(tx);
    const before = InterviewRecordSchema.parse(expected), after = InterviewRecordSchema.parse(next);
    if (!before.userId.equals(after.userId) || before.interviewId !== after.interviewId ||
        before.reservationId !== after.reservationId || before.periodKey !== after.periodKey ||
        before.createdAt.getTime() !== after.createdAt.getTime() ||
        before.periodEndAt.getTime() !== after.periodEndAt.getTime() ||
        before.reservationExpiresAt.getTime() !== after.reservationExpiresAt.getTime() ||
        JSON.stringify(before.config) !== JSON.stringify(after.config) ||
        after.stateVersion !== before.stateVersion + 1 ||
        after.publicSequence < before.publicSequence || after.publicSequence > before.publicSequence + 1 ||
        after.generationEpoch < before.generationEpoch || after.generationEpoch > before.generationEpoch + 1 ||
        after.attemptsUsedTotal < before.attemptsUsedTotal || after.attemptsUsedTotal > before.attemptsUsedTotal + 1 ||
        after.mainQuestions < before.mainQuestions || after.followUps < before.followUps ||
        after.finalizedAnswers < before.finalizedAnswers ||
        (!before.slotActive && after.slotActive) ||
        (!before.slotActive && before.status !== after.status) ||
        (before.startedAt !== null && (after.startedAt?.getTime() !== before.startedAt.getTime() ||
          after.effectiveDeadlineAt?.getTime() !== before.effectiveDeadlineAt?.getTime())) ||
        (before.planSnapshot !== null && JSON.stringify(before.planSnapshot) !== JSON.stringify(after.planSnapshot))) conflict();
    const result = await this.collection<InterviewRecord>('interviews').replaceOne({
      ...scope(String(before.userId), before.interviewId), stateVersion: before.stateVersion,
      status: before.status, publicSequence: before.publicSequence, generationEpoch: before.generationEpoch,
    }, after, { session: tx });
    if (result.modifiedCount !== 1) conflict();
  }
  /** Storage-level port, test only. Caller must apply P2 and provider consent
   * fences and account permit admission in the same transaction. */
  readonly loadClaim: PrivateAdmissionTransactionPorts['loadClaim'] = async (userId, interviewId, operationId, tx) => {
    const row = await this.get(userId, interviewId, tx);
    const intent = row.generationNeeded, claim = row.claim;
    const now = Date.now();
    if ((row.status !== 'READY' && row.status !== 'ACTIVE') || !intent || !claim ||
        intent.operationId !== operationId || intent.purpose === 'EVALUATION' ||
        now >= claim.leaseUntil.getTime() || now >= claim.deadlineAt.getTime()) conflict();
    const cutoff = row.status === 'READY' ?
      Math.min(row.reservationExpiresAt.getTime(), row.periodEndAt.getTime(), row.readyExpiresAt?.getTime() ?? 0) :
      Math.min(row.hardExpiryAt?.getTime() ?? 0, row.effectiveDeadlineAt?.getTime() ?? 0);
    if (claim.deadlineAt.getTime() > cutoff || now >= cutoff) conflict();
    if (row.status === 'READY' && !['PLAN', 'QUESTION', 'START_BUNDLE'].includes(intent.purpose)) conflict();
    return { userId, interviewId, operationId, status: row.status, generationEpoch: row.generationEpoch,
      claimNonce: claim.nonce, stateVersion: row.stateVersion, leaseUntil: claim.leaseUntil.getTime(),
      deadlineAt: claim.deadlineAt.getTime(), purpose: intent.purpose, attemptsUsed: row.attemptsUsedTotal };
  };

  async assertCurrentClaim(expected: InterviewClaimSnapshot, tx: ClientSession): Promise<InterviewRecord> {
    const actual = await this.loadClaim(expected.userId, expected.interviewId, expected.operationId, tx);
    const keys: (keyof InterviewClaimSnapshot)[] = ['userId', 'interviewId', 'operationId', 'status',
      'generationEpoch', 'claimNonce', 'stateVersion', 'leaseUntil', 'deadlineAt', 'purpose', 'attemptsUsed'];
    if (keys.some(key => actual[key] !== expected[key])) conflict();
    return this.get(expected.userId, expected.interviewId, tx);
  }
  async fenceCurrentClaim(expected: InterviewClaimSnapshot, tx: ClientSession): Promise<InterviewClaimSnapshot> {
    const row = await this.assertCurrentClaim(expected, tx);
    await this.replace(row, { ...row, stateVersion: row.stateVersion + 1 }, tx);
    return { ...expected, stateVersion: expected.stateVersion + 1 };
  }
  readonly fenceInterviewClaim: PrivateAdmissionTransactionPorts['fenceInterviewClaim'] = async (expected, tx) => {
    const actual = await this.loadClaim(expected.userId, expected.interviewId, expected.operationId, tx);
    const keys: (keyof InterviewClaimSnapshot)[] = ['userId', 'interviewId', 'operationId', 'status',
      'generationEpoch', 'claimNonce', 'stateVersion', 'leaseUntil', 'deadlineAt', 'purpose', 'attemptsUsed'];
    if (keys.some(key => expected[key] !== actual[key]) ||
        actual.attemptsUsed >= P.maxProviderAttempts - 1) conflict();
    const now = new Date();
    const result = await this.collection<InterviewRecord>('interviews').updateOne({
      ...scope(actual.userId, actual.interviewId), slotActive: true, status: actual.status,
      stateVersion: actual.stateVersion, generationEpoch: actual.generationEpoch,
      attemptsUsedTotal: actual.attemptsUsed, 'generationNeeded.operationId': actual.operationId,
      'generationNeeded.purpose': actual.purpose, 'claim.nonce': actual.claimNonce,
      'claim.leaseUntil': { $eq: new Date(actual.leaseUntil), $gt: now },
      'claim.deadlineAt': { $eq: new Date(actual.deadlineAt), $gt: now },
    }, { $inc: { stateVersion: 1, attemptsUsedTotal: 1 } }, { session: tx });
    if (result.modifiedCount !== 1) conflict();
    return { ...actual, stateVersion: actual.stateVersion + 1, attemptsUsed: actual.attemptsUsed + 1 };
  };

  /** Bounded immutable response source lookup; exact version mapping remains
   * the admitted resolver's responsibility. No transcript is logged. */
  async getFinalizedResponse(userId: string, interviewId: string, turnId: string, tx: ClientSession): Promise<ResponseRecord> {
    this.transaction(tx);
    if (typeof turnId !== 'string' || !InterviewResourceIdSchema.safeParse(turnId).success) missing();
    await this.get(userId, interviewId, tx);
    const row = await this.collection<ResponseRecord>('responses').findOne({
      ...scope(userId, interviewId), turnId,
    }, { session: tx });
    if (!row) missing();
    return ResponseRecordSchema.parse(withoutMongoId(row));
  }

  /** Re-resolve the exact canonical source set from durable records in the
   * caller's transaction. Still subject to the store's fixture-only gate;
   * Chat 3 owns consent, account reservation, permit and send authorization. */
  readonly loadSourceResolver: PrivateAdmissionTransactionPorts['loadSourceResolver'] = async (userId, interviewId, intent, tx) => {
    await this.loadClaim(userId, interviewId, intent.operationId, tx);
    const row = await this.get(userId, interviewId, tx);
    return resolvePersistedGenerationSources(row, await this.questions(userId, interviewId, tx),
      await this.responses(userId, interviewId, tx), intent, Date.now());
  };

  async questions(userId: string, interviewId: string, tx: ClientSession): Promise<QuestionRecord[]> {
    this.transaction(tx);
    await this.get(userId, interviewId, tx);
    const rows = await this.collection<QuestionRecord>('questions').find(scope(userId, interviewId), { session: tx })
      .sort({ version: 1 }).limit(P.maxFinalizedAnswers + 1).toArray();
    if (rows.length > P.maxFinalizedAnswers) conflict();
    return rows.map(row => QuestionRecordSchema.parse(withoutMongoId(row)));
  }
  async responses(userId: string, interviewId: string, tx: ClientSession): Promise<ResponseRecord[]> {
    this.transaction(tx);
    await this.get(userId, interviewId, tx);
    const rows = await this.collection<ResponseRecord>('responses').find(scope(userId, interviewId), { session: tx })
      .sort({ publicSequence: 1 }).limit(P.maxFinalizedAnswers + 1).toArray();
    if (rows.length > P.maxFinalizedAnswers) conflict();
    return rows.map(row => ResponseRecordSchema.parse(withoutMongoId(row)));
  }
  async completedAt(userId: string, interviewId: string, tx: ClientSession): Promise<Date> {
    this.transaction(tx);
    const row = await this.get(userId, interviewId, tx);
    if (row.status !== 'COMPLETED') conflict();
    const event = await this.collection<InterviewEvent>('interviewEvents').findOne({
      ...scope(userId, interviewId), type: 'COMPLETED', publicSequence: row.publicSequence,
    }, { session: tx });
    if (!event) conflict();
    return InterviewEventSchema.parse(withoutMongoId(event)).at;
  }
  async history(userId: string, limit: number, after: { createdAt: Date; interviewId: string } | null,
    tx: ClientSession): Promise<InterviewRecord[]> {
    this.transaction(tx);
    if (!Number.isInteger(limit) || limit < 1 || limit > 51) conflict();
    const user = scope(userId, 'history').userId;
    if (after && (!Number.isFinite(after.createdAt.getTime()) ||
        !InterviewResourceIdSchema.safeParse(after.interviewId).success)) conflict();
    const rows = await this.collection<InterviewRecord>('interviews').find({ userId: user,
      ...(after ? { $or: [{ createdAt: { $lt: after.createdAt } },
        { createdAt: after.createdAt, interviewId: { $lt: after.interviewId } }] } : {}),
    }, { session: tx }).sort({ createdAt: -1, interviewId: -1 }).limit(limit).toArray();
    return rows.map(row => InterviewRecordSchema.parse(withoutMongoId(row)));
  }

  async appendQuestion(row: QuestionRecord, tx: ClientSession): Promise<void> {
    this.transaction(tx);
    const q = QuestionRecordSchema.parse(row);
    if (this.local || q.provider !== 'MOCK') unavailable();
    const interview = await this.get(String(q.userId), q.interviewId, tx);
    if (interview.currentQuestionId !== q.questionId || interview.status !== 'ACTIVE') conflict();
    await this.collection<QuestionRecord>('questions').insertOne(q, { session: tx });
  }
  async appendResponse(row: ResponseRecord, tx: ClientSession): Promise<void> {
    this.transaction(tx);
    const response = ResponseRecordSchema.parse(row);
    const interview = await this.get(String(response.userId), response.interviewId, tx);
    const question = await this.collection<QuestionRecord>('questions').findOne({
      ...scope(String(response.userId), response.interviewId), questionId: response.questionId, turnId: response.turnId,
    }, { session: tx });
    if (!question || response.publicSequence !== interview.publicSequence || interview.currentQuestionId !== null) conflict();
    await this.collection<ResponseRecord>('responses').insertOne(response, { session: tx });
  }
  async appendEvent(row: InterviewEvent, tx: ClientSession): Promise<void> {
    this.transaction(tx);
    const event = InterviewEventSchema.parse(row);
    const interview = await this.get(String(event.userId), event.interviewId, tx);
    if (event.publicSequence !== interview.publicSequence) conflict();
    await this.collection<InterviewEvent>('interviewEvents').insertOne(event, { session: tx });
  }
  async insertReceipt(row: IdempotencyRecord, tx: ClientSession): Promise<void> {
    this.transaction(tx);
    const record = IdempotencyRecordSchema.parse(row);
    await this.get(String(record.userId), record.interviewId, tx);
    await this.collection<IdempotencyRecord>('idempotencyRecords').insertOne(record, { session: tx });
  }
  async getReceipt(userId: string, route: IdempotencyRecord['route'], resource: string,
    keyHash: string, tx: ClientSession): Promise<IdempotencyRecord | null> {
    this.transaction(tx);
    if (typeof keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(keyHash) ||
        typeof resource !== 'string' || resource.length > 130 ||
        !['CREATE', 'PREFLIGHT', 'START', 'FINALIZE', 'ADVANCE', 'RESUME', 'RECONCILE', 'COMPLETE', 'ABORT', 'EVALUATE'].includes(route)) conflict();
    const row = await this.collection<IdempotencyRecord>('idempotencyRecords').findOne({
      userId: scope(userId, 'receipt').userId, route, resource, keyHash,
    }, { session: tx });
    return row ? IdempotencyRecordSchema.parse(withoutMongoId(row)) : null;
  }
  async countReceipts(userId: string, route: IdempotencyRecord['route'], resource: string, tx: ClientSession) {
    this.transaction(tx);
    return this.collection<IdempotencyRecord>('idempotencyRecords').countDocuments({
      userId: scope(userId, 'receipt').userId, route, resource,
    }, { session: tx, limit: 33 });
  }
  /** Pending receipt can be completed once; the committed record is never replaced. */
  async completeReceipt(expected: IdempotencyRecord, receipt: NonNullable<IdempotencyRecord['receipt']>, tx: ClientSession) {
    this.transaction(tx);
    const row = IdempotencyRecordSchema.parse(expected);
    if (row.status !== 'IN_PROGRESS') conflict();
    const next = IdempotencyRecordSchema.parse({ ...row, status: 'COMPLETED', lockedUntil: null, receipt });
    const result = await this.collection<IdempotencyRecord>('idempotencyRecords').replaceOne({
      ...scope(String(row.userId), row.interviewId), route: row.route, resource: row.resource,
      keyHash: row.keyHash, payloadDigest: row.payloadDigest, operationId: row.operationId,
      status: 'IN_PROGRESS', lockedUntil: row.lockedUntil,
    }, next, { session: tx });
    if (result.modifiedCount !== 1) conflict();
  }
}
