// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CandidateInterviewSnapshot } from '@roundset/contracts';
import { InterviewSession } from '../components/interview/InterviewSession';
import type { VoiceRuntime } from '../components/interview/VoiceInterviewConsumer';
import { createInterviewClient } from '../lib/interview/interviewClient';
const now = '2026-12-07T10:00:00.000Z';
const active: CandidateInterviewSnapshot = { interviewId: 'fixture', status: 'ACTIVE', version: 2, publicSequence: 1, serverNow: now, startedAt: now, effectiveDeadlineAt: '2026-12-07T10:15:00.000Z', currentQuestion: { questionId: 'q1', turnId: 't1', text: 'Explain synthetic API design.', type: 'CONCEPTUAL' } };
const { currentQuestion: _question, ...historyFields } = active;
const item = { ...historyFields, config: { role: 'backend_engineer', track: 'node_ts', topic: 'api_design', difficulty: 'MEDIUM', mode: 'VOICE', durationMinutes: 15 }, createdAt: now, overallScore: null };
function response(data: unknown) { return { status: 200, json: async () => ({ data, meta: { requestId: 'fixture' } }) } as Response; }
function fixture() {
  const fetcher = vi.fn<typeof fetch>();
  fetcher.mockImplementation(async url => response(String(url).includes('?') ? { items: [item], nextCursor: null } : active));
  const client = createInterviewClient({ getAccessToken: () => 'fixture', captureFence: () => ({ generation: 0, boundary: 'fixture' }), isFenceCurrent: () => true, refresh: vi.fn().mockResolvedValue(undefined) }, { fetcher });
  const runtime: VoiceRuntime = { warmup: vi.fn().mockResolvedValue(undefined), create: vi.fn() };
  return { client, fetcher, runtime };
}
afterEach(cleanup);
describe('protected candidate voice route boundary', () => {
  it('excludes native runtime without approved processing', async () => {
    const { client, runtime } = fixture();
    const load = vi.fn().mockResolvedValue(runtime);
    render(<MemoryRouter><InterviewSession client={client} id="fixture" processingApproved={false} loadVoiceRuntime={load} /></MemoryRouter>);
    await screen.findByText(active.currentQuestion!.text);
    expect(screen.queryByRole('button', { name: 'Open voice workspace' })).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });
  it('loads only explicitly and removes the parallel text writer and microphone check', async () => {
    const { client, runtime, fetcher } = fixture();
    const load = vi.fn().mockResolvedValue(runtime);
    render(<MemoryRouter><InterviewSession client={client} id="fixture" processingApproved loadVoiceRuntime={load} /></MemoryRouter>);
    const open = await screen.findByRole('button', { name: 'Open voice workspace' });
    expect(load).not.toHaveBeenCalled();
    fireEvent.click(open);
    await screen.findByRole('button', { name: 'Enable voice' });
    expect(screen.queryByLabelText('Your answer')).toBeNull();
    expect(screen.getByRole('button', { name: 'Check microphone' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Check camera' }).hasAttribute('disabled')).toBe(false);
    expect(screen.getByRole('button', { name: 'End interview' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Return to session recovery' }));
    await screen.findByLabelText('Your answer');
    await waitFor(() => expect(screen.getByLabelText('Your answer').hasAttribute('disabled')).toBe(false));
    expect(fetcher.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
    expect(runtime.warmup).not.toHaveBeenCalled();
  });
  it('keeps the new voice owner when an earlier cancelled runtime load rejects', async () => {
    const { client, runtime } = fixture();
    let rejectOld!: (error: Error) => void;
    const load = vi.fn<() => Promise<VoiceRuntime>>()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }))
      .mockResolvedValueOnce(runtime);
    const workspace = () => <MemoryRouter><InterviewSession client={client} id="fixture" processingApproved loadVoiceRuntime={load} /></MemoryRouter>;
    const { rerender } = render(workspace());
    fireEvent.click(await screen.findByRole('button', { name: 'Open voice workspace' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel voice setup' }));
    const open = await screen.findByRole('button', { name: 'Open voice workspace' });
    await waitFor(() => expect(open.hasAttribute('disabled')).toBe(false));
    fireEvent.click(open);
    await screen.findByRole('button', { name: 'Enable voice' });
    await act(async () => rejectOld(new Error('stale runtime import')));
    // A ref-only ownership change becomes visible on the next render.
    rerender(workspace());
    expect(screen.queryByLabelText('Your answer')).toBeNull();
    expect(screen.getByRole('button', { name: 'Check microphone' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'End interview' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Refresh server state' }).hasAttribute('disabled')).toBe(true);
  });

  it('never activates voice for a TEXT configuration', async () => {
    const { client, runtime, fetcher } = fixture();
    fetcher.mockImplementation(async url => response(String(url).includes('?') ? { items: [{ ...item, config: { ...item.config, mode: 'TEXT' } }], nextCursor: null } : active));
    const load = vi.fn().mockResolvedValue(runtime);
    render(<MemoryRouter><InterviewSession client={client} id="fixture" processingApproved loadVoiceRuntime={load} /></MemoryRouter>);
    await screen.findByText(active.currentQuestion!.text);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: 'Open voice workspace' })).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it('waits for a cancelled readiness permission prompt to settle before voice can acquire a microphone', async () => {
    const { client, runtime } = fixture();
    const load = vi.fn().mockResolvedValue(runtime);
    const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    let resolve!: (stream: MediaStream) => void;
    const stop = vi.fn();
    const track = Object.assign(new EventTarget(), { readyState: 'live', enabled: true, muted: false, stop });
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => new Promise<MediaStream>(r => { resolve = r; }) } });
    try {
      render(<MemoryRouter><InterviewSession client={client} id="fixture" processingApproved loadVoiceRuntime={load} /></MemoryRouter>);
      const open = await screen.findByRole('button', { name: 'Open voice workspace' });
      fireEvent.click(screen.getByRole('button', { name: 'Check microphone' }));
      expect(open.hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Stop microphone' }));
      expect(open.hasAttribute('disabled')).toBe(true);
      await act(async () => resolve(stream));
      expect(stop).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(open.hasAttribute('disabled')).toBe(false));
      fireEvent.click(open);
      await screen.findByRole('button', { name: 'Enable voice' });
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      if (original) Object.defineProperty(navigator, 'mediaDevices', original);
      else Reflect.deleteProperty(navigator, 'mediaDevices');
    }
  });
});
