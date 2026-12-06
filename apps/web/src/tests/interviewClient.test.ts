import { describe, expect, it, vi } from 'vitest';
import { createInterviewClient, InterviewClientError } from '../lib/interview/interviewClient';
import type { InterviewConfig } from '@roundset/contracts';

const config: InterviewConfig = { role: 'backend_engineer', track: 'node_ts', topic: 'api_design', difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15 };
const meta = { requestId: '00000000-0000-4000-8000-000000000001' };
const now = '2026-12-06T12:00:00.000Z';
const snapshot = { interviewId: 'i1', status: 'PREFLIGHT', version: 1, publicSequence: 0, serverNow: now, startedAt: null, effectiveDeadlineAt: null, currentQuestion: null };
const committed = { data: { interview: snapshot, operationReceipt: { operationId: 'op1', committedAt: now, committedOutcome: 'PREFLIGHT' } }, meta };
const reply = (status: number, json: unknown) => ({ status, json: async () => json }) as Response;
function setup() {
  const auth = { captureFence: () => ({ generation: 1, boundary: 'test' }), isFenceCurrent: vi.fn(() => true), getAccessToken: () => 'synthetic-token' };
  const transport = vi.fn<typeof fetch>();
  return { auth, transport, client: createInterviewClient(auth, transport, 100) };
}
describe('interview transport', () => {
  it('replays the exact serialized body and UUID after an unknown create outcome', async () => {
    const { client, transport } = setup();
    transport.mockRejectedValueOnce(new Error('private transport detail')).mockResolvedValueOnce(reply(201, committed));
    const command = client.create(config);
    await expect(command.run()).rejects.toMatchObject({ kind: 'uncertain' });
    await expect(command.run()).resolves.toMatchObject({ interview: snapshot });
    expect(transport.mock.calls[0]![1]?.body).toBe(transport.mock.calls[1]![1]?.body);
    expect(transport.mock.calls[0]![1]?.headers).toEqual(transport.mock.calls[1]![1]?.headers);
    expect(command.key).toMatch(/^[0-9a-f-]{36}$/i);
  });
  it('rejects invalid catalog combinations before dispatch', () => {
    const { client, transport } = setup();
    expect(() => client.create({ ...config, track: 'react_ts' })).toThrow(InterviewClientError);
    expect(transport).not.toHaveBeenCalled();
  });
  it('rejects cross-owner stale responses and refuses retry after boundary change', async () => {
    const { client, auth, transport } = setup();
    transport.mockImplementationOnce(async () => { auth.isFenceCurrent.mockReturnValue(false); return reply(201, committed); });
    const command = client.create(config);
    await expect(command.run()).rejects.toMatchObject({ kind: 'stale' });
    await expect(command.run()).rejects.toMatchObject({ kind: 'stale' });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('rejects unexpected private result fields and malformed mutation acknowledgments', async () => {
    const { client, transport } = setup();
    transport.mockResolvedValueOnce(reply(200, { data: { status: 'AVAILABLE', overallScore: 8, feedback: 'private' }, meta }));
    await expect(client.result('i1')).rejects.toMatchObject({ kind: 'unavailable' });
    transport.mockResolvedValueOnce(reply(201, { data: {}, meta }));
    await expect(client.create(config).run()).rejects.toMatchObject({ kind: 'uncertain' });
  });
  it('handles quota denial without displaying arbitrary server error text', async () => {
    const { client, transport } = setup();
    transport.mockResolvedValueOnce(reply(409, { error: { code: 'QUOTA_EXHAUSTED', message: 'private diagnostic', requestId: meta.requestId } }));
    await expect(client.create(config).run()).rejects.toMatchObject({ kind: 'rejected', code: 'QUOTA_EXHAUSTED', message: 'No interview credit is available this month.' });
  });
  it('locks simultaneous requests for one immutable command', async () => {
    const { client, transport } = setup();
    let resolve!: (r: Response) => void;
    transport.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const command = client.create(config);
    const first = command.run();
    await expect(command.run()).rejects.toMatchObject({ code: 'REQUEST_IN_PROGRESS' });
    resolve(reply(201, committed));
    await first;
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('bounds hung response bodies and refuses a mismatched snapshot ID', async () => {
    const { client, transport } = setup();
    transport.mockResolvedValueOnce(reply(200, { data: { ...snapshot, interviewId: 'other' }, meta }));
    await expect(client.get('i1')).rejects.toMatchObject({ kind: 'unavailable' });
    transport.mockResolvedValueOnce({ status: 201, json: () => new Promise(() => {}) } as Response);
    await expect(client.create(config).run()).rejects.toMatchObject({ kind: 'uncertain' });
  });
});
