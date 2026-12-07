import { describe, expect, it } from 'vitest';
import { validateGroupedEvaluation, parseGroupedEvaluationInput } from '../src/modules/evaluation/grouped.js';
import { PHASE4_ALLOWED_PURPOSES } from '../src/modules/ai/contracts.js';

const rubric = [{ criterion: 'correctness', maxPoints: 5, description: 'Explains uniqueness.' },
  { criterion: 'edge_cases', maxPoints: 5, description: 'Explains replay.' }];
const q1 = { questionId: 'q1', rubric, mainAnswer: { turnId: 't1', answerText: 'Use a unique key.' },
  followUps: [{ questionId: 'f1', parentQuestionId: 'q1', turnId: 't2', answerText: 'Replay stored outcome.' }] };
const q2 = { questionId: 'q2', rubric, mainAnswer: { turnId: 't3', answerText: 'Use atomic state changes.' }, followUps: [] };
const input = { interviewId: 'interview', status: 'COMPLETED', completedAt: 100, questions: [q1, q2] };
const p1 = { questionId: 'q1', criteria: [
  { criterion: 'correctness', scoreTenths: 50, evidence: [{ turnId: 't1', quote: 'unique key' }] },
  { criterion: 'edge_cases', scoreTenths: 50, evidence: [{ turnId: 't2', quote: 'Replay stored outcome' }] },
] };
const p2 = { questionId: 'q2', criteria: [
  { criterion: 'correctness', scoreTenths: 45, evidence: [{ turnId: 't3', quote: 'atomic state changes' }] },
  { criterion: 'edge_cases', scoreTenths: 0, evidence: [] },
] };
const proposal = { schemaVersion: 'GroupedEvaluation.v1', questions: [p1, p2] };

describe('grouped restricted evaluation', () => {
  it('attributes follow-up evidence to its parent and equally averages main rubrics', () => {
    expect(validateGroupedEvaluation(input, proposal)).toEqual({ status: 'AVAILABLE', overallScore: 7.3 });
  });
  it('rejects cross-main evidence even when quote exists in another answer', () => {
    const bad = { ...p1, criteria: [p1.criteria[0], { criterion: 'edge_cases', scoreTenths: 50,
      evidence: [{ turnId: 't3', quote: 'atomic state changes' }] }] };
    expect(() => validateGroupedEvaluation(input, { ...proposal, questions: [bad, p2] })).toThrow();
  });
  it('rejects wrong turn, fabricated quote, unauthorized criterion and model aggregate', () => {
    for (const bad of [
      { criterion: 'edge_cases', scoreTenths: 50, evidence: [{ turnId: 't1', quote: 'Replay stored outcome' }] },
      { criterion: 'edge_cases', scoreTenths: 50, evidence: [{ turnId: 't2', quote: 'made up' }] },
      { criterion: 'edge_cases', scoreTenths: 51, evidence: [{ turnId: 't2', quote: 'Replay' }] },
      { criterion: 'edge_cases', scoreTenths: 50, evidence: [] },
      { criterion: 'unauthorized', scoreTenths: 0, evidence: [] },
    ]) expect(() => validateGroupedEvaluation(input, { ...proposal, questions: [{ ...p1, criteria: [p1.criteria[0], bad] }, p2] })).toThrow();
    expect(() => validateGroupedEvaluation(input, { ...proposal, overallScore: 10 })).toThrow();
  });
  it('rejects duplicate turns, cross-parent follow-up, too many follow-ups and scoring a follow-up separately', () => {
    for (const bad of [
      { ...q2, mainAnswer: { ...q2.mainAnswer, turnId: 't2' } },
      { ...q2, followUps: [{ ...q1.followUps[0], questionId: 'f2', turnId: 't4' }] },
      { ...q2, followUps: [{ questionId: 'f2', parentQuestionId: 'q2', turnId: 't4', answerText: 'x' },
        { questionId: 'f3', parentQuestionId: 'q2', turnId: 't5', answerText: 'y' }] },
    ]) expect(() => parseGroupedEvaluationInput({ ...input, questions: [q1, bad] })).toThrow();
    expect(() => validateGroupedEvaluation(input, { ...proposal, questions: [p1, p2, { ...p1, questionId: 'f1' }] })).toThrow();
  });
  it('does not score missing evidence or integrity-terminated interviews', () => {
    expect(validateGroupedEvaluation({ ...input, questions: [{ ...q2, mainAnswer: null }] }, proposal))
      .toEqual({ status: 'INSUFFICIENT_EVIDENCE', overallScore: null });
    expect(() => validateGroupedEvaluation({ ...input, status: 'TERMINATED_INTEGRITY' }, proposal)).toThrow();
    expect(PHASE4_ALLOWED_PURPOSES.has('EVALUATION')).toBe(false);
  });
});
