import { describe, it, expect, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import type { StepUpService } from '../src/modules/auth/step-up/step-up.service.js';

const origin = 'http://localhost:5173';
const paths = [
  '/reauth', '/password/change', '/identities/link-google',
  '/identities/link-password/start', '/identities/link-password', '/identities/PASSWORD/unlink',
] as const;
const valid = [
  { action: 'CHANGE_PASSWORD', method: 'PASSWORD', password: 'synthetic-current-password!' },
  { newPassword: 'synthetic-new-password!', reauthTicket: 'synthetic' },
  { firebaseIdToken: 'synthetic.header.signature', reauthTicket: 'synthetic' },
  { reauthTicket: 'synthetic' },
  { newPassword: 'synthetic-new-password!', emailCode: '123456', reauthTicket: 'synthetic' },
  { reauthTicket: 'synthetic' },
];
function fixture(proxy = false) {
  const secret = randomBytes(32).toString('hex');
  const env = loadEnv({ NODE_ENV: 'test', WEB_ORIGIN: origin,
    ...(proxy ? { INGRESS_MODE: 'PAGES_PROXY', EDGE_AUTH_SECRET_CURRENT: secret } : {}) });
  const authenticate = vi.fn(async () => { throw Error('must not reach authentication'); });
  const assertReady = vi.fn(async () => { throw Error('must not reach readiness'); });
  const app = createApp({ env, stepUp: { service: { authenticate } as unknown as StepUpService, assertReady } });
  const post = (path: string, ip = '192.0.2.1') => {
    const r = request(app).post('/api/v1/auth' + path).set('Origin', origin);
    return proxy ? r.set('X-Roundset-Edge-Auth', secret).set('X-Roundset-Client-IP', ip)
      .set('X-Forwarded-For', '203.0.113.99') : r;
  };
  return { app, post, authenticate, assertReady };
}
describe('A07a pre-database shared flood admission', () => {
  it('limits all six routes across malformed, oversized and valid requests before readiness or authorization', async () => {
    const f = fixture();
    const oversized = JSON.stringify({ extra: 'x'.repeat(64 * 1024) });
    for (let i = 0; i < 60; i++) {
      const response = await f.post(paths[i % paths.length]!).type('application/json').send(i % 2 ? oversized : '{');
      expect(response.status).toBe(i % 2 ? 413 : 400);
    }
    for (let i = 0; i < paths.length; i++) {
      const blocked = await f.post(paths[i]!).send(valid[i]!);
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('AUTH_RATE_LIMITED');
      expect(blocked.headers['cache-control']).toBe('no-store');
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    }
    expect((await f.post('/login').send({})).status).toBe(429);
    expect((await f.post('/refresh').send({})).status).toBe(429);
    expect((await f.post('/google/exchange').send({})).status).toBe(429);
    expect(f.authenticate).not.toHaveBeenCalled();
    expect(f.assertReady).not.toHaveBeenCalled();
    expect((await request(f.app).get('/api/v1/auth/meta')).status).toBe(200);
  }, 15000);

  it('shares the 120 request process budget across old and new endpoints and trusted IPs', async () => {
    const f = fixture(true);
    for (let i = 0; i < 60; i++) {
      expect((await f.post('/login', '192.0.2.1').type('application/json').send('{')).status).toBe(400);
      expect((await f.post(paths[i % paths.length]!, '192.0.2.2').type('application/json').send('{')).status).toBe(400);
    }
    const blocked = await f.post('/reauth', '192.0.2.3').send(valid[0]!);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('AUTH_RATE_LIMITED');
    expect(f.authenticate).not.toHaveBeenCalled();
    expect(f.assertReady).not.toHaveBeenCalled();
  }, 15000);

  it('blocks rotating trusted IPv6 host addresses across step-up routes within a /64', async () => {
    const f = fixture(true);
    for (let i = 1; i <= 60; i++) {
      const response = await f.post(paths[i % paths.length]!, '2001:db8:1234:5678::' + i.toString(16))
        .type('application/json').send('{');
      expect(response.status).toBe(400);
    }
    const blocked = await f.post('/reauth', '2001:db8:1234:5678::ffff').send(valid[0]!);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('AUTH_RATE_LIMITED');
    expect(blocked.headers['cache-control']).toBe('no-store');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    const distinct = await f.post('/reauth', '2001:db8:1234:5679::1').type('application/json').send('{');
    expect(distinct.status).toBe(400);
    expect(f.authenticate).not.toHaveBeenCalled();
    expect(f.assertReady).not.toHaveBeenCalled();
  }, 15000);

  it('rejects missing and foreign origin before authorization and is disabled by default', async () => {
    const f = fixture();
    expect((await request(f.app).post('/api/v1/auth/reauth').send(valid[0]!)).status).toBe(403);
    expect((await f.post('/reauth').set('Origin','https://other.example').send(valid[0]!)).status).toBe(403);
    expect(f.authenticate).not.toHaveBeenCalled();
    expect(f.assertReady).not.toHaveBeenCalled();
    const disabled = createApp({ env: loadEnv({ NODE_ENV: 'test', WEB_ORIGIN: origin }) });
    expect((await request(disabled).post('/api/v1/auth/reauth').set('Origin',origin).send(valid[0]!)).status).toBe(503);
  });
});
