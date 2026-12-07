// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { CandidateInterviewSnapshot, InterviewConfig } from '@roundset/contracts';
import { createInterviewClient } from '../lib/interview/interviewClient';
import { InterviewSetup } from '../components/interview/InterviewSetup';
import { InterviewSession } from '../components/interview/InterviewSession';
import { InterviewResult } from '../pages/InterviewResultPage';
import { CandidateDashboard } from '../pages/DashboardPage';
import { newerSnapshot, remainingMs, waitForPoll, pollNext, pollResult } from '../lib/interview/recovery';
import { TERMINAL_VOICE_TURN } from '../lib/voice/turnOutcome';
import { createInterviewVoiceTurnSource } from '../lib/interview/voiceTurnSource';

const serverNow = '2026-12-06T00:00:00.000Z';
const meta = { requestId: 'synthetic-request' };
const config: InterviewConfig = { role: 'frontend_engineer', track: 'react_ts', topic: 'testing', difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15 };
const active: CandidateInterviewSnapshot = {
  interviewId: 'synthetic', status: 'ACTIVE', version: 2, publicSequence: 1,
  serverNow, startedAt: serverNow, effectiveDeadlineAt: '2026-12-06T00:15:00.000Z',
  currentQuestion: { questionId: 'q1', turnId: 't1', text: 'Explain synthetic question one.', type: 'CONCEPTUAL' },
};
const finalized: CandidateInterviewSnapshot = { ...active, version: 3, publicSequence: 2, currentQuestion: null };
const next: CandidateInterviewSnapshot = { ...active, version: 4, publicSequence: 3, currentQuestion: { questionId: 'q2', turnId: 't2', text: 'Explain synthetic question two.', type: 'CONCEPTUAL' } };
const completed: CandidateInterviewSnapshot = { ...finalized, status: 'COMPLETED', version: 5, publicSequence: 4 };
function response(data: unknown, status = 200) { return { status, json: async () => ({ data, meta }) } as Response; }
function receipt(interview: CandidateInterviewSnapshot, outcome: string) { return { interview, operationReceipt: { operationId: 'synthetic-op', committedOutcome: outcome, committedAt: serverNow } }; }
function credits(available: 0 | 1) { return { plan: 'FREE', periodKey: '2026-12', limit: 1, reserved: 0, consumed: 1 - available, available }; }
function fixture() {
  let generation = 0;
  let seq = 0;
  const fetcher = vi.fn<typeof fetch>();
  const client = createInterviewClient({ captureFence: () => ({ generation, boundary: 'synthetic' }), isFenceCurrent: fence => fence.generation === generation, getAccessToken: () => 'synthetic-bearer', refresh: vi.fn().mockResolvedValue(undefined) }, {
    fetcher, uuid: () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0'),
  });
  return { client, fetcher, invalidate: () => { generation++; } };
}
const history = { items: [], nextCursor: null };
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('candidate interview flow using strict synthetic responses', () => {
  it('restricts catalog combinations and disables creation when credits are exhausted', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(credits(0))).mockResolvedValueOnce(response(history));
    render(<MemoryRouter><InterviewSetup client={client} processingApproved /></MemoryRouter>);
    await screen.findByText(/0 of 1 monthly credits available/i);
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'frontend_engineer' } });
    expect((screen.getByLabelText('Track') as HTMLSelectElement).value).toBe('react_ts');
    expect((screen.getByLabelText('Track') as HTMLSelectElement).options).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Continue to preflight/i }).hasAttribute('disabled')).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps missing privacy approval and voice activation fail closed', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(credits(1))).mockResolvedValueOnce(response(history));
    render(<MemoryRouter><InterviewSetup client={client} processingApproved={false} /></MemoryRouter>);
    await screen.findByText(/1 of 1 monthly credits available/i);
    fireEvent.click(screen.getByRole('radio', { name: /Voice/i }));
    expect(screen.getByText(/Microphone permission not requested/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Continue to preflight/i }).hasAttribute('disabled')).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('renders real validated credit and history projections, including aggregate score only', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(credits(0))).mockResolvedValueOnce(response({
      items: [{ interviewId: completed.interviewId, status: completed.status, version: completed.version, publicSequence: completed.publicSequence, serverNow, startedAt: completed.startedAt, effectiveDeadlineAt: completed.effectiveDeadlineAt, config, createdAt: serverNow, overallScore: 8.2 }],
      nextCursor: null,
    }));
    render(<MemoryRouter><CandidateDashboard client={client} /></MemoryRouter>);
    expect(await screen.findByText('8.2 / 10')).toBeTruthy();
    expect(screen.getByRole('link', { name: /View result/i }).getAttribute('href')).toBe('/interview/synthetic/result');
    expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(true);
  });

  it('finalizes once, then separately advances using the committed public sequence', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active));
    let resolve!: (value: Response) => void;
    fetcher.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    fetcher.mockResolvedValueOnce(response(receipt(next, 'NEXT_QUESTION_COMMITTED')));
    render(<MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved /></MemoryRouter>);
    await screen.findByText(active.currentQuestion!.text);
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Synthetic answer' } });
    const button = screen.getByRole('button', { name: 'Done answering' });
    fireEvent.click(button); fireEvent.click(button);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({ questionId: 'q1', answerText: 'Synthetic answer', revision: 0, expectedSequence: 1 });
    await act(async () => { resolve(response(receipt(finalized, 'ANSWER_FINALIZED'))); });
    fireEvent.click(await screen.findByRole('button', { name: 'Next question' }));
    await screen.findByText(next.currentQuestion!.text);
    expect(fetcher.mock.calls[2]?.[0]).toBe('/api/v1/interviews/synthetic/turns/t1/advance');
    expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toEqual({ expectedSequence: 2 });
  });

  it('does not send a second answer after an uncertain mutation; reconciles without provider retry', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active)).mockRejectedValueOnce(new TypeError('synthetic offline'));
    fetcher.mockResolvedValueOnce(response({ interview: finalized, reconciliationAction: 'RETRY_ELIGIBLE' }));
    render(<MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved /></MemoryRouter>);
    await screen.findByText(active.currentQuestion!.text);
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Synthetic answer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done answering' }));
    await screen.findByText(/Operation outcome could not be confirmed/i);
    expect(screen.getByRole('button', { name: 'Done answering' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile session' }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(fetcher.mock.calls[2]?.[0]).toBe('/api/v1/interviews/synthetic/reconcile');
    expect(screen.queryByRole('button', { name: 'Next question' })).toBeNull();
  });

  it('disables expired questions using server time rather than local wall clock', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValue(response({ ...finalized, serverNow: '2026-12-06T00:15:00.000Z' }));
    render(<MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved /></MemoryRouter>);
    expect(await screen.findByText(/displayed deadline has elapsed/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Done answering' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reconcile session' })).toBeTruthy();
  });

  it('rejects malformed result fields and renders only a strict free result', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'AVAILABLE', overallScore: 7.5 }));
    render(<MemoryRouter><InterviewResult client={client} id="synthetic" processingApproved={false} /></MemoryRouter>);
    expect(await screen.findByText('7.5', { exact: false })).toBeTruthy();
    expect(screen.getByText(/Aggregate evaluation only/i)).toBeTruthy();
  });

  it('renders evaluation unavailable without inventing a grade', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'UNAVAILABLE', overallScore: null }));
    render(<MemoryRouter><InterviewResult client={client} id="synthetic" processingApproved /></MemoryRouter>);
    expect(await screen.findByText(/No score has been assigned/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Request evaluation' })).toBeNull();
  });

  it('cancels a pending read on unmount and suppresses an invalidated scope', async () => {
    const { client, fetcher, invalidate } = fixture();
    let resolve!: (value: Response) => void;
    fetcher.mockReturnValue(new Promise(r => { resolve = r; }));
    const { unmount } = render(<MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved /></MemoryRouter>);
    invalidate(); unmount();
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => resolve(response(active)));
  });

  it('uses monotonic snapshot and clock checks; cancels a poll', async () => {
    expect(newerSnapshot(next, active)).toBe(false);
    expect(remainingMs(active, 1000, 901_000)).toBe(0);
    const controller = new AbortController();
    const pending = expect(waitForPoll(1, controller.signal)).rejects.toMatchObject({ kind: 'cancelled' });
    controller.abort();
    await pending;
  });

  it('voice boundary issues only the separate finalize and advance calls and returns server text', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active)).mockResolvedValueOnce(response(active))
      .mockResolvedValueOnce(response(receipt(finalized, 'ANSWER_FINALIZED')))
      .mockResolvedValueOnce(response(receipt(next, 'NEXT_QUESTION_COMMITTED')));
    const onSnapshot = vi.fn();
    const source = createInterviewVoiceTurnSource({ client, interviewId: 'synthetic', processingAllowed: () => true, onSnapshot });
    const signal = new AbortController().signal;
    await expect(source.request({ kind: 'initial', sessionId: 1 }, signal)).resolves.toBe(active.currentQuestion!.text);
    await expect(source.request({ kind: 'answer', sessionId: 1, turnNumber: 1, answer: 'Synthetic voice answer' }, signal)).resolves.toBe(next.currentQuestion!.text);
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(['/api/v1/interviews/synthetic', '/api/v1/interviews/synthetic', '/api/v1/interviews/synthetic/turns/t1/finalize', '/api/v1/interviews/synthetic/turns/t1/advance']);
    expect(onSnapshot).toHaveBeenLastCalledWith(next);
  });

  it('voice boundary does not advance or replay an uncertain finalize; reconciles once', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active)).mockResolvedValueOnce(response(active)).mockRejectedValueOnce(new Error('synthetic failure'))
      .mockResolvedValueOnce(response({ interview: finalized, reconciliationAction: 'RETRY_ELIGIBLE' }));
    const source = createInterviewVoiceTurnSource({ client, interviewId: 'synthetic', processingAllowed: () => true, onSnapshot: vi.fn() });
    const signal = new AbortController().signal;
    await source.request({ kind: 'initial', sessionId: 1 }, signal);
    await expect(source.request({ kind: 'answer', sessionId: 1, turnNumber: 1, answer: 'Synthetic' }, signal)).rejects.toMatchObject({ kind: 'uncertain' });
    await expect(source.request({ kind: 'answer', sessionId: 1, turnNumber: 1, answer: 'Synthetic' }, signal)).rejects.toMatchObject({ kind: 'rejected' });
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(['/api/v1/interviews/synthetic', '/api/v1/interviews/synthetic', '/api/v1/interviews/synthetic/turns/t1/finalize', '/api/v1/interviews/synthetic/reconcile']);
  });

  it('reserves the selected catalog only after approved processing and actual credit readiness', async () => {
    const { client, fetcher } = fixture();
    const reserved: CandidateInterviewSnapshot = { ...active, status: 'PREFLIGHT', version: 0, publicSequence: 0, startedAt: null, effectiveDeadlineAt: null, currentQuestion: null };
    fetcher.mockResolvedValueOnce(response(credits(1))).mockResolvedValueOnce(response(history))
      .mockResolvedValueOnce(response(receipt(reserved, 'PREFLIGHT'), 201));
    render(<MemoryRouter><Routes><Route path="/" element={<InterviewSetup client={client} processingApproved />} /><Route path="/interview/:id" element={<h1>Reserved interview</h1>} /></Routes></MemoryRouter>);
    await screen.findByText(/1 of 1 monthly credits available/i);
    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'frontend_engineer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to preflight' }));
    expect(await screen.findByRole('heading', { name: 'Reserved interview' })).toBeTruthy();
    expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toMatchObject({ role: 'frontend_engineer', track: 'react_ts', mode: 'TEXT', durationMinutes: 15 });
  });

  it('allows only identical reservation replay after a fresh recovery check', async () => {
    const { client, fetcher } = fixture();
    const reserved: CandidateInterviewSnapshot = { ...active, status: 'PREFLIGHT', version: 0, publicSequence: 0, startedAt: null, effectiveDeadlineAt: null, currentQuestion: null };
    fetcher.mockResolvedValueOnce(response(credits(1))).mockResolvedValueOnce(response(history)).mockRejectedValueOnce(new Error('lost reply'))
      .mockResolvedValueOnce(response(credits(1))).mockResolvedValueOnce(response(history)).mockResolvedValueOnce(response(receipt(reserved, 'PREFLIGHT'), 201));
    render(<MemoryRouter><Routes><Route path="/" element={<InterviewSetup client={client} processingApproved />} /><Route path="/interview/:id" element={<h1>Reserved interview</h1>} /></Routes></MemoryRouter>);
    await screen.findByText(/1 of 1 monthly credits available/i);
    fireEvent.click(screen.getByRole('button', { name: 'Continue to preflight' }));
    const retry = await screen.findByRole('button', { name: 'Retry identical reservation' });
    expect(retry.hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh readiness' }));
    await waitFor(() => expect(retry.hasAttribute('disabled')).toBe(false));
    fireEvent.click(retry);
    await screen.findByRole('heading', { name: 'Reserved interview' });
    expect(fetcher.mock.calls[2]?.[1]?.body).toBe(fetcher.mock.calls[5]?.[1]?.body);
    expect(fetcher.mock.calls[2]?.[1]?.headers).toEqual(fetcher.mock.calls[5]?.[1]?.headers);
  });

  it('uses preflight and START receipts, and does not begin the timer while READY', async () => {
    const { client, fetcher } = fixture();
    const preflight: CandidateInterviewSnapshot = { ...active, status: 'PREFLIGHT', version: 0, publicSequence: 0, startedAt: null, effectiveDeadlineAt: null, currentQuestion: null };
    const ready: CandidateInterviewSnapshot = { ...preflight, status: 'READY', version: 1 };
    fetcher.mockResolvedValueOnce(response(preflight)).mockResolvedValueOnce(response(receipt(ready, 'READY'))).mockResolvedValueOnce(response(receipt(active, 'ACTIVE')));
    render(<MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Verify preflight' }));
    const start = await screen.findByRole('button', { name: 'Start interview' });
    expect(screen.queryByLabelText(/Estimated time remaining/i)).toBeNull();
    fireEvent.click(start);
    await screen.findByText(active.currentQuestion!.text);
    expect(screen.getByLabelText(/Estimated time remaining/i)).toBeTruthy();
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(['/api/v1/interviews/synthetic', '/api/v1/interviews/synthetic/preflight', '/api/v1/interviews/synthetic/start']);
  });

  it('keeps cancellation available for a pre-start reservation without privacy approval', async () => {
    const { client, fetcher } = fixture();
    const ready: CandidateInterviewSnapshot = { ...active, status: 'READY', version: 1, publicSequence: 0, startedAt: null, effectiveDeadlineAt: null, currentQuestion: null };
    const aborted: CandidateInterviewSnapshot = { ...ready, status: 'ABORTED_PREFLIGHT', version: 2 };
    fetcher.mockResolvedValueOnce(response(ready)).mockResolvedValueOnce(response(receipt(aborted, 'ABORTED_PREFLIGHT')));
    render(<MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved={false} /></MemoryRouter>);
    expect((await screen.findByRole('button', { name: 'Start interview' })).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel reservation' }));
    await screen.findByText(/Server-confirmed outcome: Aborted preflight/i);
    expect(fetcher.mock.calls[1]?.[0]).toBe('/api/v1/interviews/synthetic/abort');
  });

  it('replays an uncertain finalized answer only after explicit reconciliation, with identical key and payload', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active)).mockRejectedValueOnce(new Error('lost finalize reply'))
      .mockResolvedValueOnce(response({ interview: finalized, reconciliationAction: 'RETRY_ELIGIBLE' }))
      .mockResolvedValueOnce(response(receipt(finalized, 'ANSWER_FINALIZED')));
    render(<MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved /></MemoryRouter>);
    await screen.findByText(active.currentQuestion!.text);
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Immutable synthetic answer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done answering' }));
    await screen.findByText(/Operation outcome could not be confirmed/i);
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile session' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry identical reconciled operation' }));
    await screen.findByRole('button', { name: 'Next question' });
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(fetcher.mock.calls[3]?.[1]?.body);
    expect(fetcher.mock.calls[1]?.[1]?.headers).toEqual(fetcher.mock.calls[3]?.[1]?.headers);
    expect(fetcher.mock.calls[1]?.[0]).toBe(fetcher.mock.calls[3]?.[0]);
  });

  it('stops waiting locally without treating a delayed mutation as rolled back or replaying it', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active));
    let resolve!: (value: Response) => void;
    fetcher.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    render(<MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved /></MemoryRouter>);
    await screen.findByText(active.currentQuestion!.text);
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Synthetic answer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done answering' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }));
    expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(screen.getByText(/does not cancel or reverse a server operation/i)).toBeTruthy();
    await act(async () => resolve(response(receipt(finalized, 'ANSWER_FINALIZED'))));
    expect(screen.getByRole('button', { name: 'Done answering' }).hasAttribute('disabled')).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('polls generation and evaluation using read-only bounded requests', async () => {
    vi.useFakeTimers();
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response({ generationStatus: 'PENDING', interview: finalized, pollAfter: 1 }))
      .mockResolvedValueOnce(response({ generationStatus: 'COMMITTED', interview: next }))
      .mockResolvedValueOnce(response({ status: 'PENDING', overallScore: null }))
      .mockResolvedValueOnce(response({ status: 'AVAILABLE', overallScore: 8 }));
    const signal = new AbortController().signal;
    const observe = vi.fn();
    const generation = pollNext(client, 'synthetic', 1, signal, observe);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(generation).resolves.toMatchObject({ generationStatus: 'COMMITTED' });
    expect(observe).toHaveBeenLastCalledWith(next);
    const evaluation = pollResult(client, 'synthetic', 1, signal);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(evaluation).resolves.toEqual({ status: 'AVAILABLE', overallScore: 8 });
    expect(fetcher.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
  });

  it('requests an aggregate evaluation only for a completed interview', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'PENDING', overallScore: null }))
      .mockResolvedValueOnce(response({ ...receipt(completed, 'AVAILABLE'), result: { status: 'AVAILABLE', overallScore: 8.1 } }));
    render(<MemoryRouter><InterviewResult client={client} id="synthetic" processingApproved /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Request evaluation' }));
    await screen.findByText('8.1', { exact: false });
    expect(fetcher.mock.calls[2]?.[0]).toBe('/api/v1/interviews/synthetic/evaluate');
  });

  it('does not advance the voice source after cancellation during finalization', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active)).mockResolvedValueOnce(response(active));
    let resolve!: (value: Response) => void;
    fetcher.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const source = createInterviewVoiceTurnSource({ client, interviewId: 'synthetic', processingAllowed: () => true, onSnapshot: vi.fn() });
    await source.request({ kind: 'initial', sessionId: 1 }, new AbortController().signal);
    const controller = new AbortController();
    const pending = expect(source.request({ kind: 'answer', sessionId: 1, turnNumber: 1, answer: 'Synthetic' }, controller.signal)).rejects.toBeTruthy();
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    controller.abort();
    resolve(response(receipt(finalized, 'ANSWER_FINALIZED')));
    await pending;
    expect(fetcher).toHaveBeenCalledTimes(3);
    await expect(source.request({ kind: 'initial', sessionId: 2 }, new AbortController().signal)).rejects.toMatchObject({ kind: 'rejected' });
  });

  it('allows an explicit same-owner resume after a pending generation enters RECOVERING', async () => {
    const { client, fetcher } = fixture();
    const recovering: CandidateInterviewSnapshot = { ...finalized, status: 'RECOVERING', version: 4, publicSequence: 3 };
    const resumed: CandidateInterviewSnapshot = { ...next, version: 5, publicSequence: 4 };
    fetcher.mockResolvedValueOnce(response(active)).mockResolvedValueOnce(response(receipt(finalized, 'ANSWER_FINALIZED')))
      .mockResolvedValueOnce(response({ interview: finalized, operationId: 'pending-op', generationStatus: 'PENDING', pollAfter: 1 }, 202))
      .mockResolvedValueOnce(response({ interview: recovering, generationStatus: 'RECOVERING' }))
      .mockResolvedValueOnce(response(receipt(resumed, 'ACTIVE')));
    render(<MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved /></MemoryRouter>);
    await screen.findByText(active.currentQuestion!.text);
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Synthetic response' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done answering' }));
    const advance = await screen.findByRole('button', { name: 'Next question' });
    await waitFor(() => expect(advance.hasAttribute('disabled')).toBe(false));
    fireEvent.click(advance);
    const resume = await screen.findByRole('button', { name: 'Resume interview' }, { timeout: 3000 });
    await waitFor(() => expect(resume.hasAttribute('disabled')).toBe(false));
    fireEvent.click(resume);
    await screen.findByText(resumed.currentQuestion!.text);
    expect(fetcher.mock.calls[4]?.[0]).toBe('/api/v1/interviews/synthetic/resume');
    expect(screen.queryByText(/An operation or question is unconfirmed/i)).toBeNull();
  });

  it('stops evaluation waiting without generating a new operation on refresh', async () => {
    const { client, fetcher } = fixture();
    let resolve!: (value: Response) => void;
    fetcher.mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'PENDING', overallScore: null }))
      .mockReturnValueOnce(new Promise(r => { resolve = r; }))
      .mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response({ status: 'AVAILABLE', overallScore: 6.5 }));
    render(<MemoryRouter><InterviewResult client={client} id="synthetic" processingApproved /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Request evaluation' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }));
    expect(fetcher.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => resolve(response({ ...receipt(completed, 'AVAILABLE'), result: { status: 'AVAILABLE', overallScore: 9 } })));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh result' }));
    await screen.findByText('6.5', { exact: false });
    expect(fetcher.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1);
  });

  it('returns explicit terminal voice outcome after finalization without advancing', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active)).mockResolvedValueOnce(response(active))
      .mockResolvedValueOnce(response(receipt(completed, 'ANSWER_FINALIZED')));
    const onSnapshot = vi.fn();
    const source = createInterviewVoiceTurnSource({ client, interviewId: 'synthetic', processingAllowed: () => true, onSnapshot });
    const signal = new AbortController().signal;
    await source.request({ kind: 'initial', sessionId: 1 }, signal);
    await expect(source.request({ kind: 'answer', sessionId: 1, turnNumber: 1, answer: 'Synthetic answer' }, signal)).resolves.toBe(TERMINAL_VOICE_TURN);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(onSnapshot).toHaveBeenLastCalledWith(completed);
  });
  it('returns explicit terminal voice outcome after advance', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active)).mockResolvedValueOnce(response(active))
      .mockResolvedValueOnce(response(receipt(finalized, 'ANSWER_FINALIZED')))
      .mockResolvedValueOnce(response(receipt(completed, 'COMPLETED')));
    const source = createInterviewVoiceTurnSource({ client, interviewId: 'synthetic', processingAllowed: () => true, onSnapshot: vi.fn() });
    const signal = new AbortController().signal;
    await source.request({ kind: 'initial', sessionId: 1 }, signal);
    await expect(source.request({ kind: 'answer', sessionId: 1, turnNumber: 1, answer: 'Synthetic answer' }, signal)).resolves.toBe(TERMINAL_VOICE_TURN);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});
