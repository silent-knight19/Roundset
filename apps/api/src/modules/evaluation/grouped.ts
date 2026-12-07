import { z } from 'zod';
import { INTERVIEW_MVP_POLICY as P, FreeInterviewResultDataSchema, type FreeInterviewResultData } from '@roundset/contracts';
import { SanitizedAiError } from '../ai/contracts.js';
import { RubricCriterionSchema } from '../ai/schemas/proposals.js';

const id = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const answer = z.object({ turnId: id, answerText: z.string().min(1).max(P.maxAnswerCharacters) }).strict();
const inputSchema = z.object({
  interviewId: id, status: z.literal('COMPLETED'), completedAt: z.number().int().nonnegative(),
  questions: z.array(z.object({
    questionId: id, rubric: z.array(RubricCriterionSchema).min(1).max(5),
    mainAnswer: answer.nullable(),
    followUps: z.array(answer.extend({ questionId: id, parentQuestionId: id }).strict()).max(P.maxFollowUps),
  }).strict()).max(P.maxMainQuestions),
}).strict();
const proposalSchema = z.object({
  schemaVersion: z.literal('GroupedEvaluation.v1'),
  questions: z.array(z.object({
    questionId: id, criteria: z.array(z.object({
      criterion: id, scoreTenths: z.number().int().min(0).max(100),
      evidence: z.array(z.object({ turnId: id, quote: z.string().min(1).max(1000) }).strict()).max(5),
    }).strict()).min(1).max(5),
  }).strict()).min(1).max(P.maxMainQuestions),
}).strict();
export type GroupedEvaluationInput = z.infer<typeof inputSchema>;
export type GroupedEvaluationProposal = z.infer<typeof proposalSchema>;
const invalid = () => new SanitizedAiError('AI_SCHEMA_INVALID', 'Grouped evaluation invalid');
export function parseGroupedEvaluationInput(raw: unknown): GroupedEvaluationInput {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  const input = parsed.data;
  const questions = new Set<string>();
  const turns = new Set<string>();
  let followUps = 0;
  for (const main of input.questions) {
    if (questions.has(main.questionId)) throw invalid();
    questions.add(main.questionId);
    if (new Set(main.rubric.map(c => c.criterion)).size !== main.rubric.length ||
        main.rubric.reduce((n, c) => n + c.maxPoints, 0) !== 10) throw invalid();
    if (!main.mainAnswer && main.followUps.length > 0) throw invalid();
    if (main.mainAnswer) {
      if (turns.has(main.mainAnswer.turnId)) throw invalid();
      turns.add(main.mainAnswer.turnId);
    }
    for (const follow of main.followUps) {
      if (follow.parentQuestionId !== main.questionId || questions.has(follow.questionId) ||
          turns.has(follow.turnId)) throw invalid();
      questions.add(follow.questionId); turns.add(follow.turnId); followUps++;
    }
  }
  if (followUps > P.maxFollowUps || turns.size > P.maxFinalizedAnswers) throw invalid();
  return input;
}

export function groupedEvidenceSufficient(input: GroupedEvaluationInput): boolean {
  return input.questions.length > 0 && input.questions.every(q => q.mainAnswer?.answerText.trim());
}

/** Scores main rubrics only, with evidence attributed to exact finalized turn
 * IDs. Follow-up answers may support their parent, never another main rubric.
 * This verifies source evidence and bounds, not semantic correctness of a grade. */
export function validateGroupedEvaluation(rawInput: unknown, rawProposal: unknown): FreeInterviewResultData {
  const input = parseGroupedEvaluationInput(rawInput);
  if (!groupedEvidenceSufficient(input))
    return FreeInterviewResultDataSchema.parse({ status: 'INSUFFICIENT_EVIDENCE', overallScore: null });
  const parsed = proposalSchema.safeParse(rawProposal);
  if (!parsed.success || parsed.data.questions.length !== input.questions.length ||
      new Set(parsed.data.questions.map(q => q.questionId)).size !== input.questions.length) throw invalid();
  let sum = 0;
  for (const main of input.questions) {
    const proposed = parsed.data.questions.find(q => q.questionId === main.questionId);
    if (!proposed || proposed.criteria.length !== main.rubric.length ||
        new Set(proposed.criteria.map(c => c.criterion)).size !== main.rubric.length) throw invalid();
    const sources = new Map([main.mainAnswer!, ...main.followUps].map(a => [a.turnId, a.answerText]));
    for (const criterion of main.rubric) {
      const score = proposed.criteria.find(c => c.criterion === criterion.criterion);
      if (!score || score.scoreTenths > criterion.maxPoints * 10 ||
          (score.scoreTenths > 0 && score.evidence.length === 0) ||
          new Set(score.evidence.map(e => JSON.stringify([e.turnId, e.quote]))).size !== score.evidence.length ||
          score.evidence.some(e => !e.quote.trim() || !sources.get(e.turnId)?.includes(e.quote))) throw invalid();
      sum += score.scoreTenths;
    }
  }
  return FreeInterviewResultDataSchema.parse({ status: 'AVAILABLE', overallScore: Math.round(sum / input.questions.length) / 10 });
}
