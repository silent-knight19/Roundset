import { createHash, randomUUID } from 'node:crypto';
import { Types, type ClientSession, type Connection } from 'mongoose';
import * as C from '@roundset/contracts';
import { HttpError, ServiceUnavailableError, UnauthorizedError } from '../../core/errors.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../auth/authorizationFence.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { runAuthTransaction } from '../auth/transaction.js';
import { getUserModel, getSessionModel } from '../identity/models/index.js';
import { EntitlementService } from '../entitlements/service.js';
import { freePeriod } from '../entitlements/period.js';
import { DurableEvaluationStore, type CompletedEvaluationScope } from '../evaluation/store.js';
import { groupedEvidenceSufficient, parseGroupedEvaluationInput, validateGroupedEvaluation, type GroupedEvaluationInput } from '../evaluation/grouped.js';
import { planInterview } from '../ai/generation.js';
import { InterviewStore } from './store.js';
import { type InterviewRecord, type IdempotencyRecord, type InterviewEvent, type QuestionRecord } from './storageSchemas.js';
import { type InterviewBoundary, type EvaluationBoundary, type InterviewCommandContext as Ctx, InterviewBoundaryError } from './boundary.js';
import { preflightExpiry, readyExpiry, startLease, publicationClock, resolveTerminal, abortPreStart,
  assertAnswerWindow, projectSnapshot, projectHistory } from './lifecycle.js';
import { operationDigest, assertReplayDigest } from './operations.js';
import { prepareFixtureGeneration, type InterviewFixtureProvider, type FixtureQuestion } from './fixtureGeneration.js';

const P = C.INTERVIEW_MVP_POLICY;
type Route = IdempotencyRecord['route'];
type Mutation = C.InterviewMutationResponse['data'];
type Pending = C.InterviewPendingResponse['data'];
type Evaluation = Awaited<ReturnType<EvaluationBoundary['evaluate']>>;
function conflict(): never { throw new HttpError(409, 'INTERVIEW_STATE_CONFLICT', 'Interview state conflict'); }
function unavailable(): never { throw new ServiceUnavailableError('Interview operations unavailable'); }
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const owner = (ctx: Ctx) => ctx.claims.sub;

interface GenerationWork {
  row: InterviewRecord;
  receipt: IdempotencyRecord;
  prepared: ReturnType<typeof prepareFixtureGeneration>;
}
type GenerationDecision = { kind: 'DONE'; data: Mutation | Pending } | { kind: 'WORK'; work: GenerationWork };

/** Complete isolated controller. No non-test factory or live-provider path.
 * Test fixture credentials/consent never grant external egress. */
export class PersistentInterviewFixture implements InterviewBoundary, EvaluationBoundary {
  private constructor(private readonly db: Connection, private readonly store: InterviewStore,
    private readonly quota: EntitlementService, private readonly evaluations: DurableEvaluationStore,
    private readonly consent: RequiredConsent, private readonly provider: InterviewFixtureProvider) {}
  static async createReplicaFixture(db: Connection, consent: RequiredConsent, provider: InterviewFixtureProvider) {
    if (process.env.NODE_ENV !== 'test' || db.name !== 'roundset_test' || db.host !== '127.0.0.1' ||
        !db.db || db.readyState !== 1 || !consent?.policyId || !consent.version) unavailable();
    const hello = await db.db.admin().command({ hello: 1 });
    if (hello.setName !== 'rs0' || !hello.isWritablePrimary || !Array.isArray(hello.hosts) ||
        hello.hosts.some((h: unknown) => typeof h !== 'string' || !/^(localhost|127\.0\.0\.1):\d+$/.test(h))) unavailable();
    const store = new InterviewStore(db), quota = new EntitlementService(db);
    await store.initialize(); await quota.initialize();
    const evaluation = await DurableEvaluationStore.createReplicaFixture(db);
    return new PersistentInterviewFixture(db, store, quota, evaluation, { ...consent }, provider);
  }
  private tx<T>(work: (tx: ClientSession) => Promise<T>): Promise<T> {
    if (process.env.NODE_ENV !== 'test') unavailable();
    return runAuthTransaction(this.db, work);
  }
  private fence(ctx: Ctx, tx: ClientSession, needsConsent = true) {
    return fenceAuthorizedMutation(this.db, ctx.claims, tx, needsConsent ? this.consent : null);
  }
  private async readAuth(claims: AccessTokenPayload, tx: ClientSession) {
    const now = new Date();
    if (typeof claims.sub !== 'string' || !/^[a-f0-9]{24}$/.test(claims.sub) ||
        typeof claims.sid !== 'string' || !/^[a-f0-9-]{36}$/i.test(claims.sid) ||
        !Number.isSafeInteger(claims.epoch) || claims.epoch < 1 || !Number.isFinite(claims.exp) ||
        claims.exp <= Math.floor(now.getTime() / 1000)) throw new UnauthorizedError();
    const userId = new Types.ObjectId(claims.sub);
    const user = await getUserModel(this.db).findOne({ _id: userId, accountStatus: 'ACTIVE',
      sessionEpoch: claims.epoch, emailVerifiedAt: { $type: 'date' } }, null, { session: tx }).exec();
    if (!user?.emailNormalized || !await getSessionModel(this.db).exists({ userId, sessionId: claims.sid,
      epochAtIssue: claims.epoch, status: 'ACTIVE', idleExpiresAt: { $gt: now },
      absoluteExpiresAt: { $gt: now } }).session(tx).exec()) throw new UnauthorizedError();
  }
  private async snapshot(row: InterviewRecord, tx: ClientSession): Promise<C.CandidateInterviewSnapshot> {
    const now = new Date();
    const questions = row.currentQuestionId ? await this.store.questions(String(row.userId), row.interviewId, tx) : [];
    const q = questions.find(q => q.questionId === row.currentQuestionId);
    if (row.currentQuestionId && !q) unavailable();
    const currentQuestion = q ? { questionId: q.questionId, turnId: q.turnId, text: q.proposal.text,
      type: q.proposal.schemaVersion === 'QuestionProposal.v1' ? q.proposal.type : q.proposal.kind } : null;
    const projected = projectSnapshot({ ...row, currentQuestion }, now);
    if (!row.generationNeeded || projected.currentQuestion !== null || resolveTerminal(row, now).clearSlot) return projected;
    const intent = row.generationNeeded;
    if (row.status === 'READY') return C.CandidateInterviewSnapshotSchema.parse({ ...projected,
      recovery: { version: 1, kind: 'START', operationId: intent.operationId } });
    if (['ACTIVE', 'RECOVERING'].includes(row.status) && intent.closedTurnId) {
      const answer = await this.store.getFinalizedResponse(String(row.userId), row.interviewId, intent.closedTurnId, tx);
      return C.CandidateInterviewSnapshotSchema.parse({ ...projected, recovery: { version: 1, kind: 'ADVANCE',
        operationId: intent.operationId, closedTurnId: intent.closedTurnId, revision: answer.revision } });
    }
    return projected;
  }
  private async event(row: InterviewRecord, type: InterviewEvent['type'], at: Date, tx: ClientSession, data: InterviewEvent['data'] = {}) {
    await this.store.appendEvent({ userId: row.userId, interviewId: row.interviewId, publicSequence: row.publicSequence,
      type, at, data }, tx);
  }
  private async transition(row: InterviewRecord, patch: Partial<InterviewRecord>, type: InterviewEvent['type'] | null,
    at: Date, tx: ClientSession, data: InterviewEvent['data'] = {}) {
    const next = { ...row, ...patch, stateVersion: row.stateVersion + 1,
      publicSequence: row.publicSequence + (type ? 1 : 0) };
    await this.store.replace(row, next, tx);
    if (type) await this.event(next, type, at, tx, data);
    return next;
  }
  private receipt(ctx: Ctx, row: InterviewRecord, route: Route, resource: string, input: unknown, op: string,
    outcome: C.InterviewCommittedOutcome | null, at: Date, logical = false): IdempotencyRecord {
    return { userId: row.userId, interviewId: row.interviewId, route, resource,
      keyHash: hash(logical ? 'logical:' + route + ':' + resource : ctx.key),
      payloadDigest: operationDigest(route, resource, input), operationId: op,
      status: outcome ? 'COMPLETED' : 'IN_PROGRESS',
      lockedUntil: outcome ? null : row.claim?.leaseUntil ?? unavailable(),
      receipt: outcome ? { operationId: op, committedOutcome: outcome, committedAt: at.toISOString() } : null };
  }
  private async prior(ctx: Ctx, route: Route, resource: string, input: unknown, tx: ClientSession, logical = false) {
    const record = await this.store.getReceipt(owner(ctx), route, resource,
      hash(logical ? 'logical:' + route + ':' + resource : ctx.key), tx);
    if (record) assertReplayDigest(record.payloadDigest, operationDigest(route, resource, input));
    return record;
  }
  /** The logical operation is independent of a request key. A fresh recovery
   * key may use the current CAS cursor; the same key may never change payload.
   * Request aliases bind payloads, while the canonical receipt alone records
   * the operation outcome. Bound aliases to keep replay storage finite. */
  private async generationPrior(ctx: Ctx, row: InterviewRecord, route: 'START' | 'ADVANCE', resource: string,
    input: C.InterviewExpectedVersionRequest | C.AdvanceInterviewTurnRequest, tx: ClientSession) {
    const canonical = await this.store.getReceipt(owner(ctx), route, resource, hash('logical:' + route + ':' + resource), tx);
    const request = await this.store.getReceipt(owner(ctx), route, resource, hash(ctx.key), tx);
    const digest = operationDigest(route, resource, input);
    if (request) {
      assertReplayDigest(request.payloadDigest, digest);
      if (!canonical || request.operationId !== canonical.operationId) unavailable();
    }
    if (canonical && !request) {
      const fresh = route === 'START' ? (input as C.InterviewExpectedVersionRequest).expectedVersion === row.stateVersion :
        (input as C.AdvanceInterviewTurnRequest).expectedSequence === row.publicSequence;
      if (canonical.payloadDigest !== digest && !fresh) conflict();
      await this.bindGenerationRequest(ctx, canonical, digest, tx);
    } else if (canonical?.receipt && request && request.status === 'IN_PROGRESS') {
      await this.store.completeReceipt(request, canonical.receipt, tx);
    }
    return canonical;
  }
  private async bindGenerationRequest(ctx: Ctx, canonical: IdempotencyRecord, digest: string, tx: ClientSession) {
    if (await this.store.countReceipts(owner(ctx), canonical.route, canonical.resource, tx) >= 33) unavailable();
    await this.store.insertReceipt({ ...canonical, keyHash: hash(ctx.key), payloadDigest: digest }, tx);
  }
  private async replay(ctx: Ctx, record: IdempotencyRecord, tx: ClientSession): Promise<Mutation> {
    if (!record.receipt) conflict();
    return { operationReceipt: record.receipt, interview: await this.snapshot(
      await this.store.get(owner(ctx), record.interviewId, tx), tx) };
  }
  private async committed(ctx: Ctx, row: InterviewRecord, route: Route, resource: string, input: unknown,
    outcome: C.InterviewCommittedOutcome, at: Date, tx: ClientSession): Promise<Mutation> {
    const receipt = this.receipt(ctx, row, route, resource, input, randomUUID(), outcome, at);
    await this.store.insertReceipt(receipt, tx);
    return { operationReceipt: receipt.receipt!, interview: await this.snapshot(row, tx) };
  }
  private async settle(ctx: Ctx, row: InterviewRecord, now: Date, tx: ClientSession, action?: 'complete' | 'abort') {
    if (C.isTerminalInterviewStatus(row.status)) return row;
    const decision = action === 'abort' ? abortPreStart(row.status) : resolveTerminal(row, now, action === 'complete');
    if (!decision.clearSlot) return row;
    if (decision.releaseReservation) await this.quota.release(ctx.claims, tx, row.reservationId, row.periodKey);
    return this.transition(row, { status: decision.status, slotActive: false, currentQuestionId: null,
      generationNeeded: null, claim: null }, decision.status as InterviewEvent['type'], now, tx);
  }

  create(ctx: Ctx, raw: C.CreateInterviewRequest): Promise<Mutation> {
    const input = C.CreateInterviewRequestSchema.parse(raw);
    const id = randomUUID();
    return this.createWithSettlement(ctx, input, id);
  }
  private async createWithSettlement(ctx: Ctx, input: C.CreateInterviewRequest, id: string): Promise<Mutation> {
    // Settle an expired active slot first so a later QUOTA_EXHAUSTED cannot
    // roll back cleanup of an already consumed interview.
    await this.tx(async tx => {
      await this.fence(ctx, tx, false);
      const existing = await this.store.getActive(owner(ctx), tx);
      if (existing) await this.settle(ctx, existing, new Date(), tx);
    });
    return this.tx(async tx => {
      await this.fence(ctx, tx);
      const prior = await this.prior(ctx, 'CREATE', 'create', input, tx);
      if (prior) return this.replay(ctx, prior, tx);
      const existing = await this.store.getActive(owner(ctx), tx);
      if (existing) {
        const current = await this.settle(ctx, existing, new Date(), tx);
        if (current.slotActive) throw new InterviewBoundaryError(409, 'ACTIVE_INTERVIEW_EXISTS', {
          activeInterviewId: current.interviewId, currentStatus: current.status, allowedNextAction: 'RECONCILE',
        });
      }
      const credit = await this.quota.reserve(ctx.claims, tx, id, this.consent);
      const now = credit.createdAt, period = freePeriod(now);
      if (period.key !== credit.periodKey) conflict();
      const row: InterviewRecord = { userId: new Types.ObjectId(owner(ctx)), interviewId: id, config: input,
        planSnapshot: null, reservationId: id, periodKey: period.key, periodEndAt: period.endAt,
        slotActive: true, status: 'PREFLIGHT', createdAt: now, reservationExpiresAt: preflightExpiry(now, period.endAt),
        readyExpiresAt: null, startedAt: null, effectiveDeadlineAt: null, hardExpiryAt: null,
        stateVersion: 0, publicSequence: 0, generationEpoch: 0, mainQuestions: 0, followUps: 0,
        finalizedAnswers: 0, attemptsUsedTotal: 0, generationNeeded: null, claim: null, currentQuestionId: null };
      await this.store.insert(row, tx); await this.event(row, 'PREFLIGHT', now, tx);
      return this.committed(ctx, row, 'CREATE', 'create', input, 'PREFLIGHT', now, tx);
    });
  }
  preflight(ctx: Ctx, id: string, input: C.InterviewExpectedVersionRequest): Promise<Mutation> {
    return this.tx(async tx => {
      await this.fence(ctx, tx);
      const prior = await this.prior(ctx, 'PREFLIGHT', id, input, tx);
      if (prior) return this.replay(ctx, prior, tx);
      let row = await this.store.get(owner(ctx), id, tx);
      if (row.stateVersion !== input.expectedVersion || row.status !== 'PREFLIGHT') conflict();
      const now = new Date();
      row = await this.settle(ctx, row, now, tx);
      if (row.status === 'PREFLIGHT') row = await this.transition(row, {
        status: 'READY', readyExpiresAt: readyExpiry(now, row.reservationExpiresAt, row.periodEndAt),
        planSnapshot: planInterview(row.config),
      }, 'READY', now, tx);
      return this.committed(ctx, row, 'PREFLIGHT', id, input, row.status === 'READY' ? 'READY' : 'ABORTED_PREFLIGHT', now, tx);
    });
  }
  get(claims: AccessTokenPayload, id: string) {
    return this.tx(async tx => { await this.readAuth(claims, tx); return this.snapshot(await this.store.get(claims.sub, id, tx), tx); });
  }

  private async generation(ctx: Ctx, id: string, input: C.InterviewExpectedVersionRequest | C.AdvanceInterviewTurnRequest,
    turnId: string | null): Promise<Mutation | Pending> {
    const route = turnId ? 'ADVANCE' : 'START', resource = turnId ? id + ':' + turnId : id;
    const decision = await this.tx<GenerationDecision>(async tx => {
      await this.fence(ctx, tx);
      let row = await this.store.get(owner(ctx), id, tx);
      const prior = await this.generationPrior(ctx, row, route, resource, input, tx);
      if (prior?.receipt) return { kind: 'DONE', data: await this.replay(ctx, prior, tx) };
      const now = new Date();
      if (prior && (row.generationNeeded?.operationId !== prior.operationId || C.isTerminalInterviewStatus(row.status))) {
        // Pending operation invalidated by terminal settlement; settle its receipt
        // only if the terminal outcome belongs to this route.
        if (route === 'START' && row.status === 'ABORTED_PREFLIGHT' ||
            route === 'ADVANCE' && ['COMPLETED', 'EXPIRED', 'ABORTED_SYSTEM'].includes(row.status)) {
          const receipt = { operationId: prior.operationId, committedOutcome: row.status as C.InterviewCommittedOutcome, committedAt: now.toISOString() };
          await this.store.completeReceipt(prior, receipt, tx);
          return { kind: 'DONE', data: { operationReceipt: receipt, interview: await this.snapshot(row, tx) } };
        }
        conflict();
      }
      if (route === 'START') {
        if (row.status !== 'READY' || (!prior && row.stateVersion !== (input as C.InterviewExpectedVersionRequest).expectedVersion)) conflict();
      } else {
        if (row.status !== 'ACTIVE' || row.currentQuestionId || row.generationNeeded?.closedTurnId !== turnId ||
            (!prior && row.publicSequence !== (input as C.AdvanceInterviewTurnRequest).expectedSequence)) conflict();
        await this.store.getFinalizedResponse(owner(ctx), id, turnId!, tx);
      }
      if (prior && row.claim && row.claim.leaseUntil > now) return { kind: 'DONE', data: {
        operationId: prior.operationId, generationStatus: 'PENDING', interview: await this.snapshot(row, tx), pollAfter: 1,
      } };
      const settled = await this.settle(ctx, row, now, tx);
      if (!settled.slotActive) {
        const outcome = settled.status as C.InterviewCommittedOutcome;
        const receipt = { operationId: prior?.operationId ?? randomUUID(), committedOutcome: outcome, committedAt: now.toISOString() };
        if (prior) await this.store.completeReceipt(prior, receipt, tx);
        else {
          const record = this.receipt(ctx, settled, route, resource, input, receipt.operationId, outcome, now, true);
          await this.store.insertReceipt(record, tx);
          await this.bindGenerationRequest(ctx, record, record.payloadDigest, tx);
        }
        return { kind: 'DONE', data: { operationReceipt: receipt, interview: await this.snapshot(settled, tx) } };
      }
      row = settled;
      if (row.attemptsUsedTotal >= P.maxProviderAttempts - 1 || (turnId && row.finalizedAnswers >= P.maxFinalizedAnswers) ||
          (turnId && row.mainQuestions >= P.maxMainQuestions && row.generationNeeded?.purpose !== 'FOLLOW_UP')) {
        if (!turnId) unavailable();
        row = await this.settle(ctx, row, now, tx, 'complete');
        const receipt = { operationId: prior?.operationId ?? randomUUID(), committedOutcome: row.status as C.InterviewCommittedOutcome, committedAt: now.toISOString() };
        if (prior) await this.store.completeReceipt(prior, receipt, tx);
        else {
          const record = this.receipt(ctx, row, route, resource, input, receipt.operationId, receipt.committedOutcome, now, true);
          await this.store.insertReceipt(record, tx);
          await this.bindGenerationRequest(ctx, record, record.payloadDigest, tx);
        }
        return { kind: 'DONE', data: { operationReceipt: receipt, interview: await this.snapshot(row, tx) } };
      }
      const operationId = prior?.operationId ?? row.generationNeeded?.operationId ?? randomUUID();
      const lease = turnId ? new Date(Math.min(now.getTime() + P.startLeaseMaxMs, row.effectiveDeadlineAt!.getTime())) :
        startLease(now, row, new Date(now.getTime() + P.startLeaseMaxMs));
      // START guard also bounds actual fixture output validation, not merely acquisition.
      const deadlineAt = turnId ? lease : new Date(lease.getTime() - P.startCutoffGuardMs);
      const claim = { nonce: randomUUID(), leaseUntil: deadlineAt, deadlineAt };
      row = await this.transition(row, { generationEpoch: row.generationEpoch + 1,
        generationNeeded: { operationId, closedTurnId: turnId, slotVersion: row.publicSequence,
          purpose: turnId ? row.generationNeeded!.purpose : 'QUESTION' }, claim }, null, now, tx);
      const receipt = prior ?? this.receipt(ctx, row, route, resource, input, operationId, null, now, true);
      if (!prior) {
        await this.store.insertReceipt(receipt, tx);
        await this.bindGenerationRequest(ctx, receipt, receipt.payloadDigest, tx);
      }
      const prepared = prepareFixtureGeneration(row, await this.store.questions(owner(ctx), id, tx),
        await this.store.responses(owner(ctx), id, tx), Date.now());
      // Reconstruct sources independently from persisted rows before reserving
      // the single authoritative interview attempt.
      await this.store.loadSourceResolver(owner(ctx), id, prepared.intent, tx);
      const admitted = await this.store.fenceInterviewClaim(await this.store.loadClaim(owner(ctx), id, operationId, tx), tx);
      row = { ...row, stateVersion: admitted.stateVersion, attemptsUsedTotal: admitted.attemptsUsed };
      return { kind: 'WORK', work: { row, receipt, prepared } };
    });
    if (decision.kind === 'DONE') return decision.data;
    const { row, receipt, prepared } = decision.work;
    // No provider work inside transaction callbacks. A lost commit acknowledgement
    // rejects above and cannot dispatch. This callback is test-only, not a permit.
    let proposal: FixtureQuestion;
    try { proposal = prepared.validate(await this.provider.generate({ history: prepared.history,
      expected: prepared.expected, operationId: receipt.operationId, intent: prepared.intent }), Date.now()); }
    catch { unavailable(); }
    return this.tx(async tx => {
      await this.fence(ctx, tx);
      let current = await this.store.get(owner(ctx), id, tx);
      if (current.stateVersion !== row.stateVersion || current.generationEpoch !== row.generationEpoch ||
          current.claim?.nonce !== row.claim?.nonce || current.generationNeeded?.operationId !== receipt.operationId ||
          !current.claim || Date.now() >= current.claim.deadlineAt.getTime()) conflict();
      const now = new Date();
      const questionId = randomUUID(), newTurnId = randomUUID();
      let at = now;
      let clock: Partial<InterviewRecord> = {};
      if (!turnId) {
        const consumed = await this.quota.consume(ctx.claims, tx, current.reservationId, current.periodKey, this.consent);
        at = consumed.createdAt;
        clock = publicationClock(current, at, current.claim.deadlineAt);
      } else if (current.status !== 'ACTIVE' || !current.effectiveDeadlineAt || now >= current.effectiveDeadlineAt) conflict();
      const outcome = turnId ? 'NEXT_QUESTION_COMMITTED' : 'ACTIVE';
      const follow = proposal.schemaVersion === 'FollowUpProposal.v1';
      current = await this.transition(current, { ...clock, status: 'ACTIVE', currentQuestionId: questionId,
        claim: null, generationNeeded: null, mainQuestions: current.mainQuestions + (follow ? 0 : 1),
        followUps: current.followUps + (follow ? 1 : 0) }, outcome, at, tx, { questionId, turnId: newTurnId });
      const question: QuestionRecord = { userId: current.userId, interviewId: id, questionId, turnId: newTurnId,
        operationId: receipt.operationId, proposal, provider: 'MOCK', modelId: 'isolated-fixture', version: current.stateVersion, createdAt: at };
      await this.store.appendQuestion(question, tx);
      const done = { operationId: receipt.operationId, committedOutcome: outcome, committedAt: at.toISOString() } as const;
      await this.store.completeReceipt(receipt, done, tx);
      return { operationReceipt: done, interview: await this.snapshot(current, tx) };
    });
  }
  start(ctx: Ctx, id: string, input: C.InterviewExpectedVersionRequest) { return this.generation(ctx, id, input, null); }
  advance(ctx: Ctx, id: string, turnId: string, input: C.AdvanceInterviewTurnRequest) { return this.generation(ctx, id, input, turnId); }
  finalize(ctx: Ctx, id: string, turnId: string, input: C.FinalizeInterviewTurnRequest): Promise<Mutation> {
    return this.tx(async tx => {
      await this.fence(ctx, tx);
      const resource = id + ':' + turnId, prior = await this.prior(ctx, 'FINALIZE', resource, input, tx, true);
      if (prior) return this.replay(ctx, prior, tx);
      const row = await this.store.get(owner(ctx), id, tx);
      if (row.publicSequence !== input.expectedSequence || row.currentQuestionId !== input.questionId) conflict();
      const questions = await this.store.questions(owner(ctx), id, tx);
      const q = questions.find(q => q.questionId === input.questionId && q.turnId === turnId);
      if (!q) conflict();
      const now = new Date();
      assertAnswerWindow(row, now);
      // Deterministic fixture progression: one canonical CLARIFY for each of first
      // two main slots, then next main. Live selection stays with accepted AI policy.
      const follow = q.proposal.schemaVersion === 'QuestionProposal.v1' && row.mainQuestions < P.maxMainQuestions &&
        row.followUps < P.maxFollowUps && row.attemptsUsedTotal < P.maxProviderAttempts - 1;
      const next = await this.transition(row, { finalizedAnswers: row.finalizedAnswers + 1, currentQuestionId: null,
        generationNeeded: { operationId: randomUUID(), closedTurnId: turnId, slotVersion: row.publicSequence + 1,
          purpose: follow ? 'FOLLOW_UP' : 'QUESTION' } }, 'ANSWER_FINALIZED', now, tx, { questionId: q.questionId, turnId });
      await this.store.appendResponse({ userId: row.userId, interviewId: id, questionId: q.questionId, turnId,
        answerText: input.answerText, revision: input.revision, finalizedAt: now, publicSequence: next.publicSequence }, tx);
      const receipt = this.receipt(ctx, next, 'FINALIZE', resource, input, randomUUID(), 'ANSWER_FINALIZED', now, true);
      await this.store.insertReceipt(receipt, tx);
      return { operationReceipt: receipt.receipt!, interview: await this.snapshot(next, tx) };
    });
  }
  async next(claims: AccessTokenPayload, id: string): Promise<C.GetInterviewNextResponse['data']> {
    return this.tx(async tx => {
      await this.readAuth(claims, tx);
      const row = await this.store.get(claims.sub, id, tx), interview = await this.snapshot(row, tx);
      if (C.isTerminalInterviewStatus(row.status)) return { generationStatus: 'TERMINAL', interview };
      if (row.status === 'PREFLIGHT') conflict();
      if (interview.currentQuestion) return { generationStatus: 'COMMITTED', interview };
      if (row.status === 'RECOVERING') return { generationStatus: 'RECOVERING', interview };
      return row.claim && row.claim.leaseUntil > new Date() ? { generationStatus: 'PENDING', interview, pollAfter: 1 } :
        { generationStatus: 'LEASE_EXPIRED', interview };
    });
  }
  private terminalCommand(ctx: Ctx, id: string, input: C.InterviewExpectedVersionRequest, route: 'COMPLETE' | 'ABORT' | 'RESUME') {
    return this.tx(async tx => {
      await this.fence(ctx, tx, false);
      const prior = await this.prior(ctx, route, id, input, tx);
      if (prior) return this.replay(ctx, prior, tx);
      let row = await this.store.get(owner(ctx), id, tx);
      if (row.stateVersion !== input.expectedVersion) conflict();
      const now = new Date();
      if (route === 'ABORT' && row.status !== 'ABORTED_PREFLIGHT') row = await this.settle(ctx, row, now, tx, 'abort');
      else if (route === 'COMPLETE') row = await this.settle(ctx, row, now, tx, 'complete');
      else row = await this.settle(ctx, row, now, tx);
      const allowed = route === 'ABORT' ? ['ABORTED_PREFLIGHT'] : route === 'COMPLETE' ?
        ['COMPLETED', 'EXPIRED', 'ABORTED_SYSTEM'] : ['ACTIVE', 'RECOVERING', 'COMPLETED', 'EXPIRED', 'ABORTED_PREFLIGHT', 'ABORTED_SYSTEM'];
      if (!allowed.includes(row.status)) conflict();
      return this.committed(ctx, row, route, id, input, row.status as C.InterviewCommittedOutcome, now, tx);
    });
  }
  complete(ctx: Ctx, id: string, input: C.InterviewExpectedVersionRequest) { return this.terminalCommand(ctx, id, input, 'COMPLETE'); }
  abort(ctx: Ctx, id: string, input: C.InterviewExpectedVersionRequest) { return this.terminalCommand(ctx, id, input, 'ABORT'); }
  resume(ctx: Ctx, id: string, input: C.InterviewExpectedVersionRequest) { return this.terminalCommand(ctx, id, input, 'RESUME'); }
  reconcile(ctx: Ctx, id: string, input: C.InterviewExpectedVersionRequest): Promise<C.ReconcileInterviewResponse['data']> {
    return this.tx(async tx => {
      await this.fence(ctx, tx, false);
      const prior = await this.prior(ctx, 'RECONCILE', id, input, tx);
      let row = await this.store.get(owner(ctx), id, tx);
      if (!prior && row.stateVersion !== input.expectedVersion) conflict();
      const now = new Date();
      if (!prior) {
        row = await this.settle(ctx, row, now, tx);
        if (row.claim && row.claim.leaseUntil <= now && row.slotActive) row = await this.transition(row, { claim: null }, null, now, tx);
        row = await this.settleExpiredEvaluation(row, now, tx);
      }
      const data = prior ? await this.replay(ctx, prior, tx) :
        await this.committed(ctx, row, 'RECONCILE', id, input, 'RECONCILED', now, tx);
      const action = C.isTerminalInterviewStatus(row.status) ? 'TERMINAL' : row.status === 'RECOVERING' ? 'RECOVERING' :
        (row.claim && row.claim.leaseUntil > now) || row.status === 'PREFLIGHT' || data.interview.currentQuestion ? 'PENDING' : 'RETRY_ELIGIBLE';
      return { ...data, reconciliationAction: action, ...(action === 'PENDING' ? { pollAfter: 1 } : {}) };
    });
  }
  history(claims: AccessTokenPayload, input: C.ListInterviewsQuery): Promise<C.ListInterviewsResponse['data']> {
    return this.tx(async tx => {
      await this.readAuth(claims, tx);
      const query = C.ListInterviewsQuerySchema.parse(input);
      let after: { createdAt: Date; interviewId: string } | null = null;
      if (query.cursor) {
        try {
          const raw = Buffer.from(query.cursor, 'base64url').toString('utf8');
          const decoded: unknown = JSON.parse(raw);
          if (!Array.isArray(decoded) || decoded.length !== 3 || decoded[0] !== claims.sub ||
              typeof decoded[1] !== 'string' || typeof decoded[2] !== 'string' ||
              !C.InterviewResourceIdSchema.safeParse(decoded[2]).success ||
              Buffer.from(raw).toString('base64url') !== query.cursor) throw Error();
          const createdAt = new Date(decoded[1]);
          if (createdAt.toISOString() !== decoded[1]) throw Error();
          after = { createdAt, interviewId: decoded[2] };
        } catch { throw new HttpError(400, 'INVALID_INPUT', 'Invalid history cursor'); }
      }
      const rows = await this.store.history(claims.sub, query.limit + 1, after, tx);
      const page = rows.slice(0, query.limit), last = page.at(-1);
      const items: C.InterviewHistoryItem[] = [];
      for (const row of page) {
        const item = projectHistory({ ...row, currentQuestion: null }, new Date());
        const score = row.status === 'COMPLETED' ? await this.evaluations.resultForOwner(claims.sub, row.interviewId, tx) : null;
        items.push(C.InterviewHistoryItemSchema.parse({ ...item, overallScore: score?.overallScore ?? null }));
      }
      return { items, nextCursor: rows.length > query.limit && last ? Buffer.from(JSON.stringify([
        claims.sub, last.createdAt.toISOString(), last.interviewId])).toString('base64url') : null };
    });
  }

  private async settleExpiredEvaluation(row: InterviewRecord, now: Date, tx: ClientSession) {
    if (row.status !== 'COMPLETED' || row.generationNeeded?.purpose !== 'EVALUATION' ||
        !row.claim || row.claim.deadlineAt > now) return row;
    const at = (await this.store.completedAt(String(row.userId), row.interviewId, tx)).getTime();
    const scope = this.evalScope(row, at), operationId = row.generationNeeded.operationId;
    if (!await this.evaluations.publishInTransaction(scope, operationId, { status: 'UNAVAILABLE', overallScore: null }, tx, operationId)) conflict();
    return this.transition(row, { claim: null, generationNeeded: null }, null, now, tx);
  }

  private async evaluationInput(row: InterviewRecord, completedAt: number, tx: ClientSession): Promise<GroupedEvaluationInput> {
    const questions = await this.store.questions(String(row.userId), row.interviewId, tx);
    const answers = await this.store.responses(String(row.userId), row.interviewId, tx);
    const answer = (q: QuestionRecord) => {
      const a = answers.find(a => a.questionId === q.questionId && a.turnId === q.turnId);
      return a ? { turnId: a.turnId, answerText: a.answerText } : null;
    };
    return parseGroupedEvaluationInput({ interviewId: row.interviewId, status: 'COMPLETED', completedAt,
      questions: questions.flatMap(q => q.proposal.schemaVersion !== 'QuestionProposal.v1' ? [] : [{
        questionId: q.questionId, rubric: q.proposal.scoringRubric, mainAnswer: answer(q),
        followUps: questions.flatMap(f => {
          const a = answer(f);
          return f.proposal.schemaVersion === 'FollowUpProposal.v1' && f.proposal.parentQuestionId === q.questionId && a ?
            [{ ...a, questionId: f.questionId, parentQuestionId: q.questionId }] : [];
        }),
      }]),
    });
  }
  private evalScope(row: InterviewRecord, at: number): CompletedEvaluationScope {
    if (!row.claim) conflict();
    return { userId: String(row.userId), interviewId: row.interviewId, completedAt: at,
      stateVersion: row.stateVersion, generationEpoch: row.generationEpoch, claimNonce: row.claim.nonce };
  }
  private async evalResult(row: InterviewRecord, op: string, committedAt: number, result: C.FreeInterviewResultData, tx: ClientSession): Promise<Evaluation> {
    if (result.status === 'PENDING') conflict();
    return { operationReceipt: { operationId: op, committedOutcome: result.status, committedAt: new Date(committedAt).toISOString() },
      interview: await this.snapshot(row, tx), result };
  }
  private async committedEvaluation(ctx: Ctx, row: InterviewRecord, scope: CompletedEvaluationScope,
    expectedVersion: number, tx: ClientSession): Promise<Evaluation> {
    const receipt = await this.evaluations.claimInTransaction(scope, ctx.key, expectedVersion, tx);
    if (!('result' in receipt)) conflict();
    return this.evalResult(row, receipt.operationId, receipt.committedAt, receipt.result, tx);
  }
  async evaluate(ctx: Ctx, id: string, input: C.InterviewExpectedVersionRequest): Promise<Evaluation> {
    const admission = await this.tx(async tx => {
      await this.fence(ctx, tx);
      let row = await this.store.get(owner(ctx), id, tx);
      if (row.status !== 'COMPLETED') conflict();
      const completedAt = (await this.store.completedAt(owner(ctx), id, tx)).getTime(), now = Date.now();
      const existing = await this.evaluations.resultForOwner(owner(ctx), id, tx);
      // Existing committed aggregate is replayed by the evaluation-owned store.
      if (existing.status !== 'PENDING' || row.generationNeeded?.purpose === 'EVALUATION') {
        const scope: CompletedEvaluationScope = row.claim ? this.evalScope(row, completedAt) : {
          userId: owner(ctx), interviewId: id, completedAt, stateVersion: row.stateVersion,
          generationEpoch: row.generationEpoch, claimNonce: 'replay',
        };
        const receipt = await this.evaluations.claimInTransaction(scope, ctx.key, input.expectedVersion, tx);
        if ('result' in receipt) return { kind: 'DONE' as const, data: await this.evalResult(row, receipt.operationId, receipt.committedAt, receipt.result, tx) };
        if (!row.claim || !row.generationNeeded || row.generationNeeded.operationId !== receipt.operationId) conflict();
        if (now >= receipt.deadlineAt) {
          const result = { status: 'UNAVAILABLE' as const, overallScore: null };
          // Admission is atomic with claim creation for sufficient evidence. The
          // deterministic attempt binding is the operation ID.
          if (!await this.evaluations.publishInTransaction(scope, receipt.operationId, result, tx, receipt.operationId)) conflict();
          row = await this.transition(row, { claim: null, generationNeeded: null }, null, new Date(), tx);
          return { kind: 'DONE' as const, data: await this.committedEvaluation(ctx, row, scope, input.expectedVersion, tx) };
        }
        return { kind: 'DONE' as const, data: { operationId: receipt.operationId, generationStatus: 'PENDING' as const,
          interview: await this.snapshot(row, tx), pollAfter: 1 } };
      }
      if (row.stateVersion !== input.expectedVersion || row.attemptsUsedTotal >= P.maxProviderAttempts) conflict();
      const scope: CompletedEvaluationScope = { userId: owner(ctx), interviewId: id, completedAt,
        stateVersion: row.stateVersion, generationEpoch: row.generationEpoch + 1, claimNonce: randomUUID() };
      const receipt = await this.evaluations.claimInTransaction(scope, ctx.key, input.expectedVersion, tx);
      if ('result' in receipt) {
        row = await this.transition(row, { generationEpoch: scope.generationEpoch }, null, new Date(), tx);
        return { kind: 'DONE' as const, data: await this.evalResult(row, receipt.operationId, receipt.committedAt, receipt.result, tx) };
      }
      if (receipt.kind !== 'CLAIMED') conflict();
      const grouped = await this.evaluationInput(row, completedAt, tx);
      if (!groupedEvidenceSufficient(grouped)) {
        const result = { status: 'INSUFFICIENT_EVIDENCE' as const, overallScore: null };
        row = await this.transition(row, { generationEpoch: scope.generationEpoch }, null, new Date(), tx);
        if (!await this.evaluations.publishInTransaction(scope, receipt.operationId, result, tx)) conflict();
        return { kind: 'DONE' as const, data: await this.committedEvaluation(ctx, row, scope, input.expectedVersion, tx) };
      }
      const deadline = new Date(receipt.deadlineAt);
      row = await this.transition(row, { generationEpoch: scope.generationEpoch, attemptsUsedTotal: row.attemptsUsedTotal + 1,
        generationNeeded: { operationId: receipt.operationId, closedTurnId: null, slotVersion: row.publicSequence, purpose: 'EVALUATION' },
        claim: { nonce: scope.claimNonce, leaseUntil: deadline, deadlineAt: deadline } }, null, new Date(), tx);
      const updated = this.evalScope(row, completedAt);
      await this.evaluations.bindAttemptInTransaction(scope, updated, receipt.operationId, receipt.operationId, tx);
      return { kind: 'WORK' as const, row, scope: updated, op: receipt.operationId, grouped };
    });
    if (admission.kind === 'DONE') return admission.data;
    let result: C.FreeInterviewResultData;
    try { result = validateGroupedEvaluation(admission.grouped, await this.provider.evaluate(admission.grouped)); }
    catch { result = { status: 'UNAVAILABLE', overallScore: null }; }
    return this.tx(async tx => {
      await this.fence(ctx, tx);
      let row = await this.store.get(owner(ctx), id, tx);
      if (row.status !== 'COMPLETED' || row.stateVersion !== admission.row.stateVersion ||
          row.claim?.nonce !== admission.scope.claimNonce || row.generationEpoch !== admission.scope.generationEpoch ||
          row.generationNeeded?.operationId !== admission.op) conflict();
      if (Date.now() >= row.claim!.deadlineAt.getTime()) result = { status: 'UNAVAILABLE', overallScore: null };
      if (!await this.evaluations.publishInTransaction(admission.scope, admission.op, result, tx, admission.op)) conflict();
      row = await this.transition(row, { claim: null, generationNeeded: null }, null, new Date(), tx);
      return this.committedEvaluation(ctx, row, admission.scope, input.expectedVersion, tx);
    });
  }
  result(claims: AccessTokenPayload, id: string) {
    return this.tx(async tx => {
      await this.readAuth(claims, tx);
      const row = await this.store.get(claims.sub, id, tx);
      if (row.status !== 'COMPLETED') conflict();
      return this.evaluations.resultForOwner(claims.sub, id, tx);
    });
  }
}
