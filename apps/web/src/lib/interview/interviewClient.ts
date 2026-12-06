import {
  InterviewEmptyQuerySchema,
  GetEntitlementsMeResponseSchema,
  ListInterviewsQuerySchema,
  ListInterviewsResponseSchema,
  GetInterviewResponseSchema,
  GetInterviewNextResponseSchema,
  GetInterviewResultResponseSchema,
  CreateInterviewRequestSchema,
  CreateInterviewResponseSchema,
  PreflightInterviewRequestSchema,
  PreflightInterviewResponseSchema,
  StartInterviewRequestSchema,
  StartInterviewResponseSchema,
  StartInterviewPendingResponseSchema,
  ResumeInterviewRequestSchema,
  ResumeInterviewResponseSchema,
  ReconcileInterviewRequestSchema,
  ReconcileInterviewResponseSchema,
  CompleteInterviewRequestSchema,
  CompleteInterviewResponseSchema,
  AbortInterviewRequestSchema,
  AbortInterviewResponseSchema,
  EvaluateInterviewRequestSchema,
  EvaluateInterviewResponseSchema,
  EvaluateInterviewPendingResponseSchema,
  FinalizeInterviewTurnRequestSchema,
  FinalizeInterviewTurnResponseSchema,
  AdvanceInterviewTurnRequestSchema,
  AdvanceInterviewTurnResponseSchema,
  AdvanceInterviewTurnPendingResponseSchema,
  InterviewIdempotencyKeySchema,
  InterviewIdParamsSchema,
  InterviewTurnParamsSchema,
  InterviewErrorResponseSchema,
  type InterviewErrorResponse,
  type InterviewConfig,
  type FinalizeInterviewTurnRequest,
  type AdvanceInterviewTurnRequest,
  type ListInterviewsQuery,
} from '@roundset/contracts';
import type { SessionFence } from '../auth/sessionCoordinator';

type Schema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };
type Envelope<T> = { data: T };
export type InterviewErrorKind = 'invalid' | 'auth' | 'stale' | 'rejected' | 'uncertain' | 'unavailable' | 'aborted';
export class InterviewClientError extends Error {
  constructor(public readonly kind: InterviewErrorKind,
    public readonly code?: InterviewErrorResponse['error']['code'],
    public readonly details?: InterviewErrorResponse['error']['details']) {
    super(kind === 'auth' ? 'Sign in again to continue.' :
      kind === 'stale' || kind === 'aborted' ? 'Request cancelled.' :
      code === 'QUOTA_EXHAUSTED' ? 'No interview credit is available this month.' :
      code === 'ACTIVE_INTERVIEW_EXISTS' ? 'An interview is already in progress.' :
      code === 'FORBIDDEN' || code === 'AI_PRIVACY_INELIGIBLE' ? 'This action is not currently authorized.' :
      kind === 'uncertain' ? 'Request outcome is unconfirmed. Check the server state before retrying.' :
      kind === 'invalid' ? 'Invalid interview request or response.' :
      kind === 'rejected' ? 'The server could not accept this action. Check the current interview state.' :
      'Interview service unavailable. Try again.');
    this.name = 'InterviewClientError';
  }
}
export interface InterviewAuth {
  captureFence(): SessionFence | null;
  isFenceCurrent(fence: SessionFence): boolean;
  getAccessToken(): string | null;
}
export interface PreparedMutation<T> {
  readonly key: string;
  run(signal?: AbortSignal): Promise<T>;
}
function validated<T>(schema: Schema<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new InterviewClientError('invalid');
  return result.data;
}
function resource(id: string) {
  return '/interviews/' + validated(InterviewIdParamsSchema, { id }).id;
}
function turnResource(id: string, turnId: string) {
  return resource(id) + '/turns/' + validated(InterviewTurnParamsSchema, { id, turnId }).turnId;
}
function assertResource(data: unknown, id?: string) {
  if (!id || !data || typeof data !== 'object') return;
  const snapshot = 'interview' in data ? data.interview : data;
  if (snapshot && typeof snapshot === 'object' && 'interviewId' in snapshot && snapshot.interviewId !== id) {
    throw new InterviewClientError('invalid');
  }
}
const definitive = new Set(['INVALID_INPUT', 'AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND',
  'QUOTA_EXHAUSTED', 'REPLAY_CONFLICT', 'INTERVIEW_STATE_CONFLICT', 'INTERVIEW_EXPIRED',
  'INTERVIEW_ALREADY_STARTED', 'ACTIVE_INTERVIEW_EXISTS', 'RESERVATION_EXPIRED', 'AUTH_RATE_LIMITED',
  'AI_PRIVACY_INELIGIBLE']);
const statusCodes: Record<number, readonly string[]> = {
  400: ['INVALID_INPUT'], 401: ['AUTH_REQUIRED'], 403: ['FORBIDDEN', 'AI_PRIVACY_INELIGIBLE'],
  404: ['NOT_FOUND'], 409: ['QUOTA_EXHAUSTED', 'REPLAY_CONFLICT', 'REQUEST_IN_PROGRESS',
    'INTERVIEW_STATE_CONFLICT', 'INTERVIEW_EXPIRED', 'INTERVIEW_ALREADY_STARTED', 'ACTIVE_INTERVIEW_EXISTS',
    'RECONCILIATION_PENDING', 'RESERVATION_EXPIRED'], 429: ['AUTH_RATE_LIMITED', 'AI_RATE_LIMITED', 'QUOTA_EXHAUSTED'],
  422: ['INVALID_INPUT', 'AI_PRIVACY_INELIGIBLE'],
};
export function createInterviewClient(auth: InterviewAuth, transport: typeof fetch = fetch, timeoutMs = 25_000) {
  // Bind client lifetime to the authenticated session boundary, not a cached JWT.
  const fence = auth.captureFence();
  function token() {
    if (!fence || !auth.isFenceCurrent(fence)) throw new InterviewClientError('stale');
    const access = auth.getAccessToken();
    if (!access) throw new InterviewClientError('auth');
    return access;
  }
  async function send<T, P = never>(path: string, schema: Schema<Envelope<T>>, status: number,
    signal?: AbortSignal, mutation?: { key: string; body: string }, pending?: Schema<Envelope<P>>, id?: string): Promise<T | P> {
    if (signal?.aborted) throw new InterviewClientError('aborted');
    const access = token();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    let onAbort: (() => void) | undefined;
    try {
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(new InterviewClientError(mutation ? 'uncertain' : 'unavailable'));
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      const wire = (async () => {
        const response = await transport('/api/v1' + path, {
          method: mutation ? 'POST' : 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error',
          headers: { Accept: 'application/json', Authorization: 'Bearer ' + access,
            ...(mutation ? { 'Content-Type': 'application/json', 'Idempotency-Key': mutation.key } : {}) },
          ...(mutation ? { body: mutation.body } : {}), signal: controller.signal,
        });
        return { status: response.status, json: await response.json() as unknown };
      })();
      const response = await Promise.race([wire, cancelled]);
      token();
      if (signal?.aborted) throw new InterviewClientError(mutation ? 'uncertain' : 'aborted');
      if (response.status === status || (response.status === 202 && pending)) {
        const parsed = response.status === 202 && pending
          ? validated(pending, response.json) : validated(schema, response.json);
        assertResource(parsed.data, id);
        return parsed.data;
      }
      const parsed = InterviewErrorResponseSchema.safeParse(response.json);
      if (parsed.success) {
        const { code, details } = parsed.data.error;
        if (statusCodes[response.status]?.includes(code) && definitive.has(code)) {
          throw new InterviewClientError(code === 'AUTH_REQUIRED' ? 'auth' : 'rejected', code, details);
        }
        throw new InterviewClientError(mutation ? 'uncertain' : 'unavailable', code, details);
      }
      throw new InterviewClientError(mutation ? 'uncertain' : 'unavailable');
    } catch (error) {
      // Never surface raw transport/server messages or response bodies.
      token();
      if (error instanceof InterviewClientError && error.kind !== 'invalid') throw error;
      throw new InterviewClientError(mutation ? 'uncertain' : 'unavailable');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
    }
  }
  function read<T>(path: string, schema: Schema<Envelope<T>>, signal?: AbortSignal, id?: string): Promise<T> {
    return send(path, schema, 200, signal, undefined, undefined, id);
  }
  function prepare<I, T, P = never>(path: string, request: Schema<I>, input: unknown,
    response: Schema<Envelope<T>>, status: number, pending?: Schema<Envelope<P>>, id?: string): PreparedMutation<T | P> {
    token();
    const body = JSON.stringify(validated(request, input));
    const key = validated(InterviewIdempotencyKeySchema, crypto.randomUUID());
    let inFlight = false;
    return Object.freeze({ key, async run(signal?: AbortSignal) {
      if (inFlight) throw new InterviewClientError('rejected', 'REQUEST_IN_PROGRESS');
      inFlight = true;
      try { return await send(path, response, status, signal, { key, body }, pending, id); }
      finally { inFlight = false; }
    } });
  }
  return {
    entitlements(signal?: AbortSignal) {
      validated(InterviewEmptyQuerySchema, {});
      return read('/entitlements/me', GetEntitlementsMeResponseSchema, signal);
    },
    list(input: Partial<ListInterviewsQuery> = {}, signal?: AbortSignal) {
      const parsed = validated(ListInterviewsQuerySchema, input);
      const query = new URLSearchParams({ limit: String(parsed.limit) });
      if (parsed.cursor) query.set('cursor', parsed.cursor);
      return read('/interviews' + (query.size ? '?' + query.toString() : ''), ListInterviewsResponseSchema, signal);
    },
    get(id: string, signal?: AbortSignal) {
      validated(InterviewEmptyQuerySchema, {});
      return read(resource(id), GetInterviewResponseSchema, signal, id);
    },
    next(id: string, signal?: AbortSignal) {
      validated(InterviewEmptyQuerySchema, {});
      return read(resource(id) + '/next', GetInterviewNextResponseSchema, signal, id);
    },
    result(id: string, signal?: AbortSignal) {
      validated(InterviewEmptyQuerySchema, {});
      return read(resource(id) + '/result', GetInterviewResultResponseSchema, signal, id);
    },
    create(input: InterviewConfig) {
      return prepare('/interviews', CreateInterviewRequestSchema, input, CreateInterviewResponseSchema, 201, undefined);
    },
    preflight(id: string, expectedVersion: number) {
      return prepare(resource(id) + '/preflight', PreflightInterviewRequestSchema, { expectedVersion }, PreflightInterviewResponseSchema, 200, undefined, id);
    },
    start(id: string, expectedVersion: number) {
      return prepare(resource(id) + '/start', StartInterviewRequestSchema, { expectedVersion }, StartInterviewResponseSchema, 200, StartInterviewPendingResponseSchema, id);
    },
    resume(id: string, expectedVersion: number) {
      return prepare(resource(id) + '/resume', ResumeInterviewRequestSchema, { expectedVersion }, ResumeInterviewResponseSchema, 200, undefined, id);
    },
    reconcile(id: string, expectedVersion: number) {
      return prepare(resource(id) + '/reconcile', ReconcileInterviewRequestSchema, { expectedVersion }, ReconcileInterviewResponseSchema, 200, undefined, id);
    },
    complete(id: string, expectedVersion: number) {
      return prepare(resource(id) + '/complete', CompleteInterviewRequestSchema, { expectedVersion }, CompleteInterviewResponseSchema, 200, undefined, id);
    },
    abort(id: string, expectedVersion: number) {
      return prepare(resource(id) + '/abort', AbortInterviewRequestSchema, { expectedVersion }, AbortInterviewResponseSchema, 200, undefined, id);
    },
    evaluate(id: string, expectedVersion: number) {
      return prepare(resource(id) + '/evaluate', EvaluateInterviewRequestSchema, { expectedVersion }, EvaluateInterviewResponseSchema, 200, EvaluateInterviewPendingResponseSchema, id);
    },
    finalize(id: string, turnId: string, input: FinalizeInterviewTurnRequest) {
      return prepare(turnResource(id, turnId) + '/finalize', FinalizeInterviewTurnRequestSchema, input, FinalizeInterviewTurnResponseSchema, 200, undefined, id);
    },
    advance(id: string, turnId: string, input: AdvanceInterviewTurnRequest) {
      return prepare(turnResource(id, turnId) + '/advance', AdvanceInterviewTurnRequestSchema, input, AdvanceInterviewTurnResponseSchema, 200, AdvanceInterviewTurnPendingResponseSchema, id);
    },
  };
}
export type InterviewClient = ReturnType<typeof createInterviewClient>;

export async function pollInterviewNext(client: InterviewClient, id: string, signal: AbortSignal, initialSeconds = 1) {
  let seconds = initialSeconds;
  for (let attempt = 0; attempt < 10; attempt++) {
    await waitForPoll(seconds, signal);
    const next = await client.next(id, signal);
    if (next.generationStatus !== 'PENDING') return next;
    seconds = next.pollAfter ?? 1;
  }
  throw new InterviewClientError('unavailable');
}
export function waitForPoll(seconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new InterviewClientError('aborted')); return; }
    const abort = () => { clearTimeout(timer); reject(new InterviewClientError('aborted')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, Math.max(1, Math.min(30, seconds)) * 1000);
    signal.addEventListener('abort', abort, { once: true });
  });
}
