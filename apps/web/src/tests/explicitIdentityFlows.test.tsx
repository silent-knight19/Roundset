// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from '../app/AuthContext';
import { ProtectedRoute } from '../components/auth/ProtectedRoute';
import { LoginPage } from '../pages/LoginPage';
import { AccountSettingsPage } from '../pages/AccountSettingsPage';
import { IdentityManagementPage } from '../pages/IdentityManagementPage';
import {
  SessionCoordinator, AUTH_SESSION_BOUNDARY_KEY, AUTH_SYNC_MARKER_KEY, AUTH_IDENTITY_PENDING_KEY,
} from '../lib/auth/sessionCoordinator';
import type { GoogleProof } from '../lib/auth/firebaseProof';
import { DEV_CSRF_COOKIE_NAME } from '../lib/auth/cookies';

const policyFixture = vi.hoisted(() => ({ text: 'Synthetic policy fixture for tests only' as string | null }));
vi.mock('../lib/auth/consentPolicy', () => ({ approvedConsentText: () => policyFixture.text }));
const mockProof = vi.hoisted(() => vi.fn<() => Promise<GoogleProof>>());
vi.mock('../lib/auth/firebaseProof', () => ({
  googleClientConfigured: () => true,
  prepareGoogleProofClient: async () => ({ proof: mockProof }),
}));

const requestId = '00000000-0000-4000-8000-000000000003';
const meta = { requestId };
const user = { id: 'candidate-1', email: 'candidate@example.test', emailVerified: true,
  displayName: 'Candidate', role: 'CANDIDATE' as const, accountStatus: 'ACTIVE' as const };
const session = { accessToken: 'synthetic.memory.jwt', tokenType: 'Bearer' as const,
  expiresInSeconds: 600, user, session: { id: 'session-1', expiresAt: '2099-01-01T00:00:00.000Z' } };
const proof = 'synthetic.google.proof';
const ticket = 'synthetic.stepup.ticket';
const ticketData = () => ({ reauthTicket: ticket, expiresAt: new Date(Date.now() + 240000).toISOString() });
const response = (status: number, data?: unknown) => new Response(status === 204 ? null : JSON.stringify({ data, meta }), { status });
const rejection = (status: number, code: string) => new Response(JSON.stringify({ error: { code, message: 'safe rejection', requestId } }), { status });
const profile = (linkedProviders: ('PASSWORD' | 'FIREBASE_GOOGLE')[]) => ({ ...user, linkedProviders, consentVersion: 'v1', preferences: {} });

let originalLocks: PropertyDescriptor | undefined;
let originalChannel: typeof BroadcastChannel;
let chain: Promise<unknown>;
const channels = new Set<FakeChannel>();
const messages: unknown[] = [];
let delayMessages = false;
const queued: { receiver: FakeChannel; data: unknown }[] = [];
class FakeChannel {
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_name: string) { channels.add(this); }
  postMessage(data: unknown) {
    messages.push(data);
    for (const receiver of channels) {
      if (receiver === this) continue;
      if (delayMessages) queued.push({ receiver, data });
      else receiver.onmessage?.({ data } as MessageEvent);
    }
  }
  close() { channels.delete(this); }
}
function flushMessages() {
  for (const { receiver, data } of queued.splice(0)) receiver.onmessage?.({ data } as MessageEvent);
}
const instances: SessionCoordinator[] = [];
function coordinator() { const c = new SessionCoordinator(); instances.push(c); return c; }
function Probe() {
  const auth = useAuth();
  return <div><p>Dashboard</p><p data-testid="principal">{auth.user?.id ?? 'none'}</p></div>;
}
function loginView(c = coordinator()) {
  render(<AuthProvider coordinator={c} skipInitialBootstrap>
    <MemoryRouter initialEntries={['/login']}><Routes>
      <Route path="/login" element={<LoginPage />} /><Route path="/dashboard" element={<Probe />} />
    </Routes></MemoryRouter></AuthProvider>);
}
function identityView(c = coordinator()) {
  render(<AuthProvider coordinator={c}>
    <MemoryRouter initialEntries={['/account/identities']}><Routes>
      <Route path="/account/identities" element={<ProtectedRoute><IdentityManagementPage /></ProtectedRoute>} />
      <Route path="/login" element={<p>Signed out</p>} />
    </Routes></MemoryRouter></AuthProvider>);
}
function requestBody(call: unknown[]) { return JSON.parse((call[1] as RequestInit).body as string); }
function assertNoPersistedSecrets() {
  const serialized = JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), messages]);
  for (const secret of [proof, ticket, session.accessToken, 'synthetic-current-password', 'synthetic-new-password']) {
    expect(serialized).not.toContain(secret);
  }
}

beforeEach(() => {
  originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  originalChannel = globalThis.BroadcastChannel;
  localStorage.clear(); sessionStorage.clear(); messages.length = 0; queued.length = 0; delayMessages = false;
  chain = Promise.resolve();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: vi.fn((_name: string, callback: () => Promise<unknown>) => {
      const next = chain.then(callback);
      chain = next.catch(() => undefined);
      return next;
    }),
  } });
  globalThis.BroadcastChannel = FakeChannel as unknown as typeof BroadcastChannel;
  policyFixture.text = 'Synthetic policy fixture for tests only';
  mockProof.mockReset().mockResolvedValue({ kind: 'success', token: proof, authTime: Date.now() });
});
afterEach(() => {
  cleanup(); for (const instance of instances.splice(0)) instance.dispose();
  channels.clear();
  if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
  else Reflect.deleteProperty(navigator, 'locks');
  globalThis.BroadcastChannel = originalChannel;
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers();
  localStorage.clear(); sessionStorage.clear();
});

describe('FE-03 explicit authentication and session boundaries', () => {
  it('clears old uncertainty only after validated success and sends no credential through storage or broadcast', async () => {
    localStorage.setItem(AUTH_SYNC_MARKER_KEY, JSON.stringify({ status: 'uncertain', at: 1 }));
    const c = coordinator();
    const fetch = vi.fn().mockResolvedValue(response(200, session));
    vi.stubGlobal('fetch', fetch);
    loginView(c);
    const google = screen.getByRole('button', { name: 'Continue with Google' });
    await waitFor(() => expect(google.hasAttribute('disabled')).toBe(false));
    fireEvent.click(google);
    await screen.findByText('Dashboard');
    expect(screen.getByTestId('principal').textContent).toBe(user.id);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/v1/auth/google/exchange');
    expect(requestBody(fetch.mock.calls[0]!)).toEqual({ firebaseIdToken: proof });
    expect(localStorage.getItem(AUTH_SYNC_MARKER_KEY)).toBeNull();
    expect(localStorage.getItem(AUTH_SESSION_BOUNDARY_KEY)).toBeTruthy();
    assertNoPersistedSecrets();
  });

  it('discovers active consent only when required and requires explicit opt-in for a second exchange', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(rejection(400, 'CONSENT_REQUIRED'))
      .mockResolvedValueOnce(response(200, { activePolicyId: 'terms-v2', activeConsentVersion: 'v2', registrationMode: 'PUBLIC' }))
      .mockResolvedValueOnce(response(200, session));
    vi.stubGlobal('fetch', fetch);
    loginView();
    const google = screen.getByRole('button', { name: 'Continue with Google' });
    await waitFor(() => expect(google.hasAttribute('disabled')).toBe(false));
    fireEvent.click(google);
    const accept = await screen.findByRole('button', { name: 'Accept policy and continue' });
    expect(accept.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('Synthetic policy fixture for tests only')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/v1/auth/meta');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(accept);
    await screen.findByText('Dashboard');
    expect(requestBody(fetch.mock.calls[2]!)).toEqual({ firebaseIdToken: proof, consentVersion: 'v2' });
    expect(mockProof).toHaveBeenCalledTimes(1);
    assertNoPersistedSecrets();
  });

  it('blocks first-time consent when actual policy content is unavailable', async () => {
    policyFixture.text = null;
    const fetch = vi.fn()
      .mockResolvedValueOnce(rejection(400, 'CONSENT_REQUIRED'))
      .mockResolvedValueOnce(response(200, { activePolicyId: 'terms-v2', activeConsentVersion: 'v2', registrationMode: 'PUBLIC' }));
    vi.stubGlobal('fetch', fetch);
    loginView();
    const google = screen.getByRole('button', { name: 'Continue with Google' });
    await waitFor(() => expect(google.hasAttribute('disabled')).toBe(false));
    fireEvent.click(google);
    const accept = await screen.findByRole('button', { name: 'Accept policy and continue' });
    expect(accept.hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('checkbox').hasAttribute('disabled')).toBe(true);
    fireEvent.click(accept);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not auto-merge matching emails or request consent after identity collision', async () => {
    const fetch = vi.fn().mockResolvedValue(rejection(409, 'IDENTITY_LINK_REQUIRED'));
    vi.stubGlobal('fetch', fetch);
    loginView();
    const google = screen.getByRole('button', { name: 'Continue with Google' });
    await waitFor(() => expect(google.hasAttribute('disabled')).toBe(false));
    fireEvent.click(google);
    await screen.findByText(/accounts are not merged automatically/);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0);
  });

  it('does not send a cancelled popup proof to the server', async () => {
    mockProof.mockResolvedValue({ kind: 'cancelled' });
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    loginView();
    const google = screen.getByRole('button', { name: 'Continue with Google' });
    await waitFor(() => expect(google.hasAttribute('disabled')).toBe(false));
    fireEvent.click(google);
    await screen.findByText('Google sign-in cancelled.');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('supports actual custom backend password sign-in without Firebase email/password', async () => {
    const fetch = vi.fn().mockResolvedValue(response(200, session));
    vi.stubGlobal('fetch', fetch);
    loginView();
    fireEvent.change(screen.getByLabelText(/Email address/i), { target: { value: user.email } });
    fireEvent.change(screen.getByLabelText(/^Password/i), { target: { value: 'synthetic-current-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    await screen.findByText('Dashboard');
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/v1/auth/login');
    expect(requestBody(fetch.mock.calls[0]!)).toEqual({ email: user.email, password: 'synthetic-current-password' });
    expect(mockProof).not.toHaveBeenCalled();
    assertNoPersistedSecrets();
  });

  it('rejects a stale popup after another tab establishes a new boundary even with delayed broadcast', async () => {
    delayMessages = true;
    let finishProof!: (p: GoogleProof) => void;
    mockProof.mockImplementation(() => new Promise(resolve => { finishProof = resolve; }));
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const first = coordinator(), other = coordinator();
    loginView(first);
    const google = screen.getByRole('button', { name: 'Continue with Google' });
    await waitFor(() => expect(google.hasAttribute('disabled')).toBe(false));
    fireEvent.click(google);
    const otherFence = other.captureFence()!;
    expect((await other.explicitMutation(otherFence, 'login', async () => ({ kind: 'success', data: session }))).result.kind).toBe('success');
    await act(async () => { finishProof({ kind: 'success', token: proof, authTime: Date.now() }); });
    await screen.findByText(/proof or policy selection expired/);
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => flushMessages());
    assertNoPersistedSecrets();
  });

  it('invalidates an old tab via storage events before delayed broadcast delivery', async () => {
    delayMessages = true;
    const old = coordinator(), current = coordinator();
    const invalidated = vi.fn();
    old.attachCallbacks({ onExternalLogout: vi.fn(), onExternalInvalidation: invalidated });
    const fence = old.captureFence()!;
    expect((await current.explicitMutation(current.captureFence()!, 'login', async () =>
      ({ kind: 'success', data: session }))).result.kind).toBe('success');
    expect(old.isFenceCurrent(fence)).toBe(false);
    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_SESSION_BOUNDARY_KEY }));
    expect(invalidated).toHaveBeenCalledExactlyOnceWith('relogin_required');
    flushMessages();
    expect(invalidated).toHaveBeenCalledTimes(1);
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect((await old.refresh()).result.kind).toBe('relogin_required');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('blocks automatic refresh in new tabs after an ambiguous explicit mutation', async () => {
    const c = coordinator();
    const result = await c.explicitMutation(c.captureFence()!, 'login', async () => ({ kind: 'uncertain', reason: 'network' }));
    expect(result.result.kind).toBe('uncertain');
    expect(JSON.parse(localStorage.getItem(AUTH_SYNC_MARKER_KEY)!).status).toBe('uncertain');
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect((await coordinator().refresh()).result.kind).toBe('uncertain');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('restores an old uncertainty marker after definitive rejection and blocks unsupported browsers', async () => {
    const marker = JSON.stringify({ status: 'uncertain', at: 1 });
    localStorage.setItem(AUTH_SYNC_MARKER_KEY, marker);
    const c = coordinator();
    const request = vi.fn(async () => ({ kind: 'rejected' as const, status: 400 }));
    expect((await c.explicitMutation(c.captureFence()!, 'login', request)).result.kind).toBe('rejected');
    expect(localStorage.getItem(AUTH_SYNC_MARKER_KEY)).toBe(marker);
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    const unsupported = coordinator();
    expect((await unsupported.explicitMutation(unsupported.captureFence()!, 'login', request)).result.kind).toBe('aborted');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch a timed-out exclusive waiter when the lock later becomes available', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
      request: (_name: string, callback: () => Promise<unknown>) => new Promise(resolve => {
        release = () => { void callback().then(resolve); };
      }),
    } });
    const c = coordinator(), request = vi.fn(async () => ({ kind: 'success' as const, data: session }));
    const pending = c.explicitMutation(c.captureFence()!, 'login', request);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await pending).result.kind).toBe('aborted');
    release(); await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
  });
});

describe('FE-03 identity-linking UI', () => {
  it('links Google only after password step-up and a fresh Google popup; hides last-factor removal', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(200, session))
      .mockResolvedValueOnce(response(200, profile(['PASSWORD'])))
      .mockResolvedValueOnce(response(200, ticketData()))
      .mockResolvedValueOnce(response(200, { provider: 'FIREBASE_GOOGLE', linkedAt: new Date().toISOString() }))
      .mockResolvedValueOnce(response(200, profile(['PASSWORD', 'FIREBASE_GOOGLE'])));
    vi.stubGlobal('fetch', fetch);
    // Let the protected child mount only after AuthProvider's restore.
    identityView();
    const link = await screen.findByRole('button', { name: 'Link Google' });
    await waitFor(() => expect(link.hasAttribute('disabled')).toBe(false));
    expect(screen.queryByRole('button', { name: 'Remove password' })).toBeNull();
    fireEvent.click(link);
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'synthetic-current-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify current password' }));
    const complete = await screen.findByRole('button', { name: 'Choose Google account and link' });
    expect(mockProof).not.toHaveBeenCalled();
    fireEvent.click(complete);
    await screen.findByRole('button', { name: 'Remove password' });
    expect(requestBody(fetch.mock.calls[2]!)).toEqual({ action: 'LINK_GOOGLE', method: 'PASSWORD', password: 'synthetic-current-password' });
    expect(requestBody(fetch.mock.calls[3]!)).toEqual({ firebaseIdToken: proof, reauthTicket: ticket });
    expect(mockProof).toHaveBeenCalledWith(true);
    assertNoPersistedSecrets();
  });

  it('requires Google step-up and dedicated password-link OTP start before completing password linking', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(200, session))
      .mockResolvedValueOnce(response(200, profile(['FIREBASE_GOOGLE'])))
      .mockResolvedValueOnce(response(200, ticketData()))
      .mockResolvedValueOnce(response(202, { message: 'If eligible, a verification code may be sent.' }))
      .mockResolvedValueOnce(response(200, { provider: 'PASSWORD', linkedAt: new Date().toISOString() }))
      .mockResolvedValueOnce(response(200, profile(['FIREBASE_GOOGLE', 'PASSWORD'])));
    vi.stubGlobal('fetch', fetch);
    identityView();
    const link = await screen.findByRole('button', { name: 'Link password' });
    await waitFor(() => expect(link.hasAttribute('disabled')).toBe(false));
    fireEvent.click(link);
    fireEvent.click(screen.getByRole('button', { name: 'Verify Google and request code' }));
    const complete = await screen.findByRole('button', { name: 'Verify code and link password' });
    fireEvent.change(screen.getByLabelText('Email verification code'), { target: { value: '123456' } });
    fireEvent.change(screen.getByLabelText('New password', { exact: true }), { target: { value: 'synthetic-new-password' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'synthetic-new-password' } });
    fireEvent.click(complete);
    await screen.findByRole('button', { name: 'Remove Google' });
    expect(requestBody(fetch.mock.calls[2]!)).toEqual({ action: 'LINK_PASSWORD', method: 'FIREBASE_GOOGLE', firebaseIdToken: proof });
    expect(fetch.mock.calls[3]?.[0]).toBe('/api/v1/auth/identities/link-password/start');
    expect(requestBody(fetch.mock.calls[3]!)).toEqual({ reauthTicket: ticket });
    expect(requestBody(fetch.mock.calls[4]!)).toEqual({ reauthTicket: ticket, emailCode: '123456', newPassword: 'synthetic-new-password' });
    assertNoPersistedSecrets();
  });

  it('requires remaining-factor proof before unlink and broadcasts session invalidation after confirmed 204', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response(200, session))
      .mockResolvedValueOnce(response(200, profile(['PASSWORD', 'FIREBASE_GOOGLE'])))
      .mockResolvedValueOnce(response(200, ticketData()))
      .mockResolvedValueOnce(response(204));
    vi.stubGlobal('fetch', fetch);
    identityView();
    const remove = await screen.findByRole('button', { name: 'Remove Google' });
    fireEvent.click(remove);
    const verify = screen.getByRole('button', { name: 'Verify remaining method and remove' });
    expect(verify.hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'synthetic-current-password' } });
    expect(verify.hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(verify);
    await screen.findByText('Signed out');
    expect(requestBody(fetch.mock.calls[2]!)).toEqual({ action: 'UNLINK_IDENTITY', target: 'FIREBASE_GOOGLE', method: 'PASSWORD', password: 'synthetic-current-password' });
    expect(fetch.mock.calls[3]?.[0]).toBe('/api/v1/auth/identities/FIREBASE_GOOGLE/unlink');
    expect(messages).toContainEqual(expect.objectContaining({ type: 'LOGOUT_ALL' }));
    assertNoPersistedSecrets();
  });
});

describe('R1 session security regressions', () => {
  const expected = { userId: user.id, sessionId: session.session.id };
  beforeEach(() => { document.cookie = DEV_CSRF_COOKIE_NAME + '=c1.test.' + expected.sessionId + '.synthetic-nonce.synthetic-mac; Path=/'; });
  afterEach(() => { document.cookie = DEV_CSRF_COOKIE_NAME + '=; Max-Age=0; Path=/'; });

  it('refuses expired-token recovery before rotating a different cookie-bound session', async () => {
    document.cookie = DEV_CSRF_COOKIE_NAME + '=c1.test.other-session.synthetic-nonce.synthetic-mac; Path=/';
    const fetch = vi.fn().mockResolvedValueOnce(rejection(401, 'AUTH_REQUIRED'));
    vi.stubGlobal('fetch', fetch);
    expect((await coordinator().logoutAll({ accessToken: 'synthetic-expired', expected })).kind).toBe('uncertain');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await coordinator().refresh()).result.kind).toBe('uncertain');
  });

  it('recovers global sign-out after a definitive expired-access response', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(rejection(401, 'AUTH_REQUIRED'))
      .mockResolvedValueOnce(response(200, { ...session, accessToken: 'synthetic-renewed' }))
      .mockResolvedValueOnce(response(204));
    vi.stubGlobal('fetch', fetch);
    expect((await coordinator().logoutAll({ accessToken: 'synthetic-expired', expected })).kind).toBe('logged_out_all');
    expect(fetch.mock.calls.map(call => call[0])).toEqual(['/api/v1/auth/logout-all', '/api/v1/auth/refresh', '/api/v1/auth/logout-all']);
    expect(fetch.mock.calls[2]?.[1].headers.Authorization).toBe('Bearer synthetic-renewed');
    expect(localStorage.getItem(AUTH_SYNC_MARKER_KEY)).toBeNull();
  });

  it.each(['session', 'principal', 'revoked', 'network'] as const)('fences unsuccessful global sign-out recovery: %s', async failure => {
    const fetch = vi.fn().mockResolvedValueOnce(rejection(401, 'AUTH_REQUIRED'));
    if (failure === 'network') fetch.mockRejectedValueOnce(new Error('network'));
    else if (failure === 'revoked') fetch.mockResolvedValueOnce(rejection(401, 'AUTH_REQUIRED'));
    else fetch.mockResolvedValueOnce(response(200, {
      ...session, user: failure === 'principal' ? { ...user, id: 'another-user' } : user,
      session: failure === 'session' ? { ...session.session, id: 'another-session' } : session.session,
    }));
    vi.stubGlobal('fetch', fetch);
    expect((await coordinator().logoutAll({ accessToken: 'synthetic-expired', expected })).kind).toBe('uncertain');
    expect((await coordinator().refresh()).result.kind).toBe('uncertain');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['logout', 'logoutAll'] as const)('fences a lost %s response across tabs', async method => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('response lost'));
    vi.stubGlobal('fetch', fetch);
    const c = coordinator();
    const result = method === 'logout' ? await c.logout({ accessToken: session.accessToken }) :
      await c.logoutAll({ accessToken: session.accessToken, expected });
    expect(result.kind).toBe('uncertain');
    expect(JSON.parse(localStorage.getItem(AUTH_SYNC_MARKER_KEY)!).status).toBe('uncertain');
    expect((await coordinator().refresh()).result.kind).toBe('uncertain');
    expect(fetch).toHaveBeenCalledTimes(1);
    assertNoPersistedSecrets();
  });

  it.each(['logout', 'logoutAll'] as const)('deduplicates storage-first delayed %s notifications', async method => {
    const first = coordinator(); const next = coordinator();
    const invalidation = vi.fn();
    next.attachCallbacks({ onExternalInvalidation: invalidation, onExternalLogout: vi.fn() });
    delayMessages = true;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(204)));
    if (method === 'logout') await first.logout();
    else await first.logoutAll({ accessToken: session.accessToken, expected });
    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_SESSION_BOUNDARY_KEY }));
    const fence = next.captureFence()!;
    flushMessages();
    expect(next.isFenceCurrent(fence)).toBe(true);
    expect(invalidation).toHaveBeenCalledTimes(1);
    expect((await next.explicitMutation(fence, 'login', async () => ({ kind: 'success', data: session }))).result.kind).toBe('success');
  });

  it('ignores duplicate logout notifications after a newer boundary is published', async () => {
    const a = coordinator(); const b = coordinator();
    const logout = vi.fn(); const invalidate = vi.fn();
    b.attachCallbacks({ onExternalInvalidation: invalidate, onExternalLogout: logout });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(204)));
    await a.logout();
    const previous = messages.at(-1);
    expect(logout).toHaveBeenCalledTimes(1);
    expect((await b.explicitMutation(b.captureFence()!, 'login', async () => ({ kind: 'success', data: session }))).result.kind).toBe('success');
    const currentFence = b.captureFence()!;
    for (const receiver of channels) receiver.onmessage?.({ data: previous } as MessageEvent);
    window.dispatchEvent(new StorageEvent('storage', { key: AUTH_SESSION_BOUNDARY_KEY }));
    expect(b.isFenceCurrent(currentFence)).toBe(true);
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it('keeps a concurrent login from dispatching during global sign-out recovery', async () => {
    const a = coordinator(); const b = coordinator();
    let complete!: (r: Response) => void;
    const fetch = vi.fn()
      .mockResolvedValueOnce(rejection(401, 'AUTH_REQUIRED'))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { complete = resolve; }))
      .mockResolvedValueOnce(response(204));
    vi.stubGlobal('fetch', fetch);
    const signingOut = a.logoutAll({ accessToken: 'synthetic-expired', expected });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const loginRequest = vi.fn(async () => ({ kind: 'success', data: session } as const));
    const loggingIn = b.explicitMutation(b.captureFence()!, 'login', loginRequest);
    complete(response(200, session));
    expect((await signingOut).kind).toBe('logged_out_all');
    expect((await loggingIn).result.kind).toBe('aborted');
    expect(loginRequest).not.toHaveBeenCalled();
  });

  it('does not allocate a channel for an unused coordinator and disposes an attached channel', () => {
    const c = coordinator();
    expect(channels.size).toBe(0);
    c.attachCallbacks({ onExternalLogout: vi.fn(), onExternalInvalidation: vi.fn() });
    expect(channels.size).toBe(1);
    c.dispose();
    expect(channels.size).toBe(0);
  });

  it('retains unresolved identity gate after fresh sign-in', async () => {
    const c = coordinator();
    const mutation = vi.fn(async () => ({ kind: 'uncertain', reason: 'network' } as const));
    expect((await c.identityMutation(c.captureFence()!, mutation)).kind).toBe('uncertain');
    expect(localStorage.getItem(AUTH_IDENTITY_PENDING_KEY)).toBe('pending');
    const other = coordinator();
    expect((await other.explicitMutation(other.captureFence()!, 'login', async () => ({ kind: 'success', data: session }))).result.kind).toBe('success');
    expect((await other.identityMutation(other.captureFence()!, mutation)).kind).toBe('aborted');
    expect(mutation).toHaveBeenCalledTimes(1);
    assertNoPersistedSecrets();
  });

  it('fails closed when BroadcastChannel construction throws', async () => {
    globalThis.BroadcastChannel = class { constructor() { throw new Error('unavailable'); } } as unknown as typeof BroadcastChannel;
    const c = coordinator();
    const mutation = vi.fn(async () => ({ kind: 'success', data: session } as const));
    expect((await c.explicitMutation(c.captureFence()!, 'login', mutation)).result.kind).toBe('aborted');
    expect(c.crossTabSupported).toBe(false);
    expect(mutation).not.toHaveBeenCalled();
  });
});

describe('P2-FE-04 account management UI', () => {
  function settingsView() {
    render(<AuthProvider coordinator={coordinator()}>
      <MemoryRouter initialEntries={['/account/settings']}><Routes>
        <Route path="/account/settings" element={<ProtectedRoute><AccountSettingsPage /></ProtectedRoute>} />
        <Route path="/login" element={<LoginPage />} />
      </Routes></MemoryRouter>
    </AuthProvider>);
  }
  const listed = [
    { id: session.session.id, isCurrent: true, approxDeviceLabel: 'Current browser', createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: '2026-12-07T00:00:00.000Z' },
    { id: 'session-other', isCurrent: false, approxDeviceLabel: 'Other browser', createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: '2026-12-07T00:00:00.000Z' },
  ];
  function settingsFetch(extra: (url: string, init: RequestInit) => Response | Promise<Response> = () => rejection(503, 'SERVICE_UNAVAILABLE'), owner = user.id) {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url === '/api/v1/auth/refresh') return response(200, session);
      if (url === '/api/v1/me' && init.method === 'GET') return response(200, { ...profile(['PASSWORD']), id: owner });
      if (url === '/api/v1/auth/sessions') return response(200, { sessions: listed });
      if (url === '/api/v1/auth/meta') return response(200, { activePolicyId: 'terms-v2', activeConsentVersion: 'v2', registrationMode: 'PUBLIC' });
      return extra(url, init);
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }
  it('persists a receipt before dispatch and only clears after authoritative recovery', async () => {
    vi.stubEnv('VITE_AUTH_OPERATION_RECEIPTS', 'true');
    vi.stubEnv('DEV', true);
    const operationId = '00000000-0000-4000-8000-000000000033';
    const receipt = { operationId, action: 'PATCH_PROFILE', expiresAt: '2099-01-01T00:00:00.000Z' };
    let writes = 0;
    const fetch = settingsFetch((url, init) => {
      if (url === '/api/v1/auth/operations') return response(201, { ...receipt, state: 'RESERVED' });
      if (url === '/api/v1/me' && init.method === 'PATCH') {
        writes++;
        expect(localStorage.getItem(AUTH_IDENTITY_PENDING_KEY)).toBe(JSON.stringify({ operationId, action: 'PATCH_PROFILE' }));
        expect((init.headers as Record<string, string>)['X-Roundset-Operation-Id']).toBe(operationId);
        return Promise.reject(new Error('synthetic lost response'));
      }
      if (url === '/api/v1/auth/operations/' + operationId) return response(200, { ...receipt, state: 'COMMITTED', resolvedAt: '2026-12-07T00:00:00.000Z' });
      return rejection(503, 'SERVICE_UNAVAILABLE');
    });
    settingsView();
    const save = await screen.findByRole('button', { name: 'Save profile' });
    fireEvent.click(save);
    const check = await screen.findByRole('button', { name: 'Check pending operation' });
    await waitFor(() => expect(save.hasAttribute('disabled')).toBe(true));
    fireEvent.click(check);
    await waitFor(() => expect(localStorage.getItem(AUTH_IDENTITY_PENDING_KEY)).toBeNull());
    expect(writes).toBe(1);
    expect(fetch.mock.calls.filter(([url]) => url === '/api/v1/auth/operations/' + operationId)).toHaveLength(1);
    assertNoPersistedSecrets();
  });
  it('never removes a legacy uncertainty marker from a profile refresh or receipt check', async () => {
    vi.stubEnv('VITE_AUTH_OPERATION_RECEIPTS', 'true');
    vi.stubEnv('DEV', true);
    localStorage.setItem(AUTH_IDENTITY_PENDING_KEY, 'pending');
    const fetch = settingsFetch();
    settingsView();
    fireEvent.click(await screen.findByRole('button', { name: 'Check pending operation' }));
    await screen.findByText('No authoritative receipt confirmed. Changes remain blocked.');
    expect(localStorage.getItem(AUTH_IDENTITY_PENDING_KEY)).toBe('pending');
    expect(fetch.mock.calls.some(([url]) => url.startsWith('/api/v1/auth/operations'))).toBe(false);
  });
  it('disables renewal without approved text and never renders a foreign profile', async () => {
    policyFixture.text = null;
    const fetch = settingsFetch();
    settingsView();
    const accept = await screen.findByRole('button', { name: 'Accept current policy' });
    expect(accept.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('Approved policy content is unavailable. Acceptance is disabled.')).toBeTruthy();
    fireEvent.click(accept);
    expect(fetch.mock.calls.some(([url]) => url === '/api/v1/me/consent')).toBe(false);
    assertNoPersistedSecrets();
  });
  it('does not disclose an account if the profile belongs to another principal', async () => {
    settingsFetch(undefined, 'foreign-user');
    settingsView();
    await screen.findByText('Account ownership or availability could not be verified.');
    expect(screen.queryByText('Email: ' + user.email + ' · Verified')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request account deletion' })).toBeNull();
  });
  function fillPasswordChange(confirmation = 'synthetic-new-password') {
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'synthetic-current-password' } });
    fireEvent.change(screen.getByLabelText('New password', { exact: true }), { target: { value: 'synthetic-new-password' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: confirmation } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm request' }));
  }
  it('requires matching new passwords before proof and uses terminal action-bound flow once', async () => {
    const fetch = settingsFetch(url => url === '/api/v1/auth/reauth' ? response(200, ticketData()) :
      url === '/api/v1/auth/password/change' ? response(204) : rejection(503, 'SERVICE_UNAVAILABLE'));
    settingsView();
    fireEvent.click(await screen.findByRole('button', { name: 'Change password' }));
    fillPasswordChange('not-matching');
    await screen.findByText('Passwords do not match.');
    expect(fetch.mock.calls.some(([url]) => url === '/api/v1/auth/reauth')).toBe(false);
    fillPasswordChange();
    await screen.findByText('Password changed. All sessions were revoked. Sign in again.');
    expect(requestBody(fetch.mock.calls.find(([url]) => url === '/api/v1/auth/reauth')!)).toEqual({ action: 'CHANGE_PASSWORD', method: 'PASSWORD', password: 'synthetic-current-password' });
    expect(requestBody(fetch.mock.calls.find(([url]) => url === '/api/v1/auth/password/change')!)).toEqual({ reauthTicket: ticket, newPassword: 'synthetic-new-password' });
    expect(fetch.mock.calls.filter(([url]) => url === '/api/v1/auth/password/change')).toHaveLength(1);
    assertNoPersistedSecrets();
  });
  it('does not change password if recent password proof is rejected', async () => {
    const fetch = settingsFetch(url => url === '/api/v1/auth/reauth' ? rejection(401, 'INVALID_CREDENTIALS') : rejection(503, 'SERVICE_UNAVAILABLE'));
    settingsView();
    fireEvent.click(await screen.findByRole('button', { name: 'Change password' }));
    fillPasswordChange();
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === '/api/v1/auth/reauth')).toBe(true));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Change password' }).hasAttribute('disabled')).toBe(false));
    expect(fetch.mock.calls.some(([url]) => url === '/api/v1/auth/password/change')).toBe(false);
    expect(localStorage.getItem(AUTH_IDENTITY_PENDING_KEY)).toBeNull();
    assertNoPersistedSecrets();
  });
  it('keeps an unresolved password change blocked after a lost response', async () => {
    const fetch = settingsFetch(url => url === '/api/v1/auth/reauth' ? response(200, ticketData()) :
      url === '/api/v1/auth/password/change' ? Promise.reject(new Error('simulated lost response')) : rejection(503, 'SERVICE_UNAVAILABLE'));
    settingsView();
    fireEvent.click(await screen.findByRole('button', { name: 'Change password' }));
    fillPasswordChange();
    await screen.findByText('Account operation outcome is unconfirmed. Do not retry the same proof.');
    expect(fetch.mock.calls.filter(([url]) => url === '/api/v1/auth/password/change')).toHaveLength(1);
    expect(localStorage.getItem(AUTH_IDENTITY_PENDING_KEY)).toBe('pending');
    assertNoPersistedSecrets();
  });
  it('requires action-bound recent proof for another device', async () => {
    const fetch = settingsFetch(url => url === '/api/v1/auth/reauth' ? response(200, ticketData()) :
      url === '/api/v1/auth/sessions/session-other/revoke' ? response(204) : rejection(503, 'SERVICE_UNAVAILABLE'));
    settingsView();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke device' }));
    expect(screen.getByRole('button', { name: 'Confirm request' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'synthetic-current-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm request' }));
    await screen.findByText('Device session revoked.');
    const step = fetch.mock.calls.find(([url]) => url === '/api/v1/auth/reauth')!;
    expect(requestBody(step)).toEqual({ action: 'REVOKE_OTHER_SESSION', target: 'session-other', method: 'PASSWORD', password: 'synthetic-current-password' });
    expect(requestBody(fetch.mock.calls.find(([url]) => url === '/api/v1/auth/sessions/session-other/revoke')!)).toEqual({ reauthTicket: ticket });
    expect(screen.queryByText('Other browser')).toBeNull();
    assertNoPersistedSecrets();
  });
  it('retains the uncertainty gate after a lost deletion response', async () => {
    const fetch = settingsFetch(url => {
      if (url === '/api/v1/auth/reauth') return response(200, ticketData());
      if (url === '/api/v1/me/account/delete') return Promise.reject(new Error('simulated lost response'));
      return rejection(503, 'SERVICE_UNAVAILABLE');
    });
    settingsView();
    fireEvent.click(await screen.findByRole('button', { name: 'Request account deletion' }));
    fireEvent.change(screen.getByLabelText('Type DELETE MY ACCOUNT'), { target: { value: 'DELETE MY ACCOUNT' } });
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'synthetic-current-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm request' }));
    await screen.findByText('Account operation outcome is unconfirmed. Do not retry the same proof.');
    expect(fetch.mock.calls.filter(([url]) => url === '/api/v1/me/account/delete')).toHaveLength(1);
    expect(localStorage.getItem(AUTH_IDENTITY_PENDING_KEY)).toBe('pending');
    assertNoPersistedSecrets();
  });
  it('redirects after accepted deletion but reports pending, not completion', async () => {
    const fetch = settingsFetch(url => url === '/api/v1/auth/reauth' ? response(200, ticketData()) :
      url === '/api/v1/me/account/delete' ? response(202, { status: 'PENDING_DELETION', requestedAt: '2026-12-07T00:00:00.000Z' }) : rejection(503, 'SERVICE_UNAVAILABLE'));
    settingsView();
    fireEvent.click(await screen.findByRole('button', { name: 'Request account deletion' }));
    fireEvent.change(screen.getByLabelText('Type DELETE MY ACCOUNT'), { target: { value: 'DELETE MY ACCOUNT' } });
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'synthetic-current-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm request' }));
    await screen.findByText('Deletion request accepted. Account deletion is pending; permanent deletion is not confirmed.');
    expect(fetch.mock.calls.filter(([url]) => url === '/api/v1/me/account/delete')).toHaveLength(1);
    assertNoPersistedSecrets();
  });
  it('completes mock phone verification start and verify flow without exposing secrets', async () => {
    const fetch = settingsFetch((url, init) => {
      if (url === '/api/v1/auth/phone/start' && init.method === 'POST') {
        return response(202, { message: 'Development mock only: no SMS was sent.' });
      }
      if (url === '/api/v1/auth/phone/verify' && init.method === 'POST') {
        return response(200, { phoneE164: '+15551234567', phoneVerifiedAt: '2026-12-11T12:00:00.000Z' });
      }
      return rejection(503, 'SERVICE_UNAVAILABLE');
    });
    settingsView();
    const phoneInput = await screen.findByLabelText('Phone number (E.164)');
    fireEvent.change(phoneInput, { target: { value: '+15551234567' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send phone verification code' }));
    await screen.findByText('Development mock only: no SMS was sent.');
    const codeInput = await screen.findByLabelText('Verification code');
    fireEvent.change(codeInput, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify phone code' }));
    await screen.findByText('Phone number verified.');
    expect(requestBody(fetch.mock.calls.find(([url]) => url === '/api/v1/auth/phone/start')!)).toEqual({ phoneE164: '+15551234567' });
    expect(requestBody(fetch.mock.calls.find(([url]) => url === '/api/v1/auth/phone/verify')!)).toEqual({ phoneE164: '+15551234567', code: '123456' });
    assertNoPersistedSecrets();
  });
});
