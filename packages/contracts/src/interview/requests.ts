import { z } from 'zod';
import {
  InterviewConfigSchema, InterviewResourceIdSchema, InterviewVersionSchema,
  InterviewPublicSequenceSchema, InterviewHistoryCursorSchema,
  INTERVIEW_MVP_POLICY, INTERVIEW_HISTORY_DEFAULT_LIMIT, INTERVIEW_HISTORY_MAX_LIMIT,
} from './domain.js';

// Validate the extracted header value; never generate a new key on retry or accept arrays.
export const InterviewIdempotencyKeySchema = z.string().uuid();
export const InterviewIdParamsSchema = z.object({ id: InterviewResourceIdSchema }).strict();
export const InterviewTurnParamsSchema = z.object({
  id: InterviewResourceIdSchema, turnId: InterviewResourceIdSchema,
}).strict();

export const CreateInterviewRequestSchema = InterviewConfigSchema;
export const InterviewExpectedVersionRequestSchema = z.object({
  expectedVersion: InterviewVersionSchema,
}).strict();
export const PreflightInterviewRequestSchema = InterviewExpectedVersionRequestSchema;
export const StartInterviewRequestSchema = InterviewExpectedVersionRequestSchema;
export const ResumeInterviewRequestSchema = InterviewExpectedVersionRequestSchema;
export const ReconcileInterviewRequestSchema = InterviewExpectedVersionRequestSchema;
export const CompleteInterviewRequestSchema = InterviewExpectedVersionRequestSchema;
export const AbortInterviewRequestSchema = InterviewExpectedVersionRequestSchema;
export const EvaluateInterviewRequestSchema = InterviewExpectedVersionRequestSchema;

export const FinalizeInterviewTurnRequestSchema = z.object({
  questionId: InterviewResourceIdSchema,
  answerText: z.string().min(1).max(INTERVIEW_MVP_POLICY.maxAnswerCharacters)
    .refine(text => text.trim().length > 0, { message: 'Answer cannot be blank' }),
  revision: InterviewVersionSchema,
  expectedSequence: InterviewPublicSequenceSchema,
}).strict();
export const AdvanceInterviewTurnRequestSchema = z.object({
  expectedSequence: InterviewPublicSequenceSchema,
}).strict();

// Accept only canonical decimal query strings or already parsed safe integers; no broad coercion.
const pageLimit = z.union([
  z.number().int().min(1).max(INTERVIEW_HISTORY_MAX_LIMIT),
  z.string().regex(/^[1-9][0-9]?$/).transform(Number)
    .pipe(z.number().int().min(1).max(INTERVIEW_HISTORY_MAX_LIMIT)),
]);
export const ListInterviewsQuerySchema = z.object({
  cursor: InterviewHistoryCursorSchema.optional(),
  limit: pageLimit.default(INTERVIEW_HISTORY_DEFAULT_LIMIT),
}).strict();
export const InterviewEmptyQuerySchema = z.object({}).strict();

export type InterviewIdempotencyKey = z.infer<typeof InterviewIdempotencyKeySchema>;
export type InterviewIdParams = z.infer<typeof InterviewIdParamsSchema>;
export type InterviewTurnParams = z.infer<typeof InterviewTurnParamsSchema>;
export type CreateInterviewRequest = z.infer<typeof CreateInterviewRequestSchema>;
export type InterviewExpectedVersionRequest = z.infer<typeof InterviewExpectedVersionRequestSchema>;
export type PreflightInterviewRequest = z.infer<typeof PreflightInterviewRequestSchema>;
export type StartInterviewRequest = z.infer<typeof StartInterviewRequestSchema>;
export type ResumeInterviewRequest = z.infer<typeof ResumeInterviewRequestSchema>;
export type ReconcileInterviewRequest = z.infer<typeof ReconcileInterviewRequestSchema>;
export type CompleteInterviewRequest = z.infer<typeof CompleteInterviewRequestSchema>;
export type AbortInterviewRequest = z.infer<typeof AbortInterviewRequestSchema>;
export type EvaluateInterviewRequest = z.infer<typeof EvaluateInterviewRequestSchema>;
export type FinalizeInterviewTurnRequest = z.infer<typeof FinalizeInterviewTurnRequestSchema>;
export type AdvanceInterviewTurnRequest = z.infer<typeof AdvanceInterviewTurnRequestSchema>;
export type ListInterviewsQuery = z.infer<typeof ListInterviewsQuerySchema>;
