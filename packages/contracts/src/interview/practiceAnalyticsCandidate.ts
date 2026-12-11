import { z } from 'zod';
import { ResponseMetaSchema } from '../common.js';
import { InterviewConfigSchema, InterviewOverallScoreSchema as score,
  InterviewResourceIdSchema as id, InterviewUtcTimestampSchema as timestamp,
  INTERVIEW_MVP_POLICY as P } from './domain.js';

export const PRACTICE_ANALYTICS_LIMITS = Object.freeze({ historyRows: 12, responseBytes: 64 * 1024 } as const);
const count = z.number().int().min(0).max(PRACTICE_ANALYTICS_LIMITS.historyRows);
const attempt = z.object({ interviewId: id, completedAt: timestamp, score }).strict();
const focus = z.object({ questionOrdinal: z.number().int().min(1).max(P.maxMainQuestions),
  criterion: id, score, maxScore: z.number().int().min(1).max(10),
  guidance: z.string().min(1).max(1200) }).strict().refine(v => v.score < v.maxScore);
const cohort = z.object({ config: InterviewConfigSchema,
  mainQuestionCount: z.number().int().min(1).max(P.maxMainQuestions),
  attempts: z.array(attempt).min(1).max(PRACTICE_ANALYTICS_LIMITS.historyRows),
  averageScore: score, changeTenths: z.number().int().min(-100).max(100).nullable(),
  latestPracticeFocus: focus.nullable() }).strict();
export const PracticeAnalyticsCandidateSchema = z.object({
  schemaVersion: z.literal('PracticeAnalyticsCandidate.v1'),
  scope: z.literal('RECENT_HISTORY_ONLY'), scoringPolicy: z.literal('MAIN_QUESTIONS_WITH_FOLLOW_UP_EVIDENCE'),
  scanned: count, completed: count, integrityTerminated: count, other: count,
  withoutDetailedEvaluation: count, hasOlderHistory: z.boolean(),
  cohorts: z.array(cohort).max(PRACTICE_ANALYTICS_LIMITS.historyRows),
  coachingMethod: z.literal('CURATED_RUBRIC_GUIDANCE'), mastery: z.literal('NOT_ESTIMATED'),
}).strict().superRefine((data, ctx) => {
  const fail = () => ctx.addIssue({ code: 'custom', message: 'Inconsistent practice analytics' });
  const all = data.cohorts.flatMap(c => c.attempts);
  const keys = data.cohorts.map(c => JSON.stringify([c.config.role, c.config.track, c.config.topic,
    c.config.difficulty, c.config.mode, c.config.durationMinutes, c.mainQuestionCount]));
  if (data.scanned !== data.completed + data.integrityTerminated + data.other ||
      data.completed !== all.length + data.withoutDetailedEvaluation ||
      new Set(all.map(a => a.interviewId)).size !== all.length ||
      new Set(keys).size !== keys.length ||
      (data.hasOlderHistory && data.scanned !== PRACTICE_ANALYTICS_LIMITS.historyRows)) fail();
  for (const c of data.cohorts) {
    const tenths = c.attempts.map(a => Math.round(a.score * 10));
    if (Math.round(tenths.reduce((n, v) => n + v, 0) / tenths.length) !== Math.round(c.averageScore * 10) ||
        c.changeTenths !== (tenths.length >= 2 ? tenths[0]! - tenths[1]! : null) ||
        c.attempts.some((a, i) => i > 0 && (Date.parse(a.completedAt) > Date.parse(c.attempts[i - 1]!.completedAt) ||
          (a.completedAt === c.attempts[i - 1]!.completedAt && a.interviewId > c.attempts[i - 1]!.interviewId))) ||
        (c.latestPracticeFocus && c.latestPracticeFocus.questionOrdinal > c.mainQuestionCount)) fail();
  }
});
export const GetPracticeAnalyticsCandidateResponseSchema = z.object({
  data: PracticeAnalyticsCandidateSchema, meta: ResponseMetaSchema.strict(),
}).strict();
export type PracticeAnalyticsCandidateData = z.infer<typeof PracticeAnalyticsCandidateSchema>;
