import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RepositoryLiveCandidate, RepositoryRequestBudget, REPOSITORY_LIVE_LIMITS as B } from '../src/modules/personalization/repositoryLiveCandidate.js';
import type { PersonalizationSkill } from '@roundset/contracts';

const input = { owner: 'synthetic', repository: 'fixture' };
const root = 'https://api.github.com/repos/synthetic/fixture';
const commit = 'a'.repeat(40), tree = 'b'.repeat(40);
const source = 'Redis synthetic-private-marker';
const bytes = Buffer.from(source);
const digest = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
const identity = { id: 123, private: false, visibility: 'public', full_name: 'synthetic/fixture' };
const entry = { path: 'README.md', mode: '100644', type: 'blob', sha: digest, size: bytes.length };
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data),
  { status, headers: { 'Content-Type': 'application/json' } });
const detector = (text: string): PersonalizationSkill[] => text.includes('Redis') ? ['REDIS'] : [];
function transport() {
  return vi.fn(async (url: string, _init: RequestInit) => {
    if (url === root) return reply(identity);
    if (url === root + '/commits?per_page=1') return reply([{ sha: commit, commit: { tree: { sha: tree } } }]);
    if (url === root + '/git/trees/' + tree + '?recursive=1') return reply({ sha: tree, truncated: false, tree: [entry] });
    if (url === root + '/git/blobs/' + digest) return reply({ sha: digest, size: bytes.length,
      encoding: 'base64', content: bytes.toString('base64') });
    throw new Error('Unexpected synthetic URL');
  });
}
const instances: RepositoryLiveCandidate[] = [];
function scanner(t: ReturnType<typeof transport>, budget?: RepositoryRequestBudget) {
  const value = RepositoryLiveCandidate.createProtocolFixture(t, detector, budget);
  instances.push(value);
  return value;
}
afterEach(() => { for (const s of instances.splice(0)) s.clear(); vi.useRealTimers(); vi.unstubAllEnvs(); });
describe('bounded public Git tree protocol and cache', () => {
  it('retrieves only exact commit tree blobs, verifies content and caches structured output after public revalidation', async () => {
    const t = transport(), s = scanner(t);
    const result = await s.scan(input);
    expect(result).toMatchObject({ commit, detectedSkills: ['REDIS'], files: [{ path: 'README.md', detectedSkills: ['REDIS'] }] });
    expect(JSON.stringify(result)).not.toContain(source);
    expect(t.mock.calls.map(([url]) => url)).toEqual([root, root + '/commits?per_page=1',
      root + '/git/trees/' + tree + '?recursive=1', root + '/git/blobs/' + digest, root]);
    for (const [,init] of t.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store' });
      expect(new Headers(init.headers).has('Authorization')).toBe(false);
    }
    result.detectedSkills.length = 0;
    expect((await s.scan(input)).detectedSkills).toEqual(['REDIS']);
    expect(t.mock.calls.slice(5).map(([url]) => url)).toEqual([root, root + '/commits?per_page=1', root]);
    t.mockResolvedValueOnce(reply({ ...identity, private: true, visibility: 'private' }));
    await expect(s.scan(input)).rejects.toMatchObject({ statusCode: 503 });
    expect(t).toHaveBeenCalledTimes(9);
    // A public → unavailable → public transition must rebuild, not reuse the
    // old cached summary even when the commit SHA is unchanged.
    expect((await s.scan(input)).detectedSkills).toEqual(['REDIS']);
    expect(t.mock.calls.slice(9).map(([url]) => url)).toEqual([root, root + '/commits?per_page=1',
      root + '/git/trees/' + tree + '?recursive=1', root + '/git/blobs/' + digest, root]);
  });
  it('cancels late response bodies when an injected transport ignores abort', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    let resolve!: (response: Response) => void;
    const t = transport().mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }));
    const pending = scanner(t).scan(input);
    const denied = expect(pending).rejects.toMatchObject({ statusCode: 503 });
    await vi.advanceTimersByTimeAsync(8000);
    await denied;
    const body = new ReadableStream<Uint8Array>({ cancel });
    resolve(new Response(body, { headers: { 'Content-Type': 'application/json' } }));
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledOnce();
    expect(t).toHaveBeenCalledTimes(1);
  });
  it('rejects symlinks, submodules, executable files, duplicate/truncated trees and unsafe parents before requesting blobs', async () => {
    for (const listing of [
      { sha: tree, truncated: true, tree: [entry] },
      { sha: tree, truncated: false, tree: [{ ...entry, mode: '120000' }] },
      { sha: tree, truncated: false, tree: [{ ...entry, mode: '160000', type: 'commit' }] },
      { sha: tree, truncated: false, tree: [{ ...entry, mode: '100755' }] },
      { sha: tree, truncated: false, tree: [entry, entry] },
      { sha: tree, truncated: false, tree: [{ ...entry, path: 'src/index.ts' }] },
      { sha: tree, truncated: false, tree: [{ ...entry, size: 12001 }] },
    ]) {
      const t = transport().mockResolvedValueOnce(reply(identity))
        .mockResolvedValueOnce(reply([{ sha: commit, commit: { tree: { sha: tree } } }]))
        .mockResolvedValueOnce(reply(listing));
      await expect(scanner(t).scan(input)).rejects.toMatchObject({ statusCode: 503 });
      expect(t).toHaveBeenCalledTimes(3);
    }
  });
  it('rejects blob tampering and repository identity changes during a scan', async () => {
    const prep = () => transport().mockResolvedValueOnce(reply(identity))
      .mockResolvedValueOnce(reply([{ sha: commit, commit: { tree: { sha: tree } } }]))
      .mockResolvedValueOnce(reply({ sha: tree, truncated: false, tree: [entry] }));
    const altered = prep().mockResolvedValueOnce(reply({ sha: digest, size: bytes.length,
      encoding: 'base64', content: Buffer.alloc(bytes.length, 65).toString('base64') }));
    await expect(scanner(altered).scan(input)).rejects.toMatchObject({ statusCode: 503 });
    expect(altered).toHaveBeenCalledTimes(4);
    const swapped = prep().mockResolvedValueOnce(reply({ sha: digest, size: bytes.length,
      encoding: 'base64', content: bytes.toString('base64') })).mockResolvedValueOnce(reply({ ...identity, id: 456 }));
    await expect(scanner(swapped).scan(input)).rejects.toMatchObject({ statusCode: 503 });
    expect(swapped).toHaveBeenCalledTimes(5);
  });
  it('enforces the shared rolling budget, concurrent admission and upstream rate-limit circuit', async () => {
    let now = 1;
    const budget = new RepositoryRequestBudget(() => now);
    const a = budget.enter(), b = budget.enter();
    expect(() => budget.enter()).toThrow();
    a(); a(); b();
    for (let i = 0; i < B.callsPerHour; i++) budget.charge();
    const t = transport(), s = scanner(t, budget);
    await expect(s.scan(input)).rejects.toMatchObject({ statusCode: 503 });
    expect(t).not.toHaveBeenCalled();
    now += 60 * 60 * 1000;
    t.mockResolvedValueOnce(reply({}, 429));
    await expect(s.scan(input)).rejects.toMatchObject({ statusCode: 503 });
    const other = transport();
    await expect(scanner(other, budget).scan(input)).rejects.toMatchObject({ statusCode: 503 });
    expect(other).not.toHaveBeenCalled();
    now += 60 * 60 * 1000;
    expect((await scanner(other, budget).scan(input)).detectedSkills).toEqual(['REDIS']);
  });
  it('rejects arbitrary URLs, traversal and production composition without dispatching', async () => {
    const t = transport(), s = scanner(t);
    await expect(s.scan({ owner: 'https://evil.invalid', repository: '..' })).rejects.toMatchObject({ statusCode: 400 });
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => RepositoryLiveCandidate.createNetworkFixture(detector, true)).toThrow();
    await expect(s.scan(input)).rejects.toMatchObject({ statusCode: 503 });
    expect(t).not.toHaveBeenCalled();
  });
});
