// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  exchangeGoogleProof, requestReauthTicket, linkGoogleIdentity,
  startPasswordLink, completePasswordLink, unlinkIdentity,
} from '../lib/auth/authClient';

const meta = { requestId: '00000000-0000-4000-8000-000000000003' };
const proof = 'synthetic.google.proof';
const bearer = 'synthetic.app.jwt';
const ticket = 'synthetic-ticket';
const expiresAt = '2099-01-01T00:00:00.000Z';
const linkedAt = '2026-12-05T12:00:00.000Z';
const session = {
  accessToken: bearer, tokenType: 'Bearer', expiresInSeconds: 600,
  user: { id: 'candidate-id', email: 'candidate@example.test', emailVerified: true,
    displayName: 'Candidate', role: 'CANDIDATE', accountStatus: 'ACTIVE' },
  session: { id: 'session-id', expiresAt },
};
const respond = (status: number, data?: unknown, headers?: HeadersInit) =>
  new Response(status === 204 ? null : JSON.stringify(data), { status, headers });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('FE-03 contract-validated identity mutation transport', () => {
  it('exchanges explicit Google proof without inventing consent, auth header or token persistence', async () => {
    const before = [JSON.stringify(localStorage), JSON.stringify(sessionStorage)];
    const fetch = vi.fn().mockResolvedValue(respond(200, { data: session, meta }));
    vi.stubGlobal('fetch', fetch);
    expect(await exchangeGoogleProof({ firebaseIdToken: proof })).toEqual({ kind: 'success', data: session });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/v1/auth/google/exchange', expect.objectContaining({
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      body: JSON.stringify({ firebaseIdToken: proof }), headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    }));
    expect([JSON.stringify(localStorage), JSON.stringify(sessionStorage)]).toEqual(before);
  });

  it('preserves explicit consent and reports conflict without automatic account merge or retry', async () => {
    const fetch = vi.fn().mockResolvedValue(respond(409, { error: { code: 'IDENTITY_LINK_REQUIRED', message: proof, requestId: meta.requestId } }));
    vi.stubGlobal('fetch', fetch);
    expect(await exchangeGoogleProof({ firebaseIdToken: proof, consentVersion: 'policy-v2' }))
      .toEqual({ kind: 'rejected', status: 409, code: 'IDENTITY_LINK_REQUIRED' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1].body).toBe(JSON.stringify({ firebaseIdToken: proof, consentVersion: 'policy-v2' }));
  });

  it('rejects forbidden action-method combinations and unexpected request fields before dispatch', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await requestReauthTicket(bearer, { action: 'LINK_GOOGLE', method: 'FIREBASE_GOOGLE', firebaseIdToken: proof })).toEqual({ kind: 'invalid_input' });
    expect(await exchangeGoogleProof({ firebaseIdToken: proof, role: 'ADMIN' } as never)).toEqual({ kind: 'invalid_input' });
    expect(await unlinkIdentity(bearer, '../logout-all' as never, { reauthTicket: ticket })).toEqual({ kind: 'invalid_input' });
    expect(await linkGoogleIdentity('', { firebaseIdToken: proof, reauthTicket: ticket })).toEqual({ kind: 'invalid_input' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses exact action-bound requests and validated responses for the linking lifecycle', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(respond(200, { data: { reauthTicket: ticket, expiresAt }, meta }))
      .mockResolvedValueOnce(respond(200, { data: { provider: 'FIREBASE_GOOGLE', linkedAt }, meta }))
      .mockResolvedValueOnce(respond(202, { data: { message: 'If eligible, a verification code may be sent.' }, meta }))
      .mockResolvedValueOnce(respond(200, { data: { provider: 'PASSWORD', linkedAt }, meta }))
      .mockResolvedValueOnce(respond(204));
    vi.stubGlobal('fetch', fetch);
    const reauth = { action: 'LINK_GOOGLE', method: 'PASSWORD', password: 'synthetic-current-password!' } as const;
    expect((await requestReauthTicket(bearer, reauth)).kind).toBe('success');
    expect((await linkGoogleIdentity(bearer, { firebaseIdToken: proof, reauthTicket: ticket })).kind).toBe('success');
    expect((await startPasswordLink(bearer, { reauthTicket: ticket })).kind).toBe('success');
    expect((await completePasswordLink(bearer, { reauthTicket: ticket, emailCode: '123456', newPassword: 'synthetic-new-password!' })).kind).toBe('success');
    expect(await unlinkIdentity(bearer, 'PASSWORD', { reauthTicket: ticket })).toEqual({ kind: 'success', data: undefined });
    expect(fetch.mock.calls.map(c => c[0])).toEqual([
      '/api/v1/auth/reauth', '/api/v1/auth/identities/link-google', '/api/v1/auth/identities/link-password/start',
      '/api/v1/auth/identities/link-password', '/api/v1/auth/identities/PASSWORD/unlink',
    ]);
    for (const call of fetch.mock.calls) expect(call[1]).toMatchObject({
      headers: { Authorization: 'Bearer ' + bearer }, redirect: 'error', credentials: 'same-origin',
    });
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual(reauth);
  });

  it('rejects malformed success, unexpected provider and inactive session without accepting any result', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(respond(200, { data: { accessToken: bearer }, meta }))
      .mockResolvedValueOnce(respond(200, { data: { provider: 'PASSWORD', linkedAt }, meta }))
      .mockResolvedValueOnce(respond(200, { data: { ...session, user: { ...session.user, accountStatus: 'SUSPENDED' } }, meta }))
      .mockResolvedValueOnce(respond(200, { data: { reauthTicket: ticket, expiresAt: '2000-01-01T00:00:00.000Z' }, meta }));
    vi.stubGlobal('fetch', fetch);
    const invalid = { kind: 'uncertain', reason: 'invalid_response' };
    expect(await exchangeGoogleProof({ firebaseIdToken: proof })).toEqual(invalid);
    expect(await linkGoogleIdentity(bearer, { firebaseIdToken: proof, reauthTicket: ticket })).toEqual(invalid);
    expect(await exchangeGoogleProof({ firebaseIdToken: proof })).toEqual(invalid);
    expect(await requestReauthTicket(bearer, { action: 'LINK_PASSWORD', method: 'FIREBASE_GOOGLE', firebaseIdToken: proof })).toEqual(invalid);
  });

  it('sanitizes rejection, preserves numeric retry interval and never retries unknown outcomes', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(respond(429, { error: { code: 'AUTH_RATE_LIMITED', message: proof, requestId: meta.requestId } }, { 'Retry-After': '30' }))
      .mockResolvedValueOnce(respond(503, { error: { code: 'AUTH_PROVIDER_UNAVAILABLE', message: ticket, requestId: meta.requestId } }))
      .mockRejectedValueOnce(new Error(proof));
    vi.stubGlobal('fetch', fetch);
    expect(await exchangeGoogleProof({ firebaseIdToken: proof })).toEqual({ kind: 'rejected', status: 429, code: 'AUTH_RATE_LIMITED', retryAfterSeconds: 30 });
    expect(await unlinkIdentity(bearer, 'PASSWORD', { reauthTicket: ticket })).toEqual({ kind: 'uncertain', reason: 'server_error' });
    expect(await exchangeGoogleProof({ firebaseIdToken: proof })).toEqual({ kind: 'uncertain', reason: 'network' });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('classifies malformed and unexpected HTTP rejection envelopes as uncertain', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(respond(408, { error: { code: 'AUTH_REQUIRED', message: 'timeout', requestId: meta.requestId } }))
      .mockResolvedValueOnce(respond(400, { error: { code: 'CONSENT_REQUIRED' } }))
      .mockResolvedValueOnce(respond(400, { error: { code: 'OTP_INVALID', message: 'wrong route', requestId: meta.requestId } }));
    vi.stubGlobal('fetch', fetch);
    for (let i = 0; i < 3; i++) expect((await exchangeGoogleProof({ firebaseIdToken: proof })).kind).toBe('uncertain');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('distinguishes cancellation before dispatch from uncertain cancellation and timeout after dispatch', async () => {
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    }));
    vi.stubGlobal('fetch', fetch);
    const early = new AbortController(); early.abort();
    expect(await exchangeGoogleProof({ firebaseIdToken: proof }, { signal: early.signal })).toEqual({ kind: 'aborted' });
    expect(fetch).not.toHaveBeenCalled();
    const late = new AbortController();
    const pending = exchangeGoogleProof({ firebaseIdToken: proof }, { signal: late.signal });
    late.abort();
    expect(await pending).toEqual({ kind: 'uncertain', reason: 'aborted_after_dispatch' });
    vi.useFakeTimers();
    const timed = exchangeGoogleProof({ firebaseIdToken: proof }, { timeoutMs: 20 });
    await vi.advanceTimersByTimeAsync(20);
    expect(await timed).toEqual({ kind: 'uncertain', reason: 'timeout' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
