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
});
