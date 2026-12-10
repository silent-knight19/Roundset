// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { GetPremiumReportCandidateResponseSchema, type PremiumReportCandidateData } from '@roundset/contracts';
import { PremiumReportPanel } from '../components/interview/PremiumReportPanel';
import { createInterviewClient } from '../lib/interview/interviewClient';

const at = '2026-12-10T10:00:00.000Z';
const report: PremiumReportCandidateData = {
  schemaVersion: 'PremiumReportCandidate.v1', interviewId: 'synthetic', completedAt: at,
  overallScore: 7.5, scoringPolicy: 'MAIN_QUESTIONS_WITH_FOLLOW_UP_EVIDENCE',
  transcript: [{ questionId: 'q1', turnId: 't1', parentQuestionId: null, scoredQuestionId: 'q1',
    question: 'How would you make a retried mutation idempotent?', askedAt: at, answer: 'Synthetic answer <script>',
    answeredAt: at, annotations: [{ criterion: 'correctness', quote: 'Synthetic answer' }] }],
  scores: [{ questionId: 'q1', score: 7.5, modelAnswer: 'Use a unique key', modelAnswerSource: 'RESTRICTED_REFERENCE_V1',
    criteria: [{ criterion: 'correctness', requirement: 'Describe the idempotency key and races.', score: 7.5, maxScore: 10,
      improvement: 'Explain concurrent retries', evidence: [{ turnId: 't1', quote: 'Synthetic answer' }] }] }],
};
const envelope = { data: report, meta: { requestId: 'synthetic-request' } };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const denied = (code: string, status: number) => json({ error: { code, message: 'Private detail not shown', requestId: 'request' } }, status);
function fixture() {
  let generation = 1;
  const fetcher = vi.fn<typeof fetch>();
  const client = createInterviewClient({ captureFence: () => ({ generation, boundary: 'test' }),
    isFenceCurrent: fence => fence.generation === generation, getAccessToken: () => 'synthetic-bearer',
    refresh: vi.fn().mockResolvedValue(undefined) }, { fetcher });
  return { client, fetcher, invalidate: () => { generation++; } };
}
function mount(client: ReturnType<typeof createInterviewClient>) {
  return render(<MemoryRouter><PremiumReportPanel client={client} id="synthetic" overallScore={7.5} /></MemoryRouter>);
}
const open = () => fireEvent.click(screen.getByRole('button', { name: 'Check detailed report access' }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('premium report candidate', () => {
  it('rejects cross-turn evidence, score drift and unexpected private fields at the shared contract', () => {
    expect(GetPremiumReportCandidateResponseSchema.safeParse(envelope).success).toBe(true);
    expect(GetPremiumReportCandidateResponseSchema.safeParse({ ...envelope, data: { ...report, overallScore: 10 } }).success).toBe(false);
    expect(GetPremiumReportCandidateResponseSchema.safeParse({ ...envelope, data: { ...report, userId: 'private' } }).success).toBe(false);
    const bad = structuredClone(report);
    bad.scores[0]!.criteria[0]!.evidence[0]!.turnId = 'foreign-turn';
    expect(GetPremiumReportCandidateResponseSchema.safeParse({ ...envelope, data: bad }).success).toBe(false);
  });
  it('shows the paywall only after server denial; rechecks access and renders literal text after upgrade', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(denied('PREMIUM_REQUIRED', 403)).mockResolvedValueOnce(json(envelope));
    mount(client);
    expect(fetcher).not.toHaveBeenCalled();
    open();
    expect(await screen.findByText(/Premium access is required/)).toBeTruthy();
    expect(screen.queryByText('Use a unique key')).toBeNull();
    expect(screen.queryByText('Private detail not shown')).toBeNull();
    open();
    expect(await screen.findByText('Use a unique key')).toBeTruthy();
    expect(screen.getByText('Synthetic answer <script>')).toBeTruthy();
    expect(screen.getByText(/Explain concurrent retries/)).toBeTruthy();
    expect(fetcher.mock.calls[1]?.[0]).toBe('/api/v1/interviews/synthetic/report');
    expect(fetcher.mock.calls[1]?.[1]).toMatchObject({ cache: 'no-store', redirect: 'error', credentials: 'omit',
      headers: { Authorization: 'Bearer synthetic-bearer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hide report' }));
    expect(screen.queryByText('Use a unique key')).toBeNull();
  });
  it('rechecks entitlement on PDF download and hides previously displayed details after denial', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(json(envelope)).mockResolvedValueOnce(denied('PREMIUM_REQUIRED', 403));
    mount(client); open();
    fireEvent.click(await screen.findByRole('button', { name: 'Download PDF' }));
    expect(await screen.findByText(/Premium access is required/)).toBeTruthy();
    expect(screen.queryByText('Use a unique key')).toBeNull();
    expect(fetcher.mock.calls[1]?.[0]).toBe('/api/v1/interviews/synthetic/report.pdf');
    expect(fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer synthetic-bearer', Accept: 'application/pdf' });
  });
  it('downloads only bounded PDF responses and releases the browser URL on unmount', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(json(envelope)).mockResolvedValueOnce(new Response('%PDF-1.4\n%%EOF\n',
      { headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' } }));
    const create = vi.fn(() => 'blob:synthetic');
    const revoke = vi.fn();
    const originalUrl = URL;
    class TestUrl extends originalUrl {}
    Object.assign(TestUrl, { createObjectURL: create, revokeObjectURL: revoke });
    vi.stubGlobal('URL', TestUrl);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { unmount } = mount(client); open();
    fireEvent.click(await screen.findByRole('button', { name: 'Download PDF' }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(create).toHaveBeenCalledTimes(1);
    unmount();
    expect(revoke).toHaveBeenCalledWith('blob:synthetic');
  });
  it('rejects malformed, wrong interview, non-PDF and oversized responses', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(json({ ...envelope, data: { ...report, interviewId: 'another' } }))
      .mockResolvedValueOnce(new Response('not a pdf', { headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' } }))
      .mockResolvedValueOnce(new Response('x', { headers: { 'Content-Type': 'application/pdf', 'Content-Length': '2000001', 'Cache-Control': 'no-store' } }));
    await expect(client.report('synthetic')).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(client.reportPdf('synthetic')).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(client.reportPdf('synthetic')).rejects.toMatchObject({ kind: 'unavailable' });
  });
  it('does not render late private replies after session invalidation or pagehide', async () => {
    const { client, fetcher, invalidate } = fixture();
    let resolve!: (r: Response) => void;
    fetcher.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    mount(client); open();
    invalidate();
    await act(async () => { resolve(json(envelope)); });
    expect(screen.queryByText('Use a unique key')).toBeNull();
    cleanup();
    const next = fixture();
    next.fetcher.mockResolvedValueOnce(json(envelope));
    mount(next.client); open();
    expect(await screen.findByText('Use a unique key')).toBeTruthy();
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(screen.queryByText('Use a unique key')).toBeNull();
  });
  it('shows an honest unavailable state for legacy aggregate-only records', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(denied('REPORT_UNAVAILABLE', 409));
    mount(client); open();
    expect(await screen.findByText(/No detailed evaluation was stored/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Download PDF' })).toBeNull();
  });
});
