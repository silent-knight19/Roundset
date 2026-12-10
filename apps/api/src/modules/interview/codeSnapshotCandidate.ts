import { Types, type ClientSession, type Connection } from 'mongoose';
import { z } from 'zod';
import { CODE_CANDIDATE_LIMITS as L, CodeCandidateSnapshotSchema, ReadCodeCandidateSchema,
  SaveCodeCandidateSchema, type CodeCandidateSnapshot, type ReadCodeCandidate } from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../../core/errors.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../auth/authorizationFence.js';
import { runAuthTransaction } from '../auth/transaction.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { IntegrityService } from '../integrity/service.js';
import { InterviewStore } from './store.js';

const collectionName = 'codeSnapshotsCandidate';
const storedSchema = CodeCandidateSnapshotSchema.extend({ userId: z.instanceof(Types.ObjectId) }).strict();
type Stored = z.infer<typeof storedSchema>;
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
    private readonly interviews: InterviewStore, private readonly integrity: IntegrityService) {}
  private check() {
    if (process.env.NODE_ENV !== 'test' || this.conn.name !== 'roundset_test' ||
        this.conn.host !== '127.0.0.1' || this.conn.readyState !== 1 || !this.conn.db) throw unavailable();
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
    return new CodeSnapshotCandidate(conn, Object.freeze({ ...consent }), interviews, integrity);
  }
  private rows() { return this.check().collection<Stored>(collectionName); }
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
