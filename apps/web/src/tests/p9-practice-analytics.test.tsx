// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { PracticeAnalyticsCandidateData } from '@roundset/contracts';
import { PracticeAnalyticsPanel } from '../components/interview/PracticeAnalyticsPanel';
import { createInterviewClient } from '../lib/interview/interviewClient';

const at = '2026-12-10T10:00:00.000Z';
const data: PracticeAnalyticsCandidateData = { schemaVersion: 'PracticeAnalyticsCandidate.v1',
  scope: 'RECENT_HISTORY_ONLY', scoringPolicy: 'MAIN_QUESTIONS_WITH_FOLLOW_UP_EVIDENCE',
  scanned: 3, completed: 2, integrityTerminated: 1, other: 0, withoutDetailedEvaluation: 0,
  hasOlderHistory: false, coachingMethod: 'CURATED_RUBRIC_GUIDANCE', mastery: 'NOT_ESTIMATED',
  cohorts: [{ config: { role: 'backend_engineer', track: 'node_ts', topic: 'api_design',
    difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15 }, mainQuestionCount: 1,
    attempts: [{ interviewId: 'b', completedAt: at, score: 8 }, { interviewId: 'a', completedAt: at, score: 6 }],
    averageScore: 7, changeTenths: 20, latestPracticeFocus: { questionOrdinal: 1, criterion: 'edge_cases',
      score: 3, maxScore: 5, guidance: 'Explain simultaneous retries.' } }] };
const envelope = { data, meta: { requestId: 'fixture' } };
const json = (value: unknown, status = 200, cache = 'no-store') => new Response(JSON.stringify(value), { status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': cache } });
function fixture() {
  let generation = 1;
  const fetcher = vi.fn<typeof fetch>();
  const client = createInterviewClient({ captureFence: () => ({ generation, boundary: 'fixture' }),
    isFenceCurrent: f => f.generation === generation, getAccessToken: () => 'synthetic-token',
    refresh: vi.fn().mockResolvedValue(undefined) }, { fetcher });
  return { client, fetcher, invalidate: () => { generation++; } };
}
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Check practice analytics access' }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
describe('premium practice analytics', () => {
  it('checks server authority explicitly, shows fair comparisons and clears on pagehide', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(json({ error: { code: 'PREMIUM_REQUIRED', message: 'denied', requestId: 'fixture' } }, 403))
      .mockResolvedValueOnce(json(envelope));
    render(<MemoryRouter><PracticeAnalyticsPanel client={client}/></MemoryRouter>);
    expect(fetcher).not.toHaveBeenCalled();
    open(); expect(await screen.findByText(/Premium access is required/)).toBeTruthy();
    expect(screen.queryByText('Explain simultaneous retries.')).toBeNull();
    open(); expect(await screen.findByText('Explain simultaneous retries.')).toBeTruthy();
    expect(screen.getByText('Latest vs previous: +2.0 points')).toBeTruthy();
    expect(fetcher.mock.calls[1]?.[0]).toBe('/api/v1/analytics/practice');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(screen.queryByText('Explain simultaneous retries.')).toBeNull();
  });
  it('rejects tampered, non-no-store and oversized responses', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(json({ ...envelope, data: { ...data, completed: 3 } }))
      .mockResolvedValueOnce(json(envelope, 200, 'public'))
      .mockResolvedValueOnce(new Response('x', { headers: { 'Content-Type': 'application/json',
        'Cache-Control': 'no-store', 'Content-Length': '65537' } }));
    for (let i = 0; i < 3; i++) await expect(client.practiceAnalytics()).rejects.toMatchObject({ kind: 'unavailable' });
  });
  it('does not disclose a late response after the session changes', async () => {
    const { client, fetcher, invalidate } = fixture();
    let resolve!: (response: Response) => void;
    fetcher.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    render(<MemoryRouter><PracticeAnalyticsPanel client={client}/></MemoryRouter>);
    open(); invalidate(); await act(async () => { resolve(json(envelope)); });
    expect(screen.queryByText('Explain simultaneous retries.')).toBeNull();
  });
});
