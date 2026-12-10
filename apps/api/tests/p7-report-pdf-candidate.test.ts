import { describe, expect, it, vi } from 'vitest';
import { renderReportPdfCandidate } from '../src/modules/evaluation/reportPdfCandidate.js';
import type { PremiumReportCandidate } from '../src/modules/evaluation/reportCandidate.js';

describe('isolated PDF candidate', () => {
  const fixture: PremiumReportCandidate = {
    schemaVersion: 'PremiumReportCandidate.v1', interviewId: 'fixture', completedAt: '2026-12-10T10:00:00.000Z',
    overallScore: 7.5, scoringPolicy: 'MAIN_QUESTIONS_WITH_FOLLOW_UP_EVIDENCE',
    transcript: [{ questionId: 'q', turnId: 't', parentQuestionId: null, scoredQuestionId: 'q', annotations: [{ criterion: 'correctness', quote: 'Synthetic' }], question: 'Literal (question) \\ text',
      askedAt: '2026-12-10T09:00:00.000Z', answer: 'Synthetic café\n' + 'a'.repeat(6000), answeredAt: null }],
    scores: [{ questionId: 'q', score: 7.5, modelAnswer: 'Example', modelAnswerSource: 'RESTRICTED_REFERENCE_V1',
      criteria: [{ criterion: 'correctness', requirement: 'Explain behavior', score: 7.5, maxScore: 10,
        evidence: [{ turnId: 't', quote: 'Synthetic' }], improvement: 'Explain edge cases' }] }],
  };
  it('escapes literal strings, paginates, and writes exact cross-reference offsets', () => {
    const bytes = renderReportPdfCandidate(fixture), text = bytes.toString('ascii');
    expect(text).toContain('Literal \\(question\\) \\\\ text');
    expect(text).toContain('[U+00E9]');
    expect(text).toContain('Explain edge cases');
    expect(text.match(/\/Type \/Page\b/g)?.length).toBeGreaterThan(1);
    const xref = Number(/startxref\n(\d+)/.exec(text)?.[1]);
    expect(text.slice(xref, xref + 4)).toBe('xref');
    const entries = text.slice(xref).split('\n');
    const size = Number(entries[1]?.split(' ')[1]);
    for (let i = 1; i < size; i++) {
      const offset = Number(entries[i + 2]?.slice(0, 10));
      expect(text.slice(offset)).toMatch(new RegExp('^' + i + ' 0 obj'));
    }
    expect(renderReportPdfCandidate(fixture)).toEqual(bytes);
  });
  it('fails closed outside test and bounds excessive output', () => {
    const huge = structuredClone(fixture);
    huge.transcript[0]!.answer = 'x'.repeat(250001);
    expect(() => renderReportPdfCandidate(huge)).toThrow('Report too large');
    vi.stubEnv('NODE_ENV', 'production');
    try { expect(() => renderReportPdfCandidate(fixture)).toThrow('Report unavailable'); }
    finally { vi.unstubAllEnvs(); }
  });
});
