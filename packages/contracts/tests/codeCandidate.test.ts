import { describe, expect, it } from 'vitest';
import { CODE_CANDIDATE_LIMITS, SaveCodeCandidateSchema } from '../src/interview/codeCandidate.js';

const input = { questionId: 'q1', turnId: 't1', expectedSequence: 1,
  expectedRevision: 0, language: 'JAVA', source: '' };
const accepts = (source: string) => SaveCodeCandidateSchema.safeParse({ ...input, source }).success;

describe('coding snapshot source encoding', () => {
  it('rejects null characters and isolated surrogate code units', () => {
    expect(accepts('a' + String.fromCharCode(0) + 'b')).toBe(false);
    expect(accepts(String.fromCharCode(0xd800))).toBe(false);
    expect(accepts(String.fromCharCode(0xdfff))).toBe(false);
  });
  it('preserves ordinary code, line breaks and valid Unicode', () => {
    expect(accepts('')).toBe(true);
    expect(accepts('class Main {\n\t// café 😀\n}')).toBe(true);
  });
  it('enforces independent character and byte bounds', () => {
    expect(accepts('x'.repeat(CODE_CANDIDATE_LIMITS.maxCharacters))).toBe(true);
    expect(accepts('x'.repeat(CODE_CANDIDATE_LIMITS.maxCharacters + 1))).toBe(false);
    expect(accepts('界'.repeat(11000))).toBe(false);
  });
});
