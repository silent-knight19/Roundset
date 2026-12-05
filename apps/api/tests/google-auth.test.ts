import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { FirebaseGoogleVerifier } from '../src/modules/auth/google/firebase-verifier.js';

const project = 'roundset-test-fixture';
const origin = 'http://localhost:5173';
const token = 'synthetic.header.signature';
const now = () => Math.floor(Date.now() / 1000);
const claims = () => ({
  uid: 'synthetic-uid', sub: 'synthetic-uid', aud: project, iss: 'https://securetoken.google.com/' + project,
  email: ' Candidate@Example.test ', email_verified: true, auth_time: now() - 60, iat: now(), exp: now() + 3600,
  firebase: { sign_in_provider: 'google.com' },
  admin: true,
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('P2-AUTH-02 Firebase proof boundary', () => {
  it('requires revoked/disabled-user checking and returns only normalized verified proof', async () => {
    const verifyIdToken = vi.fn(async () => claims());
    const verifier = new FirebaseGoogleVerifier({ verifyIdToken }, project);
    expect(await verifier.verify(token)).toEqual({
      uid: 'synthetic-uid', email: 'candidate@example.test', authTime: expect.any(Number), expiresAt: expect.any(Number),
    });
    expect(verifyIdToken).toHaveBeenCalledExactlyOnceWith(token, true);
  });

  it.each([
    { aud: 'other-project' }, { iss: 'https://securetoken.google.com/other-project' },
    { sub: 'wrong-uid' }, { uid: ' padded ' }, { email_verified: false },
    { email: 'not-an-email' }, { exp: 1 }, { auth_time: 1e12 }, { iat: 1e12 },
    { firebase: { sign_in_provider: 'password' } }, { firebase: { sign_in_provider: 'google.com', tenant: 'other' } },
  ])('rejects invalid verified claim shape %j', async invalid => {
    const verifier = new FirebaseGoogleVerifier({ verifyIdToken: async () => ({ ...claims(), ...invalid }) }, project);
    await expect(verifier.verify(token)).rejects.toMatchObject({ statusCode: 401 });
  });

  it.each(['auth/id-token-revoked', 'auth/id-token-expired', 'auth/user-disabled', 'auth/invalid-id-token'])(
    'maps invalid SDK proof %s to generic unauthorized without leaking details', async code => {
      const verifier = new FirebaseGoogleVerifier({ verifyIdToken: async () => { throw Object.assign(new Error('private SDK detail'), { code }); } }, project);
      await expect(verifier.verify(token)).rejects.toMatchObject({ statusCode: 401, message: 'Invalid Google proof' });
    }
  );

  it('rejects malformed proof before SDK work and forbids the Firebase auth emulator', async () => {
    const verifyIdToken = vi.fn(async () => claims());
    const verifier = new FirebaseGoogleVerifier({ verifyIdToken }, project);
    await expect(verifier.verify('not-a-jwt')).rejects.toMatchObject({ statusCode: 401 });
    vi.stubEnv('FIREBASE_AUTH_EMULATOR_HOST', '127.0.0.1:9099');
    await expect(verifier.verify(token)).rejects.toMatchObject({ statusCode: 503 });
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it('uses auth_time, not fresh iat, for step-up', async () => {
    const verifier = new FirebaseGoogleVerifier({ verifyIdToken: async () => ({ ...claims(), auth_time: now() - 301 }) }, project);
    await expect(verifier.verify(token)).resolves.toBeDefined();
    await expect(verifier.verifyFresh(token)).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
  });

  it('bounds provider concurrency even after HTTP deadline and recovers only on actual settlement', async () => {
    vi.useFakeTimers();
    let finish!: (v: unknown) => void;
    const held = new Promise<unknown>(resolve => { finish = resolve; });
    const verifyIdToken = vi.fn(() => held);
    const verifier = new FirebaseGoogleVerifier({ verifyIdToken }, project);
    const one = expect(verifier.verify(token)).rejects.toMatchObject({ statusCode: 503 });
    const two = expect(verifier.verify(token)).rejects.toMatchObject({ statusCode: 503 });
    await expect(verifier.verify(token)).rejects.toMatchObject({ statusCode: 503 });
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all([one, two]);
    await expect(verifier.verify(token)).rejects.toMatchObject({ statusCode: 503 });
    expect(verifyIdToken).toHaveBeenCalledTimes(2);
    finish(claims());
    await vi.advanceTimersByTimeAsync(0);
    await expect(verifier.verify(token)).resolves.toMatchObject({ uid: 'synthetic-uid' });
  });

  it('sanitizes provider outage', async () => {
    const verifier = new FirebaseGoogleVerifier({ verifyIdToken: async () => { throw Error('private provider error'); } }, project);
    await expect(verifier.verify(token)).rejects.toMatchObject({ statusCode: 503, message: 'Google authentication is unavailable' });
  });
});

describe('Google exchange HTTP boundary', () => {
  const env = loadEnv({ NODE_ENV: 'test', WEB_ORIGIN: origin });
  it('is unavailable by default, and refuses unsafe opt-in configuration', async () => {
    expect(loadEnv({ NODE_ENV: 'test' }).AUTH_DEV_GOOGLE_ENABLED).toBe(false);
    expect(() => loadEnv({ NODE_ENV: 'test', AUTH_DEV_GOOGLE_ENABLED: 'true', FIREBASE_PROJECT_ID: project })).toThrow(/AUTH_DEV_GOOGLE_ENABLED/);
    const res = await request(createApp({ env })).post('/api/v1/auth/google/exchange').set('Origin', origin).send({ firebaseIdToken: token });
    expect(res.status).toBe(503);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['set-cookie']).toBeUndefined();
  });
  it('rejects wrong origin, excess fields and shared-budget exhaustion before verification', async () => {
    const exchange = vi.fn(async () => { throw Error('must not call'); });
    const assertReady = vi.fn(async () => {});
    const app = createApp({ env, googleAuth: { exchange, assertReady } });
    const post = (path = '/google/exchange') => request(app).post('/api/v1/auth' + path).set('Origin', origin);
    expect((await post().set('Origin', 'https://invalid.example').send({ firebaseIdToken: token })).status).toBe(403);
    expect((await post().send({ firebaseIdToken: token, role: 'ADMIN' })).status).toBe(400);
    for (let i = 0; i < 59; i += 1) expect((await post('/login').send({})).status).toBe(400);
    const blocked = await post().send({ firebaseIdToken: token });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(exchange).not.toHaveBeenCalled();
    expect(assertReady).not.toHaveBeenCalled();
  }, 15000);
});
