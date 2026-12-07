// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CandidateInterviewSnapshot } from '@roundset/contracts';
import { InterviewSetup } from '../components/interview/InterviewSetup';
import { InterviewResult } from '../pages/InterviewResultPage';
import { createInterviewClient } from '../lib/interview/interviewClient';
const now = '2026-12-07T10:00:00.000Z';
const completed: CandidateInterviewSnapshot = { interviewId: 'fixture', status: 'COMPLETED', version: 4, publicSequence: 3, serverNow: now, startedAt: now, effectiveDeadlineAt: '2026-12-07T10:15:00.000Z', currentQuestion: null };
function response(data: unknown) { return { status: 200, json: async () => ({ data, meta: { requestId: 'fixture' } }) } as Response; }
function fixture() {
  const fetcher = vi.fn<typeof fetch>();
  const client = createInterviewClient({ getAccessToken: () => 'fixture', captureFence: () => ({ generation: 0, boundary: 'fixture' }), isFenceCurrent: () => true, refresh: vi.fn().mockResolvedValue(undefined) }, { fetcher });
  return { client, fetcher };
}
afterEach(cleanup);
describe('candidate readiness and evaluation recovery', () => {
  it('permits VOICE configuration only when both runtime and processing gates are explicitly available', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response({ plan: 'FREE', periodKey: '2026-12', limit: 1, reserved: 0, consumed: 0, available: 1 }))
      .mockResolvedValueOnce(response({ items: [], nextCursor: null }));
    const { rerender } = render(<MemoryRouter><InterviewSetup client={client} processingApproved voiceRuntimeAvailable={false} /></MemoryRouter>);
    await screen.findByText(/1 of 1 monthly credits available/);
    fireEvent.click(screen.getByRole('radio', { name: /voice/i }));
    const start = screen.getByRole('button', { name: 'Continue to preflight' });
    expect(start.hasAttribute('disabled')).toBe(true);
    rerender(<MemoryRouter><InterviewSetup client={client} processingApproved voiceRuntimeAvailable /></MemoryRouter>);
    expect(start.hasAttribute('disabled')).toBe(false);
    rerender(<MemoryRouter><InterviewSetup client={client} processingApproved={false} voiceRuntimeAvailable /></MemoryRouter>);
    expect(start.hasAttribute('disabled')).toBe(true);
    expect(fetcher.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
  });
  it('recovers a pending evaluation after reload with read-only polling even without processing consent', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'PENDING', overallScore: null }))
      .mockResolvedValueOnce(response({ status: 'AVAILABLE', overallScore: 7.3 }));
    render(<MemoryRouter><InterviewResult client={client} id="fixture" processingApproved={false} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Check evaluation progress' }));
    await screen.findByText(/7.3/, {}, { timeout: 2500 });
    expect(fetcher.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(['/api/v1/interviews/fixture', '/api/v1/interviews/fixture/result', '/api/v1/interviews/fixture/result']);
  });
  it('can cancel a read-only progress poll without falsely reporting a mutation outcome', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'PENDING', overallScore: null }));
    render(<MemoryRouter><InterviewResult client={client} id="fixture" processingApproved /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Check evaluation progress' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check evaluation progress' }).hasAttribute('disabled')).toBe(false));
    expect(screen.queryByText(/Evaluation outcome is unconfirmed/)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('reconciles expired evaluation work without requesting new inference', async () => {
    const { client, fetcher } = fixture();
    const fresh = { ...completed, version: 5 };
    const reconciled = { ...fresh, version: 6 };
    fetcher.mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'PENDING', overallScore: null }))
      .mockResolvedValueOnce(response(fresh))
      .mockResolvedValueOnce(response({ interview: reconciled, reconciliationAction: 'TERMINAL' }))
      .mockResolvedValueOnce(response({ status: 'UNAVAILABLE', overallScore: null }));
    render(<MemoryRouter><InterviewResult client={client} id="fixture" processingApproved={false} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconcile evaluation' }));
    await screen.findByText(/Evaluation is unavailable. No score has been assigned/);
    expect(fetcher.mock.calls.filter(call => call[1]?.method === 'POST').map(call => call[0])).toEqual(['/api/v1/interviews/fixture/reconcile']);
    expect(JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body))).toEqual({ expectedVersion: 5 });
  });
});
