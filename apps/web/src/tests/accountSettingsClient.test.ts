// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from 'vitest';
import { downloadPagedAccountData, acceptAccountConsent, changeAccountPassword, exportAccountData, listAccountSessions, patchAccountProfile, requestAccountDeletion, revokeAccountSession } from '../lib/auth/authClient';
const original = globalThis.fetch;
const meta = { requestId: '00000000-0000-4000-8000-000000000001' };
const token = 'test.access.token';
function response(status: number, data: unknown) {
  const mock = vi.fn().mockResolvedValue({ status, json: async () => ({ data, meta }) });
  globalThis.fetch = mock;
  return mock;
}
afterEach(() => { globalThis.fetch = original; });
describe('P2-FE-04 account transport', () => {
  it('rejects privileged profile edits before dispatch', async () => {
    const mock = response(200, {});
    expect(await patchAccountProfile(token, { role: 'ADMIN' } as never)).toEqual({ kind: 'invalid_input' });
    expect(mock).not.toHaveBeenCalled();
  });
  it('uses the authenticated self profile endpoint and PATCH', async () => {
    const mock = response(200, {});
    expect((await patchAccountProfile(token, { displayName: 'Candidate' })).kind).toBe('uncertain');
    expect(mock).toHaveBeenCalledWith('/api/v1/me', expect.objectContaining({ method: 'PATCH', cache: 'no-store', credentials: 'same-origin', headers: expect.objectContaining({ Authorization: 'Bearer ' + token }) }));
  });
  it('only accepts a schema-valid consent receipt', async () => {
    const mock = response(200, { consentVersion: 'v1', consentAt: '2026-12-07T00:00:00.000Z' });
    expect((await acceptAccountConsent(token, { consentVersion: 'v1' })).kind).toBe('success');
    expect(mock).toHaveBeenCalledWith('/api/v1/me/consent', expect.objectContaining({ method: 'POST' }));
  });
  it('reads session list without sending user identifiers', async () => {
    const mock = response(200, { sessions: [] });
    expect((await listAccountSessions(token)).kind).toBe('success');
    expect(mock).toHaveBeenCalledWith('/api/v1/auth/sessions', expect.objectContaining({ method: 'GET' }));
  });
  it('validates revocation target and transmits bound proof once', async () => {
    const mock = response(204, {});
    expect((await revokeAccountSession(token, '../me', {})).kind).toBe('invalid_input');
    expect((await revokeAccountSession(token, 'sess-other', { reauthTicket: 'test-ticket' })).kind).toBe('success');
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock).toHaveBeenCalledWith('/api/v1/auth/sessions/sess-other/revoke', expect.objectContaining({ body: JSON.stringify({ reauthTicket: 'test-ticket' }) }));
  });
  it('validates password change and sends only approved proof and new password', async () => {
    const mock = response(204, {});
    expect((await changeAccountPassword(token, { newPassword: 'short', reauthTicket: 'test-ticket' })).kind).toBe('invalid_input');
    expect(mock).not.toHaveBeenCalled();
    const input = { newPassword: 'synthetic-new-password', reauthTicket: 'test-ticket' };
    expect((await changeAccountPassword(token, input)).kind).toBe('success');
    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock).toHaveBeenCalledWith('/api/v1/auth/password/change', expect.objectContaining({
      method: 'POST', body: JSON.stringify(input), cache: 'no-store', credentials: 'same-origin',
      headers: expect.objectContaining({ Authorization: 'Bearer ' + token }),
    }));
  });
  it('does not accept a different success status for password change', async () => {
    const mock = response(200, {});
    expect((await changeAccountPassword(token, { newPassword: 'synthetic-new-password', reauthTicket: 'test-ticket' })).kind).toBe('uncertain');
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it('does not accept malformed or completed deletion receipts', async () => {
    const mock = response(202, { status: 'DELETED', requestedAt: '2026-12-07T00:00:00.000Z' });
    expect((await requestAccountDeletion(token, { confirmation: 'DELETE MY ACCOUNT', reauthTicket: 'test-ticket' })).kind).toBe('uncertain');
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it('accepts pending deletion only, never completed deletion', async () => {
    const mock = response(202, { status: 'PENDING_DELETION', requestedAt: '2026-12-07T00:00:00.000Z' });
    expect((await requestAccountDeletion(token, { confirmation: 'DELETE MY ACCOUNT', reauthTicket: 'test-ticket' })).kind).toBe('success');
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it('does not treat malformed export or service errors as a completed export', async () => {
    response(200, { consentHistory: [] });
    expect((await exportAccountData(token)).kind).toBe('uncertain');
    response(503, {});
    expect(await exportAccountData(token)).toEqual({ kind: 'rejected', status: 503 });
  });
});

describe('P2-FE-03-R2 paginated export', () => {
  const exportId = '00000000-0000-4000-8000-000000000022';
  const owner = 'candidate-1';
  const descriptor = { exportId, expiresAt: '2099-01-01T00:00:00.000Z', exportedAt: '2026-12-07T00:00:00.000Z',
    totalRecords: 2, identityProfile: { id: owner, email: 'candidate@example.test', displayName: 'Candidate',
      role: 'CANDIDATE', emailVerified: true, accountStatus: 'ACTIVE', linkedProviders: ['PASSWORD'], consentVersion: 'v1', preferences: {} },
    linkedProviderTypes: ['PASSWORD'], accountStatus: 'ACTIVE' };
  const event = (eventId: string, userId = owner) => ({ eventId, userId, policyId: 'policy-v1', consentVersion: 'v1', consentAt: '2026-12-07T00:00:00.000Z' });
  const page = (offset: number, item: ReturnType<typeof event>) => ({ exportId, offset, totalRecords: 2, consentHistory: [item], done: offset === 1, nextCursor: offset === 1 ? null : 'next-signed-cursor' });
  const result = (status: number, data: unknown) => ({ status, json: async () => ({ data, meta }) });
  it('returns a complete ordered export and deletes the snapshot', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(result(201, descriptor))
      .mockResolvedValueOnce(result(200, page(0, event('one'))))
      .mockResolvedValueOnce(result(200, page(1, event('two'))))
      .mockResolvedValueOnce(result(204, {}));
    globalThis.fetch = fetch;
    const output = await downloadPagedAccountData(token, owner, () => true);
    expect(output.kind).toBe('success');
    if (output.kind === 'success') expect(output.data.consentHistory.map(item => item.eventId)).toEqual(['one', 'two']);
    expect(fetch.mock.calls[2]?.[0]).toContain('cursor=next-signed-cursor');
    expect(fetch.mock.calls[3]?.[1].method).toBe('DELETE');
  });
  it.each([event('one'), event('two', 'foreign-user')])('rejects duplicate or foreign events and returns no partial data', async item => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(result(201, descriptor))
      .mockResolvedValueOnce(result(200, page(0, event('one'))))
      .mockResolvedValueOnce(result(200, page(1, item))).mockResolvedValueOnce(result(204, {}));
    expect(await downloadPagedAccountData(token, owner, () => true)).toEqual({ kind: 'uncertain', reason: 'invalid_response' });
  });
});
