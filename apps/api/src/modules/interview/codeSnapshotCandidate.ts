import { createHash } from 'node:crypto';
import { Types, type ClientSession, type Connection } from 'mongoose';
import { z } from 'zod';
import { CODE_CANDIDATE_LIMITS as L, CodeCandidateSnapshotSchema, ReadCodeCandidateSchema,
  SaveCodeCandidateSchema, CodeSubmissionCandidateSchema, InterviewResourceIdSchema,
  type CodeCandidateSnapshot, type ReadCodeCandidate } from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../../core/errors.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../auth/authorizationFence.js';
import { runAuthTransaction } from '../auth/transaction.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { IntegrityService } from '../integrity/service.js';
import { InterviewStore } from './store.js';
import { describeStaticCode } from './staticCodeCandidate.js';
import { reviewCodeCues } from './codeReviewCandidate.js';
import { Phase3EntitlementCandidate } from '../entitlements/phase3Candidate.js';
import type { EntitlementService } from '../entitlements/service.js';

const collectionName = 'codeSnapshotsCandidate';
const submissionsName = 'codeSubmissionsCandidate';
const storedSchema = CodeCandidateSnapshotSchema.extend({ userId: z.instanceof(Types.ObjectId) }).strict();
type Stored = z.infer<typeof storedSchema>;
const storedSubmission = z.object({ userId: z.instanceof(Types.ObjectId),
  submission: CodeSubmissionCandidateSchema }).strict();
type StoredSubmission = z.infer<typeof storedSubmission>;
const submissionIndex = { userId: 1, 'submission.interviewId': 1, 'submission.turnId': 1 } as const;
function sourceDigest(snapshot: CodeCandidateSnapshot) {
  return createHash('sha256').update(JSON.stringify([
    'CodeSnapshotCandidate.v1', snapshot.interviewId, snapshot.questionId, snapshot.turnId,
    snapshot.publicSequence, snapshot.revision, snapshot.language, snapshot.source, snapshot.savedAt,
  ])).digest('hex');
}
const unavailable = () => new ServiceUnavailableError('Code workspace unavailable');
const conflict = () => new HttpError(409, 'INTERVIEW_STATE_CONFLICT', 'Code workspace state conflict');
const invalid = () => new InvalidInputError('Invalid code snapshot');
const exactIndex = { userId: 1, interviewId: 1, turnId: 1, revision: 1 } as const;
function project(raw: unknown): CodeCandidateSnapshot {
  const { userId: _userId, ...data } = storedSchema.parse(raw);
  return CodeCandidateSnapshotSchema.parse(data);
}

/** Storage/recovery candidate, reachable only through explicit disposable test composition.
 * Only an explicitly created disposable replica fixture can use these methods.
 * No source execution, inference, provider dispatch, or report/Free DTO changes.
 * P2 writes serialize same-owner controller operations and consent withdrawal. */
export class CodeSnapshotCandidate {
  private constructor(private readonly conn: Connection, private readonly consent: RequiredConsent,
    private readonly interviews: InterviewStore, private readonly integrity: IntegrityService,
    private readonly reviewPremium?: Phase3EntitlementCandidate | EntitlementService,
    private readonly allowRuntime = false) {}
  private check() {
    if (!this.allowRuntime && (process.env.NODE_ENV !== 'test' || this.conn.name !== 'roundset_test' ||
        this.conn.host !== '127.0.0.1')) throw unavailable();
    if (this.conn.readyState !== 1 || !this.conn.db) throw unavailable();
    return this.conn.db;
  }
  static async createReplicaFixture(conn: Connection, consent: RequiredConsent) {
    if (process.env.NODE_ENV !== 'test' || conn.name !== 'roundset_test' ||
        conn.host !== '127.0.0.1' || conn.readyState !== 1 || !conn.db ||
        !consent?.policyId?.trim() || !consent.version?.trim()) throw unavailable();
    const hello = await conn.db.admin().command({ hello: 1 });
    if (hello.setName !== 'rs0' || !hello.isWritablePrimary || !Array.isArray(hello.hosts) ||
        !hello.hosts.length || hello.hosts.some((h: unknown) => typeof h !== 'string' ||
          !/^(localhost|127\.0\.0\.1):\d+$/.test(h))) throw unavailable();
    const interviews = new InterviewStore(conn);
    await interviews.initialize();
    const integrity = new IntegrityService(conn);
    await integrity.initialize();
    const rows = conn.db.collection<Stored>(collectionName);
    await rows.createIndex(exactIndex, { unique: true });
    const indexes = await rows.listIndexes().toArray();
    if (!indexes.some(i => JSON.stringify(i.key) === JSON.stringify(exactIndex) && i.unique === true &&
        !i.sparse && !i.collation && !i.partialFilterExpression && i.expireAfterSeconds === undefined) ||
        indexes.some(i => i.expireAfterSeconds !== undefined || (i.unique && i.name !== '_id_' &&
          JSON.stringify(i.key) !== JSON.stringify(exactIndex)))) throw unavailable();
    const submissions = conn.db.collection<StoredSubmission>(submissionsName);
    await submissions.createIndex(submissionIndex, { unique: true });
    const submissionIndexes = await submissions.listIndexes().toArray();
    if (!submissionIndexes.some(i => JSON.stringify(i.key) === JSON.stringify(submissionIndex) &&
        i.unique === true && !i.sparse && !i.collation && !i.partialFilterExpression && i.expireAfterSeconds === undefined) ||
        submissionIndexes.some(i => i.expireAfterSeconds !== undefined || (i.unique && i.name !== '_id_' &&
          JSON.stringify(i.key) !== JSON.stringify(submissionIndex)))) throw unavailable();
    return new CodeSnapshotCandidate(conn, Object.freeze({ ...consent }), interviews, integrity);
  }
  /** Explicitly separate review composition. Existing save/recovery callers
   * do not acquire an entitlement dependency or review authority. */
  static async createReviewFixture(conn: Connection, consent: RequiredConsent) {
    const fixture = await this.createReplicaFixture(conn, consent);
    const premium = new Phase3EntitlementCandidate(conn);
    await premium.initialize();
    return new CodeSnapshotCandidate(conn, fixture.consent, fixture.interviews, fixture.integrity, premium, false);
  }
  static async createProduction(conn: Connection, consent: RequiredConsent, entitlements: EntitlementService) {
    if (conn.readyState !== 1 || !conn.db || !consent?.policyId?.trim() || !consent.version?.trim()) throw unavailable();
    const interviews = new InterviewStore(conn, undefined, true);
    await interviews.initialize();
    const integrity = new IntegrityService(conn);
    await integrity.initialize();
    const rows = conn.db.collection<Stored>(collectionName);
    await rows.createIndex(exactIndex, { unique: true });
    const submissions = conn.db.collection<StoredSubmission>(submissionsName);
    await submissions.createIndex(submissionIndex, { unique: true });
    return new CodeSnapshotCandidate(conn, Object.freeze({ ...consent }), interviews, integrity, entitlements, true);
  }
  private rows() { return this.check().collection<Stored>(collectionName); }
  private submissions() { return this.check().collection<StoredSubmission>(submissionsName); }
  assertComposition(conn: Connection, consent: RequiredConsent) {
    this.check();
    if (this.conn !== conn || consent.policyId !== this.consent.policyId ||
        consent.version !== this.consent.version) throw unavailable();
  }
  private async submission(userId: Types.ObjectId, interviewId: string, turnId: string, tx: ClientSession) {
    if (!tx.inTransaction()) throw unavailable();
    const row = await this.submissions().findOne({ userId, 'submission.interviewId': interviewId,
      'submission.turnId': turnId }, { session: tx });
    if (!row) return null;
    const { _id: _mongoId, ...raw } = row;
    const parsed = storedSubmission.safeParse(raw);
    if (!parsed.success || !parsed.data.userId.equals(userId) ||
        parsed.data.submission.interviewId !== interviewId || parsed.data.submission.turnId !== turnId)
      throw unavailable();
    return parsed.data.submission;
  }

  /** Called exclusively by the fixture controller inside the same transaction
   * that finalizes the answer, transitions the interview and inserts its receipt.
   * The controller must own commit/abort; this is not an HTTP operation. */
  async bindFinalization(claims: AccessTokenPayload, interviewId: string, raw: ReadCodeCandidate,
    codeRevision: number, operationId: string, finalizedAt: Date, tx: ClientSession): Promise<void> {
    if (!tx.inTransaction()) throw unavailable();
    const input = ReadCodeCandidateSchema.safeParse(raw);
    if (!input.success) throw invalid();
    const { row, scope } = await this.current(claims, interviewId, input.data, tx);
    const snapshot = await this.latest(scope, input.data, tx);
    if (!snapshot || snapshot.revision !== codeRevision || !snapshot.source.trim() ||
        !row.effectiveDeadlineAt || finalizedAt >= row.effectiveDeadlineAt ||
        Date.parse(snapshot.savedAt) > finalizedAt.getTime() ||
        await this.submission(row.userId, interviewId, scope.turnId, tx)) throw conflict();
    const submission = CodeSubmissionCandidateSchema.parse({
      schemaVersion: 'CodeSubmissionCandidate.v1', interviewId, questionId: snapshot.questionId,
      turnId: snapshot.turnId, sourceRevision: snapshot.revision, sourceSequence: snapshot.publicSequence,
      finalizedSequence: snapshot.publicSequence + 1, language: snapshot.language,
      sourceDigest: sourceDigest(snapshot), operationId, finalizedAt: finalizedAt.toISOString(),
    });
    await this.submissions().insertOne({ userId: row.userId, submission, _id: new Types.ObjectId() }, { session: tx });
  }
  private async verifyFinalized(userId: string, interviewId: string, turnId: string, tx: ClientSession) {
    const row = await this.interviews.get(userId, interviewId, tx);
    const submission = await this.submission(row.userId, interviewId, turnId, tx);
    if (!submission) return null;
    const snapshot = await this.latest({ userId: row.userId, interviewId, turnId },
      { questionId: submission.questionId, turnId, expectedSequence: submission.sourceSequence }, tx);
    const response = await this.interviews.getFinalizedResponse(userId, interviewId, turnId, tx);
    const receipt = await this.interviews.getReceipt(userId, 'FINALIZE', interviewId + ':' + turnId,
      createHash('sha256').update('logical:FINALIZE:' + interviewId + ':' + turnId).digest('hex'), tx);
    if (!snapshot || snapshot.revision !== submission.sourceRevision || snapshot.language !== submission.language ||
        sourceDigest(snapshot) !== submission.sourceDigest || response.questionId !== submission.questionId ||
        response.publicSequence !== submission.finalizedSequence ||
        response.finalizedAt.toISOString() !== submission.finalizedAt ||
        Date.parse(snapshot.savedAt) > response.finalizedAt.getTime() ||
        !receipt?.receipt || receipt.operationId !== submission.operationId ||
        receipt.receipt.committedOutcome !== 'ANSWER_FINALIZED' ||
        receipt.receipt.committedAt !== submission.finalizedAt) throw unavailable();
    return { row, snapshot, submission };
  }

  async assertFinalizedReplay(userId: string, interviewId: string, turnId: string, revision: number,
    operationId: string, tx: ClientSession): Promise<void> {
    const result = await this.verifyFinalized(userId, interviewId, turnId, tx);
    if (!result || result.submission.sourceRevision !== revision ||
        result.submission.operationId !== operationId) throw unavailable();
  }

  /** Internal, non-egress review port; deliberately no HTTP or report mount.
   * Only completed, owner-authorized, receipt-bound source can be inspected. */
  async completedStaticReview(claims: AccessTokenPayload, interviewId: string, turnId: string) {
    this.check();
    return runAuthTransaction(this.conn, async tx => {
      await fenceAuthorizedMutation(this.conn, claims, tx, this.consent);
      const row = await this.interviews.get(claims.sub, interviewId, tx);
      if (row.status !== 'COMPLETED' || row.slotActive) throw conflict();
      const result = await this.verifyFinalized(claims.sub, interviewId, turnId, tx);
      if (!result) throw conflict();
      return describeStaticCode(result.snapshot);
    });
  }
  /** Internal premium review port: no HTTP exposure, source transfer or AI.
   * Authority and exact immutable submission are checked in the same transaction. */
  async completedReviewCandidate(claims: AccessTokenPayload, interviewId: string, turnId: string) {
    this.check();
    const premium = this.reviewPremium;
    if (!premium) throw unavailable();
    return runAuthTransaction(this.conn, async tx => {
      await premium.requirePremium(claims, tx);
      await fenceAuthorizedMutation(this.conn, claims, tx, this.consent);
      const row = await this.interviews.get(claims.sub, interviewId, tx);
      if (row.status !== 'COMPLETED' || row.slotActive || row.claim || row.generationNeeded) throw conflict();
      const result = await this.verifyFinalized(claims.sub, interviewId, turnId, tx);
      if (!result) throw conflict();
      return reviewCodeCues(result.snapshot);
    });
  }
  /** Internal self-export candidate for one existing turn. Privacy access,
   * not premium review or consent to AI processing. No HTTP mount, cached
   * export snapshot, deletion handler or lifecycle policy. */
  async exportOwnedTurnCandidate(claims: AccessTokenPayload, raw: unknown) {
    this.check();
    const scope = z.object({ interviewId: InterviewResourceIdSchema, turnId: InterviewResourceIdSchema }).strict().safeParse(raw);
    if (!scope.success) throw invalid();
    const { interviewId, turnId } = scope.data;
    return runAuthTransaction(this.conn, async tx => {
      await fenceAuthorizedMutation(this.conn, claims, tx, null);
      return this.exportTurnInTransaction(claims.sub, interviewId, turnId, tx);
    });
  }
  private async exportTurnInTransaction(owner: string, interviewId: string, turnId: string, tx: ClientSession) {
    if (!tx.inTransaction()) throw unavailable();
    const row = await this.interviews.get(owner, interviewId, tx);
    const question = (await this.interviews.questions(owner, interviewId, tx)).find(q => q.turnId === turnId);
    if (!question) throw conflict();
    const docs = await this.rows().find({ userId: row.userId, interviewId, turnId },
      { session: tx, maxTimeMS: 5000 }).sort({ revision: 1 }).limit(L.maxRevisionsPerTurn + 1).toArray();
    if (docs.length > L.maxRevisionsPerTurn) throw unavailable();
    const snapshots = docs.map((doc, i) => {
      const { _id: _mongoId, ...rawRecord } = doc;
      const parsed = storedSchema.safeParse(rawRecord);
      if (!parsed.success || !parsed.data.userId.equals(row.userId)) throw unavailable();
      const snapshot = project(rawRecord);
      if (snapshot.interviewId !== interviewId || snapshot.turnId !== turnId ||
          snapshot.questionId !== question.questionId || snapshot.revision !== i + 1 ||
          (i > 0 && (snapshot.publicSequence !== docs[0]?.publicSequence ||
            Date.parse(snapshot.savedAt) < Date.parse(docs[i - 1]!.savedAt)))) throw unavailable();
      return snapshot;
    });
    const bound = await this.verifyFinalized(owner, interviewId, turnId, tx);
    const submission = bound ? {
      sourceRevision: bound.submission.sourceRevision,
      finalizedAt: bound.submission.finalizedAt,
      finalizedSequence: bound.submission.finalizedSequence,
    } : null;
    // Missing binding does not imply that saved drafts were submitted.
    const result = {
      schemaVersion: 'CodeTurnSelfExportCandidate.v1' as const,
      interviewId, questionId: question.questionId, turnId, snapshots, submission,
      scope: 'SINGLE_TURN_ONLY' as const,
    };
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 5 * 1024 * 1024) throw unavailable();
    return result;
  }
  /** Complete Phase 8 code-domain export only within explicit fixture bounds.
   * Never silently truncate. Both draft and submission collections contribute
   * scope so orphaned/tampered binding records cannot be silently omitted. */
  async exportOwnedCodeInTransaction(claims: AccessTokenPayload, tx: ClientSession) {
    this.check();
    await fenceAuthorizedMutation(this.conn, claims, tx, null);
    const userId = new Types.ObjectId(claims.sub);
    const maxTurns = 12;
    const maxRows = maxTurns * L.maxRevisionsPerTurn;
    const drafts = await this.rows().find({ userId }, { session: tx, maxTimeMS: 5000 })
      .project<{ interviewId: string; turnId: string }>({ interviewId: 1, turnId: 1, _id: 0 })
      .limit(maxRows + 1).toArray();
    const bindings = await this.submissions().find({ userId }, { session: tx, maxTimeMS: 5000 })
      .project<{ submission: { interviewId: string; turnId: string } }>({
        'submission.interviewId': 1, 'submission.turnId': 1, _id: 0,
      }).limit(maxTurns + 1).toArray();
    if (drafts.length > maxRows || bindings.length > maxTurns) throw unavailable();
    const scopeSchema = z.object({ interviewId: InterviewResourceIdSchema, turnId: InterviewResourceIdSchema }).strict();
    const scopes = new Map<string, z.infer<typeof scopeSchema>>();
    for (const raw of [...drafts, ...bindings.map(b => b.submission)]) {
      const parsed = scopeSchema.safeParse(raw);
      if (!parsed.success) throw unavailable();
      scopes.set(JSON.stringify([parsed.data.interviewId, parsed.data.turnId]), parsed.data);
    }
    if (scopes.size > maxTurns) throw unavailable();
    const turns: Awaited<ReturnType<CodeSnapshotCandidate['exportTurnInTransaction']>>[] = [];
    let bytes = 0;
    for (const scope of [...scopes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value)) {
      const turn = await this.exportTurnInTransaction(claims.sub, scope.interviewId, scope.turnId, tx);
      bytes += Buffer.byteLength(JSON.stringify(turn), 'utf8');
      if (bytes > 5 * 1024 * 1024) throw unavailable();
      turns.push(turn);
    }
    return turns;
  }
  private async current(claims: AccessTokenPayload, interviewId: string, input: ReadCodeCandidate, tx: ClientSession) {
    this.check();
    await fenceAuthorizedMutation(this.conn, claims, tx, this.consent);
    const row = await this.interviews.get(claims.sub, interviewId, tx);
    const now = new Date();
    if (row.status !== 'ACTIVE' || !row.slotActive || row.claim || row.generationNeeded ||
        !row.effectiveDeadlineAt || row.effectiveDeadlineAt <= now || row.currentQuestionId !== input.questionId ||
        row.publicSequence !== input.expectedSequence) throw conflict();
    const question = (await this.interviews.questions(claims.sub, interviewId, tx))
      .find(q => q.questionId === input.questionId && q.turnId === input.turnId);
    if (!question || (await this.interviews.responses(claims.sub, interviewId, tx))
      .some(r => r.turnId === input.turnId)) throw conflict();
    // Missing integrity state is not evidence of an eligible active workspace.
    const integrity = await this.integrity.readRecord(claims.sub, interviewId, tx);
    if (!integrity || integrity.recoveryRequired || integrity.policyState.terminatedAt !== null) throw conflict();
    if (await this.submission(row.userId, interviewId, input.turnId, tx)) throw conflict();
    return { row, scope: { userId: row.userId, interviewId, turnId: input.turnId } };
  }
  private async latest(scope: { userId: Types.ObjectId; interviewId: string; turnId: string },
    input: ReadCodeCandidate, tx: ClientSession) {
    const raw = await this.rows().findOne(scope, { session: tx, sort: { revision: -1 } });
    if (!raw) return null;
    const { _id: _mongoId, ...record } = raw;
    const value = project(record);
    if (value.questionId !== input.questionId || value.publicSequence !== input.expectedSequence ||
        value.interviewId !== scope.interviewId || value.turnId !== scope.turnId ||
        !record.userId.equals(scope.userId)) throw unavailable();
    return value;
  }
  async read(claims: AccessTokenPayload, interviewId: string, raw: unknown): Promise<CodeCandidateSnapshot | null> {
    this.check();
    const input = ReadCodeCandidateSchema.safeParse(raw);
    if (!input.success) throw invalid();
    return runAuthTransaction(this.conn, async tx => {
      const { scope } = await this.current(claims, interviewId, input.data, tx);
      return this.latest(scope, input.data, tx);
    });
  }
  async save(claims: AccessTokenPayload, interviewId: string, raw: unknown): Promise<CodeCandidateSnapshot> {
    this.check();
    const parsed = SaveCodeCandidateSchema.safeParse(raw);
    if (!parsed.success) throw invalid();
    const input = parsed.data;
    return runAuthTransaction(this.conn, async tx => {
      const { row, scope } = await this.current(claims, interviewId, input, tx);
      const prior = await this.latest(scope, input, tx);
      const revision = prior?.revision ?? 0;
      const unchanged = prior?.language === input.language && prior.source === input.source;
      // A lost successful response may be replayed only for the exact latest
      // revision/payload. A different stale payload cannot overwrite it.
      if (prior && unchanged && (input.expectedRevision === revision || input.expectedRevision === revision - 1)) return prior;
      if (input.expectedRevision !== revision || revision >= L.maxRevisionsPerTurn) throw conflict();
      const now = new Date();
      if (!row.effectiveDeadlineAt || now >= row.effectiveDeadlineAt) throw conflict();
      const record = storedSchema.parse({ ...scope, schemaVersion: 'CodeSnapshotCandidate.v1',
        questionId: input.questionId, publicSequence: input.expectedSequence, revision: revision + 1,
        language: input.language, source: input.source, savedAt: now.toISOString() });
      // The MongoDB driver may attach _id to an insert argument. Validate the
      // response before insertion and isolate the driver-owned document.
      const snapshot = project(record);
      await this.rows().insertOne({ ...record, _id: new Types.ObjectId() }, { session: tx });
      return snapshot;
    });
  }
}
