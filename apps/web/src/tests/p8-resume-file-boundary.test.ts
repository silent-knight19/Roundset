import { describe, expect, it } from 'vitest';
import { identifyResumeFile, validateExtractedResumeText, RESUME_FILE_CANDIDATE_LIMITS as L } from '../lib/interview/resumeFileBoundary';

const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0]);
const file = { name: 'synthetic.pdf', type: 'application/pdf', size: 100 };
describe('resume file candidate admission (not document parsing)', () => {
  it('requires compatible extension, declared MIME and signature', () => {
    expect(identifyResumeFile(file, pdf)).toBe('PDF');
    expect(identifyResumeFile({ ...file, name: 'synthetic.DOCX', type: '' }, zip)).toBe('DOCX');
    expect(() => identifyResumeFile(file, zip)).toThrow();
    expect(() => identifyResumeFile({ ...file, name: 'synthetic.exe' }, pdf)).toThrow();
    expect(() => identifyResumeFile({ ...file, type: 'text/html' }, pdf)).toThrow();
    expect(() => identifyResumeFile({ ...file, name: 'synthetic.docm', type: '' }, zip)).toThrow();
    expect(() => identifyResumeFile(file, pdf.slice(0, 4))).toThrow();
  });
  it('rejects oversized, invalid-size and path-like filenames', () => {
    for (const size of [0, -1, 4, NaN, Infinity, 10.5, L.maxFileBytes + 1]) {
      expect(() => identifyResumeFile({ ...file, size }, pdf)).toThrow();
    }
    expect(() => identifyResumeFile({ ...file, name: '../synthetic.pdf' }, pdf)).toThrow();
    expect(() => identifyResumeFile({ ...file, name: 'x'.repeat(256) + '.pdf' }, pdf)).toThrow();
  });
  it('preserves plain text exactly and rejects invalid or over-limit output', () => {
    const plain = 'Synthetic JavaScript résumé\n<b>Literal text</b>';
    expect(validateExtractedResumeText(plain)).toBe(plain);
    for (const invalid of ['', ' ', 12, null, 'x'.repeat(12001), '界'.repeat(11000), String.fromCharCode(0), '\uD800']) {
      expect(() => validateExtractedResumeText(invalid)).toThrow();
    }
  });
});
