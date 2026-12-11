import { getDocument, PDFWorker } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url';
import { RESUME_FILE_CANDIDATE_LIMITS as L, validateExtractedResumeText } from './resumeFileBoundary';

const invalid = () => new Error('Unsupported or invalid resume document');

/** Explicit native Worker port, not PDF.js's automatic/fake-worker fallback.
 * Never invoke rendering, scripting, annotation, attachment or link APIs. */
export async function extractPdfTextCandidate(data: Uint8Array, signal: AbortSignal): Promise<string> {
  if (signal.aborted || data.byteLength < 5 || data.byteLength > L.maxFileBytes) throw invalid();
  const url = new URL(pdfWorkerUrl, location.href);
  if (url.origin !== location.origin || !['http:', 'https:'].includes(url.protocol)) throw invalid();
  const port = new Worker(url, { type: 'module', name: 'roundset-resume-pdf' });
  let worker: PDFWorker | undefined;
  let task: ReturnType<typeof getDocument> | undefined;
  const stop = () => { port.terminate(); };
  let fail: () => void = () => undefined;
  const failure = new Promise<never>((_, reject) => {
    fail = () => { stop(); reject(invalid()); };
  });
  signal.addEventListener('abort', fail, { once: true });
  port.addEventListener('error', fail, { once: true });
  port.addEventListener('messageerror', fail, { once: true });
  const parse = async () => {
    worker = PDFWorker.create({ port, verbosity: 0 });
    task = getDocument({
      data, worker, verbosity: 0, stopAtErrors: true, enableXfa: false,
      disableWorkerRendering: true, disableFontFace: true, useSystemFonts: false,
      useWorkerFetch: false, useWasm: false, isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false, disableRange: true, disableStream: true, disableAutoFetch: true,
    });
    const pdf = await task.promise;
    if (signal.aborted || !Number.isSafeInteger(pdf.numPages) || pdf.numPages < 1 ||
        pdf.numPages > L.maxPdfPages || pdf.isPureXfa || (await pdf.getPermissions()) !== null)
      throw invalid();
    let text = '', items = 0;
    for (let index = 1; index <= pdf.numPages; index++) {
      if (signal.aborted) throw invalid();
      const page = await pdf.getPage(index);
      const reader = page.streamTextContent().getReader();
      try {
        for (;;) {
          const result = await reader.read();
          if (signal.aborted) throw invalid();
          if (result.done) break;
          for (const item of result.value.items) {
            if (++items > 12000) throw invalid();
            if ('str' in item) {
              if (typeof item.str !== 'string' || text.length + item.str.length + 1 > 12000)
                throw invalid();
              text += item.str + (item.hasEOL ? '\n' : ' ');
            }
          }
        }
      } finally {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
        page.cleanup();
      }
      text += '\n';
      if (text.length > 12000) throw invalid();
    }
    return validateExtractedResumeText(text.trim());
  };
  try { return await Promise.race([parse(), failure]); }
  finally {
    signal.removeEventListener('abort', fail);
    port.removeEventListener('error', fail);
    port.removeEventListener('messageerror', fail);
    // Destruction can wait on an unresponsive parser. Never delay hard
    // termination or leak a rejection from the best-effort cleanup promise.
    if (task) void task.destroy().catch(() => undefined);
    try { worker?.destroy(); } finally { stop(); }
  }
}
