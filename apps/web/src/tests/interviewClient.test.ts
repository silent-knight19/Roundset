import { describe, expect, it, vi } from 'vitest';
import { createInterviewClient } from '../lib/interview/interviewClient';
import type { InterviewConfig } from '@roundset/contracts';

const config: InterviewConfig = { role: 'frontend_engineer', track: 'react_ts', topic: 'testing', difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15 };
const key = '00000000-0000-4000-8000-000000000001';
const meta = { requestId: 'synthetic-request' };
const snapshot = { interviewId: 'synthetic', status: 'PREFLIGHT', version: 0, publicSequence: 0, serverNow: '2026-12-06T00:00:00.000Z', startedAt: null, effectiveDeadlineAt: null, currentQuestion: null };
const created = { data: { interview: snapshot, operationReceipt: { operationId: 'op', committedOutcome: 'PREFLIGHT', committedAt: snapshot.serverNow } }, meta };
function response(status: number, value: unknown) {
  return { status, json: async () => value } as Response;
}
function fixture() {
  let generation = 1;
  const auth = { captureFence: () => ({ generation, boundary: 'test' }), isFenceCurrent: (f: { generation: number }) => f.generation === generation, getAccessToken: vi.fn().mockReturnValue('synthetic-bearer'), refresh: vi.fn().mockResolvedValue(undefined) };
  const fetcher = vi.fn<typeof fetch>();
  const client = createInterviewClient(auth, { fetcher, uuid: () => key });
  return { auth, fetcher, client, switchAccount: () => { generation++; } };
}
describe('interview contract transport', () => {
  it('validates the catalog before dispatch', () => {
    const { client, fetcher } = fixture();
    expect(() => client.create({ ...config, track: 'node_ts' })).toThrow('Check the interview configuration');
    expect(() => client.snapshot('../foreign')).toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('keeps one canonical body and key across a validated authentication retry', async () => {
    const { client, fetcher, auth } = fixture();
    fetcher.mockResolvedValueOnce(response(401, { error: { code: 'AUTH_REQUIRED', message: 'private diagnostic', requestId: 'req' } })).mockResolvedValueOnce(response(201, created));
    const operation = client.create(config);
    const one = operation.run();
    const two = operation.run();
    expect(one).toBe(two);
    await expect(one).resolves.toMatchObject({ interview: snapshot });
    expect(auth.refresh).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]?.[1]?.body).toBe(fetcher.mock.calls[1]?.[1]?.body);
    expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ 'Idempotency-Key': key, Authorization: 'Bearer synthetic-bearer' });
    expect(fetcher.mock.calls[1]?.[1]?.headers).toMatchObject({ 'Idempotency-Key': key });
  });
  it('rejects stale responses after an account switch', async () => {
    const { client, fetcher, switchAccount } = fixture();
    let resolve!: (value: Response) => void;
    fetcher.mockReturnValue(new Promise(r => { resolve = r; }));
    const pending = client.snapshot('synthetic');
    switchAccount();
    resolve(response(200, { data: snapshot, meta }));
    await expect(pending).rejects.toMatchObject({ kind: 'stale' });
    await expect(client.snapshot('synthetic')).rejects.toMatchObject({ kind: 'stale' });
  });
  it('does not blindly retry lost mutation responses', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockRejectedValue(new Error('private exception'));
    const operation = client.create(config);
    await expect(operation.run()).rejects.toMatchObject({ kind: 'uncertain' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects private result fields rather than rendering them', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValue(response(200, { data: { status: 'AVAILABLE', overallScore: 7, feedback: 'forbidden' }, meta }));
    await expect(client.result('synthetic')).rejects.toMatchObject({ kind: 'unavailable' });
  });
  it('returns only validated entitlement arithmetic', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValue(response(200, { data: { plan: 'FREE', periodKey: '2026-12', limit: 1, reserved: 0, consumed: 1, available: 0 }, meta }));
    await expect(client.entitlements()).resolves.toMatchObject({ available: 0 });
    fetcher.mockResolvedValue(response(200, { data: { plan: 'FREE', periodKey: '2026-12', limit: 1, reserved: 1, consumed: 1, available: 1 }, meta }));
    await expect(client.entitlements()).rejects.toMatchObject({ kind: 'unavailable' });
  });
  it('enforces a deadline even if the transport ignores abort', async () => {
    vi.useFakeTimers();
    try {
      const { client, fetcher } = fixture();
      fetcher.mockReturnValue(new Promise(() => {}));
      const pending = expect(client.create(config).run()).rejects.toMatchObject({ kind: 'uncertain' });
      await vi.advanceTimersByTimeAsync(12_000);
      await pending;
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('binds every approved endpoint to its exact status, route and response schema', async () => {
    const { client, fetcher } = fixture();
    const ready = { ...snapshot, status: 'READY', version: 1 };
    const active = { ...snapshot, status: 'ACTIVE', version: 2, publicSequence: 1,
      startedAt: snapshot.serverNow, effectiveDeadlineAt: '2026-12-06T00:15:00.000Z',
      currentQuestion: { questionId: 'q1', turnId: 't1', type: 'CONCEPTUAL', text: 'Synthetic question for testing.' } };
    const closed = { ...active, version: 3, publicSequence: 2, currentQuestion: null };
    const complete = { ...closed, status: 'COMPLETED', version: 4, publicSequence: 3 };
    const aborted = { ...ready, status: 'ABORTED_PREFLIGHT', version: 2 };
    const mutation = (interview: unknown, committedOutcome: string) => ({ interview, operationReceipt: { operationId: 'op', committedOutcome, committedAt: snapshot.serverNow } });
    const pending = (interview: unknown) => ({ interview, operationId: 'op', generationStatus: 'PENDING', pollAfter: 1 });
    const push = (status: number, data: unknown) => fetcher.mockResolvedValueOnce(response(status, { data, meta }));
    push(200, { plan: 'FREE', periodKey: '2026-12', limit: 1, reserved: 0, consumed: 0, available: 1 });
    await client.entitlements();
    push(200, { items: [], nextCursor: null });
    await client.list({ cursor: 'opaque_cursor', limit: 5 });
    push(200, active); await client.snapshot('synthetic');
    push(200, { generationStatus: 'PENDING', interview: closed, pollAfter: 1 }); await client.next('synthetic');
    push(200, { status: 'AVAILABLE', overallScore: 8 }); await client.result('synthetic');
    push(201, created.data); await client.create(config).run();
    push(200, mutation(ready, 'READY')); await client.preflight('synthetic', { expectedVersion: 0 }).run();
    push(202, pending(ready)); await expect(client.start('synthetic', { expectedVersion: 1 }).run()).resolves.toMatchObject({ generationStatus: 'PENDING' });
    push(200, mutation(closed, 'ANSWER_FINALIZED')); await client.finalize('synthetic', 't1', { questionId: 'q1', answerText: 'Synthetic answer', revision: 0, expectedSequence: 1 }).run();
    push(202, pending(closed)); await client.advance('synthetic', 't1', { expectedSequence: 2 }).run();
    push(200, mutation(active, 'ACTIVE')); await client.resume('synthetic', { expectedVersion: 2 }).run();
    push(200, { interview: closed, reconciliationAction: 'RETRY_ELIGIBLE' }); await client.reconcile('synthetic', { expectedVersion: 3 }).run();
    push(200, mutation(complete, 'COMPLETED')); await client.complete('synthetic', { expectedVersion: 3 }).run();
    push(200, mutation(aborted, 'ABORTED_PREFLIGHT')); await client.abort('synthetic', { expectedVersion: 1 }).run();
    push(202, pending(complete)); await client.evaluate('synthetic', { expectedVersion: 4 }).run();
    expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['/api/v1/entitlements/me', 'GET'], ['/api/v1/interviews?limit=5&cursor=opaque_cursor', 'GET'],
      ['/api/v1/interviews/synthetic', 'GET'], ['/api/v1/interviews/synthetic/next', 'GET'], ['/api/v1/interviews/synthetic/result', 'GET'],
      ['/api/v1/interviews', 'POST'], ['/api/v1/interviews/synthetic/preflight', 'POST'], ['/api/v1/interviews/synthetic/start', 'POST'],
      ['/api/v1/interviews/synthetic/turns/t1/finalize', 'POST'], ['/api/v1/interviews/synthetic/turns/t1/advance', 'POST'],
      ['/api/v1/interviews/synthetic/resume', 'POST'], ['/api/v1/interviews/synthetic/reconcile', 'POST'],
      ['/api/v1/interviews/synthetic/complete', 'POST'], ['/api/v1/interviews/synthetic/abort', 'POST'], ['/api/v1/interviews/synthetic/evaluate', 'POST'],
    ]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init?.credentials).toBe('omit');
      expect(init?.cache).toBe('no-store');
      if (init?.method === 'POST') expect(init.headers).toMatchObject({ 'Idempotency-Key': key });
      else expect(init?.headers).not.toHaveProperty('Idempotency-Key');
    }
  });
  it('rejects a wrong-resource snapshot, wrong success status and malformed auth failure', async () => {
    const { client, fetcher, auth } = fixture();
    fetcher.mockResolvedValueOnce(response(200, { data: { ...snapshot, interviewId: 'other' }, meta }));
    await expect(client.snapshot('synthetic')).rejects.toMatchObject({ kind: 'unavailable' });
    fetcher.mockResolvedValueOnce(response(200, created));
    await expect(client.create(config).run()).rejects.toMatchObject({ kind: 'uncertain' });
    fetcher.mockResolvedValueOnce(response(401, { error: { code: 'AUTH_REQUIRED', message: 'untrusted', requestId: 'req', private: true } }));
    await expect(client.create(config).run()).rejects.toMatchObject({ kind: 'uncertain' });
    expect(auth.refresh).not.toHaveBeenCalled();
  });
  it('does not accept a successful response after the memory token is cleared', async () => {
    const { client, fetcher, auth } = fixture();
    let resolve!: (value: Response) => void;
    fetcher.mockReturnValue(new Promise(r => { resolve = r; }));
    const pending = client.snapshot('synthetic');
    auth.getAccessToken.mockReturnValue(null);
    resolve(response(200, { data: snapshot, meta }));
    await expect(pending).rejects.toMatchObject({ kind: 'stale' });
  });
  it('sanitizes quota exhaustion and does not expose backend diagnostic text', async () => {
    const { client, fetcher } = fixture();
    fetcher.mockResolvedValue(response(429, { error: { code: 'QUOTA_EXHAUSTED', message: 'synthetic private diagnostic', requestId: 'req' } }));
    await expect(client.create(config).run()).rejects.toMatchObject({ kind: 'rejected', code: 'QUOTA_EXHAUSTED', message: 'Your monthly interview credit is exhausted.' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
