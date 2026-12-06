import { z } from 'zod';
import { FreeInterviewResultDataSchema, INTERVIEW_MVP_POLICY, type FreeInterviewResultData } from '@roundset/contracts';
import { SanitizedAiError } from '../ai/contracts.js';
import { RubricCriterionSchema } from '../ai/schemas/proposals.js';

const id = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const criterion = z.object({
  criterion: id,
  scoreTenths: z.number().int().min(0).max(100),
  evidenceQuotes: z.array(z.string().min(1).max(1000)).max(5),
}).strict();
const proposalSchema = z.object({
  schemaVersion: z.literal('RestrictedEvaluation.v1'),
  questions: z.array(z.object({
    questionId: id, criteria: z.array(criterion).min(1).max(5),
  }).strict()).min(1).max(INTERVIEW_MVP_POLICY.maxMainQuestions),
}).strict();
const inputSchema = z.object({
  interviewId: id,
  status: z.literal('COMPLETED'),
  completedAt: z.number().int().nonnegative(),
  questions: z.array(z.object({
    questionId: id,
    // Authoritative immutable finalized main answer; null indicates no evidence.
    answerText: z.string().max(INTERVIEW_MVP_POLICY.maxAnswerCharacters).nullable(),
    rubric: z.array(RubricCriterionSchema).min(1).max(5),
  }).strict()).max(INTERVIEW_MVP_POLICY.maxMainQuestions),
}).strict();
export type RestrictedEvaluationInput = z.infer<typeof inputSchema>;
export type RestrictedEvaluationProposal = z.infer<typeof proposalSchema>;

const invalid = () => new SanitizedAiError('AI_SCHEMA_INVALID', 'Restricted evaluation validation failed');
const failure = (status: 'UNAVAILABLE' | 'INSUFFICIENT_EVIDENCE'): FreeInterviewResultData =>
  FreeInterviewResultDataSchema.parse({ status, overallScore: null });

function trustedInput(raw: unknown): RestrictedEvaluationInput {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  const input = parsed.data;
  if (new Set(input.questions.map(q => q.questionId)).size !== input.questions.length) throw invalid();
  for (const q of input.questions) {
    if (new Set(q.rubric.map(c => c.criterion)).size !== q.rubric.length ||
        q.rubric.reduce((sum, c) => sum + c.maxPoints, 0) !== 10) throw invalid();
  }
  return input;
}

/** Pure evaluation validation. The caller must load the actual accepted rubric and
 * immutable finalized answers through the authoritative owner/completion transaction.
 * This function does not authorize inference or commit scores. */
export function validateRestrictedEvaluation(rawInput: unknown, rawProposal: unknown): FreeInterviewResultData {
  const input = trustedInput(rawInput);
  if (input.questions.length === 0 || input.questions.some(q => !q.answerText?.trim()))
    return failure('INSUFFICIENT_EVIDENCE');
  const parsed = proposalSchema.safeParse(rawProposal);
  if (!parsed.success) throw invalid();
  const proposal = parsed.data;
  if (proposal.questions.length !== input.questions.length ||
      new Set(proposal.questions.map(q => q.questionId)).size !== input.questions.length) throw invalid();
  let sumTenths = 0;
  for (const q of input.questions) {
    const score = proposal.questions.find(p => p.questionId === q.questionId);
    if (!score || score.criteria.length !== q.rubric.length ||
        new Set(score.criteria.map(c => c.criterion)).size !== q.rubric.length) throw invalid();
    for (const rubric of q.rubric) {
      const c = score.criteria.find(item => item.criterion === rubric.criterion);
      if (!c || c.scoreTenths > rubric.maxPoints * 10 ||
          (c.scoreTenths > 0 && c.evidenceQuotes.length === 0) ||
          new Set(c.evidenceQuotes).size !== c.evidenceQuotes.length ||
          c.evidenceQuotes.some(quote => !quote.trim() || !q.answerText?.includes(quote))) throw invalid();
      sumTenths += c.scoreTenths;
    }
  }
  // Equal main-question weights, rounded exactly once to tenths; no model aggregate.
  const overallScore = Math.round(sumTenths / input.questions.length) / 10;
  return FreeInterviewResultDataSchema.parse({ status: 'AVAILABLE', overallScore });
}

/** Offline service boundary: validate before/after an injected evaluation operation.
 * No transport implementation, no private activation, no automatic retry. */
export async function evaluateRestrictedOffline(input: unknown, deadlineAt: number,
  now: () => number, generateFixture: (input: RestrictedEvaluationInput, signal: AbortSignal) => Promise<unknown>,
): Promise<FreeInterviewResultData> {
  if (process.env.NODE_ENV !== 'test') throw new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Evaluation fixture disabled');
  const snapshot = trustedInput(input);
  if (snapshot.questions.length === 0 || snapshot.questions.some(q => !q.answerText?.trim()))
    return failure('INSUFFICIENT_EVIDENCE');
  const started = now();
  if (!Number.isSafeInteger(deadlineAt) || !Number.isSafeInteger(started) ||
      started < snapshot.completedAt || started >= deadlineAt ||
      deadlineAt - snapshot.completedAt > 90_000) return failure('UNAVAILABLE');
  // Restricted mock-only budget for the local fixture; not an approved live policy.
  const cancellation = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw = await Promise.race([
      generateFixture(structuredClone(snapshot), cancellation.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { cancellation.abort(); reject(invalid()); }, deadlineAt - started);
      }),
    ]);
    const ended = now();
    if (!Number.isSafeInteger(ended) || ended < started || ended >= deadlineAt) return failure('UNAVAILABLE');
    return validateRestrictedEvaluation(snapshot, raw);
  } catch {
    return failure('UNAVAILABLE');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    cancellation.abort();
  }
}

/** Reconstruct an allowlisted result; never return source objects, rubric or quotes. */
export function projectFreeEvaluation(result: FreeInterviewResultData): FreeInterviewResultData {
  return FreeInterviewResultDataSchema.parse({ status: result.status, overallScore: result.overallScore });
}

/** Required persistence boundary, not a persistence implementation. All operations
 * must enforce owner/completion scope; claim and publication are atomic fenced writes.
 * Replay returns committed aggregate without a second provider admission. */
export interface EvaluationPersistenceBoundary {
  claimCompleted(input: { userId: string; interviewId: string; operationId: string;
    expectedVersion: number }): Promise<
      | { kind: 'REPLAY'; result: FreeInterviewResultData }
      | { kind: 'PENDING' }
      | { kind: 'CLAIMED'; claimNonce: string; generationEpoch: number; deadlineAt: number;
          snapshot: RestrictedEvaluationInput }
    >;
  publishIfCurrent(input: { userId: string; interviewId: string; operationId: string;
    claimNonce: string; generationEpoch: number; result: FreeInterviewResultData }): Promise<boolean>;
}

export type EvaluationFixtureOutcome =
  | { kind: 'COMMITTED'; result: FreeInterviewResultData }
  | { kind: 'PENDING' }
  | { kind: 'STALE' };

/** Exercises replay/claim/publication sequencing against injected offline ports.
 * No live authority, durable storage, provider credentials or real admission.
 * A production port must atomically implement the claim and budget admission
 * before any provider invocation and re-fence current authority at publication. */
export async function runEvaluationFixture(
  request: { userId: string; interviewId: string; operationId: string; expectedVersion: number },
  ports: EvaluationPersistenceBoundary & {
    admitAndGenerateFixture(input: { userId: string; interviewId: string; operationId: string;
      claimNonce: string; generationEpoch: number; deadlineAt: number;
      snapshot: RestrictedEvaluationInput; signal: AbortSignal }): Promise<unknown>;
  },
  now: () => number,
): Promise<EvaluationFixtureOutcome> {
  if (process.env.NODE_ENV !== 'test') throw new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Evaluation fixture disabled');
  const claim = await ports.claimCompleted(request);
  if (claim.kind === 'PENDING') return { kind: 'PENDING' };
  if (claim.kind === 'REPLAY') {
    const result = projectFreeEvaluation(claim.result);
    if (result.status === 'PENDING') throw invalid();
    return { kind: 'COMMITTED', result };
  }
  if (claim.snapshot.interviewId !== request.interviewId || !claim.claimNonce ||
      !Number.isSafeInteger(claim.generationEpoch) || claim.generationEpoch < 0) throw invalid();
  const result = await evaluateRestrictedOffline(claim.snapshot, claim.deadlineAt, now,
    (snapshot, signal) => ports.admitAndGenerateFixture({ userId: request.userId,
      interviewId: request.interviewId, operationId: request.operationId,
      claimNonce: claim.claimNonce, generationEpoch: claim.generationEpoch, deadlineAt: claim.deadlineAt,
      snapshot, signal }));
  const committed = await ports.publishIfCurrent({ userId: request.userId,
    interviewId: request.interviewId, operationId: request.operationId,
    claimNonce: claim.claimNonce, generationEpoch: claim.generationEpoch, result });
  return committed ? { kind: 'COMMITTED', result: projectFreeEvaluation(result) } : { kind: 'STALE' };
}
