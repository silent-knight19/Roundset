import { createHash } from 'node:crypto';
import { z } from 'zod';
import { RepositoryCandidatePaths, RepositoryCandidateRequestSchema, RepositoryCandidateSchema,
  REPOSITORY_CANDIDATE_LIMITS as L, PersonalizationSkillSchema,
  type PersonalizationSkill, type RepositoryCandidateData } from '@roundset/contracts';
import { InvalidInputError, ServiceUnavailableError } from '../../core/errors.js';
import type { RepositoryFixtureTransport } from './repositoryCandidate.js';

const HOUR = 60 * 60 * 1000;
export const REPOSITORY_LIVE_LIMITS = Object.freeze({
  callsPerHour: 45, concurrentScans: 2, callsPerScan: 9, cacheEntries: 16,
  cacheMs: 5 * 60 * 1000, maxTreeEntries: 512,
});
const B = REPOSITORY_LIVE_LIMITS;
const unavailable = () => new ServiceUnavailableError('Repository preview unavailable');
const isolated = () => { if (process.env.NODE_ENV !== 'test') throw unavailable(); };
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const metadata = z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  private: z.literal(false), visibility: z.literal('public'), full_name: z.string().max(140) });
const commits = z.array(z.object({ sha, commit: z.object({ tree: z.object({ sha }) }) })).length(1);
const treeEntry = z.object({ path: z.string().min(1).max(512), mode: z.string().max(8),
  type: z.enum(['blob', 'tree', 'commit']), sha, size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() });
const tree = z.object({ sha, truncated: z.literal(false), tree: z.array(treeEntry).max(B.maxTreeEntries) });
const blob = z.object({ sha, size: z.number().int().min(0).max(L.maxFileBytes),
  encoding: z.literal('base64'), content: z.string().max(20000) });
type Detect = (text: string) => readonly PersonalizationSkill[];

/** Process-local sliding window. Requests are charged before dispatch,
 * including failures. No retry, refund, waiting queue or wall-clock reset. */
export class RepositoryRequestBudget {
  private attempts: number[] = [];
  private active = 0;
  private blockedUntil = 0;
  constructor(private readonly now: () => number = () => performance.now(), private readonly allowRuntime = false) {}
  enter(): () => void {
    if (!this.allowRuntime) isolated();
    if (this.active >= B.concurrentScans || this.now() < this.blockedUntil) throw unavailable();
    this.active++;
    let released = false;
    return () => { if (!released) { released = true; this.active--; } };
  }
  charge(): void {
    if (!this.allowRuntime) isolated();
    const now = this.now();
    this.attempts = this.attempts.filter(t => now - t < HOUR);
    if (now < this.blockedUntil || this.attempts.length >= B.callsPerHour) throw unavailable();
    this.attempts.push(now);
  }
  block(): void { this.blockedUntil = Math.max(this.blockedUntil, this.now() + HOUR); }
}
const networkBudget = new RepositoryRequestBudget();
type Cached = { value: RepositoryCandidateData; expires: number; timer: ReturnType<typeof setTimeout> };

/** Explicit test composition only. The network factory is never called by
 * default app/server wiring. Public data only; no secrets or user identity
 * sent to GitHub. Native fetch receives only internally constructed URLs. */
export class RepositoryLiveCandidate {
  private readonly cache = new Map<string, Cached>();
  private constructor(private readonly transport: RepositoryFixtureTransport,
    private readonly budget: RepositoryRequestBudget, private readonly detect: Detect,
    private readonly allowRuntime = false) {}
  static createNetworkFixture(detect: Detect, allowPublicNetwork: true) {
    isolated();
    if (allowPublicNetwork !== true) throw unavailable();
    return new RepositoryLiveCandidate((url, init) => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://api.github.com' || parsed.username || parsed.password ||
          parsed.hash || !parsed.pathname.startsWith('/repos/')) throw unavailable();
      return fetch(url, { ...init, method: 'GET', redirect: 'error', credentials: 'omit',
        cache: 'no-store', headers: { Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Roundset-public-preview' } });
    }, networkBudget, detect);
  }
  static createProtocolFixture(transport: RepositoryFixtureTransport, detect: Detect,
    budget = new RepositoryRequestBudget()) {
    isolated();
    return new RepositoryLiveCandidate(transport, budget, detect, false);
  }
  static createProduction(detect: Detect) {
    const budget = new RepositoryRequestBudget(() => performance.now(), true);
    return new RepositoryLiveCandidate((url, init) => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://api.github.com' || parsed.username || parsed.password ||
          parsed.hash || !parsed.pathname.startsWith('/repos/')) throw unavailable();
      return fetch(url, { ...init, method: 'GET', redirect: 'error', credentials: 'omit',
        cache: 'no-store', headers: { Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Roundset-public-preview' } });
    }, budget, detect, true);
  }
  private evict(key: string): void {
    const value = this.cache.get(key);
    if (value) clearTimeout(value.timer);
    this.cache.delete(key);
  }
  private remember(key: string, value: RepositoryCandidateData) {
    this.evict(key);
    while (this.cache.size >= B.cacheEntries) this.evict(this.cache.keys().next().value!);
    const timer = setTimeout(() => this.evict(key), B.cacheMs);
    timer.unref();
    this.cache.set(key, { value: RepositoryCandidateSchema.parse(value),
      expires: performance.now() + B.cacheMs, timer });
  }
  clear(): void { for (const key of this.cache.keys()) this.evict(key); }
  private evictRepository(owner: string, repository: string): void {
    for (const [key, cached] of this.cache) {
      if (cached.value.owner.toLowerCase() === owner.toLowerCase() &&
          cached.value.repository.toLowerCase() === repository.toLowerCase()) this.evict(key);
    }
  }

  async scan(raw: unknown): Promise<RepositoryCandidateData> {
    if (!this.allowRuntime) isolated();
    const input = RepositoryCandidateRequestSchema.safeParse(raw);
    if (!input.success) throw new InvalidInputError('Invalid repository reference');
    const { owner, repository } = input.data;
    const root = 'https://api.github.com/repos/' + owner + '/' + repository;
    const release = this.budget.enter();
    const controller = new AbortController();
    let fail: () => void = () => undefined;
    const deadline = new Promise<never>((_, reject) => { fail = () => reject(unavailable()); });
    const timer = setTimeout(() => { controller.abort(); fail(); }, L.deadlineMs);
    let calls = 0;
    async function readResponse(response: Response): Promise<unknown> {
      const media = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      const length = response.headers.get('content-length');
      if (response.status !== 200 || !response.body ||
          !['application/json', 'application/vnd.github+json'].includes(media ?? '') ||
          (length !== null && (!/^\d+$/.test(length) || Number(length) > L.maxResponseBytes))) {
        void response.body?.cancel().catch(() => undefined);
        throw unavailable();
      }
      const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
      let total = 0, text = '';
      try {
        for (;;) {
          const part = await Promise.race([reader.read(), deadline]);
          if (controller.signal.aborted) throw unavailable();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > L.maxResponseBytes) throw unavailable();
          text += decoder.decode(part.value, { stream: true });
        }
        return JSON.parse(text + decoder.decode()) as unknown;
      } finally {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    }
    const request = async (suffix: string) => {
      if (controller.signal.aborted || ++calls > B.callsPerScan) throw unavailable();
      this.budget.charge();
      const url = root + suffix;
      const pending = this.transport(url, {
        method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
        signal: controller.signal,
      }).then(response => {
        // An injected or malfunctioning transport may ignore abort. Dispose
        // of its late response even after the deadline race has completed.
        if (controller.signal.aborted) {
          void response.body?.cancel().catch(() => undefined);
          throw unavailable();
        }
        return response;
      });
      const response = await Promise.race([pending, deadline]);
      if (response.status === 403 || response.status === 429 ||
          response.headers.get('x-ratelimit-remaining') === '0') this.budget.block();
      if (response.redirected || (response.url && response.url !== url)) {
        void response.body?.cancel().catch(() => undefined);
        throw unavailable();
      }
      return readResponse(response);
    };
    const publicIdentity = async () => {
      const value = metadata.parse(await request(''));
      if (value.full_name.toLowerCase() !== (owner + '/' + repository).toLowerCase()) throw unavailable();
      return value.id;
    };
    try {
      const id = await publicIdentity();
      const head = commits.parse(await request('/commits?per_page=1'))[0]!;
      const commit = head.sha, treeSha = head.commit.tree.sha;
      const key = JSON.stringify([id, owner.toLowerCase(), repository.toLowerCase(), commit, treeSha]);
      const cached = this.cache.get(key);
      if (cached && cached.expires > performance.now()) {
        if (await publicIdentity() !== id || this.cache.get(key) !== cached ||
            cached.expires <= performance.now()) throw unavailable();
        return RepositoryCandidateSchema.parse({ ...cached.value, owner, repository });
      }
      if (cached) this.evict(key);
      const listing = tree.parse(await request('/git/trees/' + treeSha + '?recursive=1'));
      if (listing.sha !== treeSha) throw unavailable();
      const entries = new Map<string, z.infer<typeof treeEntry>>();
      for (const entry of listing.tree) {
        if (entries.has(entry.path) || entry.path.split('/').some(p => !p || p === '.' || p === '..') ||
            entry.path.includes('\\') || entry.path.includes(String.fromCharCode(0))) throw unavailable();
        entries.set(entry.path, entry);
      }
      const files: RepositoryCandidateData['files'] = [];
      for (const path of RepositoryCandidatePaths) {
        const item = entries.get(path);
        if (!item) continue;
        if (path.startsWith('src/')) {
          const parent = entries.get('src');
          if (!parent || parent.type !== 'tree' || parent.mode !== '040000') throw unavailable();
        }
        // Git tree mode disallows symlinks, submodules and executable files.
        if (item.type !== 'blob' || item.mode !== '100644' || item.size === undefined ||
            item.size > L.maxFileBytes) throw unavailable();
        const value = blob.parse(await request('/git/blobs/' + item.sha));
        if (value.sha !== item.sha || value.size !== item.size) throw unavailable();
        const encoded = value.content.replace(/\r?\n/g, '');
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw unavailable();
        const bytes = Buffer.from(encoded, 'base64');
        // SHA-1 is the Git object identifier, not a security credential or
        // replacement for TLS. Verify the exact returned blob binding.
        if (bytes.length !== value.size || bytes.toString('base64') !== encoded ||
            createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex') !== item.sha)
          throw unavailable();
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (text.includes(String.fromCharCode(0))) throw unavailable();
        files.push({ path, detectedSkills: [...this.detect(text)] });
      }
      if (await publicIdentity() !== id) throw unavailable();
      const result = RepositoryCandidateSchema.parse({ schemaVersion: 'RepositoryCandidate.v1',
        owner, repository, commit, files,
        detectedSkills: PersonalizationSkillSchema.options.filter(s => files.some(f => f.detectedSkills.includes(s))),
        method: 'BOUNDED_PUBLIC_TEXT_MENTIONS', reviewRequired: true, execution: 'NOT_EXECUTED' });
      this.remember(key, result);
      return result;
    } catch {
      // A failed identity/visibility check (including a 404 or a now-private
      // repository) must not leave a previously observed summary reusable.
      this.evictRepository(owner, repository);
      throw unavailable();
    }
    finally { clearTimeout(timer); controller.abort(); release(); }
  }
}
