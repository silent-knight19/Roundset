// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CandidateInterviewSnapshot } from '@roundset/contracts';
import { InterviewSession } from '../components/interview/InterviewSession';
import { createInterviewClient } from '../lib/interview/interviewClient';
import { newerSnapshot } from '../lib/interview/recovery';
const now = '2026-12-07T10:00:00.000Z';
const active: CandidateInterviewSnapshot = { interviewId: 'fixture', status: 'ACTIVE', version: 2, publicSequence: 1, serverNow: now, startedAt: now, effectiveDeadlineAt: '2026-12-07T10:15:00.000Z', currentQuestion: { questionId: 'q1', turnId: 't1', text: 'Explain synthetic API design.', type: 'CONCEPTUAL' } };
const closed: CandidateInterviewSnapshot = { ...active, version: 3, publicSequence: 2, currentQuestion: null, recovery: { version: 1, kind: 'ADVANCE', operationId: 'op1', closedTurnId: 't1', revision: 0 } };
const next: CandidateInterviewSnapshot = { ...active, version: 4, publicSequence: 3, currentQuestion: { questionId: 'q2', turnId: 't2', text: 'Explain the synthetic next question.', type: 'CONCEPTUAL' } };
const ready: CandidateInterviewSnapshot = { ...active, status: 'READY', version: 1, publicSequence: 0, startedAt: null, effectiveDeadlineAt: null, currentQuestion: null, recovery: { version: 1, kind: 'START', operationId: 'start-op' } };
function response(data: unknown) { return { status: 200, json: async () => ({ data, meta: { requestId: 'fixture' } }) } as Response; }
function fixture() {
  let seq = 0;
  const fetcher = vi.fn<typeof fetch>();
  const client = createInterviewClient({ getAccessToken: () => 'fixture', captureFence: () => ({ generation: 0, boundary: 'fixture' }), isFenceCurrent: () => true, refresh: vi.fn().mockResolvedValue(undefined) }, { fetcher, uuid: () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0') });
  return { client, fetcher };
}
afterEach(cleanup);
describe('durable recovery v1', () => {
  it('recovers a closed turn on reload and advances only after reconciliation', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(closed)).mockResolvedValueOnce(response({ interview: closed, generationStatus: 'LEASE_EXPIRED' }))
      .mockResolvedValueOnce(response({ interview: closed, reconciliationAction: 'RETRY_ELIGIBLE' }))
      .mockResolvedValueOnce(response({ interview: next, operationReceipt: { operationId: 'op1', committedOutcome: 'NEXT_QUESTION_COMMITTED', committedAt: now } }));
    render(<MemoryRouter><InterviewSession client={client} id="fixture" processingApproved /></MemoryRouter>);
    const advance = await screen.findByRole('button', { name: 'Next question' });
    expect(advance.hasAttribute('disabled')).toBe(true);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reconcile session' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile session' }));
    await waitFor(() => expect(advance.hasAttribute('disabled')).toBe(false));
    fireEvent.click(advance); fireEvent.click(advance);
    await screen.findByText(next.currentQuestion!.text);
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(['/api/v1/interviews/fixture', '/api/v1/interviews/fixture/next', '/api/v1/interviews/fixture/reconcile', '/api/v1/interviews/fixture/turns/t1/advance']);
    expect(JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body))).toEqual({ expectedSequence: 2 });
  });
  it('recovers committed START via read-only polling', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(ready)).mockResolvedValueOnce(response({ interview: ready, generationStatus: 'PENDING', pollAfter: 1 }))
      .mockResolvedValueOnce(response({ interview: active, generationStatus: 'COMMITTED' }));
    render(<MemoryRouter><InterviewSession client={client} id="fixture" processingApproved /></MemoryRouter>);
    await screen.findByText(active.currentQuestion!.text, {}, { timeout: 2500 });
    expect(fetcher.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('reclaims the canonical START with a fresh key and latest version only after explicit reconciliation', async () => {
    const { client, fetcher } = fixture();
    const reclaimed = { ...ready, version: 2 };
    const committed = { ...active, version: 3 };
    fetcher.mockResolvedValueOnce(response(ready)).mockResolvedValueOnce(response({ interview: ready, generationStatus: 'LEASE_EXPIRED' }))
      .mockResolvedValueOnce(response({ interview: reclaimed, reconciliationAction: 'RETRY_ELIGIBLE' }))
      .mockResolvedValueOnce(response({ interview: committed, operationReceipt: { operationId: 'start-op', committedOutcome: 'ACTIVE', committedAt: now } }));
    render(<MemoryRouter><InterviewSession client={client} id="fixture" processingApproved /></MemoryRouter>);
    const start = await screen.findByRole('button', { name: 'Start interview' });
    expect(start.hasAttribute('disabled')).toBe(true);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reconcile session' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile session' }));
    const reclaim = await screen.findByRole('button', { name: 'Reclaim start' });
    await waitFor(() => expect(reclaim.hasAttribute('disabled')).toBe(false));
    expect(fetcher.mock.calls.filter(call => String(call[0]).endsWith('/start'))).toHaveLength(0);
    fireEvent.click(reclaim); fireEvent.click(reclaim);
    await screen.findByText(committed.currentQuestion!.text);
    expect(fetcher.mock.calls.filter(call => String(call[0]).endsWith('/start'))).toHaveLength(1);
    expect(JSON.parse(String(fetcher.mock.calls[3]?.[1]?.body))).toEqual({ expectedVersion: 2 });
    expect(fetcher.mock.calls[3]?.[1]?.headers).not.toEqual(fetcher.mock.calls[2]?.[1]?.headers);
  });
  it('rejects conflicting recovery identity at the same version', () => {
    expect(newerSnapshot(closed, { ...closed, recovery: { version: 1, kind: 'ADVANCE', operationId: 'different', closedTurnId: 't1', revision: 0 } })).toBe(false);
  });
  it('uses a durable closed turn after lost FINALIZE ack without replaying the answer', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active)).mockRejectedValueOnce(new Error('lost ack'))
      .mockResolvedValueOnce(response({ interview: closed, reconciliationAction: 'RETRY_ELIGIBLE' }))
      .mockResolvedValueOnce(response({ interview: next, operationReceipt: { operationId: 'op1', committedOutcome: 'NEXT_QUESTION_COMMITTED', committedAt: now } }));
    render(<MemoryRouter><InterviewSession client={client} id="fixture" processingApproved /></MemoryRouter>);
    await screen.findByText(active.currentQuestion!.text);
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Synthetic answer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done answering' }));
    await screen.findByText(/Operation outcome could not be confirmed/i);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile session' }));
    const advance = await screen.findByRole('button', { name: 'Next question' });
    await waitFor(() => expect(advance.hasAttribute('disabled')).toBe(false));
    fireEvent.click(advance);
    await screen.findByText(next.currentQuestion!.text);
    expect(fetcher.mock.calls.filter(call => String(call[0]).endsWith('/finalize'))).toHaveLength(1);
  });

  it('recovers a lost ADVANCE acknowledgement via a newer committed question without replay', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(closed)).mockResolvedValueOnce(response({ interview: closed, generationStatus: 'LEASE_EXPIRED' }))
      .mockResolvedValueOnce(response({ interview: closed, reconciliationAction: 'RETRY_ELIGIBLE' }))
      .mockRejectedValueOnce(new Error('lost advance ack')).mockResolvedValueOnce(response(next));
    render(<MemoryRouter><InterviewSession client={client} id="fixture" processingApproved /></MemoryRouter>);
    const advance = await screen.findByRole('button', { name: 'Next question' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reconcile session' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile session' }));
    await waitFor(() => expect(advance.hasAttribute('disabled')).toBe(false));
    fireEvent.click(advance);
    await screen.findByText(/Operation outcome could not be confirmed/i);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh server state' }));
    await screen.findByText(next.currentQuestion!.text);
    await waitFor(() => expect(screen.getByLabelText('Your answer').hasAttribute('disabled')).toBe(false));
    expect(fetcher.mock.calls.filter(call => String(call[0]).endsWith('/advance'))).toHaveLength(1);
  });
  it('does not reopen START when a subsequent next read omits the durable intent', async () => {
    const { client, fetcher } = fixture();
    const { recovery: _intent, ...withoutIntent } = ready;
    fetcher.mockResolvedValueOnce(response(ready)).mockResolvedValueOnce(response({ interview: withoutIntent, generationStatus: 'LEASE_EXPIRED' }));
    render(<MemoryRouter><InterviewSession client={client} id="fixture" processingApproved /></MemoryRouter>);
    const start = await screen.findByRole('button', { name: 'Start interview' });
    await screen.findByText(/Operation outcome could not be confirmed/i);
    expect(start.hasAttribute('disabled')).toBe(true);
    expect(fetcher.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
  });
});
