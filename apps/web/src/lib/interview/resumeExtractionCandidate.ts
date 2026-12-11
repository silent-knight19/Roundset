import { identifyResumeFile, validateExtractedResumeText, RESUME_FILE_CANDIDATE_LIMITS as L } from './resumeFileBoundary';

const invalid = () => new Error('Resume extraction unavailable');

async function readDocx(data: ArrayBuffer, signal: AbortSignal, expired: () => boolean): Promise<string> {
  if (expired()) throw invalid();
  const { extractDocxTextCandidate } = await import('./resumeDocxXmlCandidate');
  if (expired()) throw invalid();
  const worker = new Worker(new URL('./resumeDocx.worker.ts', import.meta.url), { type: 'module', name: 'roundset-resume-docx' });
  try {
    return await new Promise<string>((resolve, reject) => {
      const abort = () => reject(invalid());
      signal.addEventListener('abort', abort, { once: true });
      const finish = () => signal.removeEventListener('abort', abort);
      worker.onmessage = event => {
        finish();
        try {
          const value: unknown = event.data;
          if (expired() || !value || typeof value !== 'object' ||
              Object.keys(value).length !== 2 || !('kind' in value) || value.kind !== 'ok' ||
              !('parts' in value)) throw invalid();
          resolve(extractDocxTextCandidate(value.parts));
        } catch { reject(invalid()); }
      };
      worker.onerror = event => { event.preventDefault(); finish(); reject(invalid()); };
      worker.onmessageerror = () => { finish(); reject(invalid()); };
      try { worker.postMessage(data, [data]); }
      catch { finish(); reject(invalid()); }
    });
  } finally {
    worker.onmessage = null; worker.onerror = null; worker.onmessageerror = null;
    worker.terminate();
  }
}

/** One absolute deadline includes file read, module loading and parsing.
 * Caller owns the session fence; no HTTP, cache or persistence occurs here. */
export async function extractResumeCandidate(file: File, outer: AbortSignal): Promise<string> {
  if (outer.aborted || file.size > L.maxFileBytes || file.size < 5) throw invalid();
  const deadlineAt = performance.now() + L.deadlineMs;
  const controller = new AbortController();
  const expired = () => controller.signal.aborted || performance.now() >= deadlineAt;
  const cancel = () => controller.abort();
  const timeout = setTimeout(cancel, L.deadlineMs);
  outer.addEventListener('abort', cancel, { once: true });
  let rejectAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = () => reject(invalid()); });
  controller.signal.addEventListener('abort', rejectAbort, { once: true });
  const work = async () => {
    const data = await file.arrayBuffer();
    if (expired() || data.byteLength !== file.size) throw invalid();
    const kind = identifyResumeFile(file, new Uint8Array(data, 0, Math.min(5, data.byteLength)));
    if (kind === 'DOCX') return readDocx(data, controller.signal, expired);
    const { extractPdfTextCandidate } = await import('./resumePdfCandidate');
    if (expired()) throw invalid();
    return extractPdfTextCandidate(new Uint8Array(data), controller.signal);
  };
  try {
    const result = await Promise.race([work(), aborted]);
    // A delayed timer cannot permit a late result after synchronous XML
    // parsing or a suspended browser tab resumes.
    if (expired()) throw invalid();
    return validateExtractedResumeText(result);
  } catch { throw invalid(); }
  finally {
    clearTimeout(timeout);
    outer.removeEventListener('abort', cancel);
    controller.abort();
    controller.signal.removeEventListener('abort', rejectAbort);
  }
}
