import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import mongoose, { type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MockProviderBudgetLedger, RuntimeProviderBudgetLedger, type RuntimeProviderBudgetConfig, type BudgetAdmission, type ProviderBudgetConfig } from '../src/modules/ai/budget/ledger.js';

import { runAuthTransaction } from '../src/modules/auth/transaction.js';
import { SyntheticGroqRuntime, SyntheticProviderRuntime } from '../src/modules/ai/providers/groqRuntime.js';
import { OPENROUTER_ENDPOINT } from '../src/modules/ai/providers/openRouterProtocol.js';
import { GROQ_ENDPOINT, GROQ_MODEL_ID } from '../src/modules/ai/providers/groqProtocol.js';
import { restrictedQuestion, restrictedFollowUp } from '../src/modules/ai/rubrics/restricted.js';

const exec = promisify(execFile);
const ci = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === 'silent-knight19/Roundset';
const local = process.env.RUN_AI_REPLICA_TESTS === 'true';
const port = 27117;
const uri = 'mongodb://127.0.0.1:' + port + '/roundset_test?replicaSet=rs0';
const name = 'roundset-ai-test-' + randomUUID();
let a: Connection; let b: Connection; let ownsContainer = false;
const docker = (...args: string[]) => exec('docker', args, { timeout: 90_000 });
async function awaitMongo(command: string) {
  for (let i = 0; i < 40; i++) {
    try { await docker('exec', name, 'mongosh', '--port', String(port), '--quiet', '--eval', command); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw new Error('Disposable AI MongoDB did not become ready');
}
const config = (overrides: Partial<ProviderBudgetConfig['limits']> = {}): ProviderBudgetConfig => ({
  provider: 'GROQ', accountId: randomUUID(), policyVersion: 'test-v1',
  limits: { rpm: 10, tpm: 1000, rpd: 10, tpd: 1000, concurrency: 2,
    syntheticRpm: 10, syntheticTpm: 1000, syntheticRpd: 10, syntheticTpd: 1000,
    syntheticConcurrency: 2, maxLeaseMs: 90000, maxPermitMs: 5000, ...overrides },
});
const input = (now: number, dataClasses: BudgetAdmission['dataClasses'] = ['SYNTHETIC']): BudgetAdmission => ({
  attemptId: randomUUID(), operationId: randomUUID(), attemptNo: 1, interviewId: 'fixture',
  generationEpoch: 1, claimNonce: 'fixture-claim', stateVersion: 1, requestIdentity: 'a'.repeat(32),
  dataClasses, inputTokenUpperBound: 50, maxOutputTokens: 50, deadlineAt: now + 90000,
});

describe.skipIf(!ci && !local)('AI shared account on disposable MongoDB replica set', () => {
  beforeAll(async () => {
    if (ci) {
      // CI's existing replica set starts after ordinary tests. Use a separate,
      // loopback-only disposable container so no workflow modification is needed.
      await docker('run', '--rm', '-d', '--name', name, '-p', '127.0.0.1:' + port + ':' + port,
        'mongo:8.0', '--port', String(port), '--replSet', 'rs0', '--bind_ip_all');
      ownsContainer = true;
      await awaitMongo('quit(db.adminCommand({ping:1}).ok === 1 ? 0 : 1)');
      await docker('exec', name, 'mongosh', '--port', String(port), '--quiet', '--eval',
        'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:' + port + '"}]})');
      await awaitMongo('quit(db.hello().isWritablePrimary ? 0 : 1)');
    }
    a = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
    b = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  }, 150000);
  afterAll(async () => {
    try { await Promise.all([a?.close(), b?.close()]); }
    finally { if (ownsContainer) await docker('rm', '-f', name); }
  }, 30000);

  it('serializes synthetic and candidate last-slot admission across connections', async () => {
    const now = Date.now();
    const c = config({ rpm: 1, syntheticRpm: 1 });
    const x = await MockProviderBudgetLedger.create(a, c, () => now);
    const y = await MockProviderBudgetLedger.create(b, c, () => now);
    const both = await Promise.allSettled([x.reserveMock(input(now)), y.reserveMock(input(now, ['USER_TRANSCRIPT']))]);
    expect(both.filter(v => v.status === 'fulfilled')).toHaveLength(1);
    expect(both.filter(v => v.status === 'rejected')).toHaveLength(1);
    const rows = await a.db!.collection('generationAttempts').countDocuments({ accountId: c.accountId });
    expect(rows).toBe(1);
  }, 20000);

  it('rejects duplicate operation/attempt, races a one-use send, settles once', async () => {
    const now = Date.now(); const c = config();
    const x = await MockProviderBudgetLedger.create(a, c, () => now);
    const y = await MockProviderBudgetLedger.create(b, c, () => now);
    const req = input(now); const permit = await x.reserveMock(req);
    await expect(y.reserveMock(req)).rejects.toThrow();
    await expect(y.reserveMock({ ...req, attemptId: randomUUID() })).rejects.toThrow();
    await expect(x.claimMockSend({ ...permit, requestIdentity: 'b'.repeat(32) })).rejects.toThrow();
    const claims = await Promise.allSettled([x.claimMockSend(permit), y.claimMockSend(permit)]);
    expect(claims.filter(v => v.status === 'fulfilled')).toHaveLength(1);
    await x.markUnknown(permit);
    await y.settleKnown(permit, 120);
    await x.settleKnown(permit, 120);
    await expect(x.settleKnown(permit, 121)).rejects.toThrow();
    expect(await a.db!.collection('providerUsage').countDocuments({ _id: permit.attemptId })).toBe(1);
  }, 20000);

  it('retains rolling charges across minute boundaries, unknown lease expiry and late overage', async () => {
    let now = 60_000 * 100 + 55_000; const c = config({ tpm: 150, syntheticTpm: 150 });
    const x = await MockProviderBudgetLedger.create(a, c, () => now);
    const p = await x.reserveMock(input(now));
    await x.claimMockSend(p); await x.markUnknown(p);
    now += 6000;
    await expect(x.reserveMock(input(now))).rejects.toThrow();
    now += 60_000;
    const q = await x.reserveMock(input(now));
    await x.cancelBeforeSend(q);
    await expect(x.claimMockSend(q)).rejects.toThrow();
    now += 86_400_000;
    await x.settleKnown(p, 300);
    const fresh = await x.reserveMock(input(now));
    expect(fresh.attemptId).not.toBe(p.attemptId);
    expect(await a.db!.collection('providerUsage').countDocuments({ _id: p.attemptId })).toBe(1);
  }, 20000);

  it('charges the latest possible send window even when admission was earlier', async () => {
    let now = 100_000;
    const c = config({ rpm: 1, syntheticRpm: 1 });
    const x = await MockProviderBudgetLedger.create(a, c, () => now);
    const p = await x.reserveMock(input(now));
    now += 4_999;
    await x.claimMockSend(p);
    now += 55_001;
    await expect(x.reserveMock(input(now))).rejects.toThrow();
    now += 5_000;
    await x.reserveMock(input(now));
  }, 20000);

  it('enforces synthetic subcap, expiry and shared daily/concurrency limits', async () => {
    let now = Date.now(); const c = config({ rpd: 2, syntheticRpd: 1, concurrency: 1, syntheticConcurrency: 1 });
    const x = await MockProviderBudgetLedger.create(a, c, () => now);
    const p = await x.reserveMock(input(now));
    await expect(x.reserveMock(input(now, ['USER_TRANSCRIPT']))).rejects.toThrow();
    now += 5000;
    await expect(x.claimMockSend(p)).rejects.toThrow();
    await x.cancelBeforeSend(p);
    await expect(x.reserveMock(input(now))).rejects.toThrow();
    await x.reserveMock(input(now, ['USER_TRANSCRIPT']));
    now += 90000;
    await expect(x.reserveMock(input(now, ['USER_TRANSCRIPT']))).rejects.toThrow();
  }, 20000);
  const runtimeConfig = (budget: ProviderBudgetConfig, now: number): RuntimeProviderBudgetConfig => ({
    budget, evidence: { accountId: budget.accountId, policyVersion: budget.policyVersion,
      modelId: 'qwen/qwen3.8-27b', evidenceReference: 'fixture-only', freeTierVerified: true,
      sharedAccountLimitsVerified: true, paidInferenceDisabled: true, syntheticApproved: true,
      verifiedAt: now - 1, validUntil: now + 172800000 },
  });

  it('runtime repository shares capacity, rolls back caller writes, and refuses private send', async () => {
    const now = Date.now(); const c = runtimeConfig(config({ rpm: 1, syntheticRpm: 1 }), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const y = await RuntimeProviderBudgetLedger.createReplicaFixture(b, c, () => now);
    const rolledBack = input(now);
    await expect(runAuthTransaction(a, async session => {
      await x.reserveInTransaction(rolledBack, session);
      throw new Error('force rollback');
    })).rejects.toThrow();
    expect(await a.db!.collection('generationAttempts').countDocuments({ _id: rolledBack.attemptId })).toBe(0);
    const candidate = input(now, ['USER_TRANSCRIPT']);
    const synthetic = input(now);
    const results = await Promise.allSettled([
      x.admit(async () => candidate),
      y.admit(async () => synthetic),
    ]);
    expect(results.filter(v => v.status === 'fulfilled')).toHaveLength(1);
    const p = results.find(v => v.status === 'fulfilled');
    if (!p || p.status !== 'fulfilled') throw Error('missing committed permit');
    if (p.value.attemptId === candidate.attemptId) {
      await expect(x.claimSyntheticSend(p.value)).rejects.toThrow();
    } else {
      const claims = await Promise.allSettled([x.claimSyntheticSend(p.value), y.claimSyntheticSend(p.value)]);
      expect(claims.filter(v => v.status === 'fulfilled')).toHaveLength(1);
    }
  }, 20000);

  it('runtime unknown send retains concurrency after lease; late overage freezes further admission', async () => {
    let now = Date.now(); const c = runtimeConfig(config({ concurrency: 1, syntheticConcurrency: 1 }), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const p = await x.admit(async () => input(now));
    await expect(x.claimSyntheticSend({ ...p })).rejects.toThrow();
    await x.claimSyntheticSend(p); await x.markUnknown(p);
    now += 91000;
    await expect(runAuthTransaction(a, session => x.reserveInTransaction(input(now), session))).rejects.toThrow();
    await x.settleKnown(p, 101); await x.settleKnown(p, 101);
    await expect(runAuthTransaction(a, session => x.reserveInTransaction(input(now), session))).rejects.toThrow();
  }, 20000);

  it('raw committed provisional reservation is not a confirmed dispatch handle', async () => {
    const now = Date.now(); const c = runtimeConfig(config(), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const p = await runAuthTransaction(a, session => x.reserveInTransaction(input(now), session));
    await expect(x.claimSyntheticSend(p)).rejects.toThrow();
    await x.cancelBeforeSend(p);
  }, 20000);

  it('runtime factory refuses ordinary CI and mismatched/expired evidence', async () => {
    const now = Date.now(); const c = runtimeConfig(config(), now);
    await expect(RuntimeProviderBudgetLedger.create(a, c)).rejects.toThrow();
    await expect(RuntimeProviderBudgetLedger.createReplicaFixture(a, { ...c, evidence: { ...c.evidence, accountId: 'wrong' } }, () => now)).rejects.toThrow();
    await expect(RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => c.evidence.validUntil)).rejects.toThrow();
  });
  it('does not mint a send handle after a real commit with injected lost acknowledgement', async () => {
    const now = Date.now(); const c = runtimeConfig(config(), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const req = input(now);
    const session = await a.startSession();
    const originalCommit = session.commitTransaction.bind(session);
    let committed = false;
    vi.spyOn(session, 'commitTransaction').mockImplementation(async () => {
      if (!committed) { await originalCommit(); committed = true; }
      throw Object.assign(new Error('injected acknowledgement loss'), { errorLabels: ['UnknownTransactionCommitResult'] });
    });
    const spy = vi.spyOn(a, 'startSession').mockResolvedValueOnce(session);
    try { await expect(x.admit(async () => req)).rejects.toThrow(); }
    finally { spy.mockRestore(); }
    const row = await a.db!.collection('generationAttempts').findOne({ _id: req.attemptId });
    expect(row?.state).toBe('ADMITTED');
    await expect(x.claimSyntheticSend({
      attemptId: req.attemptId, accountId: c.budget.accountId, requestIdentity: req.requestIdentity,
      permitId: row?.permitId, permitNotAfter: row?.permitNotAfter, leaseUntil: row?.leaseUntil,
    })).rejects.toThrow();
  }, 20000);

  it('settles free OpenRouter usage separately and stops on a rate limit without fallback', async () => {
    const now = Date.now();
    const modelId = 'example/interviewer:free';
    const providerSlug = 'example-provider/us';
    const budget: ProviderBudgetConfig = {
      ...config({ tpm: 20_000, tpd: 20_000, syntheticTpm: 20_000, syntheticTpd: 20_000 }),
      provider: 'OPENROUTER',
    };
    const cfg = runtimeConfig(budget, now);
    cfg.evidence.modelId = modelId;
    cfg.evidence.openRouterProviderSlug = providerSlug;
    const ledger = await RuntimeProviderBudgetLedger.createReplicaFixture(a, cfg, () => now);
    const groq = await RuntimeProviderBudgetLedger.createReplicaFixture(a,
      runtimeConfig({ ...budget, provider: 'GROQ' }, now), () => now);
    await expect(ledger.admit(async () => input(now, ['USER_TRANSCRIPT']))).rejects.toThrow();

    const settings = { endpoint: OPENROUTER_ENDPOINT, verifiedInputOverheadTokens: 100,
      protocol: { provider: 'OPENROUTER', modelId, providerSlug, timeoutMs: 5000,
        maxRequestBytes: 8192, maxResponseBytes: 8192, maxOutputTokens: 512 } };
    let calls = 0;
    const transport = vi.fn(async ({ url, body }: { url: string; body: string }) => {
      expect(url).toBe(OPENROUTER_ENDPOINT);
      expect(JSON.parse(body)).toMatchObject({ model: modelId, provider: { only: [providerSlug],
        allow_fallbacks: false, max_price: { prompt: 0, completion: 0, request: 0 } } });
      const count = await a.db!.collection('openRouterGenerationAttempts')
        .countDocuments({ accountId: budget.accountId, state: 'SEND_CLAIMED' });
      expect(count).toBe(1);
      if (++calls > 1) return new Response(null, { status: 429 });
      const proposal = restrictedQuestion({ role: 'backend_engineer', track: 'node_ts',
        topic: 'api_design', difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15 }, 0);
      return new Response(JSON.stringify({ model: modelId,
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(proposal) } }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, cost: 0 },
      }));
    });
    expect(() => SyntheticProviderRuntime.createReplicaFixture(groq, settings, transport)).toThrow();
    expect(() => SyntheticProviderRuntime.createReplicaFixture(ledger, { ...settings,
      protocol: { ...settings.protocol, providerSlug: 'unreviewed' } }, transport)).toThrow();
    const result = await SyntheticProviderRuntime.createReplicaFixture(ledger, settings, transport).run();
    expect(result).toMatchObject([
      { outcome: 'SUCCESS', tokens: 30, outputValidated: true },
      { outcome: 'AI_RATE_LIMITED', dispatchStarted: true, httpStatus: 429 },
    ]);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(await a.db!.collection('generationAttempts').countDocuments({ accountId: budget.accountId })).toBe(0);
    expect(await a.db!.collection('openRouterProviderUsage').countDocuments({ accountId: budget.accountId, actualTokens: 30 })).toBe(1);
    expect(await a.db!.collection('openRouterGenerationAttempts')
      .countDocuments({ accountId: budget.accountId, state: 'UNKNOWN' })).toBe(1);
  }, 20_000);

  it('runs compiled synthetic questions only after durable send claim and settles known usage', async () => {
    const now = Date.now(); const c = runtimeConfig(config({ tpm: 20000, tpd: 20000, syntheticTpm: 20000, syntheticTpd: 20000 }), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const protocol = { provider: 'GROQ', modelId: GROQ_MODEL_ID, timeoutMs: 1000,
      maxRequestBytes: 8192, maxResponseBytes: 8192, maxOutputTokens: 512 };
    const cfg = { protocol, endpoint: GROQ_ENDPOINT, verifiedInputOverheadTokens: 100 };
    const questionConfig = { role: 'backend_engineer', track: 'node_ts', topic: 'api_design',
      difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15 };
    let calls = 0;
    const transport = vi.fn(async ({ body }: { body: string }) => {
      expect(await a.db!.collection('generationAttempts').countDocuments({ accountId: c.budget.accountId, state: 'SEND_CLAIMED' })).toBe(1);
      expect(JSON.parse(body)).toMatchObject({ model: GROQ_MODEL_ID, reasoning_effort: 'none', reasoning_format: 'hidden' });
      const proposals = [restrictedQuestion(questionConfig, 0), restrictedFollowUp(questionConfig, 0, 'synthetic-q1'),
        restrictedQuestion(questionConfig, 1), { schemaVersion: 'GroupedEvaluation.v1', questions: [
          { questionId: 'synthetic-q1', criteria: [
            { criterion: 'correctness', scoreTenths: 50, evidence: [{ turnId: 'synthetic-t1', quote: 'store the result' }] },
            { criterion: 'edge_cases', scoreTenths: 50, evidence: [{ turnId: 'synthetic-t2', quote: 'Reject a different payload' }] },
          ] }, { questionId: 'synthetic-q2', criteria: [
            { criterion: 'correctness', scoreTenths: 0, evidence: [] },
            { criterion: 'edge_cases', scoreTenths: 0, evidence: [] },
          ] },
        ] }];
      const proposal = proposals[calls++];
      return new Response(JSON.stringify({ model: GROQ_MODEL_ID, choices: [{ finish_reason: 'stop',
        message: { content: JSON.stringify(proposal) } }], usage: { prompt_tokens: 50, completion_tokens: 50, total_tokens: 100 } }));
    });
    expect(() => SyntheticGroqRuntime.create(x, cfg)).toThrow();
    const gateway = SyntheticGroqRuntime.createReplicaFixture(x, cfg, transport, () => now);
    const results = await gateway.run();
    expect(results.map(v => v.outcome)).toEqual(['SUCCESS', 'SUCCESS', 'SUCCESS', 'SUCCESS']);
    expect(results[3]).toMatchObject({ score: 5, qualityMatch: true, dispatchStarted: true, httpStatus: 200,
      inputTokens: 50, outputTokens: 50, tokens: 100, outputValidated: true });
    expect(transport).toHaveBeenCalledTimes(4);
    expect(await a.db!.collection('providerUsage').countDocuments({ accountId: c.budget.accountId })).toBe(4);
  }, 20000);

  it('stops synthetic benchmark on 429 and preserves unknown charge without fallback', async () => {
    const now = Date.now(); const c = runtimeConfig(config({ tpm: 20000, tpd: 20000, syntheticTpm: 20000, syntheticTpd: 20000 }), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const cfg = { protocol: { provider: 'GROQ', modelId: GROQ_MODEL_ID, timeoutMs: 1000,
      maxRequestBytes: 8192, maxResponseBytes: 8192, maxOutputTokens: 512 },
      endpoint: GROQ_ENDPOINT, verifiedInputOverheadTokens: 100 };
    const transport = vi.fn(async () => new Response('private fixture error', { status: 429,
      headers: { 'retry-after': '2', 'x-ratelimit-limit-requests': '1000', 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-limit-tokens': 'not-a-number' } }));
    const gateway = SyntheticGroqRuntime.createReplicaFixture(x, cfg, transport, () => now);
    const failed = await gateway.run();
    expect(failed.map(v => v.outcome)).toEqual(['AI_RATE_LIMITED']);
    expect(failed[0]).toMatchObject({ dispatchStarted: true, httpStatus: 429, tokens: null, outputValidated: null,
      limits: { retryAfterSeconds: 2, dailyRequests: 1000, remainingTokensPerMinute: 0, tokensPerMinute: null } });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await a.db!.collection('generationAttempts').countDocuments({ accountId: c.budget.accountId, state: 'UNKNOWN' })).toBe(1);
  }, 20000);
  it('never sends after cancellation while a durable send claim is pending', async () => {
    const now = Date.now(); const c = runtimeConfig(config({ tpm: 20000, tpd: 20000, syntheticTpm: 20000, syntheticTpd: 20000 }), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const cfg = { protocol: { provider: 'GROQ', modelId: GROQ_MODEL_ID, timeoutMs: 1000,
      maxRequestBytes: 8192, maxResponseBytes: 8192, maxOutputTokens: 512 },
      endpoint: GROQ_ENDPOINT, verifiedInputOverheadTokens: 100 };
    const transport = vi.fn(async () => new Response('not sent'));
    const abort = new AbortController();
    const claim = x.claimSyntheticSend.bind(x);
    const spy = vi.spyOn(x, 'claimSyntheticSend').mockImplementationOnce(async p => {
      const result = await claim(p); abort.abort(); return result;
    });
    try {
      const cancelled = await SyntheticGroqRuntime.createReplicaFixture(x, cfg, transport, () => now).run(abort.signal);
      expect(cancelled.map(v => v.outcome)).toEqual(['AI_ABORTED']);
      expect(cancelled[0]).toMatchObject({ dispatchStarted: false, httpStatus: null, tokens: null, latencyMs: null });
      expect(transport).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  }, 20000);
  it.each(['malformed', 'invalid-json', 'truncated', 'unsupported', 'timeout'] as const)('stops benchmark on %s and preserves conservative charges', async kind => {
    const now = Date.now(); const c = runtimeConfig(config({ tpm: 20000, tpd: 20000, syntheticTpm: 20000, syntheticTpd: 20000 }), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const cfg = { protocol: { provider: 'GROQ', modelId: GROQ_MODEL_ID, timeoutMs: 1000,
      maxRequestBytes: 8192, maxResponseBytes: 8192, maxOutputTokens: 512 },
      endpoint: GROQ_ENDPOINT, verifiedInputOverheadTokens: 100 };
    const transport = vi.fn(async () => {
      if (kind === 'timeout') return new Promise<Response>(() => undefined);
      if (kind === 'malformed') return new Response('bad JSON');
      return new Response(JSON.stringify({ model: kind === 'unsupported' ? 'other' : GROQ_MODEL_ID,
        choices: [{ finish_reason: kind === 'invalid-json' ? 'stop' : 'length', message: { content: 'invalid JSON' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
    const result = await SyntheticGroqRuntime.createReplicaFixture(x, cfg, transport, () => now).run();
    expect(result.map(v => v.outcome)).toEqual([kind === 'timeout' ? 'AI_TIMEOUT' :
      kind === 'truncated' ? 'AI_OUTPUT_TRUNCATED' : 'AI_SCHEMA_INVALID']);
    expect(transport).toHaveBeenCalledTimes(1);
    const known = kind === 'truncated' || kind === 'invalid-json';
    expect(await a.db!.collection('generationAttempts').countDocuments({ accountId: c.budget.accountId, state: known ? 'SETTLED' : 'UNKNOWN' })).toBe(1);
    expect(await a.db!.collection('providerUsage').countDocuments({ accountId: c.budget.accountId })).toBe(known ? 1 : 0);
    const account = await a.db!.collection('providerBudgets').findOne({ 'config.accountId': c.budget.accountId });
    expect(account?.entries[0]?.active).toBe(!known);
  }, 20000);

  it('flags unsupported positive scoring against a human-review synthetic reference band', async () => {
    const now = Date.now(); const c = runtimeConfig(config({ tpm: 20000, tpd: 20000, syntheticTpm: 20000, syntheticTpd: 20000 }), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const cfg = { protocol: { provider: 'GROQ', modelId: GROQ_MODEL_ID, timeoutMs: 1000,
      maxRequestBytes: 8192, maxResponseBytes: 8192, maxOutputTokens: 512 },
      endpoint: GROQ_ENDPOINT, verifiedInputOverheadTokens: 100 };
    const transport = vi.fn(async ({ body }: { body: string }) => {
      const prompt = JSON.parse(body);
      const text = JSON.parse(prompt.messages[1].content)[0].answerText as string;
      const proposal = { schemaVersion: 'GroupedEvaluation.v1', questions: [{ questionId: 'synthetic-q1', criteria: [
        { criterion: 'correctness', scoreTenths: 50, evidence: [{ turnId: 'synthetic-t1', quote: text }] },
        { criterion: 'edge_cases', scoreTenths: 50, evidence: [{ turnId: 'synthetic-t1', quote: text }] },
      ] }] };
      return new Response(JSON.stringify({ model: GROQ_MODEL_ID, choices: [{ finish_reason: 'stop',
        message: { content: JSON.stringify(proposal) } }], usage: { prompt_tokens: 50, completion_tokens: 50, total_tokens: 100 } }));
    });
    const result = await SyntheticGroqRuntime.createReplicaFixture(x, cfg, transport, () => now).runQualitySuite();
    expect(result.map(v => v.outcome)).toEqual(['SUCCESS', 'QUALITY_MISMATCH', 'QUALITY_MISMATCH', 'QUALITY_MISMATCH', 'QUALITY_MISMATCH']);
    expect(transport).toHaveBeenCalledTimes(5);
    expect(await a.db!.collection('providerUsage').countDocuments({ accountId: c.budget.accountId })).toBe(5);
  }, 20000);
  it('freezes the account on a measured truncated-response overage', async () => {
    const now = Date.now(); const c = runtimeConfig(config({ tpm: 20000, tpd: 20000, syntheticTpm: 20000, syntheticTpd: 20000 }), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const cfg = { protocol: { provider: 'GROQ', modelId: GROQ_MODEL_ID, timeoutMs: 1000,
      maxRequestBytes: 8192, maxResponseBytes: 8192, maxOutputTokens: 512 },
      endpoint: GROQ_ENDPOINT, verifiedInputOverheadTokens: 100 };
    const transport = vi.fn(async () => new Response(JSON.stringify({ model: GROQ_MODEL_ID,
      choices: [{ finish_reason: 'length', message: { content: 'invalid JSON' } }],
      usage: { prompt_tokens: 999999, completion_tokens: 1, total_tokens: 1000000 } })));
    const result = await SyntheticGroqRuntime.createReplicaFixture(x, cfg, transport, () => now).run();
    expect(result).toHaveLength(1); expect(result[0]?.outcome).not.toBe('SUCCESS');
    expect(await a.db!.collection('providerUsage').findOne({ accountId: c.budget.accountId })).toMatchObject({ actualTokens: 1000000 });
    expect(await a.db!.collection('providerBudgets').findOne({ 'config.accountId': c.budget.accountId })).toMatchObject({ capacityFrozen: true });
    await expect(x.admit(async () => input(now))).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
  }, 20000);

});
