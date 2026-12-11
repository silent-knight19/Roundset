// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractResumeCandidate } from '../lib/interview/resumeExtractionCandidate';

const { pdf } = vi.hoisted(() => ({ pdf: vi.fn<(bytes: Uint8Array, signal: AbortSignal) => Promise<string>>() }));
vi.mock('../lib/interview/resumePdfCandidate', () => ({ extractPdfTextCandidate: pdf }));

function fixture(name: string, signature: number[]) {
  const bytes = new Uint8Array(signature);
  const file = new File([bytes], name);
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer.slice(0) });
  return file;
}
afterEach(() => { vi.useRealTimers(); pdf.mockReset(); vi.unstubAllGlobals(); });
describe('resume extraction lifetime and input boundary', () => {
  it('passes only bounded matching bytes and returns validated text', async () => {
    pdf.mockResolvedValue('Synthetic Java');
    const file = fixture('resume.pdf', [37, 80, 68, 70, 45]);
    await expect(extractResumeCandidate(file, new AbortController().signal)).resolves.toBe('Synthetic Java');
    expect(pdf).toHaveBeenCalledOnce();
    expect(pdf.mock.calls[0]?.[0]).toEqual(new Uint8Array([37, 80, 68, 70, 45]));
  });
  it('rejects mismatch before loading parser and invalid output after parsing', async () => {
    await expect(extractResumeCandidate(fixture('resume.pdf', [80, 75, 3, 4, 0]), new AbortController().signal)).rejects.toThrow();
    expect(pdf).not.toHaveBeenCalled();
    pdf.mockResolvedValue('x'.repeat(12001));
    await expect(extractResumeCandidate(fixture('resume.pdf', [37, 80, 68, 70, 45]), new AbortController().signal)).rejects.toThrow();
  });
  it('times out a hanging parser and aborts its signal', async () => {
    vi.useFakeTimers();
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    pdf.mockImplementation(() => { ready(); return new Promise(() => {}); });
    const promise = extractResumeCandidate(fixture('resume.pdf', [37, 80, 68, 70, 45]), new AbortController().signal);
    const rejected = expect(promise).rejects.toThrow('Resume extraction unavailable');
    await started;
    await vi.advanceTimersByTimeAsync(8000);
    await rejected;
    expect(pdf.mock.calls[0]?.[1].aborted).toBe(true);
  });
  it('rejects a late parser result even before a delayed timeout callback runs', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      pdf.mockImplementation(async () => { clock.mockReturnValue(8001); return 'Late synthetic text'; });
      await expect(extractResumeCandidate(fixture('resume.pdf', [37, 80, 68, 70, 45]), new AbortController().signal))
        .rejects.toThrow('Resume extraction unavailable');
    } finally { clock.mockRestore(); }
  });
  it('terminates a DOCX worker on cancellation and ignores late output', async () => {
    const terminate = vi.fn(), postMessage = vi.fn();
    const stub = { onmessage: null, onerror: null, onmessageerror: null, terminate, postMessage };
    vi.stubGlobal('Worker', class { constructor() { return stub; } });
    const controller = new AbortController();
    const promise = extractResumeCandidate(fixture('resume.docx', [80, 75, 3, 4, 0]), controller.signal);
    const rejected = expect(promise).rejects.toThrow();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
    controller.abort();
    await rejected;
    expect(terminate).toHaveBeenCalledOnce();
    expect(stub.onmessage).toBeNull();
  });
});
