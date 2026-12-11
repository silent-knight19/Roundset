import { createHash, randomUUID } from 'node:crypto';
import { Types, type ClientSession, type Connection } from 'mongoose';
import { z } from 'zod';
import { ResumeTextCandidateSchema, JdCandidateSchema, RepositoryCandidateSchema,
  ResumeTextCandidateRequestSchema, JdCandidateRequestSchema, RepositoryCandidateRequestSchema,
  PersonalizedPlanRequestSchema, InterviewDifficultySchema, InterviewInputModeSchema } from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../../core/errors.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../auth/authorizationFence.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { runAuthTransaction } from '../auth/transaction.js';
import { Phase3EntitlementCandidate } from '../entitlements/phase3Candidate.js';
import { PersonalizationTextCandidate, extractResumeMentions, suggestPracticeTopics } from './textCandidate.js';
import type { RepositoryFixtureTransport } from './repositoryCandidate.js';
import { allocatePersonalizedPlan } from './planCandidate.js';
import { restrictedQuestion } from '../ai/rubrics/restricted.js';

const COLLECTION = 'personalizationSourcesCandidate';
const MAX_SOURCES = 12; // Disposable fixture resource bound, not a product quota.
const index = { userId: 1, sourceId: 1 } as const;
const unavailable = () => new ServiceUnavailableError('Personalization source unavailable');
const missing = () => new HttpError(404, 'NOT_FOUND', 'Personalization source unavailable');
const invalid = () => new InvalidInputError('Invalid personalization source');
const uuid = z.string().uuid();
const reference = z.object({ sourceId: uuid, revision: z.literal(1) }).strict();
const summary = z.union([ResumeTextCandidateSchema, JdCandidateSchema, RepositoryCandidateSchema]);
const record = reference.extend({
  schemaVersion: z.literal('PersonalizationSourceCandidate.v1'),
  createdAt: z.string().datetime(), summary,
  purpose: z.literal('HISTORICAL_PREVIEW_ONLY'),
}).strict();
const stored = record.extend({ userId: z.instanceof(Types.ObjectId),
  digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
type Source = z.infer<typeof record>;
type Stored = z.infer<typeof stored>;
const createInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('RESUME'), input: ResumeTextCandidateRequestSchema }).strict(),
  z.object({ kind: z.literal('JD'), input: JdCandidateRequestSchema }).strict(),
  z.object({ kind: z.literal('REPOSITORY'), input: RepositoryCandidateRequestSchema }).strict(),
]);
function digest(userId: Types.ObjectId, value: Source) {
  return createHash('sha256').update(JSON.stringify([String(userId), value])).digest('hex');
}

/** Explicit disposable replica fixture, never a trusted AI source resolver.
 * Persist only bounded server-derived summaries; no raw text, raw-source
 * fingerprint, file bytes, executable content or client-asserted provenance. */
export class PersonalizationSourceLifecycleCandidate {
  private constructor(private readonly conn: Connection, private readonly consent: RequiredConsent,
    private readonly premium: Phase3EntitlementCandidate, private readonly previews: PersonalizationTextCandidate) {}
  private check() {
    if (process.env.NODE_ENV !== 'test' || this.conn.name !== 'roundset_test' ||
        this.conn.host !== '127.0.0.1' || this.conn.readyState !== 1 || !this.conn.db) throw unavailable();
    return this.conn.db;
  }
  static async createReplicaFixture(conn: Connection, consent: RequiredConsent, transport?: RepositoryFixtureTransport) {
    if (process.env.NODE_ENV !== 'test' || conn.name !== 'roundset_test' ||
        conn.host !== '127.0.0.1' || conn.readyState !== 1 || !conn.db ||
        !consent?.policyId?.trim() || !consent.version?.trim()) throw unavailable();
    const hello = await conn.db.admin().command({ hello: 1 });
    if (hello.setName !== 'rs0' || !hello.isWritablePrimary || !Array.isArray(hello.hosts) ||
        !hello.hosts.length || hello.hosts.some((h: unknown) => typeof h !== 'string' ||
          !/^(localhost|127\.0\.0\.1):\d+$/.test(h))) throw unavailable();
    const rows = conn.db.collection<Stored>(COLLECTION);
    await rows.createIndex(index, { unique: true });
    const indexes = await rows.listIndexes().toArray();
    if (!indexes.some(i => JSON.stringify(i.key) === JSON.stringify(index) && i.unique === true &&
        !i.sparse && !i.collation && !i.partialFilterExpression && i.expireAfterSeconds === undefined) ||
        indexes.some(i => i.expireAfterSeconds !== undefined || (i.unique && i.name !== '_id_' &&
          JSON.stringify(i.key) !== JSON.stringify(index)))) throw unavailable();
    const premium = new Phase3EntitlementCandidate(conn);
    await premium.initialize();
    const previews = await PersonalizationTextCandidate.createFixture(conn, consent, transport);
    return new PersonalizationSourceLifecycleCandidate(conn, Object.freeze({ ...consent }), premium, previews);
  }
  private rows() { return this.check().collection<Stored>(COLLECTION); }
  assertComposition(conn: Connection, consent: RequiredConsent) {
    this.check();
    if (conn !== this.conn || consent.policyId !== this.consent.policyId || consent.version !== this.consent.version)
      throw unavailable();
  }
  /** Server-only question assembly rehearsal. Does not start an interview,
   * consume credits, expose questions via preview, or authorize private AI
   * sources. Selected historical summaries are not proof of skills or repo
   * ownership. User-confirmed topic weights remain the explicit authority. */
  async compileOwnedQuestionSet(claims: AccessTokenPayload, raw: unknown) {
    this.check();
    const request = z.object({ plan: PersonalizedPlanRequestSchema,
      references: z.array(reference).min(1).max(3),
      difficulty: InterviewDifficultySchema, mode: InterviewInputModeSchema }).strict().safeParse(raw);
    if (!request.success || new Set(request.data.references.map(r => r.sourceId)).size !== request.data.references.length)
      throw invalid();
    const { plan, references, difficulty, mode } = request.data;
    return runAuthTransaction(this.conn, async tx => {
      const owner = await this.authorized(claims, tx, true);
      const kinds = new Set<string>();
      const resolved: z.infer<typeof reference>[] = [];
      for (const ref of references) {
        const doc = await this.rows().findOne({ userId: owner, ...ref }, { session: tx, maxTimeMS: 5000 });
        if (!doc) throw missing();
        const source = this.project(doc, owner);
        if (kinds.has(source.summary.schemaVersion)) throw invalid();
        kinds.add(source.summary.schemaVersion);
        if (source.summary.schemaVersion === 'JdCandidate.v1' &&
            (source.summary.role !== plan.role || source.summary.track !== plan.track)) throw invalid();
        resolved.push({ sourceId: source.sourceId, revision: source.revision });
      }
      const preview = allocatePersonalizedPlan(plan);
      const nextOrdinal = new Map<string, number>();
      const questions = preview.slots.map(slot => {
        const ordinal = nextOrdinal.get(slot.topic) ?? 0;
        nextOrdinal.set(slot.topic, ordinal + 1);
        const question = restrictedQuestion({ role: plan.role, track: plan.track, topic: slot.topic,
          difficulty, mode, durationMinutes: preview.durationMinutes }, ordinal);
        return { ordinal: slot.ordinal, topic: slot.topic, question };
      });
      return { schemaVersion: 'PersonalizedQuestionSetRehearsal.v1' as const,
        references: resolved, plan: preview, questions, provider: 'NONE' as const, runtimeActivated: false as const };
    });
  }
  private async authorized(claims: AccessTokenPayload, tx: ClientSession, processing: boolean) {
    if (processing) await this.premium.requirePremium(claims, tx);
    await fenceAuthorizedMutation(this.conn, claims, tx, processing ? this.consent : null);
    return new Types.ObjectId(claims.sub);
  }
  private project(doc: Stored & { _id: Types.ObjectId }, owner: Types.ObjectId): Source {
    const { _id: _mongo, ...raw } = doc;
    const parsed = stored.safeParse(raw);
    if (!parsed.success || !parsed.data.userId.equals(owner)) throw unavailable();
    const { userId: _owner, digest: expected, ...value } = parsed.data;
    const projected = record.parse(value);
    if (digest(owner, projected) !== expected) throw unavailable();
    return projected;
  }
  async create(claims: AccessTokenPayload, raw: unknown): Promise<Source> {
    this.check();
    const input = createInput.safeParse(raw);
    if (!input.success) throw invalid();
    // Only the injected public protocol fixture is available here; no native
    // network factory. Its service checks authority before and after I/O.
    // A final fence before persistence handles subsequent withdrawal/revocation.
    const remote = input.data.kind === 'REPOSITORY' ? await this.previews.repository(claims, input.data.input) : undefined;
    const sourceId = randomUUID(), createdAt = new Date().toISOString();
    return runAuthTransaction(this.conn, async tx => {
      const owner = await this.authorized(claims, tx, true);
      // Same-owner transactions contend on the P2 user row; two replicas
      // cannot independently pass the bounded count from stale snapshots.
      const count = await this.rows().countDocuments({ userId: owner }, { session: tx, maxTimeMS: 5000 });
      if (count >= MAX_SOURCES) throw new HttpError(409, 'STATE_CONFLICT', 'Personalization fixture source limit');
      const choice = input.data;
      const value = record.parse({ sourceId, revision: 1, createdAt,
        schemaVersion: 'PersonalizationSourceCandidate.v1', purpose: 'HISTORICAL_PREVIEW_ONLY',
        summary: choice.kind === 'RESUME' ? extractResumeMentions(choice.input) :
          choice.kind === 'JD' ? suggestPracticeTopics(choice.input) : remote });
      await this.rows().insertOne({ ...value, userId: owner, digest: digest(owner, value), _id: new Types.ObjectId() }, { session: tx });
      return value;
    });
  }
  async readPreview(claims: AccessTokenPayload, raw: unknown): Promise<Source> {
    this.check();
    const ref = reference.safeParse(raw);
    if (!ref.success) throw invalid();
    return runAuthTransaction(this.conn, async tx => {
      const owner = await this.authorized(claims, tx, true);
      const doc = await this.rows().findOne({ userId: owner, ...ref.data }, { session: tx, maxTimeMS: 5000 });
      if (!doc) throw missing();
      return this.project(doc, owner);
    });
  }
  /** Privacy access independent of plan/current processing consent. No new
   * persisted export copy. This is a source-domain export, not account export. */
  async exportOwned(claims: AccessTokenPayload): Promise<Source[]> {
    this.check();
    return runAuthTransaction(this.conn, tx => this.exportOwnedInTransaction(claims, tx));
  }
  async exportOwnedInTransaction(claims: AccessTokenPayload, tx: ClientSession): Promise<Source[]> {
    this.check();
    const owner = await this.authorized(claims, tx, false);
    const docs = await this.rows().find({ userId: owner }, { session: tx, maxTimeMS: 5000 })
      .sort({ sourceId: 1 }).limit(MAX_SOURCES + 1).toArray();
    if (docs.length > MAX_SOURCES) throw unavailable();
    const result = docs.map(doc => this.project(doc, owner));
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 64 * 1024) throw unavailable();
    return result;
  }
  /** Owner deletion of one independent summary. No attached interview or
   * provider references exist; no account purge/retention claim. No-op for
   * absent/foreign IDs, including retries. No processing consent/paywall. */
  async removeOwned(claims: AccessTokenPayload, raw: unknown): Promise<{ deleted: boolean }> {
    this.check();
    const ref = reference.safeParse(raw);
    if (!ref.success) throw invalid();
    return runAuthTransaction(this.conn, async tx => {
      const owner = await this.authorized(claims, tx, false);
      const result = await this.rows().deleteOne({ userId: owner, ...ref.data }, { session: tx });
      return { deleted: result.deletedCount === 1 };
    });
  }
}
