// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const f = vi.hoisted(() => {
  const user = { uid: 'synthetic-user' };
  const auth = { currentUser: null as typeof user | null, authStateReady: vi.fn(async () => {}) };
  const setCustomParameters = vi.fn();
  return { user, auth, setCustomParameters, initializeApp: vi.fn(() => ({})),
    initializeAuth: vi.fn(() => auth), memory: {}, resolver: {},
    signIn: vi.fn(async () => ({ user })), reauth: vi.fn(async () => ({ user })),
    getResult: vi.fn(), signOut: vi.fn(async () => { auth.currentUser = null; }) };
});
vi.mock('firebase/app', () => ({ initializeApp: f.initializeApp }));
vi.mock('firebase/auth', () => ({
  initializeAuth: f.initializeAuth, inMemoryPersistence: f.memory, browserPopupRedirectResolver: f.resolver,
  GoogleAuthProvider: class { setCustomParameters = f.setCustomParameters; },
  signInWithPopup: f.signIn, reauthenticateWithPopup: f.reauth, getIdTokenResult: f.getResult, signOut: f.signOut,
}));
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  vi.stubEnv('VITE_FIREBASE_GOOGLE_ENABLED', 'true');
  vi.stubEnv('VITE_FIREBASE_PROJECT_ID', 'roundset-test-project');
  vi.stubEnv('VITE_FIREBASE_API_KEY', 'synthetic-public-browser-key');
  vi.stubEnv('VITE_FIREBASE_APP_ID', '1:123:web:abc123');
  f.auth.currentUser = null;
  f.signIn.mockResolvedValue({ user: f.user }); f.reauth.mockResolvedValue({ user: f.user });
  f.signOut.mockImplementation(async () => { f.auth.currentUser = null; });
  f.getResult.mockResolvedValue({ signInProvider: 'google.com', token: 'synthetic-proof', authTime: new Date().toISOString() });
});
afterEach(() => vi.unstubAllEnvs());
describe('Firebase proof adapter (mocked SDK boundaries; not live OAuth)', () => {
  it('initializes only in-memory persistence with the pinned project handler and signs out after proof', async () => {
    const { prepareGoogleProofClient } = await import('../lib/auth/firebaseProof');
    const client = await prepareGoogleProofClient();
    expect(f.initializeApp).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'roundset-test-project', authDomain: 'roundset-test-project.firebaseapp.com',
    }), 'roundset-google-proof');
    expect(f.initializeAuth).toHaveBeenCalledWith(expect.anything(), { persistence: f.memory, popupRedirectResolver: f.resolver });
    expect((await client?.proof())?.kind).toBe('success');
    expect(f.signIn).toHaveBeenCalledTimes(1);
    expect(f.signOut).toHaveBeenCalledTimes(1);
  });

  it('does not initialize when opt-in is disabled', async () => {
    vi.stubEnv('VITE_FIREBASE_GOOGLE_ENABLED', 'false');
    const { prepareGoogleProofClient } = await import('../lib/auth/firebaseProof');
    expect(await prepareGoogleProofClient()).toBeNull();
    expect(f.initializeApp).not.toHaveBeenCalled();
  });

  it('uses a fresh reauthentication popup for an existing Firebase user and rejects stale auth_time', async () => {
    f.auth.currentUser = f.user;
    f.getResult.mockResolvedValue({ signInProvider: 'google.com', token: 'synthetic-proof', authTime: new Date(Date.now() - 301000).toISOString() });
    const { prepareGoogleProofClient } = await import('../lib/auth/firebaseProof');
    const client = await prepareGoogleProofClient();
    expect(await client?.proof(true)).toEqual({ kind: 'invalid' });
    expect(f.reauth).toHaveBeenCalledTimes(1);
    expect(f.signIn).not.toHaveBeenCalled();
    expect(f.signOut).toHaveBeenCalledTimes(1);
  });

  it('classifies popup cancellation without exposing SDK error data and fails closed if cleanup fails', async () => {
    f.signIn.mockRejectedValueOnce({ code: 'auth/popup-closed-by-user', token: 'secret-never-returned' });
    const { prepareGoogleProofClient } = await import('../lib/auth/firebaseProof');
    const client = await prepareGoogleProofClient();
    expect(await client?.proof()).toEqual({ kind: 'cancelled' });
    f.signOut.mockRejectedValueOnce(new Error('cleanup failed'));
    expect(await client?.proof()).toEqual({ kind: 'unavailable' });
    expect(await client?.proof()).toEqual({ kind: 'unavailable' });
    expect(f.signIn).toHaveBeenCalledTimes(2);
  });
});
