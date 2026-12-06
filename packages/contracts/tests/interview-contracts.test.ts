import { describe, expect, it } from 'vitest';
import {
  INTERVIEW_MVP_POLICY, InterviewRoleTracks, InterviewTrackTopics, InterviewStatusSchema,
  InterviewConfigSchema, InterviewIdempotencyKeySchema, InterviewIdParamsSchema, InterviewTurnParamsSchema,
  CreateInterviewRequestSchema, PreflightInterviewRequestSchema, StartInterviewRequestSchema,
  FinalizeInterviewTurnRequestSchema, AdvanceInterviewTurnRequestSchema, ResumeInterviewRequestSchema,
  ReconcileInterviewRequestSchema, CompleteInterviewRequestSchema, AbortInterviewRequestSchema,
  EvaluateInterviewRequestSchema, InterviewEmptyQuerySchema, ListInterviewsQuerySchema,
  CandidateInterviewSnapshotSchema, CandidateQuestionSchema, InterviewOperationReceiptSchema,
  CreateInterviewResponseSchema, PreflightInterviewResponseSchema, StartInterviewResponseSchema,
  FinalizeInterviewTurnResponseSchema, AdvanceInterviewTurnResponseSchema, ResumeInterviewResponseSchema,
  CompleteInterviewResponseSchema, AbortInterviewResponseSchema, ReconcileInterviewResponseSchema,
  GetInterviewResponseSchema, GetEntitlementsMeResponseSchema, ListInterviewsResponseSchema,
  StartInterviewPendingResponseSchema, AdvanceInterviewTurnPendingResponseSchema,
  GetInterviewNextResponseSchema, EvaluateInterviewResponseSchema, EvaluateInterviewPendingResponseSchema,
  GetInterviewResultResponseSchema, InterviewErrorResponseSchema,
} from '../src/index.js';

const config = {
  role: 'backend_engineer', track: 'node_ts', topic: 'concurrency',
  difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15,
} as const;
const meta = { requestId: 'request_fixture' };
const wrap = (data: unknown) => ({ data, meta });
const startedAt = '2026-12-06T10:00:00.000Z';
const effectiveDeadlineAt = '2026-12-06T10:15:00.000Z';
const serverNow = '2026-12-06T10:05:00.000Z';
const question = {
  questionId: 'q_1', turnId: 'turn_1', text: 'How does concurrency affect a Node server?', type: 'CONCEPTUAL',
};
const active = {
  interviewId: 'int_1', status: 'ACTIVE', version: 6, publicSequence: 2,
  startedAt, effectiveDeadlineAt, serverNow, currentQuestion: question,
};
const ready = { ...active, status: 'READY', startedAt: null, effectiveDeadlineAt: null, currentQuestion: null };
const preflight = { ...ready, status: 'PREFLIGHT' };
const waiting = { ...active, currentQuestion: null };
const completed = { ...waiting, status: 'COMPLETED' };
const receipt = (committedOutcome: string) => ({ operationId: 'operation_1', committedOutcome, committedAt: startedAt });
const committed = (outcome: string, interview: unknown) => wrap({ operationReceipt: receipt(outcome), interview });
const pending = (interview: unknown) => wrap({ operationId: 'operation_1', generationStatus: 'PENDING', interview, pollAfter: 2 });
const answer = { questionId: 'q_1', answerText: 'A candidate answer', revision: 0, expectedSequence: 2 };
const historyItem = {
  interviewId: completed.interviewId, status: completed.status, version: completed.version,
  publicSequence: completed.publicSequence, serverNow, startedAt, effectiveDeadlineAt,
  config, createdAt: '2026-12-06T09:59:00.000Z', overallScore: 7.8,
};

describe('interview.v1 configuration and requests', () => {
  it('accepts every approved role/track/topic combination and fixed policy', () => {
    const roles = Object.keys(InterviewRoleTracks) as (keyof typeof InterviewRoleTracks)[];
    const tracks = Object.keys(InterviewTrackTopics) as (keyof typeof InterviewTrackTopics)[];
    for (const role of roles) for (const track of tracks) for (const topic of ['api_design', 'concurrency', 'caching', 'testing', 'data_modeling']) {
      const expected = InterviewRoleTracks[role].includes(track) &&
        InterviewTrackTopics[track].some(allowed => allowed === topic);
      expect(CreateInterviewRequestSchema.safeParse({ ...config, role, track, topic }).success).toBe(expected);
    }
    for (const mode of ['TEXT', 'VOICE']) for (const difficulty of ['EASY', 'MEDIUM', 'HARD']) {
      expect(InterviewConfigSchema.safeParse({ ...config, mode, difficulty }).success).toBe(true);
    }
    expect(INTERVIEW_MVP_POLICY).toMatchObject({
      durationMinutes: 15, monthlyCredits: 1, periodTimeZone: 'Asia/Kolkata', maxActiveInterviews: 1,
      preflightTtlMs: 300000, readyTtlMs: 180000, startLeaseMaxMs: 90000, startCutoffGuardMs: 30000,
      maxMainQuestions: 3, maxFollowUps: 2, maxFinalizedAnswers: 5, maxProviderAttempts: 6,
      maxPlatformPauseMs: 0, automaticFallback: false, uncertainOutcomeRefund: false,
      postStartUserCancellationRefund: false,
    });
  });
  it.each([
    { durationMinutes: 30 }, { durationMinutes: '15' }, { durationMinutes: 14.5 },
    { role: 'admin' }, { track: 'coding' }, { topic: 'graphs' }, { difficulty: 'ADAPTIVE' },
    { mode: 'VIDEO' }, { ownerId: 'other' }, { plan: 'VIP' }, { expectedVersion: 0 },
  ])('rejects unauthorized configuration %j', extra => {
    expect(InterviewConfigSchema.safeParse({ ...config, ...extra }).success).toBe(false);
  });
  it('validates UUID keys and bounded opaque IDs without coercion', () => {
    expect(InterviewIdempotencyKeySchema.safeParse('11111111-1111-4111-8111-111111111111').success).toBe(true);
    for (const key of ['', 'not-uuid', ['11111111-1111-4111-8111-111111111111'], ' 11111111-1111-4111-8111-111111111111']) {
      expect(InterviewIdempotencyKeySchema.safeParse(key).success).toBe(false);
    }
    expect(InterviewTurnParamsSchema.safeParse({ id: 'int_1', turnId: 'turn_1' }).success).toBe(true);
    for (const id of ['', '../a', 'a/b', 'a b', 'a%2Fb', 'a'.repeat(65), 12]) {
      expect(InterviewIdParamsSchema.safeParse({ id }).success).toBe(false);
    }
    expect(InterviewIdParamsSchema.safeParse({ id: 'a', userId: 'b' }).success).toBe(false);
  });
  it('requires distinct expectedVersion or expectedSequence for each command', () => {
    for (const schema of [PreflightInterviewRequestSchema, StartInterviewRequestSchema, ResumeInterviewRequestSchema,
      ReconcileInterviewRequestSchema, CompleteInterviewRequestSchema, AbortInterviewRequestSchema, EvaluateInterviewRequestSchema]) {
      expect(schema.safeParse({ expectedVersion: 0 }).success).toBe(true);
      for (const body of [{}, { expectedVersion: -1 }, { expectedVersion: 1.1 }, { expectedVersion: '1' },
        { expectedVersion: Number.MAX_SAFE_INTEGER + 1 }, { expectedSequence: 1 },
        { expectedVersion: 1, expectedSequence: 1 }, { expectedVersion: 1, refund: true }]) {
        expect(schema.safeParse(body).success).toBe(false);
      }
    }
    expect(AdvanceInterviewTurnRequestSchema.safeParse({ expectedSequence: 2 }).success).toBe(true);
    expect(AdvanceInterviewTurnRequestSchema.safeParse({ expectedVersion: 2 }).success).toBe(false);
    expect(AdvanceInterviewTurnRequestSchema.safeParse(answer).success).toBe(false);
  });
  it('keeps answer text unchanged and enforces bounds and immutability-shaped input', () => {
    const text = '  answer\n';
    expect(FinalizeInterviewTurnRequestSchema.parse({ ...answer, answerText: text }).answerText).toBe(text);
    expect(FinalizeInterviewTurnRequestSchema.safeParse({ ...answer, answerText: 'x'.repeat(4000) }).success).toBe(true);
    for (const extra of [{ answerText: '' }, { answerText: '  ' }, { answerText: 'x'.repeat(4001) },
      { revision: -1 }, { expectedSequence: -1 }, { expectedSequence: 1.5 }, { questionId: '../q' },
      { turnId: 'injected' }, { score: 10 }, { finalizedAt: startedAt }, { expectedVersion: 6 }]) {
      expect(FinalizeInterviewTurnRequestSchema.safeParse({ ...answer, ...extra }).success).toBe(false);
    }
  });
  it('uses bounded owner-neutral pagination and strict read-only queries', () => {
    expect(ListInterviewsQuerySchema.parse({})).toEqual({ limit: 10 });
    expect(ListInterviewsQuerySchema.parse({ cursor: 'opaque_cursor', limit: '50' })).toEqual({ cursor: 'opaque_cursor', limit: 50 });
    for (const query of [{ limit: 0 }, { limit: 51 }, { limit: '01' }, { limit: '1e1' }, { limit: true },
      { limit: ['10'] }, { cursor: '' }, { cursor: 'x'.repeat(513) }, { ownerId: 'other' }]) {
      expect(ListInterviewsQuerySchema.safeParse(query).success).toBe(false);
    }
    expect(InterviewEmptyQuerySchema.safeParse({}).success).toBe(true);
    expect(InterviewEmptyQuerySchema.safeParse({ generate: true }).success).toBe(false);
  });
});

describe('interview.v1 public projections and operation responses', () => {
  it('preserves lifecycle enums and separates version from public sequence', () => {
    expect(InterviewStatusSchema.options).toEqual([
      'DRAFT', 'PREFLIGHT', 'READY', 'ACTIVE', 'RECOVERING', 'COMPLETED',
      'TERMINATED_INTEGRITY', 'ABORTED_PREFLIGHT', 'ABORTED_SYSTEM', 'EXPIRED',
    ]);
    expect(CandidateInterviewSnapshotSchema.safeParse(active).success).toBe(true);
    expect(CandidateInterviewSnapshotSchema.safeParse({ ...active, version: 100, publicSequence: 2 }).success).toBe(true);
    for (const status of ['STARTING', 'PENDING', 'RETRY_ELIGIBLE']) {
      expect(CandidateInterviewSnapshotSchema.safeParse({ ...active, status }).success).toBe(false);
    }
  });
  it('checks UTC times, pre-start null clocks and exact zero-pause deadline', () => {
    for (const value of [preflight, ready, { ...ready, status: 'DRAFT' }, { ...ready, status: 'ABORTED_PREFLIGHT' },
      completed, { ...completed, status: 'EXPIRED' }, { ...completed, status: 'ABORTED_SYSTEM' },
      { ...completed, status: 'TERMINATED_INTEGRITY' }, { ...waiting, status: 'RECOVERING' }]) {
      expect(CandidateInterviewSnapshotSchema.safeParse(value).success).toBe(true);
    }
    for (const extra of [{ serverNow: 'not-a-date' }, { serverNow: '2026-12-06T15:35:00+05:30' },
      { serverNow: '2026-02-30T10:05:00Z' }, { startedAt: null }, { effectiveDeadlineAt: '2026-12-06T10:16:00Z' },
      { serverNow: '2026-12-06T09:59:00Z' }, { version: -1 }, { publicSequence: 1.5 }]) {
      expect(CandidateInterviewSnapshotSchema.safeParse({ ...active, ...extra }).success).toBe(false);
    }
    expect(CandidateInterviewSnapshotSchema.safeParse({ ...ready, startedAt }).success).toBe(false);
    expect(CandidateInterviewSnapshotSchema.safeParse({ ...waiting, serverNow: effectiveDeadlineAt }).success).toBe(true);
  });
  it('rejects stale playable questions and private fields recursively', () => {
    for (const extra of [{ status: 'COMPLETED' }, { status: 'RECOVERING' }, { serverNow: effectiveDeadlineAt },
      { currentQuestion: { ...question, scoringRubric: [] } }, { currentQuestion: { ...question, expectedConcepts: [] } },
      { currentQuestion: { ...question, futureQuestions: [] } }, { currentQuestion: { ...question, modelMeta: {} } },
      { generationEpoch: 1 }, { stateVersion: 6 }, { transcript: [] }, { ownerId: 'other' }, { accessToken: 'fixture' }]) {
      expect(CandidateInterviewSnapshotSchema.safeParse({ ...active, ...extra }).success).toBe(false);
    }
    expect(GetInterviewResponseSchema.safeParse(wrap(active)).success).toBe(true);
    expect(GetInterviewResponseSchema.safeParse({ ...wrap(active), extra: true }).success).toBe(false);
    expect(GetInterviewResponseSchema.safeParse({ data: active, meta: { ...meta, provider: 'fixture' } }).success).toBe(false);
  });
  it('accepts approved question types with distinct bounds and no transition', () => {
    for (const type of ['CONCEPTUAL', 'SYSTEM_DESIGN', 'BEHAVIORAL', 'CLARIFY', 'DEEPEN', 'CHALLENGE']) {
      expect(CandidateQuestionSchema.safeParse({ ...question, type }).success).toBe(true);
    }
    for (const type of ['TRANSITION', 'CODING', 'unknown']) {
      expect(CandidateQuestionSchema.safeParse({ ...question, type }).success).toBe(false);
    }
    expect(CandidateQuestionSchema.safeParse({ ...question, text: 'x'.repeat(1200) }).success).toBe(true);
    expect(CandidateQuestionSchema.safeParse({ ...question, text: 'x'.repeat(1201) }).success).toBe(false);
    expect(CandidateQuestionSchema.safeParse({ ...question, type: 'CLARIFY', text: 'x'.repeat(801) }).success).toBe(false);
  });
  it('validates all committed endpoint projections and current terminal replay', () => {
    const cases = [
      [CreateInterviewResponseSchema, 'PREFLIGHT', preflight],
      [PreflightInterviewResponseSchema, 'READY', ready],
      [StartInterviewResponseSchema, 'ACTIVE', active],
      [FinalizeInterviewTurnResponseSchema, 'ANSWER_FINALIZED', waiting],
      [AdvanceInterviewTurnResponseSchema, 'NEXT_QUESTION_COMMITTED', active],
      [ResumeInterviewResponseSchema, 'ACTIVE', active],
      [CompleteInterviewResponseSchema, 'COMPLETED', completed],
      [AbortInterviewResponseSchema, 'ABORTED_PREFLIGHT', { ...ready, status: 'ABORTED_PREFLIGHT' }],
    ] as const;
    for (const [schema, outcome, snapshot] of cases) {
      expect(schema.safeParse(committed(outcome, snapshot)).success).toBe(true);
      expect(schema.safeParse(wrap({ interview: snapshot })).success).toBe(false);
      expect(schema.safeParse(committed('PENDING', snapshot)).success).toBe(false);
      expect(schema.safeParse(committed('AVAILABLE', snapshot)).success).toBe(false);
    }
    expect(StartInterviewResponseSchema.safeParse(committed('ACTIVE', completed)).success).toBe(true);
    expect(PreflightInterviewResponseSchema.safeParse(committed('READY', { ...ready, status: 'ABORTED_PREFLIGHT' })).success).toBe(true);
    expect(StartInterviewResponseSchema.safeParse(committed('ACTIVE', { ...completed, currentQuestion: question })).success).toBe(false);
    expect(InterviewOperationReceiptSchema.safeParse({ ...receipt('READY'), prompt: 'private' }).success).toBe(false);
    expect(InterviewOperationReceiptSchema.safeParse({ ...receipt('READY'), committedAt: 'invalid' }).success).toBe(false);
    expect(StartInterviewResponseSchema.safeParse(wrap({ operationReceipt: { ...receipt('ACTIVE'), committedAt: effectiveDeadlineAt }, interview: active })).success).toBe(false);
  });
  it('models 202 as pending rather than immutable committed success', () => {
    expect(StartInterviewPendingResponseSchema.safeParse(pending(ready)).success).toBe(true);
    expect(AdvanceInterviewTurnPendingResponseSchema.safeParse(pending(waiting)).success).toBe(true);
    expect(StartInterviewPendingResponseSchema.safeParse(pending(waiting)).success).toBe(false);
    expect(AdvanceInterviewTurnPendingResponseSchema.safeParse(pending(ready)).success).toBe(false);
    expect(AdvanceInterviewTurnPendingResponseSchema.safeParse(pending(active)).success).toBe(false);
    expect(AdvanceInterviewTurnPendingResponseSchema.safeParse(pending(completed)).success).toBe(false);
    expect(StartInterviewResponseSchema.safeParse(pending(ready)).success).toBe(false);
    for (const pollAfter of [0, 31, -1, '2', 1.5]) {
      expect(StartInterviewPendingResponseSchema.safeParse(wrap({ ...pending(ready).data as object, pollAfter })).success).toBe(false);
    }
    expect(StartInterviewPendingResponseSchema.safeParse(wrap({ ...pending(ready).data as object, operationReceipt: receipt('READY') })).success).toBe(false);
  });
  it('supports read-only next and explicit reconciliation without new lifecycle states', () => {
    for (const [generationStatus, interview] of [['COMMITTED', active], ['PENDING', waiting],
      ['LEASE_EXPIRED', waiting], ['RECOVERING', { ...waiting, status: 'RECOVERING' }], ['TERMINAL', completed]] as const) {
      expect(GetInterviewNextResponseSchema.safeParse(wrap({ generationStatus, interview, pollAfter: 2 })).success).toBe(true);
    }
    expect(GetInterviewNextResponseSchema.safeParse(wrap({ generationStatus: 'PENDING', interview: waiting })).success).toBe(false);
    expect(GetInterviewNextResponseSchema.safeParse(wrap({ generationStatus: 'COMMITTED', interview: completed })).success).toBe(false);
    expect(GetInterviewNextResponseSchema.safeParse(wrap({ generationStatus: 'TERMINAL', interview: waiting })).success).toBe(false);
    for (const [reconciliationAction, interview] of [['PENDING', preflight], ['PENDING', waiting], ['RETRY_ELIGIBLE', waiting],
      ['RECOVERING', { ...waiting, status: 'RECOVERING' }], ['TERMINAL', completed]] as const) {
      expect(ReconcileInterviewResponseSchema.safeParse(wrap({ reconciliationAction, interview, pollAfter: 2 })).success).toBe(true);
    }
    expect(ReconcileInterviewResponseSchema.safeParse(wrap({ reconciliationAction: 'RETRY_ELIGIBLE', interview: completed })).success).toBe(false);
    expect(ReconcileInterviewResponseSchema.safeParse(wrap({ reconciliationAction: 'PENDING', interview: waiting, dispatchPermitId: 'internal', pollAfter: 2 })).success).toBe(false);
  });
});

describe('interview.v1 entitlement, history, evaluation and error restrictions', () => {
  it('requires one Free monthly credit and consistent accounting', () => {
    const entitlement = { plan: 'FREE', periodKey: '2026-12', limit: 1, reserved: 0, consumed: 0, available: 1 };
    for (const values of [{ reserved: 0, consumed: 0, available: 1 }, { reserved: 1, consumed: 0, available: 0 },
      { reserved: 0, consumed: 1, available: 0 }]) {
      expect(GetEntitlementsMeResponseSchema.safeParse(wrap({ ...entitlement, ...values })).success).toBe(true);
    }
    for (const extra of [{ plan: 'VIP' }, { periodKey: '2026-13' }, { limit: 2 }, { available: 2 },
      { consumed: 1 }, { reserved: -1 }, { userId: 'other' }]) {
      expect(GetEntitlementsMeResponseSchema.safeParse(wrap({ ...entitlement, ...extra })).success).toBe(false);
    }
  });
  it('history is bounded, excludes questions and scores only completed records', () => {
    expect(ListInterviewsResponseSchema.safeParse(wrap({ items: [historyItem], nextCursor: null })).success).toBe(true);
    expect(ListInterviewsResponseSchema.safeParse(wrap({ items: [], nextCursor: null })).success).toBe(true);
    for (const extra of [{ currentQuestion: question }, { transcript: [] }, { status: 'ACTIVE' }, { overallScore: 7.88 },
      { createdAt: effectiveDeadlineAt }, { config: { ...config, rubric: [] } }]) {
      expect(ListInterviewsResponseSchema.safeParse(wrap({ items: [{ ...historyItem, ...extra }], nextCursor: null })).success).toBe(false);
    }
    expect(ListInterviewsResponseSchema.safeParse(wrap({ items: [historyItem, historyItem], nextCursor: null })).success).toBe(false);
    expect(ListInterviewsResponseSchema.safeParse(wrap({ items: Array.from({ length: 51 }, (_, i) => ({ ...historyItem, interviewId: 'i_' + i })), nextCursor: null })).success).toBe(false);
  });
  it('Free result exposes only valid aggregate score on AVAILABLE', () => {
    for (const overallScore of [0, 0.1, 7.8, 9.9, 10]) {
      expect(GetInterviewResultResponseSchema.safeParse(wrap({ status: 'AVAILABLE', overallScore })).success).toBe(true);
    }
    for (const status of ['PENDING', 'UNAVAILABLE', 'INSUFFICIENT_EVIDENCE']) {
      expect(GetInterviewResultResponseSchema.safeParse(wrap({ status, overallScore: null })).success).toBe(true);
      expect(GetInterviewResultResponseSchema.safeParse(wrap({ status, overallScore: 0 })).success).toBe(false);
    }
    for (const overallScore of [-1, 10.1, 7.81, null, '7.8', NaN]) {
      expect(GetInterviewResultResponseSchema.safeParse(wrap({ status: 'AVAILABLE', overallScore })).success).toBe(false);
    }
    for (const field of ['questionScores', 'rubric', 'expectedAnswers', 'transcript', 'modelAnswer', 'improvementAdvice', 'modelMeta', 'report']) {
      expect(GetInterviewResultResponseSchema.safeParse(wrap({ status: 'AVAILABLE', overallScore: 7.8, [field]: [] })).success).toBe(false);
    }
    expect(EvaluateInterviewResponseSchema.safeParse(wrap({
      interview: completed, operationReceipt: receipt('AVAILABLE'), result: { status: 'AVAILABLE', overallScore: 7.8 },
    })).success).toBe(true);
    expect(EvaluateInterviewResponseSchema.safeParse(wrap({
      interview: active, operationReceipt: receipt('AVAILABLE'), result: { status: 'AVAILABLE', overallScore: 7.8 },
    })).success).toBe(false);
    expect(EvaluateInterviewPendingResponseSchema.safeParse(pending(completed)).success).toBe(true);
    expect(EvaluateInterviewPendingResponseSchema.safeParse(pending(active)).success).toBe(false);
  });
  it('error envelope only allows approved actionable details and rejects foreign resource leakage shapes', () => {
    const err = (code: string, details?: unknown) => ({ error: { code, message: 'Sanitized message', requestId: 'request_fixture', ...(details === undefined ? {} : { details }) } });
    const slot = { activeInterviewId: 'int_1', currentStatus: 'ACTIVE', allowedNextAction: 'RESUME' };
    expect(InterviewErrorResponseSchema.safeParse(err('ACTIVE_INTERVIEW_EXISTS', slot)).success).toBe(true);
    expect(InterviewErrorResponseSchema.safeParse(err('ACTIVE_INTERVIEW_EXISTS')).success).toBe(false);
    expect(InterviewErrorResponseSchema.safeParse(err('ACTIVE_INTERVIEW_EXISTS', { ...slot, currentStatus: 'COMPLETED' })).success).toBe(false);
    expect(InterviewErrorResponseSchema.safeParse(err('NOT_FOUND', slot)).success).toBe(false);
    expect(InterviewErrorResponseSchema.safeParse(err('NOT_FOUND')).success).toBe(true);
    expect(InterviewErrorResponseSchema.safeParse(err('REQUEST_IN_PROGRESS', { pollAfter: 2 })).success).toBe(true);
    expect(InterviewErrorResponseSchema.safeParse(err('AI_RATE_LIMITED', { pollAfter: 31 })).success).toBe(false);
    expect(InterviewErrorResponseSchema.safeParse(err('AI_TIMEOUT', { pollAfter: 2, providerError: 'raw' })).success).toBe(false);
    expect(InterviewErrorResponseSchema.safeParse(err('UNKNOWN')).success).toBe(false);
  });
});
