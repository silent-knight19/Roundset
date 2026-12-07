/* global process, console */
import { it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
it('D-08 lockfile matches npm-generated workspace classification without changing package pins', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'roundset-voice-lock-'));
  try {
    for (const file of ['package.json', 'package-lock.json', 'apps/web/package.json', 'apps/api/package.json', 'packages/contracts/package.json']) {
      const dest = join(tmp, file);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(root, file), dest);
    }
    const original = readFileSync(join(tmp, 'package-lock.json'), 'utf8');
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--package-lock-only', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'], {
      cwd: tmp, timeout: 30000, stdio: 'pipe',
    });
    const generated = readFileSync(join(tmp, 'package-lock.json'), 'utf8');
    const before = JSON.parse(original), after = JSON.parse(generated);
    if (generated !== original) {
      // Log only public dependency metadata, never credentials or environment values.
      const changed = Object.keys(after.packages).filter(k => JSON.stringify(after.packages[k]) !== JSON.stringify(before.packages[k]));
      const removed = Object.keys(before.packages).filter(k => !(k in after.packages));
      const gitBlob = execFileSync('git', ['hash-object', join(tmp, 'package-lock.json')], { encoding: 'utf8' }).trim();
      console.log('ROUNDSET_NPM_GENERATED_LOCK_SHA256=' + createHash('sha256').update(generated).digest('hex'));
      console.log('ROUNDSET_NPM_GENERATED_LOCK_BLOB=' + gitBlob);
      console.log('ROUNDSET_NPM_GENERATED_LOCK_NPM=' + execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim());
      console.log('ROUNDSET_NPM_GENERATED_LOCK_DELTA=' + JSON.stringify({ changed: changed.map(k => [k, after.packages[k]]), removed, order: Object.keys(after.packages), top: Object.fromEntries(Object.entries(after).filter(([k]) => k !== 'packages')) }));
    }
    expect(generated === original, 'Commit the actual npm-generated lockfile; manifest-only classification is incomplete').toBe(true);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}, 45000);
