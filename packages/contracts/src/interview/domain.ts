import { z } from 'zod';
import { InterviewStatusSchema, type InterviewStatus } from '../domain.js';
import {
  InterviewRoleSchema, InterviewTrackSchema, InterviewTopicSchema, InterviewDifficultySchema,
  InterviewInputModeSchema, CandidateQuestionTypeSchema, InterviewCommittedOutcomeSchema,
  type InterviewRole, type InterviewTrack, type InterviewTopic,
} from './enums.js';

// Approved product limits; enforcement of quotas, clocks and attempts belongs to the server.
export const INTERVIEW_MVP_POLICY = Object.freeze({
  durationMinutes: 15,
  durationMs: 900_000,
  monthlyCredits: 1,
  periodTimeZone: 'Asia/Kolkata',
  maxActiveInterviews: 1,
  preflightTtlMs: 300_000,
  readyTtlMs: 180_000,
  startLeaseMaxMs: 90_000,
  startCutoffGuardMs: 30_000,
  maxMainQuestions: 3,
  maxFollowUps: 2,
  maxFinalizedAnswers: 5,
  maxProviderAttempts: 6,
  maxPlatformPauseMs: 0,
  maxAnswerCharacters: 4000,
  automaticFallback: false,
  uncertainOutcomeRefund: false,
  postStartUserCancellationRefund: false,
} as const);

// Transport bounds, not entitlement or retry admission policy.
export const INTERVIEW_HISTORY_DEFAULT_LIMIT = 10;
export const INTERVIEW_HISTORY_MAX_LIMIT = 50;
export const INTERVIEW_MAX_POLL_AFTER_SECONDS = 30;

export const InterviewRoleTracks: Readonly<Record<InterviewRole, readonly InterviewTrack[]>> = Object.freeze({
  backend_engineer: Object.freeze(['node_ts', 'distributed_systems'] as const),
  frontend_engineer: Object.freeze(['react_ts'] as const),
  fullstack_engineer: Object.freeze(['node_ts', 'react_ts'] as const),
});
export const InterviewTrackTopics: Readonly<Record<InterviewTrack, readonly InterviewTopic[]>> = Object.freeze({
  node_ts: Object.freeze(['api_design', 'concurrency', 'caching', 'testing'] as const),
  react_ts: Object.freeze(['api_design', 'testing'] as const),
  distributed_systems: Object.freeze(['concurrency', 'data_modeling', 'caching'] as const),
});

export const InterviewConfigSchema = z.object({
  role: InterviewRoleSchema,
  track: InterviewTrackSchema,
  topic: InterviewTopicSchema,
  difficulty: InterviewDifficultySchema,
  mode: InterviewInputModeSchema,
  durationMinutes: z.literal(INTERVIEW_MVP_POLICY.durationMinutes),
}).strict().superRefine((config, ctx) => {
  if (!InterviewRoleTracks[config.role].includes(config.track)) {
    ctx.addIssue({ code: 'custom', path: ['track'], message: 'Track is not allowed for role' });
  }
  if (!InterviewTrackTopics[config.track].includes(config.topic)) {
    ctx.addIssue({ code: 'custom', path: ['topic'], message: 'Topic is not allowed for track' });
  }
});
export type InterviewConfig = z.infer<typeof InterviewConfigSchema>;

// Opaque server-generated identifiers, matching the existing Phase 4 identifier alphabet.
// No coercion or trimming: different wire identities must not silently alias.
export const InterviewResourceIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
export const InterviewVersionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const InterviewPublicSequenceSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const InterviewUtcTimestampSchema = z.string().datetime();
export const InterviewPollAfterSchema = z.number().int().min(1).max(INTERVIEW_MAX_POLL_AFTER_SECONDS);
export const InterviewHistoryCursorSchema = z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/);
export const InterviewOverallScoreSchema = z.number().min(0).max(10).multipleOf(0.1);

export const CandidateQuestionSchema = z.object({
  questionId: InterviewResourceIdSchema,
  turnId: InterviewResourceIdSchema,
  text: z.string().min(10).max(1200),
  type: CandidateQuestionTypeSchema,
}).strict().refine(q => !['CLARIFY', 'DEEPEN', 'CHALLENGE'].includes(q.type) || q.text.length <= 800,
  { path: ['text'], message: 'Follow-up text exceeds approved proposal bound' });
export type CandidateQuestion = z.infer<typeof CandidateQuestionSchema>;

export const InterviewOperationReceiptSchema = z.object({
  operationId: InterviewResourceIdSchema,
  committedOutcome: InterviewCommittedOutcomeSchema,
  committedAt: InterviewUtcTimestampSchema,
}).strict();
export type InterviewOperationReceipt = z.infer<typeof InterviewOperationReceiptSchema>;

export function isTerminalInterviewStatus(status: InterviewStatus): boolean {
  return status === 'COMPLETED' || status === 'TERMINATED_INTEGRITY' ||
    status === 'ABORTED_PREFLIGHT' || status === 'ABORTED_SYSTEM' || status === 'EXPIRED';
}

// Additive v1 recovery extension; absent on older servers. A client must not
// invent an operation or closed turn when the extension is absent.
export const InterviewRecoveryV1Schema = z.discriminatedUnion('kind', [
  z.object({ version: z.literal(1), kind: z.literal('START'), operationId: InterviewResourceIdSchema }).strict(),
  z.object({ version: z.literal(1), kind: z.literal('ADVANCE'), operationId: InterviewResourceIdSchema,
    closedTurnId: InterviewResourceIdSchema, revision: InterviewVersionSchema }).strict(),
]);
export type InterviewRecoveryV1 = z.infer<typeof InterviewRecoveryV1Schema>;

const snapshotFields = {
  interviewId: InterviewResourceIdSchema,
  status: InterviewStatusSchema,
  // Public version carries the server CAS precondition; publicSequence is a
  // separate candidate lifecycle cursor. Neither is authority supplied by the client.
  version: InterviewVersionSchema,
  publicSequence: InterviewPublicSequenceSchema,
  serverNow: InterviewUtcTimestampSchema,
  startedAt: InterviewUtcTimestampSchema.nullable(),
  effectiveDeadlineAt: InterviewUtcTimestampSchema.nullable(),
};

function validSnapshotClock(value: {
  status: InterviewStatus; serverNow: string; startedAt: string | null; effectiveDeadlineAt: string | null;
}): boolean {
  const preStart = ['DRAFT', 'PREFLIGHT', 'READY', 'ABORTED_PREFLIGHT'].includes(value.status);
  if (preStart) return value.startedAt === null && value.effectiveDeadlineAt === null;
  if (value.startedAt === null || value.effectiveDeadlineAt === null) return false;
  const start = Date.parse(value.startedAt);
  return start <= Date.parse(value.serverNow) &&
    Date.parse(value.effectiveDeadlineAt) - start === INTERVIEW_MVP_POLICY.durationMs;
}

export const CandidateInterviewSnapshotSchema = z.object({
  ...snapshotFields,
  currentQuestion: CandidateQuestionSchema.nullable(),
  recovery: InterviewRecoveryV1Schema.optional(),
}).strict().superRefine((snapshot, ctx) => {
  if (snapshot.recovery !== undefined) {
    const eligible = snapshot.currentQuestion === null &&
      (snapshot.recovery.kind === 'START' ? snapshot.status === 'READY' :
        ['ACTIVE', 'RECOVERING'].includes(snapshot.status) && snapshot.effectiveDeadlineAt !== null &&
        Date.parse(snapshot.serverNow) < Date.parse(snapshot.effectiveDeadlineAt));
    if (!eligible) ctx.addIssue({ code: 'custom', path: ['recovery'], message: 'Recovery is not currently eligible' });
  }
  if (!validSnapshotClock(snapshot)) {
    ctx.addIssue({ code: 'custom', path: ['effectiveDeadlineAt'], message: 'Invalid interview clock' });
  }
  if (snapshot.currentQuestion !== null &&
      (snapshot.status !== 'ACTIVE' || snapshot.effectiveDeadlineAt === null ||
       Date.parse(snapshot.serverNow) >= Date.parse(snapshot.effectiveDeadlineAt))) {
    ctx.addIssue({ code: 'custom', path: ['currentQuestion'], message: 'Question is not currently playable' });
  }
});
export type CandidateInterviewSnapshot = z.infer<typeof CandidateInterviewSnapshotSchema>;

// History intentionally has no currentQuestion or transcript, even for an active interview.
export const InterviewHistoryItemSchema = z.object({
  ...snapshotFields,
  config: InterviewConfigSchema,
  createdAt: InterviewUtcTimestampSchema,
  overallScore: InterviewOverallScoreSchema.nullable(),
}).strict().superRefine((item, ctx) => {
  if (!validSnapshotClock(item) || Date.parse(item.createdAt) > Date.parse(item.serverNow) ||
      (item.startedAt !== null && Date.parse(item.createdAt) > Date.parse(item.startedAt))) {
    ctx.addIssue({ code: 'custom', path: ['createdAt'], message: 'Invalid history clock' });
  }
  if (item.status !== 'COMPLETED' && item.overallScore !== null) {
    ctx.addIssue({ code: 'custom', path: ['overallScore'], message: 'Score requires completed interview' });
  }
});
export type InterviewHistoryItem = z.infer<typeof InterviewHistoryItemSchema>;
