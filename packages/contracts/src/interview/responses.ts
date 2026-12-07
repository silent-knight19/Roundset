import { z } from 'zod';
import { ResponseMetaSchema, RequestIdSchema } from '../common.js';
import { InterviewStatusSchema } from '../domain.js';
import {
  CandidateInterviewSnapshotSchema, InterviewOperationReceiptSchema, InterviewResourceIdSchema,
  InterviewHistoryItemSchema, InterviewHistoryCursorSchema, InterviewOverallScoreSchema,
  InterviewPollAfterSchema, InterviewUtcTimestampSchema, INTERVIEW_HISTORY_MAX_LIMIT, isTerminalInterviewStatus,
} from './domain.js';
import {
  NextGenerationStatusSchema, ReconciliationActionSchema, InterviewRecoveryActionSchema, EvaluationStatusSchema,
  type InterviewCommittedOutcome,
} from './enums.js';

// Existing success envelope, strict at every object boundary for this contract only.
function envelope<T extends z.ZodType>(data: T) {
  return z.object({ data, meta: ResponseMetaSchema.strict() }).strict();
}

export const FreeEntitlementDataSchema = z.object({
  plan: z.literal('FREE'),
  periodKey: z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/),
  limit: z.literal(1),
  reserved: z.number().int().min(0).max(1),
  consumed: z.number().int().min(0).max(1),
  available: z.number().int().min(0).max(1),
}).strict().refine(e => e.reserved + e.consumed + e.available === e.limit,
  { message: 'Inconsistent monthly credit summary' });
export const GetEntitlementsMeResponseSchema = envelope(FreeEntitlementDataSchema);
export const GetInterviewResponseSchema = envelope(CandidateInterviewSnapshotSchema);

export const ListInterviewsResponseDataSchema = z.object({
  items: z.array(InterviewHistoryItemSchema).max(INTERVIEW_HISTORY_MAX_LIMIT),
  nextCursor: InterviewHistoryCursorSchema.nullable(),
}).strict().refine(page => new Set(page.items.map(item => item.interviewId)).size === page.items.length,
  { path: ['items'], message: 'Duplicate interview in history page' });
export const ListInterviewsResponseSchema = envelope(ListInterviewsResponseDataSchema);

// A receipt reports a committed effect, never a cached historical playable question.
// The current snapshot may already be terminal on a valid identical-key replay.
const committedMutationFields = {
  operationReceipt: InterviewOperationReceiptSchema,
  interview: CandidateInterviewSnapshotSchema,
};
export const InterviewMutationResponseDataSchema = z.object(committedMutationFields).strict()
  .refine(data => Date.parse(data.operationReceipt.committedAt) <= Date.parse(data.interview.serverNow),
    { path: ['operationReceipt', 'committedAt'], message: 'Receipt cannot be newer than snapshot' });
export const InterviewMutationResponseSchema = envelope(InterviewMutationResponseDataSchema);
// Restrict receipts to the operation that produced them, not the current status.
function committedResponse(outcomes: readonly InterviewCommittedOutcome[]) {
  return envelope(InterviewMutationResponseDataSchema.refine(
    data => outcomes.includes(data.operationReceipt.committedOutcome),
    { path: ['operationReceipt', 'committedOutcome'], message: 'Receipt belongs to a different operation' },
  ));
}
export const CreateInterviewResponseSchema = committedResponse(['PREFLIGHT']);
export const PreflightInterviewResponseSchema = committedResponse(['READY', 'ABORTED_PREFLIGHT']);
export const StartInterviewResponseSchema = committedResponse(['ACTIVE', 'ABORTED_PREFLIGHT']);
export const FinalizeInterviewTurnResponseSchema = committedResponse(['ANSWER_FINALIZED']);
export const AdvanceInterviewTurnResponseSchema = committedResponse([
  'NEXT_QUESTION_COMMITTED', 'RECOVERING', 'COMPLETED', 'EXPIRED', 'ABORTED_SYSTEM',
]);
export const ResumeInterviewResponseSchema = committedResponse([
  'ACTIVE', 'RECOVERING', 'COMPLETED', 'EXPIRED', 'ABORTED_PREFLIGHT', 'ABORTED_SYSTEM',
]);
export const CompleteInterviewResponseSchema = committedResponse(['COMPLETED', 'EXPIRED', 'ABORTED_SYSTEM']);
export const AbortInterviewResponseSchema = committedResponse(['ABORTED_PREFLIGHT']);

// A 202 is nonterminal transport guidance, not a completed receipt.
export const InterviewPendingResponseDataSchema = z.object({
  operationId: InterviewResourceIdSchema,
  generationStatus: z.literal('PENDING'),
  interview: CandidateInterviewSnapshotSchema,
  pollAfter: InterviewPollAfterSchema,
}).strict().refine(data => ['READY', 'ACTIVE', 'RECOVERING'].includes(data.interview.status) &&
  data.interview.currentQuestion === null, { path: ['interview'], message: 'Invalid pending generation snapshot' });
export const InterviewPendingResponseSchema = envelope(InterviewPendingResponseDataSchema);
export const StartInterviewPendingResponseSchema = envelope(InterviewPendingResponseDataSchema.refine(
  data => data.interview.status === 'READY', { path: ['interview', 'status'], message: 'START pending requires READY' },
));
export const AdvanceInterviewTurnPendingResponseSchema = envelope(InterviewPendingResponseDataSchema.refine(
  data => data.interview.status === 'ACTIVE', { path: ['interview', 'status'], message: 'Advance pending requires ACTIVE' },
));

export const GetInterviewNextResponseDataSchema = z.object({
  generationStatus: NextGenerationStatusSchema,
  interview: CandidateInterviewSnapshotSchema,
  pollAfter: InterviewPollAfterSchema.optional(),
}).strict().superRefine((data, ctx) => {
  const snapshot = data.interview;
  const status = data.generationStatus;
  const terminal = isTerminalInterviewStatus(snapshot.status);
  const valid = status === 'TERMINAL' ? terminal :
    status === 'COMMITTED' ? snapshot.status === 'ACTIVE' && snapshot.currentQuestion !== null :
    status === 'RECOVERING' ? snapshot.status === 'RECOVERING' && snapshot.currentQuestion === null :
    !terminal && ['READY', 'ACTIVE', 'RECOVERING'].includes(snapshot.status) && snapshot.currentQuestion === null;
  if (!valid || (status === 'PENDING' && data.pollAfter === undefined)) {
    ctx.addIssue({ code: 'custom', path: ['generationStatus'], message: 'Inconsistent generation projection' });
  }
});
export const GetInterviewNextResponseSchema = envelope(GetInterviewNextResponseDataSchema);

export const ReconcileInterviewResponseDataSchema = z.object({
  interview: CandidateInterviewSnapshotSchema,
  operationReceipt: InterviewOperationReceiptSchema.optional(),
  reconciliationAction: ReconciliationActionSchema,
  pollAfter: InterviewPollAfterSchema.optional(),
}).strict().superRefine((data, ctx) => {
  const snapshot = data.interview;
  const action = data.reconciliationAction;
  const terminal = isTerminalInterviewStatus(snapshot.status);
  const valid = action === 'TERMINAL' ? terminal :
    action === 'RECOVERING' ? snapshot.status === 'RECOVERING' :
    !terminal && (action === 'PENDING' ? ['PREFLIGHT', 'READY', 'ACTIVE', 'RECOVERING'].includes(snapshot.status) :
      ['READY', 'ACTIVE', 'RECOVERING'].includes(snapshot.status) && snapshot.currentQuestion === null);
  if (!valid || (action === 'PENDING' && data.pollAfter === undefined) ||
      (data.operationReceipt && Date.parse(data.operationReceipt.committedAt) > Date.parse(snapshot.serverNow))) {
    ctx.addIssue({ code: 'custom', path: ['reconciliationAction'], message: 'Inconsistent reconciliation projection' });
  }
});
export const ReconcileInterviewResponseSchema = envelope(ReconcileInterviewResponseDataSchema);

// No detailed evaluation fields, no score until available. Route owner and
// COMPLETED eligibility must still be established by the backend.
export const FreeInterviewResultDataSchema = z.object({
  status: EvaluationStatusSchema,
  overallScore: InterviewOverallScoreSchema.nullable(),
}).strict().refine(result => (result.status === 'AVAILABLE') === (result.overallScore !== null),
  { path: ['overallScore'], message: 'Score is only available after successful evaluation' });
export const GetInterviewResultResponseSchema = envelope(FreeInterviewResultDataSchema);

export const EvaluateInterviewResponseDataSchema = z.object({
  ...committedMutationFields,
  result: FreeInterviewResultDataSchema,
}).strict().refine(data => data.interview.status === 'COMPLETED' && data.result.status !== 'PENDING' &&
  data.operationReceipt.committedOutcome === data.result.status &&
  Date.parse(data.operationReceipt.committedAt) <= Date.parse(data.interview.serverNow),
  { message: 'Evaluation must be committed for a completed interview' });
export const EvaluateInterviewResponseSchema = envelope(EvaluateInterviewResponseDataSchema);
export const EvaluateInterviewPendingResponseDataSchema = z.object({
  operationId: InterviewResourceIdSchema,
  generationStatus: z.literal('PENDING'),
  interview: CandidateInterviewSnapshotSchema,
  pollAfter: InterviewPollAfterSchema,
}).strict().refine(data => data.interview.status === 'COMPLETED',
  { path: ['interview'], message: 'Evaluation requires a completed interview' });
export const EvaluateInterviewPendingResponseSchema = envelope(EvaluateInterviewPendingResponseDataSchema);

// Same error envelope convention, but never accept arbitrary private details.
export const InterviewErrorCodeSchema = z.enum([
  'INVALID_INPUT', 'AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND', 'QUOTA_EXHAUSTED',
  'REPLAY_CONFLICT', 'REQUEST_IN_PROGRESS', 'INTERVIEW_STATE_CONFLICT', 'INTERVIEW_EXPIRED',
  'INTERVIEW_ALREADY_STARTED', 'ACTIVE_INTERVIEW_EXISTS', 'RECONCILIATION_PENDING', 'RESERVATION_EXPIRED',
  'AUTH_RATE_LIMITED', 'AI_RATE_LIMITED', 'AI_CAPACITY_UNAVAILABLE', 'AI_PROVIDER_UNAVAILABLE',
  'AI_SCHEMA_INVALID', 'AI_PRIVACY_INELIGIBLE', 'AI_TIMEOUT', 'AI_ABORTED', 'AI_OUTPUT_TRUNCATED',
  'AI_CONFIGURATION_INVALID', 'AI_OUTPUT_UNSAFE', 'INTEGRITY_COOLDOWN_ACTIVE', 'INTEGRITY_RECOVERY_REQUIRED',
  'SERVICE_UNAVAILABLE', 'INTERNAL_SERVER_ERROR',
]);
const activeInterviewDetails = z.object({
  activeInterviewId: InterviewResourceIdSchema,
  currentStatus: InterviewStatusSchema,
  allowedNextAction: InterviewRecoveryActionSchema,
}).strict().refine(data => ['PREFLIGHT', 'READY', 'ACTIVE', 'RECOVERING'].includes(data.currentStatus),
  { path: ['currentStatus'], message: 'Active slot must be nonterminal' });
const retryDetails = z.object({ pollAfter: InterviewPollAfterSchema }).strict();
const cooldownDetails = z.object({ cooldownUntil: InterviewUtcTimestampSchema }).strict();
export const InterviewErrorResponseSchema = z.object({
  error: z.object({
    code: InterviewErrorCodeSchema,
    message: z.string().min(1).max(300),
    requestId: RequestIdSchema,
    details: z.union([activeInterviewDetails, retryDetails, cooldownDetails]).optional(),
  }).strict(),
}).strict().superRefine(({ error }, ctx) => {
  const active = error.details !== undefined && 'activeInterviewId' in error.details;
  const retry = error.details !== undefined && 'pollAfter' in error.details;
  const cooldown = error.details !== undefined && 'cooldownUntil' in error.details;
  if ((error.code === 'ACTIVE_INTERVIEW_EXISTS') !== active ||
      (cooldown && error.code !== 'INTEGRITY_COOLDOWN_ACTIVE') ||
      (retry && !['REQUEST_IN_PROGRESS', 'RECONCILIATION_PENDING', 'AUTH_RATE_LIMITED',
        'AI_RATE_LIMITED', 'AI_CAPACITY_UNAVAILABLE', 'AI_PROVIDER_UNAVAILABLE', 'AI_TIMEOUT'].includes(error.code))) {
    ctx.addIssue({ code: 'custom', path: ['error', 'details'], message: 'Details are not permitted for this error' });
  }
});

export type FreeEntitlementData = z.infer<typeof FreeEntitlementDataSchema>;
export type GetEntitlementsMeResponse = z.infer<typeof GetEntitlementsMeResponseSchema>;
export type GetInterviewResponse = z.infer<typeof GetInterviewResponseSchema>;
export type ListInterviewsResponse = z.infer<typeof ListInterviewsResponseSchema>;
export type InterviewMutationResponse = z.infer<typeof InterviewMutationResponseSchema>;
export type CreateInterviewResponse = z.infer<typeof CreateInterviewResponseSchema>;
export type PreflightInterviewResponse = z.infer<typeof PreflightInterviewResponseSchema>;
export type StartInterviewResponse = z.infer<typeof StartInterviewResponseSchema>;
export type FinalizeInterviewTurnResponse = z.infer<typeof FinalizeInterviewTurnResponseSchema>;
export type AdvanceInterviewTurnResponse = z.infer<typeof AdvanceInterviewTurnResponseSchema>;
export type ResumeInterviewResponse = z.infer<typeof ResumeInterviewResponseSchema>;
export type CompleteInterviewResponse = z.infer<typeof CompleteInterviewResponseSchema>;
export type AbortInterviewResponse = z.infer<typeof AbortInterviewResponseSchema>;
export type InterviewPendingResponse = z.infer<typeof InterviewPendingResponseSchema>;
export type StartInterviewPendingResponse = z.infer<typeof StartInterviewPendingResponseSchema>;
export type AdvanceInterviewTurnPendingResponse = z.infer<typeof AdvanceInterviewTurnPendingResponseSchema>;
export type GetInterviewNextResponse = z.infer<typeof GetInterviewNextResponseSchema>;
export type ReconcileInterviewResponse = z.infer<typeof ReconcileInterviewResponseSchema>;
export type FreeInterviewResultData = z.infer<typeof FreeInterviewResultDataSchema>;
export type GetInterviewResultResponse = z.infer<typeof GetInterviewResultResponseSchema>;
export type EvaluateInterviewResponse = z.infer<typeof EvaluateInterviewResponseSchema>;
export type EvaluateInterviewPendingResponse = z.infer<typeof EvaluateInterviewPendingResponseSchema>;
export type InterviewErrorResponse = z.infer<typeof InterviewErrorResponseSchema>;
