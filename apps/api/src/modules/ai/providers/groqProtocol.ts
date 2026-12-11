import { z } from 'zod';
import { INTERVIEW_MVP_POLICY } from '@roundset/contracts';
import { SanitizedAiError, type GenerationIntent, type NormalizedGenerationResult } from '../contracts.js';
import { resolveAndAuthorizeSourceManifest, type AuthoritativeSourceResolver } from '../provenance.js';

export const GROQ_MODEL_ID = 'qwen/qwen3.8-27b';
export const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
export const GroqProtocolConfigSchema = z.object({
  provider: z.literal('GROQ'), modelId: z.literal(GROQ_MODEL_ID),
  timeoutMs: z.number().int().min(1).max(90_000),
  maxRequestBytes: z.number().int().min(1).max(256_000),
  maxResponseBytes: z.number().int().min(1).max(256_000),
  maxOutputTokens: z.number().int().min(1).max(32_768),
}).strict();
export type GroqProtocolConfig = z.infer<typeof GroqProtocolConfigSchema>;

const tokenCount = z.number().int().min(0).max(1_000_000_000);
const responseSchema = z.object({
  model: z.literal(GROQ_MODEL_ID),
  choices: z.array(z.object({
    finish_reason: z.string(),
    message: z.object({ content: z.string() }),
  })).length(1),
  usage: z.object({
    prompt_tokens: tokenCount, completion_tokens: tokenCount, total_tokens: tokenCount,
  }).optional(),
});
const invalid = () => new SanitizedAiError('AI_SCHEMA_INVALID', 'Invalid Groq response');
const unavailable = () => new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Groq fixture configuration invalid');

export interface GroqFixturePermit {
  attemptId: string;
  permitId: string;
  requestIdentity: string;
  permitNotAfter: number;
  leaseUntil: number;
}

/** Test-only protocol transport. Intentionally does not accept an API key or
 * supply a real fetch default. Live transport and durable admission binding
 * must be reviewed together after P4-AI-01b acceptance. */
export interface GroqFixtureDependencies {
  resolver: AuthoritativeSourceResolver;
  claimMockSend(permit: GroqFixturePermit): Promise<void>;
  transport(input: { url: string; body: string; signal: AbortSignal }): Promise<Response>;
  now(): number;
}

/** Terminal usage is independent of question/evaluation output validity.
 * Only an exact-model terminal envelope with internally consistent counts
 * can establish a measured overrun. No unknown response is credited. */
export function knownGroqTerminalUsage(raw: unknown): { inputTokens: number; outputTokens: number; totalTokens: number } | undefined {
  const terminal = responseSchema.safeParse(raw);
  if (!terminal.success) return undefined;
  const choice = terminal.data.choices[0];
  const usage = terminal.data.usage;
  if (!choice || !['stop', 'length'].includes(choice.finish_reason) || !usage ||
      usage.prompt_tokens + usage.completion_tokens !== usage.total_tokens) return undefined;
  return { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, totalTokens: usage.total_tokens };
}
export function knownGroqTerminalTokens(raw: unknown): number | undefined {
  return knownGroqTerminalUsage(raw)?.totalTokens;
}

export function parseGroqProtocolResult<T>(raw: unknown, validate: (raw: unknown) => T) {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  const choice = parsed.data.choices[0];
  if (!choice) throw invalid();
  if (choice.finish_reason === 'length') throw new SanitizedAiError('AI_OUTPUT_TRUNCATED', 'Groq output truncated');
  if (choice.finish_reason !== 'stop') throw new SanitizedAiError('AI_OUTPUT_UNSAFE', 'Groq output not usable');
  const usage = parsed.data.usage;
  if (usage && usage.prompt_tokens + usage.completion_tokens !== usage.total_tokens) throw invalid();
  let value: T;
  try { value = validate(JSON.parse(choice.message.content)); } catch { throw invalid(); }
  return {
    value, finishReason: 'stop',
    usage: usage ? { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens,
      totalTokens: usage.total_tokens, estimated: false } : { estimated: true },
  };
}

export async function readGroqResponseBounded(response: Response, max: number, signal?: AbortSignal,
  expired: () => boolean = () => false): Promise<unknown> {
  if (signal?.aborted || expired()) {
    void response.body?.cancel().catch(() => undefined);
    throw invalid();
  }
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max)) {
    void response.body?.cancel().catch(() => undefined);
    throw invalid();
  }
  if (!response.body) throw invalid();
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0; let text = '';
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      if (signal?.aborted || expired()) throw invalid();
      const part = await reader.read();
      if (signal?.aborted || expired()) throw invalid();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > max) throw invalid();
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
    if (signal?.aborted || expired()) throw invalid();
    return JSON.parse(text);
  } catch { throw invalid(); }
  finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

/** No production call path. This exercises the exact model wire protocol using
 * an injected local fixture transport and a one-use mock send-claim boundary. */
export async function runGroqProtocolFixture<T>(rawConfig: unknown, intent: GenerationIntent,
  authenticatedUserId: string, rawPermit: GroqFixturePermit, deps: GroqFixtureDependencies,
  validate: (raw: unknown) => T, cancellation?: AbortSignal,
): Promise<NormalizedGenerationResult<T>> {
  if (process.env.NODE_ENV !== 'test') throw unavailable();
  const cfg = GroqProtocolConfigSchema.safeParse(rawConfig);
  if (!cfg.success) throw unavailable();
  const c = cfg.data;
  const request = structuredClone(intent);
  const permit = { ...rawPermit };
  const start = deps.now();
  const deadline = Date.parse(request.absoluteDeadlineAt);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(deadline) ||
      !Number.isSafeInteger(permit.permitNotAfter) || !Number.isSafeInteger(permit.leaseUntil) ||
      !Number.isSafeInteger(request.attemptNo) || request.attemptNo < 1 ||
      request.attemptNo > INTERVIEW_MVP_POLICY.maxProviderAttempts ||
      !Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1 ||
      request.maxOutputTokens > c.maxOutputTokens || !Number.isSafeInteger(request.estimatedInputTokens) ||
      request.estimatedInputTokens < 0 || request.reasoningProfile !== 'NO_REASONING' ||
      !['PLAN', 'QUESTION', 'FOLLOW_UP', 'CONTEXT_SUMMARY'].includes(request.purpose)) throw unavailable();
  const cutoff = Math.min(deadline, permit.leaseUntil, start + c.timeoutMs);
  if (start >= cutoff || start >= permit.permitNotAfter)
    throw new SanitizedAiError('AI_TIMEOUT', 'Groq fixture deadline exhausted');
  if (cancellation?.aborted) throw new SanitizedAiError('AI_ABORTED', 'Groq fixture cancelled');
  const provenance = resolveAndAuthorizeSourceManifest({
    authenticatedUserId, interviewId: request.interviewId, messages: request.messages,
    descriptors: request.sourceManifest, declaredDataClasses: request.dataClasses,
    requestBinding: {
      operationId: request.operationId, generationEpoch: request.generationEpoch,
      attemptId: request.attemptId, attemptNo: request.attemptNo, provider: 'GROQ',
      purpose: request.purpose, promptVersion: request.promptVersion,
      outputSchemaVersion: request.outputSchemaVersion, maxOutputTokens: request.maxOutputTokens,
      estimatedInputTokens: request.estimatedInputTokens, reasoningProfile: request.reasoningProfile,
      absoluteDeadlineAt: request.absoluteDeadlineAt,
    },
  }, deps.resolver);
  if (provenance.canonicalDataClasses.length !== 1 || provenance.canonicalDataClasses[0] !== 'SYNTHETIC' ||
      permit.attemptId !== request.attemptId || !permit.permitId ||
      permit.requestIdentity !== provenance.requestIdentity)
    throw new SanitizedAiError('AI_PRIVACY_INELIGIBLE', 'Fixture permit or source binding invalid');
  const body = JSON.stringify({ model: GROQ_MODEL_ID, messages: provenance.flattenedMessages,
    max_completion_tokens: request.maxOutputTokens, response_format: { type: 'json_object' }, stream: false });
  if (Buffer.byteLength(body) > c.maxRequestBytes) throw unavailable();

  const timeout = new AbortController();
  const signal = cancellation ? AbortSignal.any([timeout.signal, cancellation]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(), cutoff - start);
  const abortError = () => new SanitizedAiError(cancellation?.aborted ? 'AI_ABORTED' : 'AI_TIMEOUT',
    'Groq fixture interrupted', !cancellation?.aborted && request.attemptNo < INTERVIEW_MVP_POLICY.maxProviderAttempts &&
      deps.now() < deadline);
  const onAbort = () => abortReject?.(abortError());
  let abortReject: ((reason: unknown) => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => { abortReject = reject; });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const operation = async () => {
      if (signal.aborted) throw abortError();
      await deps.claimMockSend(permit);
      if (signal.aborted || deps.now() >= cutoff || deps.now() >= permit.permitNotAfter) throw abortError();
      const response = await deps.transport({ url: GROQ_ENDPOINT, body, signal });
      if (signal.aborted || deps.now() >= cutoff) {
          void response.body?.cancel().catch(() => undefined);
          throw abortError();
        }
      const retryable = request.attemptNo < INTERVIEW_MVP_POLICY.maxProviderAttempts && deps.now() < deadline;
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 429) throw new SanitizedAiError('AI_RATE_LIMITED', 'Groq fixture rate limited', retryable);
        throw new SanitizedAiError('AI_PROVIDER_UNAVAILABLE', 'Groq fixture unavailable', retryable && response.status >= 500);
      }
      const result = parseGroqProtocolResult(await readGroqResponseBounded(response, c.maxResponseBytes, signal, () => deps.now() >= cutoff), validate);
      if (signal.aborted || deps.now() >= cutoff) throw abortError();
      return { ...result, provider: 'GROQ' as const, modelId: GROQ_MODEL_ID,
        attemptId: request.attemptId, latencyMs: Math.max(0, deps.now() - start) };
    };
    return await Promise.race([operation(), interrupted]);
  } catch (err) {
    if (signal.aborted) throw abortError();
    if (err instanceof SanitizedAiError) {
      // Only locally created fixed messages escape; injected errors are not trusted.
      throw new SanitizedAiError(err.code, 'Groq fixture operation failed', err.retryable &&
        request.attemptNo < INTERVIEW_MVP_POLICY.maxProviderAttempts && deps.now() < deadline);
    }
    throw new SanitizedAiError('AI_PROVIDER_UNAVAILABLE', 'Groq fixture operation failed');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    timeout.abort();
  }
}
