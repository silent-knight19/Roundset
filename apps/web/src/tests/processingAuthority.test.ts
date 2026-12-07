import { describe, expect, it, vi } from 'vitest';
import { validateProcessingLease, type ProcessingProjection } from '../lib/interview/processingAuthority';
import { createInterviewClient } from '../lib/interview/interviewClient';
const scope = { userId: 'fixture-user', sessionId: 'fixture-session' };
const projection: ProcessingProjection = { version: 1, ...scope, serverNow: '2026-12-07T00:00:00.000Z', validUntil: '2026-12-07T00:05:00.000Z', policyId: 'synthetic-policy', policyVersion: '1', consent: { policyId: 'synthetic-policy', policyVersion: '1', accepted: true }, availability: { interview: true, evaluation: false, browserSpeechRecognition: false } };
const approved = (id: string, version: string) => id === 'synthetic-policy' && version === '1' ? 'Synthetic fixture disclosure' : null;
describe('processing authority adapter boundary', () => {
  it('does not activate even a valid-looking server projection without approved policy content', () => {
    expect(validateProcessingLease(projection, scope, 0)).toBeNull();
  });
  it('requires exact current account, session, policy, acceptance and availability', () => {
    expect(validateProcessingLease(projection, scope, 10, approved)).toEqual({ ...scope, expiresAt: 30010, interview: true, evaluation: false, voice: false });
    for (const raw of [null, {...projection, userId:'other'}, {...projection, sessionId:'other'}, {...projection, version:2}, {...projection, consent:{...projection.consent, accepted:false}}, {...projection, consent:{...projection.consent,policyVersion:'2'}}, {...projection, availability:{interview:true,evaluation:true}}, {...projection, extra:true}, {...projection, validUntil:projection.serverNow}]) {
      expect(validateProcessingLease(raw, scope, 0, approved)).toBeNull();
    }
  });
  it('checks authorization at dispatch, including an already-created immutable command', async () => {
    let allowed = true;
    const fetcher = vi.fn<typeof fetch>();
    const client = createInterviewClient({ getAccessToken: () => 'synthetic-token', captureFence: () => ({generation:0,boundary:'fixture'}), isFenceCurrent: () => true, refresh: vi.fn().mockResolvedValue(undefined) }, { fetcher, uuid: () => '00000000-0000-4000-8000-000000000001', processingAllowed: () => allowed });
    const command = client.start('fixture', { expectedVersion: 2 });
    allowed = false;
    await expect(command.run()).rejects.toMatchObject({ code: 'AI_PRIVACY_INELIGIBLE' });
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockRejectedValueOnce(new Error('synthetic offline'));
    await expect(client.reconcile('fixture', { expectedVersion: 2 }).run()).rejects.toMatchObject({kind:'uncertain'});
    expect(fetcher.mock.calls[0]?.[0]).toBe('/api/v1/interviews/fixture/reconcile');
  });
});
