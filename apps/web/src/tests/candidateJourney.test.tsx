// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import type { CandidateInterviewSnapshot, InterviewConfig } from '@roundset/contracts';
import { createInterviewClient, type InterviewClient } from '../lib/interview/interviewClient';
import { InterviewSetup } from '../components/interview/InterviewSetup';
import { InterviewSession } from '../components/interview/InterviewSession';
import { InterviewResult } from '../pages/InterviewResultPage';
import { CandidateDashboard } from '../pages/DashboardPage';

const now = '2026-12-07T00:00:00.000Z';
const reserved: CandidateInterviewSnapshot = { interviewId: 'fixture', status: 'PREFLIGHT', version: 0, publicSequence: 0, serverNow: now, startedAt: null, effectiveDeadlineAt: null, currentQuestion: null };
const ready: CandidateInterviewSnapshot = { ...reserved, status: 'READY', version: 1 };
const active: CandidateInterviewSnapshot = { ...ready, status: 'ACTIVE', version: 2, publicSequence: 1, startedAt: now, effectiveDeadlineAt: '2026-12-07T00:15:00.000Z', currentQuestion: { questionId: 'q1', turnId: 't1', text: 'Explain synthetic API design.', type: 'CONCEPTUAL' } };
const closed: CandidateInterviewSnapshot = { ...active, version: 3, publicSequence: 2, currentQuestion: null };
const completed: CandidateInterviewSnapshot = { ...closed, status: 'COMPLETED', version: 4, publicSequence: 3 };
const config: InterviewConfig = { role: 'backend_engineer', track: 'node_ts', topic: 'api_design', difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15 };
function response(data: unknown, status = 200) { return { status, json: async () => ({ data, meta: { requestId: 'fixture' } }) } as Response; }
function receipt(interview: CandidateInterviewSnapshot, committedOutcome: string) { return { interview, operationReceipt: { operationId: 'fixture-op', committedOutcome, committedAt: now } }; }
function fixture() {
  let generation = 0;
  let sequence = 0;
  const fetcher = vi.fn<typeof fetch>();
  const client = createInterviewClient({
    getAccessToken: () => 'synthetic-memory-token', captureFence: () => ({ generation, boundary: 'fixture' }),
    isFenceCurrent: fence => fence.generation === generation, refresh: vi.fn().mockResolvedValue(undefined),
  }, { fetcher, uuid: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') });
  return { client, fetcher, invalidate: () => { generation++; } };
}
const entitlement = { plan: 'FREE', periodKey: '2026-12', limit: 1, reserved: 0, consumed: 0, available: 1 };
const history = { items: [], nextCursor: null };
function SessionRoute({ client }: { client: InterviewClient }) {
  const { id } = useParams();
  return <InterviewSession client={client} id={id!} processingApproved />;
}
function ResultRoute({ client }: { client: InterviewClient }) {
  const { id } = useParams();
  return <InterviewResult client={client} id={id!} processingApproved />;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });
describe('candidate workflow across route changes', () => {
  it('navigates from actual catalog through reservation, preflight, answer, completion and aggregate result', async () => {
    const { client, fetcher } = fixture();
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    fetcher.mockResolvedValueOnce(response(entitlement)).mockResolvedValueOnce(response(history))
      .mockResolvedValueOnce(response(receipt(reserved, 'PREFLIGHT'), 201)).mockResolvedValueOnce(response(reserved))
      .mockResolvedValueOnce(response(receipt(ready, 'READY'))).mockResolvedValueOnce(response(receipt(active, 'ACTIVE')))
      .mockResolvedValueOnce(response(receipt(closed, 'ANSWER_FINALIZED'))).mockResolvedValueOnce(response(receipt(completed, 'COMPLETED')))
      .mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'PENDING', overallScore: null }))
      .mockResolvedValueOnce(response({ ...receipt(completed, 'AVAILABLE'), result: { status: 'AVAILABLE', overallScore: 8.4 } }));
    render(<MemoryRouter initialEntries={['/interview']}><Routes>
      <Route path="/interview" element={<InterviewSetup client={client} processingApproved />} />
      <Route path="/interview/:id" element={<SessionRoute client={client} />} />
      <Route path="/interview/:id/result" element={<ResultRoute client={client} />} />
    </Routes></MemoryRouter>);
    await screen.findByText(/1 of 1 monthly credits available/i);
    fireEvent.click(screen.getByRole('button', { name: 'Continue to preflight' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Verify preflight' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start interview' }));
    await screen.findByText(active.currentQuestion!.text);
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Synthetic answer for fixture' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done answering' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Next question' }));
    fireEvent.click(await screen.findByRole('link', { name: 'Open evaluation' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Request evaluation' }));
    await screen.findByText('8.4', { exact: false });
    expect(fetcher.mock.calls.map(call => [call[0], call[1]?.method])).toEqual([
      ['/api/v1/entitlements/me', 'GET'], ['/api/v1/interviews?limit=10', 'GET'], ['/api/v1/interviews', 'POST'],
      ['/api/v1/interviews/fixture', 'GET'], ['/api/v1/interviews/fixture/preflight', 'POST'],
      ['/api/v1/interviews/fixture/start', 'POST'], ['/api/v1/interviews/fixture/turns/t1/finalize', 'POST'],
      ['/api/v1/interviews/fixture/turns/t1/advance', 'POST'], ['/api/v1/interviews/fixture', 'GET'],
      ['/api/v1/interviews/fixture/result', 'GET'], ['/api/v1/interviews/fixture/evaluate', 'POST'],
    ]);
    expect(storage).not.toHaveBeenCalled();
    expect(screen.getByText(/Aggregate evaluation only/i)).toBeTruthy();
  });

  it('does not unlock evaluation replay after a 202 followed by a failed status read', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'PENDING', overallScore: null }))
      .mockResolvedValueOnce(response({ operationId: 'pending', generationStatus: 'PENDING', interview: completed, pollAfter: 1 }, 202))
      .mockRejectedValueOnce(new Error('synthetic transport failure'))
      .mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'AVAILABLE', overallScore: 7.1 }));
    render(<MemoryRouter><InterviewResult client={client} id="fixture" processingApproved /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Request evaluation' }));
    await screen.findByText(/Interview service unavailable/i, {}, { timeout: 3000 });
    expect(screen.getByRole('button', { name: 'Request evaluation' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh result' }));
    await screen.findByText('7.1', { exact: false });
    expect(screen.queryByText(/Evaluation outcome is unconfirmed/i)).toBeNull();
    expect(fetcher.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1);
  });

  it('does not display a delayed private result after owner scope invalidation', async () => {
    const { client, fetcher, invalidate } = fixture();
    let resolve!: (value: Response) => void;
    fetcher.mockResolvedValueOnce(response(completed)).mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const { rerender } = render(<MemoryRouter><InterviewResult client={client} id="fixture" processingApproved={false} /></MemoryRouter>);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    invalidate();
    await act(async () => resolve(response({ status: 'AVAILABLE', overallScore: 9.9 })));
    rerender(<MemoryRouter><InterviewResult client={client} id="fixture" processingApproved={false} /></MemoryRouter>);
    expect(screen.getByText(/Session changed/i)).toBeTruthy();
    expect(screen.queryByText('9.9', { exact: false })).toBeNull();
  });

  it('focuses candidate history heading after keyboard-accessible bounded pagination', async () => {
    const { client, fetcher } = fixture();
    const item = { interviewId: completed.interviewId, status: completed.status, version: completed.version, publicSequence: completed.publicSequence, serverNow: now, startedAt: completed.startedAt, effectiveDeadlineAt: completed.effectiveDeadlineAt, config, createdAt: now, overallScore: 6 };
    fetcher.mockResolvedValueOnce(response(entitlement)).mockResolvedValueOnce(response({ items: [item], nextCursor: 'page_two' }))
      .mockResolvedValueOnce(response({ items: [], nextCursor: null }));
    render(<MemoryRouter><CandidateDashboard client={client} /></MemoryRouter>);
    await screen.findByText('6.0 / 10');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Candidate Dashboard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText(/No interviews yet/i);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Interview history' }));
    expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(true);
    expect(fetcher.mock.calls[2]?.[0]).toBe('/api/v1/interviews?limit=10&cursor=page_two');
  });
});
