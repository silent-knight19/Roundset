import { z } from 'zod';
import { RequestIdSchema, ResponseMetaSchema } from '../common.js';
import { INTERVIEW_MVP_POLICY as P, InterviewOverallScoreSchema as score,
  InterviewResourceIdSchema as id, InterviewUtcTimestampSchema as timestamp } from './domain.js';

// Additive review candidate; not a production contract or entitlement grant.
export const REPORT_CANDIDATE_MAX_JSON_BYTES = 512_000;
export const REPORT_CANDIDATE_MAX_PDF_BYTES = 2_000_000;
const quote = z.string().min(1).max(1000);
const evidence = z.object({ turnId: id, quote }).strict();
const annotation = z.object({ criterion: id, quote }).strict();
const criterion = z.object({ criterion: id, requirement: z.string().min(5).max(300),
  score, maxScore: z.number().int().min(1).max(10), evidence: z.array(evidence).max(5),
  improvement: z.string().min(1).max(1200).nullable() }).strict();
const question = z.object({ questionId: id, score, criteria: z.array(criterion).min(1).max(5),
  modelAnswer: z.string().min(1).max(2000), modelAnswerSource: z.literal('RESTRICTED_REFERENCE_V1') }).strict();
const turn = z.object({ questionId: id, turnId: id, parentQuestionId: id.nullable(),
  question: z.string().min(10).max(1200), askedAt: timestamp,
  answer: z.string().min(1).max(P.maxAnswerCharacters).nullable(), answeredAt: timestamp.nullable(),
  scoredQuestionId: id, annotations: z.array(annotation).max(25) }).strict();
const tenths = (n: number) => Math.round(n * 10);
const key = (v: unknown) => JSON.stringify(v);
export const PremiumReportCandidateSchema = z.object({
  schemaVersion: z.literal('PremiumReportCandidate.v1'), interviewId: id, completedAt: timestamp,
  overallScore: score, transcript: z.array(turn).min(1).max(P.maxFinalizedAnswers),
  scores: z.array(question).min(1).max(P.maxMainQuestions),
  scoringPolicy: z.literal('MAIN_QUESTIONS_WITH_FOLLOW_UP_EVIDENCE'),
}).strict().superRefine((report, ctx) => {
  const fail = () => ctx.addIssue({ code: 'custom', message: 'Invalid report consistency' });
  const turns = report.transcript, scores = report.scores;
  const main = turns.filter(t => t.parentQuestionId === null);
  if (new Set(turns.map(t => t.turnId)).size !== turns.length ||
      new Set(turns.map(t => t.questionId)).size !== turns.length ||
      main.length !== scores.length || turns.length - main.length > P.maxFollowUps ||
      Math.round(scores.reduce((sum, s) => sum + tenths(s.score), 0) / scores.length) !== tenths(report.overallScore)) fail();
  let parent: string | null = null;
  for (const t of turns) {
    if (t.parentQuestionId === null) parent = t.questionId;
    else if (!parent || t.parentQuestionId !== parent) fail();
    if (t.scoredQuestionId !== parent || (t.answer === null) !== (t.answeredAt === null) ||
        Date.parse(t.askedAt) > Date.parse(report.completedAt) ||
        (t.answeredAt !== null && (Date.parse(t.answeredAt) < Date.parse(t.askedAt) ||
          Date.parse(t.answeredAt) > Date.parse(report.completedAt)))) fail();
    const group = scores.find(s => s.questionId === t.scoredQuestionId);
    const expected = group?.criteria.flatMap(c => c.evidence.filter(e => e.turnId === t.turnId)
      .map(e => ({ criterion: c.criterion, quote: e.quote }))) ?? [];
    if (!group || key(expected) !== key(t.annotations)) fail();
  }
  for (const [i, s] of scores.entries()) {
    if (main[i]?.questionId !== s.questionId || main[i]?.answer === null ||
        new Set(s.criteria.map(c => c.criterion)).size !== s.criteria.length ||
        s.criteria.reduce((n, c) => n + c.maxScore, 0) !== 10 ||
        s.criteria.reduce((n, c) => n + tenths(c.score), 0) !== tenths(s.score)) fail();
    for (const c of s.criteria) {
      if (c.score > c.maxScore || (c.score > 0 && !c.evidence.length) ||
          (c.improvement === null) !== (c.score === c.maxScore) ||
          new Set(c.evidence.map(key)).size !== c.evidence.length ||
          c.evidence.some(e => !e.quote.trim() || !turns.some(t => t.turnId === e.turnId &&
            t.scoredQuestionId === s.questionId && t.answer?.includes(e.quote)))) fail();
    }
  }
});
export const GetPremiumReportCandidateResponseSchema = z.object({
  data: PremiumReportCandidateSchema, meta: ResponseMetaSchema.strict(),
}).strict();
export const ReportCandidateErrorSchema = z.object({
  error: z.object({ code: z.enum(['PREMIUM_REQUIRED', 'REPORT_UNAVAILABLE', 'AUTH_REQUIRED',
    'FORBIDDEN', 'NOT_FOUND', 'INVALID_INPUT', 'AUTH_RATE_LIMITED', 'SERVICE_UNAVAILABLE',
    'INTERNAL_ERROR']), message: z.string().min(1).max(300), requestId: RequestIdSchema }).strict(),
}).strict();
export type PremiumReportCandidateData = z.infer<typeof PremiumReportCandidateSchema>;
