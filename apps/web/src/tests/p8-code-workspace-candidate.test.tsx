// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type CodeCandidateSnapshot } from '@roundset/contracts';
import { createInterviewClient } from '../lib/interview/interviewClient';
import { CodeWorkspaceCandidate } from '../components/interview/CodeWorkspaceCandidate';

const binding = { questionId: 'q1', turnId: 't1', expectedSequence: 2 };
const snapshot: CodeCandidateSnapshot = { schemaVersion: 'CodeSnapshotCandidate.v1',
  interviewId: 'synthetic', questionId: 'q1', turnId: 't1', publicSequence: 2, revision: 1,
  language: 'JAVA', source: 'class Synthetic {}', savedAt: '2026-12-10T10:00:00.000Z' };
const reply = (data: unknown, status = 200) => new Response(JSON.stringify({ data, meta: { requestId: 'fixture' } }),
  { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
function fixture() {
  let generation = 1;
  const fetcher = vi.fn<typeof fetch>();
  const client = createInterviewClient({ captureFence: () => ({ generation, boundary: 'test' }),
    isFenceCurrent: fence => fence.generation === generation, getAccessToken: () => 'synthetic-bearer',
    refresh: vi.fn().mockResolvedValue(undefined) }, { fetcher });
  const mount = (active = true) => render(<CodeWorkspaceCandidate client={client}
    interviewId="synthetic" binding={binding} active={active} />);
  return { client, fetcher, mount, invalidate: () => { generation++; } };
}
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('isolated coding workspace', () => {
  it('does not dispatch when inactive', () => {
    const f = fixture(); f.mount(false);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it('restores the server revision and saves only the exact current turn with a conditional PUT', async () => {
    const f = fixture(); const updated = { ...snapshot, revision: 2, source: 'class Next {}' };
    f.fetcher.mockResolvedValueOnce(reply(snapshot)).mockResolvedValueOnce(reply(updated));
    f.mount();
    const editor = await screen.findByLabelText('Source code') as HTMLTextAreaElement;
    expect(editor.value).toBe(snapshot.source);
    fireEvent.change(editor, { target: { value: updated.source } });
    fireEvent.click(screen.getByRole('button', { name: 'Save code' }));
    await screen.findByText(/Saved revision 2/);
    expect(f.fetcher.mock.calls[0]?.[0]).toBe('/api/v1/interviews/synthetic/code?questionId=q1&turnId=t1&expectedSequence=2');
    expect(f.fetcher.mock.calls[1]?.[0]).toBe('/api/v1/interviews/synthetic/code');
    expect(f.fetcher.mock.calls[1]?.[1]).toMatchObject({ method: 'PUT', cache: 'no-store',
      credentials: 'omit', redirect: 'error', headers: { Authorization: 'Bearer synthetic-bearer' } });
    expect(JSON.parse(String(f.fetcher.mock.calls[1]?.[1]?.body))).toEqual({ ...binding,
      expectedRevision: 1, source: updated.source, language: 'JAVA' });
  });
  it('debounces autosave and does not retry an uncertain write until explicit reload', async () => {
    const f = fixture();
    f.fetcher.mockResolvedValueOnce(reply(snapshot)).mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce(reply({ ...snapshot, revision: 2, source: 'class Next {}' }));
    f.mount();
    const editor = await screen.findByLabelText('Source code') as HTMLTextAreaElement;
    vi.useFakeTimers();
    fireEvent.change(editor, { target: { value: 'class Next {}' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(14_999); });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByText(/Save outcome is unconfirmed/)).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
    fireEvent.click(screen.getByRole('button', { name: /Reload server version/ }));
    await screen.findByText(/Saved revision 2/);
    expect(f.fetcher).toHaveBeenCalledTimes(3);
  });
  it('rejects foreign-turn and cacheable responses and unconfirmed save echoes', async () => {
    const f = fixture();
    f.fetcher.mockResolvedValueOnce(reply({ ...snapshot, turnId: 'foreign' }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: snapshot, meta: { requestId: 'fixture' } }),
        { headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(reply({ ...snapshot, source: 'different' }));
    await expect(f.client.readCode('synthetic', binding)).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(f.client.readCode('synthetic', binding)).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(f.client.saveCode('synthetic', { ...binding, expectedRevision: 0,
      language: 'JAVA', source: snapshot.source })).rejects.toMatchObject({ kind: 'uncertain' });
  });
  it('clears source on pagehide and suppresses late responses after session invalidation', async () => {
    const f = fixture(); f.fetcher.mockResolvedValueOnce(reply(snapshot)); f.mount();
    await screen.findByLabelText('Source code');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(screen.queryByLabelText('Source code')).toBeNull();
    cleanup();
    const next = fixture();
    let resolve!: (r: Response) => void;
    next.fetcher.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    next.mount();
    await waitFor(() => expect(next.fetcher).toHaveBeenCalledTimes(1));
    next.invalidate();
    await act(async () => { resolve(reply(snapshot)); });
    expect(screen.queryByLabelText('Source code')).toBeNull();
  });
});
