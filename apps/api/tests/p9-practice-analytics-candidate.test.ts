import { describe, expect, it, vi } from 'vitest';
import { PracticeAnalyticsCandidateSchema, type InterviewConfig, type PremiumReportCandidateData } from '@roundset/contracts';
import { buildPracticeAnalytics } from '../src/modules/evaluation/practiceAnalyticsCandidate.js';

const config: InterviewConfig = { role: 'backend_engineer', track: 'node_ts', topic: 'api_design',
  difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15 };
const at = '2026-12-10T10:00:00.000Z';
function sample(interviewId: string, score: number, completedAt = at): PremiumReportCandidateData {
  const evidence = score > 0 ? [{ turnId: 't', quote: 'synthetic' }] : [];
  return { schemaVersion: 'PremiumReportCandidate.v1', interviewId, completedAt, overallScore: score,
    transcript: [{ questionId: 'q', turnId: 't', parentQuestionId: null, scoredQuestionId: 'q',
      question: 'Describe the API boundary.', askedAt: at, answer: 'synthetic raw answer marker',
      answeredAt: at, annotations: evidence.map(e => ({ criterion: 'correctness', quote: e.quote })) }],
    scores: [{ questionId: 'q', score, modelAnswer: 'Synthetic reference only', modelAnswerSource: 'RESTRICTED_REFERENCE_V1',
      criteria: [{ criterion: 'correctness', requirement: 'Describe validation at the boundary.', score, maxScore: 10,
        improvement: score === 10 ? null : 'Review input validation and authorization.', evidence }] }],
    scoringPolicy: 'MAIN_QUESTIONS_WITH_FOLLOW_UP_EVIDENCE' };
}
const item = (id: string, value: number, c = config, completedAt = at) =>
  ({ interviewId: id, status: 'COMPLETED', config: c, report: sample(id, value, completedAt) });
describe('fair recent-history analytics', () => {
  it('compares only like-for-like reports, orders ties deterministically, and excludes missing or terminated scores', () => {
    const result = buildPracticeAnalytics([item('a', 6), item('b', 8), item('c', 2, { ...config, mode: 'VOICE' }),
      item('d', 0, { ...config, difficulty: 'HARD' }),
      { interviewId: 'e', status: 'COMPLETED', config, report: null },
      { interviewId: 'f', status: 'TERMINATED_INTEGRITY', config, report: null },
      { interviewId: 'g', status: 'ACTIVE', config, report: null }], false);
    expect(result).toMatchObject({ scanned: 7, completed: 5, integrityTerminated: 1, other: 1,
      withoutDetailedEvaluation: 1, mastery: 'NOT_ESTIMATED' });
    const text = result.cohorts.find(c => c.config.mode === 'TEXT' && c.config.difficulty === 'MEDIUM')!;
    expect(text).toMatchObject({ averageScore: 7, changeTenths: 20, attempts: [{ interviewId: 'b' }, { interviewId: 'a' }],
      latestPracticeFocus: { criterion: 'correctness', score: 8, maxScore: 10 } });
    expect(result.cohorts.find(c => c.config.mode === 'VOICE')?.changeTenths).toBeNull();
    expect(result.cohorts.find(c => c.config.difficulty === 'HARD')?.averageScore).toBe(0);
    expect(JSON.stringify(result)).not.toMatch(/synthetic raw answer marker|Synthetic reference only/);
  });
  it('rejects fabricated identity, mismatched counts, trend tampering and missing detail masquerading as a score', () => {
    expect(() => buildPracticeAnalytics([{ ...item('a', 8), interviewId: 'b' }], false)).toThrow();
    expect(() => buildPracticeAnalytics([{ ...item('a', 8), status: 'TERMINATED_INTEGRITY' }], false)).toThrow();
    expect(() => buildPracticeAnalytics([item('a', 8), item('a', 7)], false)).toThrow();
    const data = buildPracticeAnalytics([item('a', 8)], false);
    expect(PracticeAnalyticsCandidateSchema.safeParse({ ...data, completed: 2 }).success).toBe(false);
    expect(PracticeAnalyticsCandidateSchema.safeParse({ ...data, cohorts: [{ ...data.cohorts[0], changeTenths: 10 }] }).success).toBe(false);
    expect(PracticeAnalyticsCandidateSchema.safeParse({ ...data, mastery: 'EXPERT' }).success).toBe(false);
    expect(PracticeAnalyticsCandidateSchema.safeParse({ ...data, hasOlderHistory: true }).success).toBe(false);
  });
  it('handles bounded history and empty evidence and refuses non-test composition', () => {
    expect(buildPracticeAnalytics([], false).cohorts).toEqual([]);
    const rows = Array.from({ length: 12 }, (_, i) => item('id-' + i, 10));
    expect(buildPracticeAnalytics(rows, true).hasOlderHistory).toBe(true);
    expect(() => buildPracticeAnalytics([...rows, item('more', 10)], true)).toThrow();
    vi.stubEnv('NODE_ENV', 'production');
    try { expect(() => buildPracticeAnalytics([], false)).toThrow(); } finally { vi.unstubAllEnvs(); }
  });
});
