import { z } from 'zod';

export const InterviewRoleSchema = z.enum(['backend_engineer', 'frontend_engineer', 'fullstack_engineer']);
export const InterviewTrackSchema = z.enum(['node_ts', 'react_ts', 'distributed_systems']);
export const InterviewTopicSchema = z.enum(['api_design', 'concurrency', 'caching', 'testing', 'data_modeling']);
export const InterviewDifficultySchema = z.enum(['EASY', 'MEDIUM', 'HARD']);
export const InterviewInputModeSchema = z.enum(['TEXT', 'VOICE']);

// Phase 4 main question types and closed follow-up kinds. No CODING or TRANSITION answer slot.
export const CandidateQuestionTypeSchema = z.enum([
  'CONCEPTUAL', 'SYSTEM_DESIGN', 'BEHAVIORAL', 'CLARIFY', 'DEEPEN', 'CHALLENGE',
]);
export const NextGenerationStatusSchema = z.enum(['COMMITTED', 'PENDING', 'LEASE_EXPIRED', 'RECOVERING', 'TERMINAL']);
export const ReconciliationActionSchema = z.enum(['PENDING', 'RETRY_ELIGIBLE', 'RECOVERING', 'TERMINAL']);
export const InterviewRecoveryActionSchema = z.enum(['RESUME', 'RECONCILE', 'COMPLETE']);
export const EvaluationStatusSchema = z.enum(['PENDING', 'AVAILABLE', 'UNAVAILABLE', 'INSUFFICIENT_EVIDENCE']);
export const InterviewCommittedOutcomeSchema = z.enum([
  'PREFLIGHT', 'READY', 'ACTIVE', 'ANSWER_FINALIZED', 'NEXT_QUESTION_COMMITTED',
  'RECOVERING', 'COMPLETED', 'ABORTED_PREFLIGHT', 'ABORTED_SYSTEM', 'EXPIRED',
  'TERMINATED_INTEGRITY', 'RECONCILED', 'AVAILABLE', 'UNAVAILABLE', 'INSUFFICIENT_EVIDENCE',
]);

export type InterviewRole = z.infer<typeof InterviewRoleSchema>;
export type InterviewTrack = z.infer<typeof InterviewTrackSchema>;
export type InterviewTopic = z.infer<typeof InterviewTopicSchema>;
export type InterviewDifficulty = z.infer<typeof InterviewDifficultySchema>;
export type InterviewInputMode = z.infer<typeof InterviewInputModeSchema>;
export type CandidateQuestionType = z.infer<typeof CandidateQuestionTypeSchema>;
export type NextGenerationStatus = z.infer<typeof NextGenerationStatusSchema>;
export type ReconciliationAction = z.infer<typeof ReconciliationActionSchema>;
export type InterviewRecoveryAction = z.infer<typeof InterviewRecoveryActionSchema>;
export type EvaluationStatus = z.infer<typeof EvaluationStatusSchema>;
export type InterviewCommittedOutcome = z.infer<typeof InterviewCommittedOutcomeSchema>;
