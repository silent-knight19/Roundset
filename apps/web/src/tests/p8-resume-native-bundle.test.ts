// @vitest-environment node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('separate native document worker build', () => {
  it('bundles the actual PDF and DOCX worker assets without changing production output', async () => {
    const script = fileURLToPath(new URL('../../scripts/p8-browser-resume-rehearsal.mjs', import.meta.url));
    const result = await promisify(execFile)(process.execPath, [script, '--build-only'],
      { timeout: 110000, maxBuffer: 1024 * 1024 });
    expect(result.stdout).toContain('ROUNDSET_P8_BROWSER_BUILD={"passed":true,');
  }, 120000);
});
