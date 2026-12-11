import { z } from 'zod';
import { REPOSITORY_CANDIDATE_LIMITS as L, RepositoryCandidatePaths, RepositoryCandidateRequestSchema,
  RepositoryCandidateSchema, PersonalizationSkillSchema, type PersonalizationSkill } from '@roundset/contracts';
import { InvalidInputError, ServiceUnavailableError } from '../../core/errors.js';

// Transport must be injected explicitly by a disposable test composition.
// No default fetch, token, redirect, private repository or provider integration.
export type RepositoryFixtureTransport = (url: string, init: RequestInit) => Promise<Response>;
const unavailable = () => new ServiceUnavailableError('Repository preview unavailable');
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const metadata = z.object({ private: z.literal(false), visibility: z.literal('public'), full_name: z.string().max(140) });
const commits = z.array(z.object({ sha })).length(1);
const content = z.object({ type: z.literal('file'), path: z.enum(RepositoryCandidatePaths),
  size: z.number().int().min(0).max(L.maxFileBytes), encoding: z.literal('base64'),
  content: z.string().max(20_000) });
type Detect = (text: string) => readonly PersonalizationSkill[];

export async function scanRepositoryFixture(raw: unknown, transport: RepositoryFixtureTransport, detect: Detect) {
  if (process.env.NODE_ENV !== 'test') throw unavailable();
  const input = RepositoryCandidateRequestSchema.safeParse(raw);
  if (!input.success) throw new InvalidInputError('Invalid repository reference');
  const { owner, repository } = input.data;
  const root = 'https://api.github.com/repos/' + owner + '/' + repository;
  const controller = new AbortController();
  let rejectDeadline: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => { rejectDeadline = () => reject(unavailable()); });
  const timer = setTimeout(() => { controller.abort(); rejectDeadline?.(); }, L.deadlineMs);
  let calls = 0;
  async function request(path: string, missingAllowed = false): Promise<unknown> {
    if (controller.signal.aborted || ++calls > L.maxCalls) throw unavailable();
    const pending = transport(root + path, {
      method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: controller.signal,
    }).then(response => {
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        throw unavailable();
      }
      return response;
    });
    const response = await Promise.race([pending, deadline]);
    if (response.redirected || (response.url && response.url !== root + path)) {
      void response.body?.cancel().catch(() => undefined);
      throw unavailable();
    }
    if (missingAllowed && response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const media = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    const length = response.headers.get('content-length');
    if (response.status !== 200 || !response.body || !['application/json', 'application/vnd.github+json'].includes(media ?? '') ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > L.maxResponseBytes))) {
      void response.body?.cancel().catch(() => undefined);
      throw unavailable();
    }
    const reader = response.body.getReader();
    let total = 0, text = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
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
  try {
    const repo = metadata.parse(await request(''));
    if (repo.full_name.toLowerCase() !== (owner + '/' + repository).toLowerCase()) throw unavailable();
    const commit = commits.parse(await request('/commits?per_page=1'))[0]!.sha;
    const files: { path: typeof RepositoryCandidatePaths[number]; detectedSkills: PersonalizationSkill[] }[] = [];
    for (const path of RepositoryCandidatePaths) {
      const rawFile = await request('/contents/' + path + '?ref=' + commit, true);
      if (rawFile === null) continue;
      const file = content.parse(rawFile);
      if (file.path !== path) throw unavailable();
      // GitHub wraps base64 content with line breaks; no other whitespace or
      // permissive Buffer decoding is accepted.
      const encoded = file.content.replace(/\r?\n/g, '');
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw unavailable();
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length !== file.size || bytes.toString('base64') !== encoded) throw unavailable();
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes(String.fromCharCode(0))) throw unavailable();
      files.push({ path, detectedSkills: [...detect(text)] });
    }
    const detectedSkills = PersonalizationSkillSchema.options.filter(s => files.some(f => f.detectedSkills.includes(s)));
    return RepositoryCandidateSchema.parse({ schemaVersion: 'RepositoryCandidate.v1', owner, repository, commit,
      files, detectedSkills, method: 'BOUNDED_PUBLIC_TEXT_MENTIONS', reviewRequired: true, execution: 'NOT_EXECUTED' });
  } catch {
    // Never return an upstream body, error, raw source or arbitrary field.
    throw unavailable();
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
