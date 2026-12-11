// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInterviewClient } from '../lib/interview/interviewClient';
import { PersonalizationWorkspaceCandidate } from '../components/interview/PersonalizationWorkspaceCandidate';

const { extract } = vi.hoisted(() => ({ extract: vi.fn<(file: File, signal: AbortSignal) => Promise<string>>() }));
vi.mock('../lib/interview/resumeExtractionCandidate', () => ({ extractResumeCandidate: extract }));

const resume = { schemaVersion: 'ResumeTextCandidate.v1', detectedSkills: ['NODE_JS'],
  reviewRequired: true, evidenceType: 'KEYWORD_MENTION_ONLY' };
const jd = { schemaVersion: 'JdCandidate.v1', role: 'backend_engineer', track: 'node_ts',
  mentionedSkills: ['NODE_JS', 'REDIS'], matchingSkills: ['NODE_JS'], unconfirmedSkills: ['REDIS'],
  topics: ['api_design', 'concurrency', 'caching', 'testing'].map(topic => ({ topic, weight: 25 })),
  reviewRequired: true, method: 'KEYWORD_PRACTICE_SUGGESTION' };
const repository = { schemaVersion: 'RepositoryCandidate.v1', owner: 'synthetic', repository: 'fixture',
  commit: 'a'.repeat(40), files: [{ path: 'README.md', detectedSkills: ['REDIS'] }],
  detectedSkills: ['REDIS'], method: 'BOUNDED_PUBLIC_TEXT_MENTIONS', reviewRequired: true, execution: 'NOT_EXECUTED' };
const reply = (data: unknown) => new Response(JSON.stringify({ data, meta: { requestId: 'fixture' } }),
  { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
function fixture() {
  let generation = 1;
  const fetcher = vi.fn<typeof fetch>();
  const client = createInterviewClient({ captureFence: () => ({ generation, boundary: 'test' }),
    isFenceCurrent: fence => fence.generation === generation, getAccessToken: () => 'synthetic-bearer',
    refresh: vi.fn().mockResolvedValue(undefined) }, { fetcher });
  const mount = (active = true) => render(<PersonalizationWorkspaceCandidate client={client} active={active} />);
  return { client, fetcher, mount, invalidate: () => { generation++; } };
}
afterEach(() => { cleanup(); extract.mockReset(); });
describe('personalization preview', () => {
  it('extracts locally, requires a separate submit action and clears source on pagehide', async () => {
    const f = fixture(); extract.mockResolvedValue('Synthetic JavaScript');
    f.mount();
    const input = screen.getByLabelText(/Resume document/);
    fireEvent.change(input, { target: { files: [new File(['%PDF-'], 'synthetic.pdf')] } });
    await waitFor(() => expect((screen.getByLabelText('Extracted resume text') as HTMLTextAreaElement).value).toBe('Synthetic JavaScript'));
    expect(f.fetcher).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect((screen.getByLabelText('Extracted resume text') as HTMLTextAreaElement).value).toBe('');
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it('cancels local extraction and never restores a late result', async () => {
    const f = fixture();
    let resolve!: (value: string) => void;
    extract.mockReturnValue(new Promise(r => { resolve = r; }));
    f.mount();
    fireEvent.change(screen.getByLabelText(/Resume document/), { target: { files: [new File(['%PDF-'], 'synthetic.pdf')] } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel extraction' }));
    expect(extract.mock.calls[0]?.[1].aborted).toBe(true);
    await act(async () => { resolve('late private text'); });
    expect((screen.getByLabelText('Extracted resume text') as HTMLTextAreaElement).value).toBe('');
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it('requires reviewed skills and weights totaling 100 before confirming a preview', async () => {
    const f = fixture(); f.fetcher.mockResolvedValueOnce(reply(resume)).mockResolvedValueOnce(reply(jd));
    f.mount();
    fireEvent.change(screen.getByLabelText('Extracted resume text'), { target: { value: 'Node.js' } });
    fireEvent.click(screen.getByRole('button', { name: 'Detect skill mentions' }));
    await waitFor(() => expect((screen.getByLabelText('Node.js') as HTMLInputElement).checked).toBe(true));
    expect((screen.getByLabelText('Extracted resume text') as HTMLTextAreaElement).value).toBe('');
    fireEvent.change(screen.getByLabelText('Job description'), { target: { value: 'Node.js and Redis' } });
    const suggest = screen.getByRole('button', { name: 'Suggest practice topics' }) as HTMLButtonElement;
    expect(suggest.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('I reviewed the selected skills.'));
    fireEvent.click(suggest);
    await screen.findByText('Total weight: 100%');
    expect(f.fetcher.mock.calls[1]?.[0]).toBe('/api/v1/personalization/jd');
    expect(f.fetcher.mock.calls[1]?.[1]).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error',
      cache: 'no-store', headers: { Authorization: 'Bearer synthetic-bearer' } });
    fireEvent.change(screen.getByLabelText('Api design weight'), { target: { value: '40' } });
    expect((screen.getByRole('button', { name: 'Confirm preview weights' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Caching weight'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm preview weights' }));
    expect(screen.getByText(/No interview has been created/)).toBeTruthy();
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    f.fetcher.mockResolvedValueOnce(reply({ schemaVersion: 'PersonalizedPlanCandidate.v1',
      role: 'backend_engineer', track: 'node_ts', confirmed: true, reviewedSkills: ['NODE_JS'],
      topics: [{ topic: 'api_design', weight: 40 }, { topic: 'concurrency', weight: 25 },
        { topic: 'caching', weight: 10 }, { topic: 'testing', weight: 25 }],
      slots: [{ ordinal: 1, topic: 'api_design' }, { ordinal: 2, topic: 'concurrency' }, { ordinal: 3, topic: 'testing' }],
      durationMinutes: 15, method: 'REVIEWED_WEIGHT_ALLOCATION', previewOnly: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate interview plan preview' }));
    await screen.findByLabelText('Personalized plan preview');
    expect(f.fetcher.mock.calls[2]?.[0]).toBe('/api/v1/personalization/plan');
    expect(JSON.parse(String(f.fetcher.mock.calls[2]?.[1]?.body))).toEqual({
      role: 'backend_engineer', track: 'node_ts', confirmed: true, reviewedSkills: ['NODE_JS'],
      topics: [{ topic: 'api_design', weight: 40 }, { topic: 'concurrency', weight: 25 },
        { topic: 'caching', weight: 10 }, { topic: 'testing', weight: 25 }],
    });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(screen.queryByLabelText('Personalized plan preview')).toBeNull();
  });
  it('renders only bounded repository summaries and requires separate skill confirmation', async () => {
    const f = fixture(); f.fetcher.mockResolvedValueOnce(reply(repository)); f.mount();
    fireEvent.change(screen.getByLabelText('GitHub owner'), { target: { value: 'synthetic' } });
    fireEvent.change(screen.getByLabelText('Repository name'), { target: { value: 'fixture' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview public repository' }));
    await screen.findByText(/No code executed/);
    fireEvent.click(screen.getByRole('button', { name: 'Add mentions for review' }));
    expect((screen.getByLabelText('Redis') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('I reviewed the selected skills.') as HTMLInputElement).checked).toBe(false);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(screen.queryByText(/No code executed/)).toBeNull();
    expect((screen.getByLabelText('GitHub owner') as HTMLInputElement).value).toBe('');
  });
  it('rejects missing premium authority, mismatched response and stale sessions', async () => {
    const f = fixture(); f.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { code: 'PREMIUM_REQUIRED', message: 'private detail', requestId: 'fixture' },
    }), { status: 403, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }));
    f.mount();
    fireEvent.change(screen.getByLabelText('Extracted resume text'), { target: { value: 'Redis' } });
    fireEvent.click(screen.getByRole('button', { name: 'Detect skill mentions' }));
    await screen.findByText('Premium access is required.');
    expect(screen.queryByText('private detail')).toBeNull();
    f.fetcher.mockResolvedValueOnce(reply({ ...repository, owner: 'another' }));
    await expect(f.client.repositoryPreview({ owner: 'synthetic', repository: 'fixture' })).rejects.toMatchObject({ kind: 'unavailable' });
    f.invalidate();
    await expect(f.client.resumePreview('Redis')).rejects.toMatchObject({ kind: 'stale' });
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  });
});
