import { ResumeTextCandidateRequestSchema } from '@roundset/contracts';

export const RESUME_FILE_CANDIDATE_LIMITS = Object.freeze({
  maxFileBytes: 2 * 1024 * 1024, maxPdfPages: 10, maxZipEntries: 128,
  maxXmlBytes: 512 * 1024, maxDeclaredZipBytes: 8 * 1024 * 1024,
  maxCompressionRatio: 100, deadlineMs: 8000,
} as const);

export type ResumeFileKind = 'PDF' | 'DOCX';
type FileHeader = { name: string; type: string; size: number };
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function invalid(): never { throw new Error('Unsupported or invalid resume document'); }

/** Admission only: matching a signature does not establish document validity.
 * No file bytes leave the browser in this boundary. */
export function identifyResumeFile(file: FileHeader, header: Uint8Array): ResumeFileKind {
  if (!Number.isSafeInteger(file.size) || file.size < 5 ||
      file.size > RESUME_FILE_CANDIDATE_LIMITS.maxFileBytes ||
      file.name.length > 255 || file.name.length === 0 ||
      /[\\/]/.test(file.name) || file.name.includes(String.fromCharCode(0))) invalid();
  const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
  const pdf = header.length >= 5 && header[0] === 0x25 && header[1] === 0x50 &&
    header[2] === 0x44 && header[3] === 0x46 && header[4] === 0x2d;
  const zip = header.length >= 4 && header[0] === 0x50 && header[1] === 0x4b &&
    header[2] === 0x03 && header[3] === 0x04;
  if (extension === '.pdf' && pdf && ['', 'application/pdf', 'application/octet-stream'].includes(file.type)) return 'PDF';
  if (extension === '.docx' && zip && ['', DOCX_MIME, 'application/octet-stream'].includes(file.type)) return 'DOCX';
  return invalid();
}

/** Only checked plain text can be passed to the existing user review flow.
 * No sanitization by truncation, HTML interpretation or hidden-character repair. */
export function validateExtractedResumeText(raw: unknown): string {
  const parsed = ResumeTextCandidateRequestSchema.safeParse({ extractedText: raw });
  if (!parsed.success) return invalid();
  return parsed.data.extractedText;
}
