import { Types, type ClientSession, type Connection } from 'mongoose';
import { z } from 'zod';
import { HttpError, ServiceUnavailableError } from '../../core/errors.js';
import { InterviewStore } from '../interview/store.js';
import { decideIntegrity, initialIntegrityState, warningCounts, INTEGRITY_LIMITS } from './policy.js';
import { createHash } from 'node:crypto';

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const evidenceSchema = z.object({
  groupId: identifier, kind: z.enum(['FULLSCREEN_EXIT', 'TAB_SWITCH', 'DEVICE_MISSING', 'FACE_MISSING',
    'MULTIPLE_FACES', 'BACKGROUND_VOICE', 'CLIPBOARD', 'GAZE']),
  continuousMs: integer, persistent: z.boolean().optional(), precedingSilenceMs: integer.optional(),
}).strict();
const stateSchema = z.object({
  groups: z.array(z.object({ id: identifier, severity: z.enum(['YELLOW', 'RED']) }).strict()).max(7),
  noiseSeen: z.boolean(), lastDecisionAt: integer, terminatedAt: integer.nullable(), cooldownUntil: integer.nullable(),
}).strict().refine(s => new Set(s.groups.map(g => g.id)).size === s.groups.length &&
  (s.terminatedAt === null ? s.cooldownUntil === null : s.cooldownUntil === s.terminatedAt + INTEGRITY_LIMITS.cooldownMs));
const rowSchema = z.object({
  userId: z.instanceof(Types.ObjectId), interviewId: identifier, sequence: integer,
  digest: z.string().regex(/^[a-f0-9]{64}$/), state: stateSchema,
  decision: z.enum(['NONE', 'REVIEW_ONLY', 'YELLOW', 'RED', 'TERMINATE']),
}).strict();
type Row = z.infer<typeof rowSchema>;
type Evidence = z.infer<typeof evidenceSchema>;
const collectionName = 'p6IntegrityFixtureOnly';
function unavailable(): never { throw new ServiceUnavailableError('Integrity fixture unavailable'); }
function conflict(): never { throw new HttpError(409, 'INTERVIEW_STATE_CONFLICT', 'Integrity state conflict'); }
function projection(row: Row) {
  return { ...warningCounts(row.state), sequence: row.sequence, decision: row.decision,
    terminatedAt: row.state.terminatedAt, cooldownUntil: row.state.cooldownUntil };
}

/** Disposable replica-set prototype. NOT a live controller, HTTP route or
 * authorization fence. Inputs are synthetic server-normalized evidence only.
 * Caller owns the transaction and authenticates the owner in future integration.
 */
export class IntegrityReplicaFixture {
  private initialized = false;
  private readonly interviews: InterviewStore;
  constructor(private readonly db: Connection) { this.interviews = new InterviewStore(db); }
  private assertMode() {
    if (process.env.NODE_ENV !== 'test' || this.db.name !== 'roundset_test' ||
        this.db.host !== '127.0.0.1' || this.db.readyState !== 1 || !this.db.db) unavailable();
  }
  async initialize() {
    this.assertMode();
    const hello = await this.db.db!.admin().command({ hello: 1, maxTimeMS: 5000 });
    if (hello.setName !== 'rs0' || !hello.isWritablePrimary || !Array.isArray(hello.hosts) ||
        hello.hosts.some((h: unknown) => typeof h !== 'string' || !/^(localhost|127\.0\.0\.1):\d{1,5}$/.test(h))) unavailable();
    await this.interviews.initialize();
    const collection = this.db.db!.collection<Row>(collectionName);
    await collection.createIndex({ userId: 1, interviewId: 1 }, { unique: true });
    await collection.createIndex({ userId: 1, 'state.cooldownUntil': -1 });
    this.initialized = true;
  }
  private collection(tx: ClientSession) {
    this.assertMode();
    if (!this.initialized || !tx.inTransaction()) unavailable();
    return this.db.db!.collection<Row>(collectionName);
  }
  private async read(userId: Types.ObjectId, interviewId: string, tx: ClientSession) {
    const raw = await this.collection(tx).findOne({ userId, interviewId }, { session: tx });
    if (!raw) return null;
    const { _id: _mongoId, ...data } = raw;
    return rowSchema.parse(data);
  }
  async get(userId: string, interviewId: string, tx: ClientSession) {
    const row = await this.interviews.get(userId, interviewId, tx);
    const state = await this.read(row.userId, interviewId, tx);
    return state ? projection(state) : null;
  }
  /** Prototype admission check. Must be called inside future reservation fence;
   * not wired to the existing application and cannot grant permission. */
  async hasCooldown(userId: string, tx: ClientSession) {
    if (!/^[a-f0-9]{24}$/.test(userId)) conflict();
    const row = await this.collection(tx).findOne({ userId: new Types.ObjectId(userId),
      'state.cooldownUntil': { $gt: Date.now() } }, { session: tx });
    return row !== null;
  }
  async apply(userId: string, interviewId: string, sequence: number, raw: Evidence, tx: ClientSession) {
    const collection = this.collection(tx);
    const evidence = evidenceSchema.parse(raw);
    if (!integer.safeParse(sequence).success || sequence < 1) conflict();
    const digest = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
    const interview = await this.interviews.get(userId, interviewId, tx);
    const previous = await this.read(interview.userId, interviewId, tx);
    if (previous?.sequence === sequence) {
      if (previous.digest !== digest) conflict();
      return projection(previous);
    }
    if (sequence !== (previous?.sequence ?? 0) + 1) conflict();
    const now = new Date();
    if (interview.status !== 'ACTIVE' || !interview.hardExpiryAt || now >= interview.hardExpiryAt) conflict();
    const result = decideIntegrity(previous?.state ?? initialIntegrityState(), evidence, now.getTime());
    const next = rowSchema.parse({ userId: interview.userId, interviewId, sequence, digest,
      state: result.state, decision: result.decision });
    // CAS the existing interview row in the same transaction so terminal
    // updates cannot race a normal completion or a stale provider publication.
    const terminal = result.decision === 'TERMINATE';
    const nextInterview = { ...interview, stateVersion: interview.stateVersion + 1,
      ...(terminal ? { status: 'TERMINATED_INTEGRITY' as const, slotActive: false,
        publicSequence: interview.publicSequence + 1, generationEpoch: interview.generationEpoch + 1,
        currentQuestionId: null, generationNeeded: null, claim: null } : {}) };
    await this.interviews.replace(interview, nextInterview, tx);
    if (terminal) await this.interviews.appendEvent({ userId: interview.userId, interviewId,
      publicSequence: nextInterview.publicSequence, at: now, type: 'TERMINATED_INTEGRITY', data: {} }, tx);
    if (previous) {
      const write = await collection.replaceOne({ userId: interview.userId, interviewId, sequence: previous.sequence }, next, { session: tx });
      if (write.modifiedCount !== 1) conflict();
    } else await collection.insertOne(next, { session: tx });
    // No quota release/refund or second credit ledger; the existing started
    // interview retains its prior commit. Synthetic fixture does not verify that ledger.
    return projection(next);
  }
}
