import * as c from '@roundset/contracts';
import type { SessionFence } from '../auth/sessionCoordinator';

type Parser<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };
type Envelope<T> = { data: T; meta: { requestId: string } };
type Auth = {
  getAccessToken(): string | null;
  captureFence(): SessionFence | null;
  isFenceCurrent(fence: SessionFence): boolean;
  refresh(options?: { signal?: AbortSignal }): Promise<void>;
};
export type InterviewErrorKind = 'invalid_input' | 'auth' | 'cancelled' | 'stale' | 'unavailable' | 'uncertain' | 'rejected';
type SafeError = c.InterviewErrorResponse['error'];
export class ReportAccessError extends Error {
  constructor(readonly kind: 'premium' | 'missing') { super('Detailed report unavailable'); }
}
export class PersonalizationAccessError extends Error {
  constructor(readonly kind: 'premium' | 'consent') { super('Personalization access unavailable'); }
}
export class InterviewClientError extends Error {
  constructor(
    readonly kind: InterviewErrorKind,
    readonly code?: SafeError['code'],
    readonly details?: SafeError['details'],
  ) {
    super(kind === 'uncertain' ? 'Operation outcome could not be confirmed. Check the server state before retrying.' :
      code === 'QUOTA_EXHAUSTED' ? 'Your monthly interview credit is exhausted.' :
      code === 'ACTIVE_INTERVIEW_EXISTS' ? 'An interview already exists. Recover it before starting another.' :
      code === 'AI_PRIVACY_INELIGIBLE' ? 'Required processing permission is unavailable.' :
      code === 'INTEGRITY_COOLDOWN_ACTIVE' ? 'Integrity cooldown is active. Wait until the cooldown period expires before starting a new interview.' :
      code === 'INTEGRITY_RECOVERY_REQUIRED' ? 'Restore required devices and fullscreen, then await server confirmation before continuing.' :
      code === 'FORBIDDEN' || code === 'NOT_FOUND' ? 'This interview is unavailable to your current session.' :
      code === 'AUTH_RATE_LIMITED' || code === 'AI_RATE_LIMITED' ? 'The service is temporarily rate limited. Check server state before trying again.' :
      code === 'INTERVIEW_EXPIRED' || code === 'RESERVATION_EXPIRED' ? 'This interview or reservation has expired.' :
      kind === 'auth' || kind === 'stale' ? 'Your session changed. Sign in again to continue.' :
      kind === 'invalid_input' ? 'Check the interview configuration or answer.' :
      kind === 'cancelled' ? 'Request cancelled.' :
      kind === 'rejected' ? 'The server rejected this operation. Check the current interview state.' :
      'Interview service unavailable. Try again when the service is available.');
    this.name = 'InterviewClientError';
  }
}

function validated<T>(schema: Parser<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new InterviewClientError('invalid_input');
  return parsed.data;
}
function resource(id: string) {
  return validated(c.InterviewResourceIdSchema, id);
}
export interface InterviewOperation<T> {
  readonly key: string;
  /** Repeated explicit execution retains the exact key and body. Reconcile unknown outcomes first. */
  run(signal?: AbortSignal): Promise<T>;
}
type ResponseSpec<T> = { status: number; schema: Parser<Envelope<T>> };
function spec<T>(status: number, schema: Parser<Envelope<T>>): ResponseSpec<T> { return { status, schema }; }

export function createInterviewClient(auth: Auth, options: { fetcher?: typeof fetch; timeoutMs?: number; uuid?: () => string; processingAllowed?: (kind: 'interview' | 'evaluation') => boolean; onPrivacyRejected?: () => void } = {}) {
  const fetcher = options.fetcher ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const timeoutMs = options.timeoutMs ?? 12_000;
  const uuid = options.uuid ?? (() => crypto.randomUUID());
  // Bind this client to its original authenticated boundary, including before a retry.
  const fence = auth.captureFence();
  const current = () => fence !== null && auth.isFenceCurrent(fence) && auth.getAccessToken() !== null;
  function assertCurrent() {
    if (!current()) throw new InterviewClientError('stale');
  }

  async function exchange<T>(path: string, specs: readonly ResponseSpec<T>[], signal?: AbortSignal, mutation?: { key?: string; body: string; method?: 'PUT' }): Promise<T> {
    assertCurrent();
    if (signal?.aborted) throw new InterviewClientError('cancelled');
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    const codeRequest = /\/code(?:\?|$)/.test(path);
    const personalizationRequest = path.startsWith('/personalization/');
    let dispatched = false;
    let rejectAbort: (() => void) | undefined;
    try {
      const aborted = new Promise<never>((_, reject) => {
        rejectAbort = () => reject(new InterviewClientError(mutation && dispatched ? 'uncertain' : signal?.aborted ? 'cancelled' : 'unavailable'));
        controller.signal.addEventListener('abort', rejectAbort, { once: true });
      });
      const send = async (token: string) => {
        assertCurrent();
        if (controller.signal.aborted) throw new InterviewClientError(dispatched && mutation ? 'uncertain' : 'cancelled');
        const privateCommand = mutation && (path === '/interviews' || /\/(preflight|start|finalize|advance|evaluate)$/.test(path));
        if ((privateCommand || codeRequest || personalizationRequest) && options.processingAllowed && !options.processingAllowed(path.endsWith('/evaluate') ? 'evaluation' : 'interview')) throw new InterviewClientError('rejected', 'AI_PRIVACY_INELIGIBLE');
        dispatched = true;
        const response = await fetcher('/api/v1' + path, {
          method: mutation ? mutation.method ?? 'POST' : 'GET',
          cache: 'no-store', credentials: 'omit', redirect: 'error',
          headers: {
            Accept: 'application/json', Authorization: 'Bearer ' + token,
            ...(mutation ? { 'Content-Type': 'application/json' } : {}),
            ...(mutation?.key ? { 'Idempotency-Key': mutation.key } : {}),
          },
          body: mutation?.body, signal: controller.signal,
        });
        assertCurrent();
        if (controller.signal.aborted) throw new InterviewClientError(mutation ? 'uncertain' : 'cancelled');
        const raw: unknown = (codeRequest || personalizationRequest) ? await readBoundedCodeResponse(response, controller.signal) : await response.json();
        assertCurrent();
        return { status: response.status, raw };
      };
      const token = auth.getAccessToken();
      if (!token) throw new InterviewClientError('auth');
      let reply = await Promise.race([send(token), aborted]);
      let failure = c.InterviewErrorResponseSchema.safeParse(reply.raw);
      if (reply.status === 401 && failure.success && failure.data.error.code === 'AUTH_REQUIRED') {
        // Only a validated authentication rejection permits a single retry.
        dispatched = false;
        await Promise.race([auth.refresh({ signal: controller.signal }), aborted]);
        assertCurrent();
        const renewed = auth.getAccessToken();
        if (!renewed) throw new InterviewClientError('auth');
        reply = await Promise.race([send(renewed), aborted]);
        failure = c.InterviewErrorResponseSchema.safeParse(reply.raw);
      }
      assertCurrent();
      if (controller.signal.aborted) throw new InterviewClientError(mutation && dispatched ? 'uncertain' : 'cancelled');
      if (personalizationRequest && reply.status === 403) {
        const access = c.PersonalizationCandidateErrorSchema.safeParse(reply.raw);
        if (access.success) throw new PersonalizationAccessError(access.data.error.code === 'PREMIUM_REQUIRED' ? 'premium' : 'consent');
      }
      const selected = specs.find(item => item.status === reply.status);
      if (selected) {
        const parsed = selected.schema.safeParse(reply.raw);
        if (parsed.success) {
          const data = parsed.data.data;
          const expectedId = path.startsWith('/interviews/') ? path.split('/')[2] : undefined;
          if (expectedId && typeof data === 'object' && data !== null) {
            const projection = 'interview' in data ? data.interview : data;
            if (typeof projection === 'object' && projection !== null &&
                'interviewId' in projection && projection.interviewId !== expectedId) {
              throw new InterviewClientError(mutation ? 'uncertain' : 'unavailable');
            }
          }
          return data;
        }
      }
      if (failure.success && reply.status >= 400 && reply.status <= 499) {
        const { code, details } = failure.data.error;
        if (reply.status === 401 && code === 'AUTH_REQUIRED') throw new InterviewClientError('auth', code);
        if (reply.status === 403 && ['FORBIDDEN', 'AI_PRIVACY_INELIGIBLE', 'INTEGRITY_COOLDOWN_ACTIVE'].includes(code)) {
          if (code === 'AI_PRIVACY_INELIGIBLE') options.onPrivacyRejected?.();
          throw new InterviewClientError('rejected', code, details);
        }
        if (mutation && ['REQUEST_IN_PROGRESS', 'RECONCILIATION_PENDING', 'REPLAY_CONFLICT', 'INTERVIEW_STATE_CONFLICT'].includes(code)) {
          throw new InterviewClientError('uncertain', code, details);
        }
        // Only recognized definitive rejections are surfaced as such.
        if ((reply.status === 400 && code === 'INVALID_INPUT') ||
            (reply.status === 404 && code === 'NOT_FOUND') ||
            (reply.status === 409 && ['ACTIVE_INTERVIEW_EXISTS', 'INTERVIEW_EXPIRED', 'RESERVATION_EXPIRED', 'INTERVIEW_ALREADY_STARTED', 'QUOTA_EXHAUSTED', 'INTEGRITY_RECOVERY_REQUIRED'].includes(code)) ||
            (reply.status === 429 && ['QUOTA_EXHAUSTED', 'AUTH_RATE_LIMITED', 'AI_RATE_LIMITED'].includes(code))) {
          throw new InterviewClientError('rejected', code, details);
        }
      }
      throw new InterviewClientError(mutation ? 'uncertain' : 'unavailable',
        failure.success ? failure.data.error.code : undefined);
    } catch (error) {
      if (!current()) throw new InterviewClientError('stale');
      if (error instanceof InterviewClientError || error instanceof PersonalizationAccessError) throw error;
      throw new InterviewClientError(mutation && dispatched ? 'uncertain' : signal?.aborted ? 'cancelled' : 'unavailable');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort);
      controller.abort();
    }
  }

  // Report-specific transport: bounded streaming, independent of legacy
  // Free result DTO, no token in URLs and no persistent browser cache.
  async function reportRequest(id: string | null, pdf: boolean, signal?: AbortSignal): Promise<Uint8Array> {
    if (id === null && pdf) throw new InterviewClientError('invalid_input');
    const path = id === null ? '/api/v1/analytics/practice' :
      '/api/v1/interviews/' + resource(id) + '/report' + (pdf ? '.pdf' : '');
    assertCurrent();
    if (signal?.aborted) throw new InterviewClientError('cancelled');
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    let onAbort: (() => void) | undefined;
    try {
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(new InterviewClientError(signal?.aborted ? 'cancelled' : 'unavailable'));
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      const live = () => {
        assertCurrent();
        if (controller.signal.aborted) throw new InterviewClientError('cancelled');
      };
      const run = async () => {
        live();
        const token = auth.getAccessToken();
        if (!token) throw new InterviewClientError('auth');
        const response = await fetcher(path, { method: 'GET', credentials: 'omit', cache: 'no-store',
          redirect: 'error', headers: { Authorization: 'Bearer ' + token, Accept: pdf ? 'application/pdf' : 'application/json' },
          signal: controller.signal });
        live();
        const limit = id === null ? c.PRACTICE_ANALYTICS_LIMITS.responseBytes :
          response.status === 200 && pdf ? c.REPORT_CANDIDATE_MAX_PDF_BYTES : c.REPORT_CANDIDATE_MAX_JSON_BYTES;
        const length = response.headers.get('content-length');
        if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) throw new InterviewClientError('unavailable');
        const media = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (media !== (response.status === 200 && pdf ? 'application/pdf' : 'application/json') || !response.body)
          throw new InterviewClientError('unavailable');
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const part = await reader.read();
            live();
            if (part.done) break;
            total += part.value.byteLength;
            if (total > limit) throw new InterviewClientError('unavailable');
            chunks.push(part.value);
          }
        } finally {
          // Do not await arbitrary stream cancellation; abort also closes fetch.
          void reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        live();
        if (response.status !== 200) {
          const error = c.ReportCandidateErrorSchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
          const code = error.success ? error.data.error.code : null;
          if (response.status === 401 && code === 'AUTH_REQUIRED') throw new InterviewClientError('auth');
          if (response.status === 403 && code === 'PREMIUM_REQUIRED') throw new ReportAccessError('premium');
          if (response.status === 409 && code === 'REPORT_UNAVAILABLE') throw new ReportAccessError('missing');
          throw new InterviewClientError('unavailable');
        }
        if (!response.headers.get('cache-control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store'))
          throw new InterviewClientError('unavailable');
        return bytes;
      };
      let bytes: Uint8Array;
      try { bytes = await Promise.race([run(), cancelled]); }
      catch (e) {
        if (!(e instanceof InterviewClientError) || e.kind !== 'auth') throw e;
        await Promise.race([auth.refresh({ signal: controller.signal }), cancelled]);
        live();
        bytes = await Promise.race([run(), cancelled]);
      }
      live();
      return bytes;
    } catch (e) {
      if (!current()) throw new InterviewClientError('stale');
      if (e instanceof InterviewClientError || e instanceof ReportAccessError) throw e;
      throw new InterviewClientError('unavailable');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      controller.abort();
    }
  }
  async function report(id: string, signal?: AbortSignal) {
    const bytes = await reportRequest(id, false, signal);
    assertCurrent();
    try {
      const parsed = c.GetPremiumReportCandidateResponseSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
      if (parsed.data.interviewId !== id || signal?.aborted) throw new InterviewClientError('unavailable');
      return parsed.data;
    } catch { throw new InterviewClientError('unavailable'); }
  }
  async function practiceAnalytics(signal?: AbortSignal) {
    const bytes = await reportRequest(null, false, signal);
    assertCurrent();
    if (signal?.aborted) throw new InterviewClientError('cancelled');
    try {
      return c.GetPracticeAnalyticsCandidateResponseSchema.parse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))).data;
    } catch { throw new InterviewClientError('unavailable'); }
  }
  async function reportPdf(id: string, signal?: AbortSignal) {
    const bytes = await reportRequest(id, true, signal);
    assertCurrent();
    if (signal?.aborted || new TextDecoder().decode(bytes.subarray(0, 8)) !== '%PDF-1.4' ||
        !new TextDecoder().decode(bytes.subarray(-16)).trimEnd().endsWith('%%EOF'))
      throw new InterviewClientError('unavailable');
    return new Blob([bytes.slice().buffer], { type: 'application/pdf' });
  }

  async function readBoundedCodeResponse(response: Response, signal: AbortSignal): Promise<unknown> {
    const limit = c.CODE_CANDIDATE_LIMITS.maxResponseBytes;
    const media = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    const length = response.headers.get('content-length');
    if (media !== 'application/json' || !response.body ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) ||
        (response.status === 200 && !response.headers.get('cache-control')?.split(',')
          .some(s => s.trim().toLowerCase() === 'no-store'))) throw new InterviewClientError('unavailable');
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let total = 0, raw = '';
    try {
      for (;;) {
        const part = await reader.read();
        assertCurrent();
        if (signal.aborted) throw new InterviewClientError('cancelled');
        if (part.done) break;
        total += part.value.byteLength;
        if (total > limit) throw new InterviewClientError('unavailable');
        raw += decoder.decode(part.value, { stream: true });
      }
      return JSON.parse(raw + decoder.decode()) as unknown;
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  function verifyCodeBinding(snapshot: c.CodeCandidateSnapshot, id: string, input: c.ReadCodeCandidate) {
    if (snapshot.interviewId !== id || snapshot.questionId !== input.questionId ||
        snapshot.turnId !== input.turnId || snapshot.publicSequence !== input.expectedSequence)
      throw new InterviewClientError('unavailable');
  }
  async function readCode(id: string, raw: c.ReadCodeCandidate, signal?: AbortSignal) {
    const input = validated(c.ReadCodeCandidateSchema, raw);
    const query = new URLSearchParams({ questionId: input.questionId, turnId: input.turnId,
      expectedSequence: String(input.expectedSequence) });
    const result = await exchange(interview(id) + '/code?' + query.toString(),
      [spec(200, c.ReadCodeCandidateResponseSchema)], signal);
    assertCurrent();
    if (result) verifyCodeBinding(result, id, input);
    return result;
  }
  async function saveCode(id: string, raw: c.SaveCodeCandidate, signal?: AbortSignal) {
    const input = validated(c.SaveCodeCandidateSchema, raw);
    const body = JSON.stringify(input);
    if (new TextEncoder().encode(body).byteLength > c.CODE_CANDIDATE_LIMITS.maxRequestBytes)
      throw new InterviewClientError('invalid_input');
    try {
      const result = await exchange(interview(id) + '/code', [spec(200, c.SaveCodeCandidateResponseSchema)],
        signal, { method: 'PUT', body });
      assertCurrent();
      verifyCodeBinding(result, id, input);
      if (result.source !== input.source || result.language !== input.language ||
          (result.revision !== input.expectedRevision && result.revision !== input.expectedRevision + 1))
        throw new InterviewClientError('uncertain');
      return result;
    } catch (error) {
      // Invalid/mismatched success may follow a committed write. Reconcile
      // with a fresh read before sending a different revision.
      if (error instanceof InterviewClientError && ['unavailable', 'cancelled'].includes(error.kind))
        throw new InterviewClientError('uncertain');
      throw error;
    }
  }

  async function personalization<I, T>(kind: 'resume' | 'jd' | 'repository' | 'plan', raw: unknown, request: Parser<I>,
    response: Parser<Envelope<T>>, signal?: AbortSignal) {
    const body = JSON.stringify(validated(request, raw));
    if (new TextEncoder().encode(body).byteLength > c.PERSONALIZATION_CANDIDATE_LIMITS.maxRequestBytes)
      throw new InterviewClientError('invalid_input');
    return exchange('/personalization/' + kind, [spec(200, response)], signal, { body });
  }
  function get<T>(path: string, schema: Parser<Envelope<T>>, signal?: AbortSignal) {
    return exchange(path, [spec(200, schema)], signal);
  }
  function command<I, T>(path: string, input: unknown, request: Parser<I>, specs: readonly ResponseSpec<T>[]): InterviewOperation<T> {
    assertCurrent();
    const body = JSON.stringify(validated(request, input));
    const key = validated(c.InterviewIdempotencyKeySchema, uuid());
    let inFlight: Promise<T> | null = null;
    return Object.freeze({ key, run(signal?: AbortSignal) {
      if (inFlight) return inFlight;
      inFlight = exchange(path, specs, signal, { key, body }).finally(() => { inFlight = null; });
      return inFlight;
    } });
  }
  const interview = (id: string) => '/interviews/' + resource(id);
  const turn = (id: string, turnId: string) => interview(id) + '/turns/' + resource(turnId);
  type Start = c.StartInterviewResponse['data'] | c.StartInterviewPendingResponse['data'];
  type Advance = c.AdvanceInterviewTurnResponse['data'] | c.AdvanceInterviewTurnPendingResponse['data'];
  type Evaluate = c.EvaluateInterviewResponse['data'] | c.EvaluateInterviewPendingResponse['data'];
  return {
    isCurrent: current,
    report, reportPdf, practiceAnalytics, readCode, saveCode,
    resumePreview: (extractedText: string, signal?: AbortSignal) =>
      personalization('resume', { extractedText }, c.ResumeTextCandidateRequestSchema, c.ResumeTextCandidateResponseSchema, signal),
    jdPreview: async (raw: c.JdCandidateRequest, signal?: AbortSignal) => {
      const input = validated(c.JdCandidateRequestSchema, raw);
      const result = await personalization('jd', input, c.JdCandidateRequestSchema, c.JdCandidateResponseSchema, signal);
      if (result.role !== input.role || result.track !== input.track ||
          result.matchingSkills.some(s => !input.reviewedSkills.includes(s)) ||
          result.unconfirmedSkills.some(s => input.reviewedSkills.includes(s))) throw new InterviewClientError('unavailable');
      return result;
    },
    repositoryPreview: async (raw: c.RepositoryCandidateRequest, signal?: AbortSignal) => {
      const input = validated(c.RepositoryCandidateRequestSchema, raw);
      const result = await personalization('repository', input, c.RepositoryCandidateRequestSchema, c.RepositoryCandidateResponseSchema, signal);
      if (result.owner !== input.owner || result.repository !== input.repository) throw new InterviewClientError('unavailable');
      return result;
    },
    personalizedPlan: async (raw: c.PersonalizedPlanRequest, signal?: AbortSignal) => {
      const input = validated(c.PersonalizedPlanRequestSchema, raw);
      const result = await personalization('plan', input, c.PersonalizedPlanRequestSchema, c.PersonalizedPlanResponseSchema, signal);
      if (result.role !== input.role || result.track !== input.track ||
          result.reviewedSkills.length !== input.reviewedSkills.length ||
          result.reviewedSkills.some(s => !input.reviewedSkills.includes(s)) ||
          result.topics.length !== input.topics.length ||
          result.topics.some(t => !input.topics.some(i => i.topic === t.topic && i.weight === t.weight)))
        throw new InterviewClientError('unavailable');
      const expected = c.allocateReviewedTopicSlots(input.track, input.topics);
      if (result.slots.some((s, i) => s.topic !== expected[i]?.topic)) throw new InterviewClientError('unavailable');
      return result;
    },
    entitlements: (signal?: AbortSignal) => get('/entitlements/me', c.GetEntitlementsMeResponseSchema, signal),
    list: (input: Partial<c.ListInterviewsQuery> = {}, signal?: AbortSignal) => {
      const query = validated(c.ListInterviewsQuerySchema, input);
      const params = new URLSearchParams({ limit: String(query.limit) });
      if (query.cursor) params.set('cursor', query.cursor);
      return get('/interviews?' + params.toString(), c.ListInterviewsResponseSchema, signal);
    },
    snapshot: (id: string, signal?: AbortSignal) => get(interview(id), c.GetInterviewResponseSchema, signal),
    next: (id: string, signal?: AbortSignal) => get(interview(id) + '/next', c.GetInterviewNextResponseSchema, signal),
    result: (id: string, signal?: AbortSignal) => get(interview(id) + '/result', c.GetInterviewResultResponseSchema, signal),
    getIntegrity: (id: string, signal?: AbortSignal) => get(interview(id) + '/integrity', c.GetIntegrityStatusResponseSchema, signal),
    observeIntegrity: (id: string, input: c.SubmitIntegrityObservationRequest) => command(interview(id) + '/integrity', input, c.SubmitIntegrityObservationRequestSchema, [spec(200, c.SubmitIntegrityObservationResponseSchema)]),
    create: (input: c.CreateInterviewRequest) => command('/interviews', input, c.CreateInterviewRequestSchema, [spec(201, c.CreateInterviewResponseSchema)]),
    preflight: (id: string, input: c.PreflightInterviewRequest) => command(interview(id) + '/preflight', input, c.PreflightInterviewRequestSchema, [spec(200, c.PreflightInterviewResponseSchema)]),
    start: (id: string, input: c.StartInterviewRequest) => command<c.StartInterviewRequest, Start>(interview(id) + '/start', input, c.StartInterviewRequestSchema, [spec(200, c.StartInterviewResponseSchema), spec(202, c.StartInterviewPendingResponseSchema)]),
    finalize: (id: string, turnId: string, input: c.FinalizeInterviewTurnRequest) => command(turn(id, turnId) + '/finalize', input, c.FinalizeInterviewTurnRequestSchema, [spec(200, c.FinalizeInterviewTurnResponseSchema)]),
    advance: (id: string, turnId: string, input: c.AdvanceInterviewTurnRequest) => command<c.AdvanceInterviewTurnRequest, Advance>(turn(id, turnId) + '/advance', input, c.AdvanceInterviewTurnRequestSchema, [spec(200, c.AdvanceInterviewTurnResponseSchema), spec(202, c.AdvanceInterviewTurnPendingResponseSchema)]),
    resume: (id: string, input: c.ResumeInterviewRequest) => command(interview(id) + '/resume', input, c.ResumeInterviewRequestSchema, [spec(200, c.ResumeInterviewResponseSchema)]),
    reconcile: (id: string, input: c.ReconcileInterviewRequest) => command(interview(id) + '/reconcile', input, c.ReconcileInterviewRequestSchema, [spec(200, c.ReconcileInterviewResponseSchema)]),
    complete: (id: string, input: c.CompleteInterviewRequest) => command(interview(id) + '/complete', input, c.CompleteInterviewRequestSchema, [spec(200, c.CompleteInterviewResponseSchema)]),
    abort: (id: string, input: c.AbortInterviewRequest) => command(interview(id) + '/abort', input, c.AbortInterviewRequestSchema, [spec(200, c.AbortInterviewResponseSchema)]),
    evaluate: (id: string, input: c.EvaluateInterviewRequest) => command<c.EvaluateInterviewRequest, Evaluate>(interview(id) + '/evaluate', input, c.EvaluateInterviewRequestSchema, [spec(200, c.EvaluateInterviewResponseSchema), spec(202, c.EvaluateInterviewPendingResponseSchema)]),
  };
}
export type InterviewClient = ReturnType<typeof createInterviewClient>;
