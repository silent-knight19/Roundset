// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { InterviewSession } from '../components/interview/InterviewSession';
import type { CandidateInterviewSnapshot } from '@roundset/contracts';
import { VoiceInterviewConsumer } from '../components/interview/VoiceInterviewConsumer';
import { candidateVoiceRuntime } from '../lib/interview/candidateVoiceRuntime';
import { createInterviewClient } from '../lib/interview/interviewClient';
import * as recognition from '../lib/voice/recognition';
import * as vad from '../lib/voice/vad';
import * as tts from '../lib/voice/tts';

// The fixture exercises the actual controller and contract transport, not
// native WASM/model initialization in a jsdom worker.
vi.mock('../lib/voice/tts', () => ({
  initializeKokoro: vi.fn(),
  synthesizeKokoro: vi.fn(),
  playAudioBlob: vi.fn(),
  cancelAudio: vi.fn(),
  getActiveKokoroDevice: vi.fn().mockReturnValue('wasm'),
}));
vi.mock('@ricky0123/vad-web', () => ({ MicVAD: { new: vi.fn() } }));

const now = '2026-12-07T00:00:00.000Z';
const active: CandidateInterviewSnapshot = {
  interviewId: 'synthetic', status: 'ACTIVE', version: 1, publicSequence: 1,
  serverNow: now, startedAt: now, effectiveDeadlineAt: '2026-12-07T00:15:00.000Z',
  currentQuestion: { questionId: 'q1', turnId: 't1', type: 'CONCEPTUAL', text: 'Explain synthetic question one.' },
};
const closed: CandidateInterviewSnapshot = { ...active, version: 2, publicSequence: 2, currentQuestion: null };
const next: CandidateInterviewSnapshot = { ...active, version: 3, publicSequence: 3, currentQuestion: { questionId: 'q2', turnId: 't2', type: 'CONCEPTUAL', text: 'Explain synthetic question two.' } };
const terminal: CandidateInterviewSnapshot = { ...closed, status: 'COMPLETED', version: 4, publicSequence: 4 };
function response(data: unknown, status = 200) { return { status, json: async () => ({ data, meta: { requestId: 'fixture' } }) } as Response; }
function receipt(interview: CandidateInterviewSnapshot, committedOutcome: string) {
  return { interview, operationReceipt: { operationId: 'fixture-op', committedOutcome, committedAt: now } };
}
function fixture() {
  let generation = 0;
  let sequence = 0;
  const fetcher = vi.fn<typeof fetch>();
  const client = createInterviewClient({
    getAccessToken: () => 'fixture', captureFence: () => ({ generation, boundary: 'fixture' }),
    isFenceCurrent: fence => fence.generation === generation, refresh: vi.fn().mockResolvedValue(undefined),
  }, { fetcher, uuid: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') });
  return { client, fetcher, invalidate: () => { generation++; } };
}

let recognitionCallbacks: recognition.VoiceRecognitionCallbacks | undefined;
let vadCallbacks: vad.VADCallbacks | undefined;
let audioCallbacks: Parameters<typeof tts.playAudioBlob>[1];
const releaseRecognition = vi.fn();
const releaseVad = vi.fn().mockResolvedValue(undefined);
const cancelAudio = vi.fn();
const startRecognition = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  recognitionCallbacks = undefined; vadCallbacks = undefined; audioCallbacks = undefined;
  vi.spyOn(recognition, 'isSpeechRecognitionSupported').mockReturnValue(true);
  vi.spyOn(recognition, 'VoiceRecognitionAdapter').mockImplementation(function (this: unknown, callbacks) {
    recognitionCallbacks = callbacks;
    return { initialize: () => true, start: startRecognition, stop: vi.fn(), cleanup: releaseRecognition } as unknown as recognition.VoiceRecognitionAdapter;
  });
  vi.spyOn(vad, 'VADAdapter').mockImplementation(function (this: unknown, callbacks) {
    vadCallbacks = callbacks;
    return { initialize: vi.fn().mockResolvedValue(true), start: vi.fn().mockResolvedValue(true),
      cleanup: releaseVad, destroy: releaseVad, getStatus: () => ({ generation: 1 }) } as unknown as vad.VADAdapter;
  });
  vi.spyOn(tts, 'initializeKokoro').mockResolvedValue({ tts: {} as Awaited<ReturnType<typeof tts.initializeKokoro>>['tts'], device: 'wasm' });
  vi.spyOn(tts, 'synthesizeKokoro').mockResolvedValue({ blob: new Blob(['fixture']), device: 'wasm', modelLoadMs: 1 });
  vi.spyOn(tts, 'playAudioBlob').mockImplementation((_blob, callbacks) => {
    audioCallbacks = callbacks;
    return { player: {} as HTMLAudioElement, url: 'blob:fixture' };
  });
  vi.spyOn(tts, 'cancelAudio').mockImplementation(cancelAudio);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('candidate voice consumer with real controller and injected media/transport', () => {
  it('uses server questions, barge-in, explicit transcript correction and distinct finalize/advance through completion', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active)).mockResolvedValueOnce(response(active))
      .mockResolvedValueOnce(response(receipt(closed, 'ANSWER_FINALIZED')))
      .mockResolvedValueOnce(response(receipt(next, 'NEXT_QUESTION_COMMITTED')))
      .mockResolvedValueOnce(response(next)).mockResolvedValueOnce(response(receipt(terminal, 'ANSWER_FINALIZED')));
    const onSnapshot = vi.fn();
    const onRecovery = vi.fn();
    render(<VoiceInterviewConsumer client={client} initial={active} runtime={candidateVoiceRuntime} activationAllowed processingAllowed={() => true} onSnapshot={onSnapshot} onRecovery={onRecovery} />);
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Enable voice' }));
    await waitFor(() => expect(tts.playAudioBlob).toHaveBeenCalledTimes(1));
    act(() => audioCallbacks?.onPlaying?.());
    expect(screen.getByText('Ellis is speaking')).toBeTruthy();
    act(() => vadCallbacks?.onSpeechStart?.());
    expect(cancelAudio).toHaveBeenCalled();
    const staleRecognition = recognitionCallbacks;
    act(() => recognitionCallbacks?.onTranscript?.({ final: 'Synthetic original', interim: '', display: 'Synthetic original' }));
    const editor = screen.getByLabelText('Answer transcript');
    fireEvent.change(editor, { target: { value: 'Synthetic corrected answer' } });
    act(() => staleRecognition?.onTranscript?.({ final: 'Stale', interim: '', display: 'Stale' }));
    expect((editor as HTMLTextAreaElement).value).toBe('Synthetic corrected answer');
    const send = screen.getByRole('button', { name: 'Done answering' });
    fireEvent.click(send); fireEvent.click(send);
    await screen.findByText(next.currentQuestion!.text);
    await waitFor(() => expect(tts.playAudioBlob).toHaveBeenCalledTimes(2));
    act(() => audioCallbacks?.onEnded?.());
    fireEvent.click(screen.getByRole('button', { name: 'Use typed answers' }));
    fireEvent.change(screen.getByLabelText('Answer transcript'), { target: { value: 'Typed synthetic answer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done answering' }));
    await screen.findByText(/Server-confirmed outcome: Completed/);
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([
      '/api/v1/interviews/synthetic', '/api/v1/interviews/synthetic',
      '/api/v1/interviews/synthetic/turns/t1/finalize', '/api/v1/interviews/synthetic/turns/t1/advance',
      '/api/v1/interviews/synthetic', '/api/v1/interviews/synthetic/turns/t2/finalize',
    ]);
    expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toMatchObject({ answerText: 'Synthetic corrected answer' });
    expect(tts.synthesizeKokoro).toHaveBeenCalledTimes(2);
    expect(onSnapshot).toHaveBeenLastCalledWith(terminal);
    expect(releaseRecognition).toHaveBeenCalled(); expect(releaseVad).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open server result' }));
    expect(onRecovery).toHaveBeenCalledTimes(1);
  });

  it('runs six distinct committed turns with repeated interruptions and exact answer identities', async () => {
    const { client, fetcher } = fixture();
    let current: CandidateInterviewSnapshot = active;
    const count = 6;
    const answers: string[] = [];
    const finalized: string[] = [];
    const advanced: string[] = [];
    const questionFor = (n: number): CandidateInterviewSnapshot['currentQuestion'] => ({
      questionId: 'q' + n, turnId: 't' + n, type: n === 1 ? 'CONCEPTUAL' : 'DEEPEN',
      text: 'Synthetic interview question ' + n + '.',
    });
    current = { ...active, currentQuestion: questionFor(1) };
    const initial = current;
    fetcher.mockImplementation(async (url, init) => {
      const path = String(url);
      if (init?.method === 'GET') return response(current);
      if (path.endsWith('/finalize')) {
        const q = current.currentQuestion;
        if (!q || path !== '/api/v1/interviews/synthetic/turns/' + q.turnId + '/finalize') throw Error('Unexpected finalize identity');
        const input = JSON.parse(String(init?.body));
        expect(input.questionId).toBe(q.questionId);
        expect(input.expectedSequence).toBe(current.publicSequence);
        expect(finalized).not.toContain(q.turnId);
        finalized.push(q.turnId); answers.push(input.answerText);
        current = { ...current, currentQuestion: null, version: current.version + 1, publicSequence: current.publicSequence + 1,
          serverNow: new Date(Date.parse(now) + finalized.length * 140_000).toISOString(),
          status: finalized.length === count ? 'COMPLETED' : 'ACTIVE' };
        return response(receipt(current, 'ANSWER_FINALIZED'));
      }
      if (path.endsWith('/advance')) {
        const last = finalized.at(-1)!;
        expect(path).toBe('/api/v1/interviews/synthetic/turns/' + last + '/advance');
        expect(advanced).not.toContain(last); advanced.push(last);
        current = { ...current, version: current.version + 1, publicSequence: current.publicSequence + 1,
          currentQuestion: questionFor(finalized.length + 1) };
        return response(receipt(current, 'NEXT_QUESTION_COMMITTED'));
      }
      throw Error('Unexpected transport');
    });
    const onSnapshot = vi.fn();
    render(<VoiceInterviewConsumer client={client} initial={initial} runtime={candidateVoiceRuntime} activationAllowed processingAllowed={() => true} onSnapshot={onSnapshot} onRecovery={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Enable voice' }));
    for (let i = 1; i <= count; i++) {
      await screen.findByText(questionFor(i)!.text);
      await waitFor(() => expect(tts.playAudioBlob).toHaveBeenCalledTimes(i));
      const stale = audioCallbacks;
      act(() => audioCallbacks?.onPlaying?.());
      if (i % 2) act(() => vadCallbacks?.onSpeechStart?.());
      else fireEvent.click(screen.getByRole('button', { name: 'Interrupt Ellis' }));
      act(() => stale?.onEnded?.());
      const editor = screen.getByLabelText('Answer transcript');
      act(() => recognitionCallbacks?.onTranscript?.({ final: 'Synthetic original ' + i, interim: '', display: 'Synthetic original ' + i }));
      fireEvent.change(editor, { target: { value: 'Corrected answer ' + i } });
      const send = screen.getByRole('button', { name: 'Done answering' });
      fireEvent.click(send); fireEvent.click(send);
    }
    await screen.findByText(/Server-confirmed outcome: Completed/);
    expect(finalized).toEqual(['t1', 't2', 't3', 't4', 't5', 't6']);
    expect(advanced).toEqual(['t1', 't2', 't3', 't4', 't5']);
    expect(answers).toEqual(Array.from({ length: count }, (_, i) => 'Corrected answer ' + (i + 1)));
    expect(onSnapshot).toHaveBeenLastCalledWith(current);
    expect(releaseVad).toHaveBeenCalled();
  });

  it('preserves parent uncertainty when processing access forcibly unmounts a pending voice submission', async () => {
    const { client, fetcher } = fixture();
    const { currentQuestion: _q, ...fields } = active;
    const item = { ...fields, config: { role: 'backend_engineer', track: 'node_ts', topic: 'api_design', difficulty: 'MEDIUM', mode: 'VOICE', durationMinutes: 15 }, createdAt: now, overallScore: null };
    let finalizeCount = 0;
    let settle!: (value: Response) => void;
    fetcher.mockImplementation(async (url, init) => {
      const path = String(url);
      if (path.includes('?')) return response({ items: [item], nextCursor: null });
      if (path.endsWith('/finalize')) { finalizeCount++; return new Promise<Response>(resolve => { settle = resolve; }); }
      if (init?.method === 'GET') return response(active);
      throw Error('Unexpected transport');
    });
    const load = async () => candidateVoiceRuntime;
    const view = (processingApproved: boolean) => <MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved={processingApproved} loadVoiceRuntime={load} /></MemoryRouter>;
    const rendered = render(view(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Open voice workspace' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Enable voice' }));
    await waitFor(() => expect(tts.playAudioBlob).toHaveBeenCalledTimes(1));
    act(() => audioCallbacks?.onEnded?.());
    fireEvent.change(screen.getByLabelText('Answer transcript'), { target: { value: 'Synthetic uncertain answer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done answering' }));
    await waitFor(() => expect(finalizeCount).toBe(1));
    rendered.rerender(view(false));
    await screen.findByLabelText('Your answer');
    rendered.rerender(view(true));
    expect(screen.getByLabelText('Your answer').hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/An operation or question is unconfirmed/)).toBeTruthy();
    await act(async () => settle(response(receipt(closed, 'ANSWER_FINALIZED'))));
    expect(screen.getByLabelText('Your answer').hasAttribute('disabled')).toBe(true);
    expect(finalizeCount).toBe(1);
  });

  it('does not warm a model or open media when activation or processing is denied', () => {
    const { client, fetcher } = fixture();
    render(<VoiceInterviewConsumer client={client} initial={active} runtime={candidateVoiceRuntime} activationAllowed={false} processingAllowed={() => true} onSnapshot={vi.fn()} onRecovery={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Enable voice' }).hasAttribute('disabled')).toBe(true);
    expect(tts.initializeKokoro).not.toHaveBeenCalled();
    expect(vad.VADAdapter).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
  });

  it('discards a model warmup that resolves after unmount', async () => {
    const { client, fetcher } = fixture();
    let resolve!: () => void;
    const runtime = { warmup: () => new Promise<void>(r => { resolve = r; }), create: vi.fn(candidateVoiceRuntime.create) };
    const { unmount } = render(<VoiceInterviewConsumer client={client} initial={active} runtime={runtime} activationAllowed processingAllowed={() => true} onSnapshot={vi.fn()} onRecovery={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Enable voice' }));
    unmount();
    await act(async () => resolve());
    expect(runtime.create).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
  });

  it('suppresses stale playback and releases resources when owner scope changes', async () => {
    const { client, fetcher, invalidate } = fixture();
    fetcher.mockResolvedValueOnce(response(active));
    let resolve!: (value: tts.TTSOutput) => void;
    vi.spyOn(tts, 'synthesizeKokoro').mockReturnValueOnce(new Promise(r => { resolve = r; }));
    render(<VoiceInterviewConsumer client={client} initial={active} runtime={candidateVoiceRuntime} activationAllowed processingAllowed={() => true} onSnapshot={vi.fn()} onRecovery={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Enable voice' }));
    await waitFor(() => expect(tts.synthesizeKokoro).toHaveBeenCalledTimes(1));
    invalidate();
    await act(async () => resolve({ blob: new Blob(['stale']), device: 'wasm', modelLoadMs: 1 }));
    await waitFor(() => expect(releaseVad).toHaveBeenCalled());
    expect(tts.playAudioBlob).not.toHaveBeenCalled();
    expect(screen.getByText(/Session changed. Voice access is unavailable/)).toBeTruthy();
  });

  it('releases media and suppresses late playback when the document becomes hidden', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active));
    let resolve!: (value: tts.TTSOutput) => void;
    vi.spyOn(tts, 'synthesizeKokoro').mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    render(<VoiceInterviewConsumer client={client} initial={active} runtime={candidateVoiceRuntime} activationAllowed processingAllowed={() => true} onSnapshot={vi.fn()} onRecovery={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Enable voice' }));
    await waitFor(() => expect(tts.synthesizeKokoro).toHaveBeenCalledTimes(1));
    visibility.mockReturnValue('hidden');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => resolve({ blob: new Blob(['late']), device: 'wasm', modelLoadMs: 1 }));
    expect(releaseVad).toHaveBeenCalled();
    expect(tts.playAudioBlob).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Answer transcript')).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('preserves the same interview in typed fallback when recognition permission is denied', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(response(active));
    render(<VoiceInterviewConsumer client={client} initial={active} runtime={candidateVoiceRuntime} activationAllowed processingAllowed={() => true} onSnapshot={vi.fn()} onRecovery={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Enable voice' }));
    await waitFor(() => expect(tts.playAudioBlob).toHaveBeenCalled());
    act(() => audioCallbacks?.onEnded?.());
    act(() => recognitionCallbacks?.onError?.('not-allowed', true));
    expect(screen.getByText(/Microphone or dictation is unavailable/)).toBeTruthy();
    expect(screen.getByText(active.currentQuestion!.text)).toBeTruthy();
    expect(screen.getByLabelText('Answer transcript').hasAttribute('disabled')).toBe(false);
    expect(releaseRecognition).toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('keeps typed writer fenced after voice FINALIZE loses acknowledgement until durable reconciliation', async () => {
    const { client, fetcher } = fixture();
    const durable: CandidateInterviewSnapshot = { ...closed, recovery: { version: 1, kind: 'ADVANCE', operationId: 'advance-op', closedTurnId: 't1', revision: 0 } };
    const { currentQuestion: _q, ...fields } = active;
    const item = { ...fields, config: { role: 'backend_engineer', track: 'node_ts', topic: 'api_design', difficulty: 'MEDIUM', mode: 'VOICE', durationMinutes: 15 }, createdAt: now, overallScore: null };
    let finalized = false;
    let advanceCount = 0;
    let reconcileCount = 0;
    fetcher.mockImplementation(async (url, init) => {
      const path = String(url);
      if (path.includes('?')) return response({ items: [item], nextCursor: null });
      if (path.endsWith('/finalize')) { finalized = true; throw new Error('lost synthetic acknowledgement'); }
      if (path.endsWith('/reconcile')) {
        ++reconcileCount;
        return response({ interview: reconcileCount === 1 ? active : durable, reconciliationAction: reconcileCount === 1 ? 'PENDING' : 'RETRY_ELIGIBLE' });
      }
      if (path.endsWith('/advance')) { ++advanceCount; return response({ ...receipt(next, 'NEXT_QUESTION_COMMITTED'), operationReceipt: { operationId: 'advance-op', committedOutcome: 'NEXT_QUESTION_COMMITTED', committedAt: now } }); }
      if (path.endsWith('/next')) return response({ interview: durable, generationStatus: 'LEASE_EXPIRED' });
      if (init?.method === 'GET') return response(advanceCount ? next : finalized ? durable : active);
      throw new Error('unexpected fixture request');
    });
    const load = async () => candidateVoiceRuntime;
    render(<MemoryRouter><InterviewSession client={client} id="synthetic" processingApproved loadVoiceRuntime={load} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open voice workspace' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Enable voice' }));
    await waitFor(() => expect(tts.playAudioBlob).toHaveBeenCalled());
    act(() => audioCallbacks?.onEnded?.());
    fireEvent.change(screen.getByLabelText('Answer transcript'), { target: { value: 'Synthetic answer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done answering' }));
    await screen.findByText('Voice requires recovery');
    fireEvent.click(screen.getByRole('button', { name: 'Return to session recovery' }));
    const advance = await screen.findByRole('button', { name: 'Next question' });
    expect(advance.hasAttribute('disabled')).toBe(true);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reconcile session' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile session' }));
    await waitFor(() => expect(advance.hasAttribute('disabled')).toBe(false));
    fireEvent.click(advance);
    await screen.findByText(next.currentQuestion!.text);
    expect(fetcher.mock.calls.filter(call => String(call[0]).endsWith('/finalize'))).toHaveLength(1);
    expect(advanceCount).toBe(1);
    expect(releaseVad).toHaveBeenCalled();
  });

  it('aborts warmup on consent withdrawal and does not create a controller from a late result', async () => {
    const { client, fetcher } = fixture();
    let resolve!: () => void;
    let signal: AbortSignal | undefined;
    let allowed = true;
    const runtime = { warmup: (options?: {signal: AbortSignal}) => { signal = options?.signal; return new Promise<void>(r => { resolve = r; }); }, create: vi.fn(candidateVoiceRuntime.create), dispose: vi.fn() };
    const permitted = () => allowed;
    render(<VoiceInterviewConsumer client={client} initial={active} runtime={runtime} activationAllowed processingAllowed={permitted} onSnapshot={vi.fn()} onRecovery={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Enable voice' }));
    allowed = false;
    await waitFor(() => expect(signal?.aborted).toBe(true));
    await act(async () => resolve());
    expect(runtime.create).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalled();
  });
});
