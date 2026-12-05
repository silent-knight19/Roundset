import { describe, it, expect, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { MockSmsSender } from '../src/modules/auth/phone/mock-sms.sender.js';
import type { PhoneContactService } from '../src/modules/auth/phone/phone-contact.service.js';
import { createPhoneRouter } from '../src/routes/phone.js';
import { InProcessFloodShedder } from '../src/modules/auth/rate-limit/flood-shedder.js';
import { createErrorHandler } from '../src/core/errors.js';

const origin = 'http://localhost:5173';
const body = { phoneE164: '+12025550199' };

describe('A06 isolated mock SMS boundaries', () => {
  it('never exposes mock OTP capture by default and refuses production/capture outside test', async () => {
    expect(() => new MockSmsSender({ nodeEnv: 'production' })).toThrow();
    expect(() => new MockSmsSender({ nodeEnv: 'development', enableTestOtpCapture: true })).toThrow();
    const sender = new MockSmsSender({ nodeEnv: 'test' });
    expect(await sender.sendOtpSms({ ...body, otpCode: '123456', correlationId: 'test-only', generation: 1 })).toEqual({ accepted: true });
    expect(sender.getTestOtp('test-only')).toBeUndefined();
  });

  it('rejects delivery and bounds explicit test OTP capture with TTL', async () => {
    const sender = new MockSmsSender({ nodeEnv: 'test', enableTestOtpCapture: true });
    const failure = new MockSmsSender({ nodeEnv: 'test', enableTestOtpCapture: true, shouldAccept: false });
    expect(await failure.sendOtpSms({ ...body, otpCode: '123456', correlationId: 'fail', generation: 1 })).toEqual({ accepted: false });
    expect(failure.getTestOtp('fail')).toBeUndefined();
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 101; i++) await sender.sendOtpSms({ ...body, otpCode: '123456', correlationId: String(i), generation: 1 });
      expect(sender.getTestOtp('0')).toBeUndefined();
      expect(sender.getTestOtp('100')).toBe('123456');
      vi.advanceTimersByTime(300_000);
      expect(sender.getTestOtp('100')).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])('refuses unavailable provider before service readiness (production=%s)', async production => {
    const assertReady = vi.fn(async () => {});
    const service = { start: vi.fn(), verify: vi.fn() } as unknown as PhoneContactService;
    const app = express();
    app.use('/api/v1/auth', createPhoneRouter({ allowedOrigin: origin, enabled: production,
      isProduction: production, admission: new InProcessFloodShedder(), services: { service, assertReady } }));
    app.use(createErrorHandler());
    for (const [path, input] of [['start', body], ['verify', { ...body, code: '123456' }]] as const) {
      const res = await request(app).post('/api/v1/auth/phone/' + path).set('Origin', origin).send(input);
      expect(res.status).toBe(503);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.body.error.code).toBe('AUTH_PROVIDER_UNAVAILABLE');
    }
    expect(assertReady).not.toHaveBeenCalled();
    expect(service.start).not.toHaveBeenCalled();
    expect(service.verify).not.toHaveBeenCalled();
  });

  it('rejects unauthorised origins, invalid phone DTOs and shares pre-parser ingress limits', async () => {
    const env = loadEnv({ NODE_ENV: 'test', WEB_ORIGIN: origin, AUTH_DEV_MOCK_EMAIL: 'true',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0',
      AUTH_CHALLENGE_HMAC_KEY: randomBytes(32).toString('hex'), REFRESH_HMAC_KEY: randomBytes(32).toString('hex'),
      REFRESH_DIGEST_KEY: randomBytes(32).toString('hex'), CSRF_HMAC_KEY: randomBytes(32).toString('hex') });
    const assertReady = vi.fn(async () => {});
    const service = { start: vi.fn(), verify: vi.fn() } as unknown as PhoneContactService;
    const app = createApp({ env, phone: { service, assertReady } });
    const post = (path: string) => request(app).post('/api/v1/auth' + path).set('Origin', origin);
    expect((await request(app).post('/api/v1/auth/phone/start').send(body)).status).toBe(403);
    expect((await post('/phone/start').set('Sec-Fetch-Site', 'cross-site').send(body)).status).toBe(403);
    expect((await post('/phone/start').send({ phoneE164: '01234' })).status).toBe(400);
    expect((await post('/phone/verify').send({ ...body, code: '12345' })).status).toBe(400);
    expect((await post('/phone/start').send({ ...body, userId: 'foreign' })).status).toBe(400);
    for (let i = 0; i < 57; i++) {
      const path = i % 3 === 0 ? '/login' : i % 3 === 1 ? '/phone/start' : '/phone/verify';
      expect((await post(path).type('application/json').send('{')).status).toBe(400);
    }
    const limited = await post('/phone/start').send(body);
    expect(limited.status).toBe(429);
    expect(limited.headers['cache-control']).toBe('no-store');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await post('/refresh').send({})).status).toBe(429);
    expect(assertReady).not.toHaveBeenCalled();
    expect(service.start).not.toHaveBeenCalled();
    expect(service.verify).not.toHaveBeenCalled();
  }, 15000);
});
