import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, chmod, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadReplayCursor, saveReplayCursor } from '../src/scripts/replay-cursor-file.js';

describe('isolated replay scheduling hint', () => {
  it('persists a valid cursor privately, resets and rejects malformed, linked or broad-access files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roundset-replay-test-'));
    const file = join(dir, 'cursor'), link = join(dir, 'link');
    try {
      expect(await loadReplayCursor(file)).toBeNull();
      const cursor = { absoluteExpiresAt: new Date().toISOString(), sessionId: randomUUID() };
      await saveReplayCursor(file, cursor);
      expect(await loadReplayCursor(file)).toEqual(cursor);
      await symlink(file, link);
      await expect(loadReplayCursor(link)).rejects.toThrow();
      await chmod(file, 0o644);
      await expect(loadReplayCursor(file)).rejects.toThrow();
      await saveReplayCursor(file, null);
      expect(await loadReplayCursor(file)).toBeNull();
      await writeFile(file, '{"sessionId":"invalid"}');
      await expect(loadReplayCursor(file)).rejects.toThrow();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
