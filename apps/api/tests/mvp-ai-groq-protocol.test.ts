import { describe, expect, it, vi } from 'vitest';
import { DeterministicFakeSourceResolver, resolveAndAuthorizeSourceManifest } from '../src/modules/ai/provenance.js';
import type { GenerationIntent } from '../src/modules/ai/contracts.js';
import { GROQ_MODEL_ID, parseGroqProtocolResult, readGroqResponseBounded, runGroqProtocolFixture } from '../src/modules/ai/providers/groqProtocol.js';

const clock = 100_000;
const cfg = { provider: 'GROQ', modelId: GROQ_MODEL_ID, timeoutMs: 100,
  maxRequestBytes: 8192, maxResponseBytes: 8192, maxOutputTokens: 256 };
const providerBody = { model: GROQ_MODEL_ID, choices: [{ finish_reason: 'stop',
  message: { content: '{"fixture":true}' } }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } };
const validate = (raw: unknown) => {
  if (JSON.stringify(raw) !== '{"fixture":true}') throw Error('invalid fixture');
  return { fixture: true };
};
function setup() {
  const resolver = new DeterministicFakeSourceResolver();
  resolver.registerSyntheticFixture({ fixtureId: 'fixture', fixtureVersion: 'v1', content: 'Synthetic prompt' });
  const intent: GenerationIntent = { operationId: 'op', generationEpoch: 1, attemptId: 'attempt', attemptNo: 1,
    interviewId: 'interview', purpose: 'QUESTION', outputSchemaVersion: 'v1', promptVersion: 'v1',
    dataClasses: ['SYNTHETIC'], sourceManifest: [{ ref: 'ref', kind: 'SYNTHETIC_FIXTURE', inheritedClasses: ['SYNTHETIC'],
      ancestorRefs: [], scope: { type: 'SYNTHETIC_FIXTURE', fixtureId: 'fixture', fixtureVersion: 'v1' } }],
    messages: [{ role: 'user', parts: [{ text: 'Synthetic prompt', sourceRef: 'ref' }] }],
    maxOutputTokens: 64, estimatedInputTokens: 32, absoluteDeadlineAt: new Date(clock + 5000).toISOString(),
    reasoningProfile: 'NO_REASONING' };
  const proof = resolveAndAuthorizeSourceManifest({ authenticatedUserId: 'fixture-user', interviewId: intent.interviewId,
    messages: intent.messages, descriptors: intent.sourceManifest, declaredDataClasses: intent.dataClasses,
    requestBinding: { operationId: intent.operationId, generationEpoch: intent.generationEpoch,
      attemptId: intent.attemptId, attemptNo: intent.attemptNo, provider: 'GROQ', purpose: intent.purpose,
      promptVersion: intent.promptVersion, outputSchemaVersion: intent.outputSchemaVersion,
      maxOutputTokens: intent.maxOutputTokens, estimatedInputTokens: intent.estimatedInputTokens,
      reasoningProfile: intent.reasoningProfile, absoluteDeadlineAt: intent.absoluteDeadlineAt } }, resolver);
  const permit = { attemptId: intent.attemptId, permitId: 'fixture-permit', requestIdentity: proof.requestIdentity,
    permitNotAfter: clock + 1000, leaseUntil: clock + 2000 };
  const claimMockSend = vi.fn(async () => undefined);
  const transport = vi.fn(async () => new Response(JSON.stringify(providerBody)));
  const deps = { resolver, claimMockSend, transport, now: () => clock };
  return { intent, permit, deps };
}
describe('Groq protocol, synthetic fixture transport only', () => {
  it('requires the bound claim before invoking transport and normalizes usage', async () => {
    const { intent, permit, deps } = setup();
    const result = await runGroqProtocolFixture(cfg, intent, 'fixture-user', permit, deps, validate);
    expect(deps.claimMockSend).toHaveBeenCalledBefore(deps.transport);
    expect(result).toMatchObject({ modelId: GROQ_MODEL_ID, attemptId: 'attempt', usage: { totalTokens: 8, estimated: false } });
    expect(deps.transport).toHaveBeenCalledTimes(1);
  });
  it('rejects invalid model, expired permit, mismatched identity, private classification and oversized request before transport', async () => {
    const { intent, permit, deps } = setup();
    const run = (c: unknown, i = intent, p = permit) => runGroqProtocolFixture(c, i, 'fixture-user', p, deps, validate);
    await expect(run({ ...cfg, modelId: 'other' })).rejects.toThrow();
    await expect(run(cfg, intent, { ...permit, permitNotAfter: clock })).rejects.toThrow();
    await expect(run(cfg, intent, { ...permit, requestIdentity: 'bad' })).rejects.toThrow();
    await expect(run(cfg, { ...intent, dataClasses: ['USER_TRANSCRIPT'] })).rejects.toThrow();
    await expect(run({ ...cfg, maxRequestBytes: 1 })).rejects.toThrow();
    expect(deps.claimMockSend).not.toHaveBeenCalled();
    expect(deps.transport).not.toHaveBeenCalled();
  });
  it('does not dispatch on a rejected send claim', async () => {
    const { intent, permit, deps } = setup();
    deps.claimMockSend.mockRejectedValueOnce(Error('secret fixture'));
    await expect(runGroqProtocolFixture(cfg, intent, 'fixture-user', permit, deps, validate)).rejects.toThrow('Groq fixture operation failed');
    expect(deps.transport).not.toHaveBeenCalled();
  });
  it('sanitizes 429 and malformed and oversized response bodies', async () => {
    const { intent, permit, deps } = setup();
    deps.transport.mockResolvedValueOnce(new Response('secret fixture', { status: 429 }));
    await expect(runGroqProtocolFixture(cfg, intent, 'fixture-user', permit, deps, validate)).rejects.toMatchObject({ code: 'AI_RATE_LIMITED', retryable: true });
    deps.transport.mockResolvedValueOnce(new Response('not JSON'));
    await expect(runGroqProtocolFixture(cfg, intent, 'fixture-user', permit, deps, validate)).rejects.toMatchObject({ code: 'AI_SCHEMA_INVALID' });
    deps.transport.mockResolvedValueOnce(new Response('x'.repeat(100)));
    await expect(runGroqProtocolFixture({ ...cfg, maxResponseBytes: 10 }, intent, 'fixture-user', permit, deps, validate)).rejects.toMatchObject({ code: 'AI_SCHEMA_INVALID' });
  });
  it('cancels a rejected or declared oversized response body before reading it', async () => {
    const { intent, permit, deps } = setup();
    const cancel = vi.fn();
    const body = () => new ReadableStream<Uint8Array>({ cancel });
    deps.transport.mockResolvedValueOnce(new Response(body(), { status: 429 }));
    await expect(runGroqProtocolFixture(cfg, intent, 'fixture-user', permit, deps, validate)).rejects.toMatchObject({ code: 'AI_RATE_LIMITED' });
    deps.transport.mockResolvedValueOnce(new Response(body(), { headers: { 'content-length': '999999' } }));
    await expect(runGroqProtocolFixture(cfg, intent, 'fixture-user', permit, deps, validate)).rejects.toMatchObject({ code: 'AI_SCHEMA_INVALID' });
    expect(cancel).toHaveBeenCalledTimes(2);
  });
  it('releases a stalled streaming body on abort and refuses partial data', async () => {
    const abort = new AbortController(), cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode('{"partial":')); }, cancel,
    });
    const result = readGroqResponseBounded(new Response(body), 8192, abort.signal);
    const rejected = expect(result).rejects.toMatchObject({ code: 'AI_SCHEMA_INVALID' });
    abort.abort();
    await rejected;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });
  it('cancels a response arriving after cancellation without validating it', async () => {
    const { intent, permit, deps } = setup();
    const cancel = vi.fn();
    let deliver!: (response: Response) => void;
    deps.transport.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    const abort = new AbortController();
    const pending = runGroqProtocolFixture({ ...cfg, timeoutMs: 1000 }, intent, 'fixture-user', permit, deps, validate, abort.signal);
    await vi.waitFor(() => expect(deps.transport).toHaveBeenCalledTimes(1));
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'AI_ABORTED' });
    deliver(new Response(new ReadableStream<Uint8Array>({ cancel })));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
  });
  it('rejects truncation, bad token totals, malformed output; absent usage is unknown', () => {
    expect(() => parseGroqProtocolResult({ ...providerBody, choices: [{ ...providerBody.choices[0], finish_reason: 'length' }] }, validate)).toThrow();
    expect(() => parseGroqProtocolResult({ ...providerBody, usage: { ...providerBody.usage, total_tokens: 99 } }, validate)).toThrow();
    expect(() => parseGroqProtocolResult({ ...providerBody, choices: [{ finish_reason: 'stop', message: { content: 'bad' } }] }, validate)).toThrow();
    expect(parseGroqProtocolResult({ ...providerBody, usage: undefined }, validate).usage).toEqual({ estimated: true });
  });
  it('times out and cancels hung transport, without automatic retry', async () => {
    const { intent, permit, deps } = setup();
    deps.transport.mockImplementation(() => new Promise(() => undefined));
    await expect(runGroqProtocolFixture({ ...cfg, timeoutMs: 10 }, intent, 'fixture-user', permit, deps, validate)).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
    const ac = new AbortController();
    const pending = runGroqProtocolFixture(cfg, intent, 'fixture-user', permit, deps, validate, ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ code: 'AI_ABORTED' });
    expect(deps.transport).toHaveBeenCalledTimes(1);
  });
});
