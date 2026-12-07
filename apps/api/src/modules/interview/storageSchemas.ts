import { z } from 'zod';
import { Types } from 'mongoose';
import { InterviewConfigSchema, InterviewResourceIdSchema as id, InterviewStatusSchema,
  InterviewOperationReceiptSchema, InterviewVersionSchema as version,
  INTERVIEW_MVP_POLICY as P, isTerminalInterviewStatus } from '@roundset/contracts';
import { PlanProposalV1Schema, QuestionProposalV1Schema, FollowUpProposalV1Schema } from '../ai/schemas/proposals.js';

const owner = z.instanceof(Types.ObjectId);
const date = z.date();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scope = { userId: owner, interviewId: id };
export const GenerationNeededSchema = z.object({ operationId: id, closedTurnId: id.nullable(),
  slotVersion: version, purpose: z.enum(['PLAN', 'QUESTION', 'FOLLOW_UP', 'START_BUNDLE', 'CONTEXT_SUMMARY', 'EVALUATION']) }).strict();
export const InterviewClaimSchema = z.object({ nonce: id, leaseUntil: date, deadlineAt: date }).strict()
  .refine(c => c.leaseUntil.getTime() <= c.deadlineAt.getTime());
export const InterviewRecordSchema = z.object({
  ...scope, config: InterviewConfigSchema, planSnapshot: PlanProposalV1Schema.nullable(),
  reservationId: id, periodKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])@Asia\/Kolkata$/),
  periodEndAt: date, slotActive: z.boolean(), status: InterviewStatusSchema,
  createdAt: date, reservationExpiresAt: date, readyExpiresAt: date.nullable(),
  startedAt: date.nullable(), effectiveDeadlineAt: date.nullable(), hardExpiryAt: date.nullable(),
  stateVersion: version, publicSequence: version, generationEpoch: version,
  mainQuestions: z.number().int().min(0).max(P.maxMainQuestions),
  followUps: z.number().int().min(0).max(P.maxFollowUps),
  finalizedAnswers: z.number().int().min(0).max(P.maxFinalizedAnswers),
  attemptsUsedTotal: z.number().int().min(0).max(P.maxProviderAttempts),
  generationNeeded: GenerationNeededSchema.nullable(), claim: InterviewClaimSchema.nullable(),
  currentQuestionId: id.nullable(),
}).strict().superRefine((row, ctx) => {
  const pre = ['PREFLIGHT', 'READY', 'ABORTED_PREFLIGHT'].includes(row.status);
  const terminal = isTerminalInterviewStatus(row.status);
  const fail = () => ctx.addIssue({ code: 'custom', message: 'Invalid persisted interview state' });
  if (row.status === 'DRAFT' || row.slotActive === terminal ||
      row.reservationExpiresAt > row.periodEndAt || row.reservationExpiresAt <= row.createdAt ||
      row.reservationExpiresAt.getTime() - row.createdAt.getTime() > P.preflightTtlMs ||
      (row.readyExpiresAt !== null && row.readyExpiresAt > row.reservationExpiresAt) ||
      (row.status === 'READY' && row.readyExpiresAt === null) ||
      (row.status === 'PREFLIGHT' && row.readyExpiresAt !== null) ||
      row.finalizedAnswers > row.mainQuestions + row.followUps ||
      row.mainQuestions + row.followUps > P.maxFinalizedAnswers ||
      row.stateVersion < row.publicSequence ||
      (row.claim !== null && row.generationNeeded === null) ||
      (row.generationNeeded !== null && row.currentQuestionId !== null)) fail();
  if (pre) {
    if (row.startedAt !== null || row.effectiveDeadlineAt !== null || row.hardExpiryAt !== null ||
        row.currentQuestionId !== null || row.mainQuestions !== 0 || row.followUps !== 0 || row.finalizedAnswers !== 0) fail();
  } else if (!row.startedAt || !row.effectiveDeadlineAt || !row.hardExpiryAt ||
      row.startedAt < row.createdAt ||
      row.effectiveDeadlineAt.getTime() - row.startedAt.getTime() !== P.durationMs ||
      row.hardExpiryAt.getTime() !== row.effectiveDeadlineAt.getTime() || row.mainQuestions < 1 ||
      row.planSnapshot === null) fail();
  if (terminal && (row.currentQuestionId !== null ||
      (row.generationNeeded !== null && (row.status !== 'COMPLETED' || row.generationNeeded.purpose !== 'EVALUATION')))) fail();
  if (row.generationNeeded?.purpose === 'EVALUATION' && row.status !== 'COMPLETED') fail();
  if (row.attemptsUsedTotal > P.maxProviderAttempts - 1 && row.status !== 'COMPLETED') fail();
  if (row.currentQuestionId !== null && row.status !== 'ACTIVE') fail();
});
export type InterviewRecord = z.infer<typeof InterviewRecordSchema>;

export const QuestionRecordSchema = z.object({ ...scope, questionId: id, turnId: id, operationId: id,
  proposal: z.union([QuestionProposalV1Schema, FollowUpProposalV1Schema]),
  provider: z.enum(['GROQ', 'MOCK']), modelId: z.string().min(1).max(128), version,
  createdAt: date }).strict();
export const ResponseRecordSchema = z.object({ ...scope, turnId: id, questionId: id,
  answerText: z.string().min(1).max(P.maxAnswerCharacters).refine(s => s.trim().length > 0),
  revision: version, finalizedAt: date, publicSequence: version }).strict();
export const InterviewEventSchema = z.object({ ...scope, publicSequence: version, at: date,
  type: z.enum(['PREFLIGHT', 'READY', 'ACTIVE', 'ANSWER_FINALIZED', 'NEXT_QUESTION_COMMITTED',
    'RECOVERING', 'COMPLETED', 'ABORTED_PREFLIGHT', 'ABORTED_SYSTEM', 'EXPIRED', 'TERMINATED_INTEGRITY']),
  data: z.object({ questionId: id.optional(), turnId: id.optional() }).strict() }).strict();
export const IdempotencyRecordSchema = z.object({ ...scope, route: z.enum(['CREATE', 'PREFLIGHT', 'START',
  'FINALIZE', 'ADVANCE', 'RESUME', 'RECONCILE', 'COMPLETE', 'ABORT', 'EVALUATE']),
  resource: z.string().min(1).max(130), keyHash: digest, payloadDigest: digest, operationId: id,
  status: z.enum(['IN_PROGRESS', 'COMPLETED', 'FAILED']), lockedUntil: date.nullable(),
  receipt: InterviewOperationReceiptSchema.nullable() }).strict().superRefine((row, ctx) => {
  if ((row.status === 'COMPLETED') !== (row.receipt !== null) ||
      (row.status === 'IN_PROGRESS') !== (row.lockedUntil !== null) ||
      (row.receipt !== null && row.receipt.operationId !== row.operationId)) {
    ctx.addIssue({ code: 'custom', message: 'Invalid durable receipt state' });
  }
});
export type QuestionRecord = z.infer<typeof QuestionRecordSchema>;
export type ResponseRecord = z.infer<typeof ResponseRecordSchema>;
export type InterviewEvent = z.infer<typeof InterviewEventSchema>;
export type IdempotencyRecord = z.infer<typeof IdempotencyRecordSchema>;
