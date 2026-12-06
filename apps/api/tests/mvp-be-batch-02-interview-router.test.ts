import express from 'express';
import request from 'supertest';
import { describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createInterviewRouter } from '../src/routes/interviews.js';
import { InProcessFloodShedder } from '../src/modules/auth/rate-limit/flood-shedder.js';
import { createCorsMiddleware } from '../src/core/security.js';
import { requestIdMiddleware } from '../src/core/request-id.js';
import { UnauthorizedError } from '../src/core/errors.js';
import { InterviewBoundaryError, type InterviewBoundary } from '../src/modules/interview/boundary.js';
import type { AccessTokenPayload } from '../src/modules/auth/session/types.js';

const origin = 'http://localhost:5173';
const claims: AccessTokenPayload = { sub: '0123456789abcdef01234567', sid: randomUUID(), epoch: 1,
  jti: randomUUID(), iss: 'test', aud: 'test', iat: 0, exp: 9999999999 };
const config = { role: 'backend_engineer', track: 'node_ts', topic: 'api_design',
  difficulty: 'EASY', mode: 'TEXT', durationMinutes: 15 };
function fixture() {
  const now = new Date().toISOString();
  const snapshot = { interviewId: 'interview', status: 'PREFLIGHT' as const, version: 0, publicSequence: 0,
    serverNow: now, startedAt: null, effectiveDeadlineAt: null, currentQuestion: null };
  const create = vi.fn(async () => ({ interview: snapshot, operationReceipt: {
    operationId: 'op', committedOutcome: 'PREFLIGHT' as const, committedAt: now,
  } }));
  const get = vi.fn(async () => snapshot);
  const service = { create, get } as unknown as InterviewBoundary;
  const authenticate = vi.fn(async (raw: string | undefined) => {
    if (raw !== 'Bearer synthetic') throw new UnauthorizedError();
    return claims;
  });
  const app = express();
  app.use(requestIdMiddleware, createCorsMiddleware(origin));
  app.use('/api/v1', createInterviewRouter({ allowedOrigin: origin, admission: new InProcessFloodShedder(),
    assertReady: async () => {}, authenticate, interviews: service }));
  return { app, create, get, authenticate };
}
describe('unmounted interview HTTP adapter in test app only', () => {
  it('strict Origin, Fetch Metadata, key, authorization and body before mutation', async () => {
    const f = fixture();
    const post = () => request(f.app).post('/api/v1/interviews');
    expect((await post().send(config)).status).toBe(403);
    expect((await post().set('Origin', origin).set('Sec-Fetch-Site', 'cross-site').send(config)).status).toBe(403);
    expect((await post().set('Origin', origin).set('Idempotency-Key', 'invalid').send(config)).status).toBe(400);
    const valid = () => post().set('Origin', origin).set('Idempotency-Key', randomUUID());
    expect((await valid().send(config)).status).toBe(401);
    expect((await valid().set('Authorization', 'Bearer synthetic').send({ ...config, userId: 'foreign' })).status).toBe(400);
    expect(f.create).not.toHaveBeenCalled();
    const key = randomUUID();
    const result = await post().set('Origin', origin).set('Idempotency-Key', key)
      .set('Authorization', 'Bearer synthetic').send(config);
    expect(result.status).toBe(201);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ claims, key }), config);
  });
  it('GET strictly rejects extra query and does not call mutation boundary', async () => {
    const f = fixture();
    expect((await request(f.app).get('/api/v1/interviews/interview?userId=other')
      .set('Authorization', 'Bearer synthetic')).status).toBe(400);
    expect(f.get).not.toHaveBeenCalled();
    expect((await request(f.app).get('/api/v1/interviews/interview').set('Authorization', 'Bearer synthetic')).status).toBe(200);
    expect(f.get).toHaveBeenCalledWith(claims, 'interview');
    expect(f.create).not.toHaveBeenCalled();
  });
  it('sanitizes service failures and rejects malformed response without leaking private data', async () => {
    const f = fixture();
    const get = () => request(f.app).get('/api/v1/interviews/interview').set('Authorization', 'Bearer synthetic');
    f.get.mockRejectedValueOnce(new Error('private transcript content'));
    const fail = await get();
    expect(fail.status).toBe(503);
    expect(JSON.stringify(fail.body)).not.toContain('private transcript');
    f.get.mockRejectedValueOnce(new InterviewBoundaryError(409, 'ACTIVE_INTERVIEW_EXISTS',
      { activeInterviewId: 'owned', currentStatus: 'READY', allowedNextAction: 'RECONCILE' }));
    const owned = await get();
    expect(owned.status).toBe(409);
    expect(owned.body.error.details.activeInterviewId).toBe('owned');
  });
  it('approved CORS preflight allows Idempotency-Key', async () => {
    const f = fixture();
    const res = await request(f.app).options('/api/v1/interviews').set('Origin', origin)
      .set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'authorization,idempotency-key');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-headers'].toLowerCase()).toContain('idempotency-key');
  });
});
