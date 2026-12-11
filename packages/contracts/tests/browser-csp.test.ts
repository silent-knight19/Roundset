// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ResumeTextCandidateRequestSchema } from '../src/index.js';

describe('browser contract initialization', () => {
  it('selects Zod interpreter mode before browser schema validation', () => {
    expect(z.config().jitless).toBe(true);
    expect(ResumeTextCandidateRequestSchema.safeParse({ extractedText: 'Synthetic Java' }).success).toBe(true);
    expect(ResumeTextCandidateRequestSchema.safeParse({ extractedText: 'Synthetic Java', extra: true }).success).toBe(false);
    expect(ResumeTextCandidateRequestSchema.safeParse({ extractedText: ' ' }).success).toBe(false);
  });
});
