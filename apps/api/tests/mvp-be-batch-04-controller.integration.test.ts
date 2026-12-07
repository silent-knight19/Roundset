import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose, { type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EntitlementService } from '../src/modules/entitlements/service.js';
import { PersistentInterviewFixture } from '../src/modules/interview/controller.js';
import type { InterviewFixtureProvider } from '../src/modules/interview/fixtureGeneration.js';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { UnauthorizedError } from '../src/core/errors.js';
import request from 'supertest';
import { SignJWT, jwtVerify, generateKeyPair } from 'jose';
import { usageModels } from '../src/modules/entitlements/models.js';
import { ensureIdentityIndexes, getUserModel, getSessionModel, getSecurityAuditEventModel } from '../src/modules/identity/models/index.js';
import type { AccessTokenPayload } from '../src/modules/auth/session/types.js';

const docker = promisify(execFile);
const localUri = 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0';
const onCI = process.env.GITHUB_ACTIONS === 'true' && process.env.CI === 'true';
const enabled = onCI || process.env.RUN_AUTH_REPLICA_TESTS === 'true';
const required = { policyId: 'fence-test-policy', version: 'fence-v1' };
const name = 'roundset-controller-' + randomUUID();
let containerCreated = false;

async function waitForMongo(args: string[]): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try { await docker('docker', args, { timeout: 5000 }); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw new Error('Disposable MongoDB did not become ready');
}

describe.skipIf(!enabled)('MVP-BE-BATCH-04 persistent isolated interview journey', () => {
  let conn: Connection;
  let other: Connection;
  let service: EntitlementService;
  let second: EntitlementService;
  let controller: PersistentInterviewFixture;
  let provider: InterviewFixtureProvider;

  beforeAll(async () => {
    let uri = localUri;
    if (onCI && process.env.RUN_AUTH_REPLICA_TESTS !== 'true') {
      // Existing CI invokes only named legacy replica suites. This test-only
      // container runs inside ordinary npm test, on a random loopback port.
      await docker('docker', ['run', '--rm', '-d', '--name', name, '-p', '127.0.0.1::27017',
        'mongo:8.0', '--replSet', 'rs0', '--bind_ip_all'], { timeout: 120000 });
      containerCreated = true;
      await waitForMongo(['exec', name, 'mongosh', '--quiet', '--eval', 'quit(db.adminCommand({ping:1}).ok === 1 ? 0 : 1)']);
      await docker('docker', ['exec', name, 'mongosh', '--quiet', '--eval',
        'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:27017"}]})'], { timeout: 15000 });
      await waitForMongo(['exec', name, 'mongosh', '--quiet', '--eval', 'quit(db.hello().isWritablePrimary ? 0 : 1)']);
      const port = (await docker('docker', ['port', name, '27017/tcp'], { timeout: 5000 })).stdout.trim();
      if (!/^127\.0\.0\.1:\d{1,5}$/.test(port)) throw new Error('Unsafe Mongo port mapping');
      uri = 'mongodb://' + port + '/roundset_test?replicaSet=rs0&directConnection=true';
    } else if (process.env.MONGODB_TEST_URI !== localUri) {
      throw new Error('Only the disposable loopback replica set is permitted');
    }
    conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 }).asPromise();
    other = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 }).asPromise();
    const hello = await conn.db!.admin().command({ hello: 1 });
    if (hello.setName !== 'rs0' || !hello.isWritablePrimary) throw new Error('Replica-set primary required');
    await ensureIdentityIndexes(conn);
    service = new EntitlementService(conn);
    second = new EntitlementService(other);
    await service.initialize();
    await second.initialize();
    provider = { generate: async input => input.expected,
      evaluate: async input => ({ schemaVersion: 'GroupedEvaluation.v1', questions: input.questions.map(q => ({
        questionId: q.questionId, criteria: q.rubric.map(c => ({ criterion: c.criterion, scoreTenths: 0, evidence: [] })),
      })) }) };
    controller = await PersistentInterviewFixture.createReplicaFixture(conn, required, provider);
  }, 240000);

  afterAll(async () => {
    try { await conn?.close(); await other?.close(); }
    finally {
      if (containerCreated) await docker('docker', ['rm', '-f', '-v', name], { timeout: 15000 });
    }
  }, 30000);

  async function fixture(audit = true) {
    const now = new Date();
    const user = await getUserModel(conn).create({
      emailNormalized: randomUUID() + '@example.test', emailVerifiedAt: now, displayName: 'Fence fixture',
      consentVersion: required.version, consentAt: now,
    });
    const session = await getSessionModel(conn).create({
      sessionId: randomUUID(), userId: user._id, epochAtIssue: user.sessionEpoch,
      lastUsedAt: now, idleExpiresAt: new Date(now.getTime() + 120000),
      absoluteExpiresAt: new Date(now.getTime() + 240000), currentRefreshDigest: randomUUID(),
    });
    if (audit) await getSecurityAuditEventModel(conn).create({
      eventId: randomUUID(), eventType: 'CONSENT_ACCEPTED', targetId: String(user._id),
      requestId: randomUUID(), outcome: 'SUCCESS', at: now,
      metadata: { userId: String(user._id), policyId: required.policyId, consentVersion: required.version, consentAt: now },
    });
    const claims: AccessTokenPayload = { sub: String(user._id), sid: session.sessionId, epoch: user.sessionEpoch,
      exp: Math.floor(Date.now() / 1000) + 120, iat: 0, jti: randomUUID(), iss: 'test', aud: 'test' };
    return { user, session, claims };
  }

  const config = { role: 'backend_engineer', track: 'node_ts', topic: 'api_design', difficulty: 'EASY',
    mode: 'TEXT', durationMinutes: 15 } as const;
  const ctx = (claims: AccessTokenPayload, key = randomUUID()) => ({ claims, key, requestId: randomUUID() });
  async function ready(claims: AccessTokenPayload, svc = controller) {
    const created = await svc.create(ctx(claims), config);
    return svc.preflight(ctx(claims), created.interview.interviewId, { expectedVersion: created.interview.version });
  }
  it('authenticated HTTP CREATE → PREFLIGHT → START → FINALIZE → ADVANCE → COMPLETE → EVALUATE → RESULT → HISTORY', async () => {
    const f = await fixture(), foreign = await fixture();
    const keys = await generateKeyPair('EdDSA');
    const issue = (claims: AccessTokenPayload) => new SignJWT({ ...claims }).setProtectedHeader({ alg: 'EdDSA' }).sign(keys.privateKey);
    const token = await issue(f.claims), otherToken = await issue(foreign.claims);
    const origin = 'http://localhost:5173';
    const authenticate = async (raw: string | undefined) => {
        if (!raw?.startsWith('Bearer ')) throw new UnauthorizedError();
        try { return (await jwtVerify(raw.slice(7), keys.publicKey, { algorithms: ['EdDSA'], issuer: 'test', audience: 'test' })).payload as unknown as AccessTokenPayload; }
        catch { throw new UnauthorizedError(); }
      };
    const app = createApp({ env: loadEnv({ NODE_ENV: 'test', MOCK_DATABASE: true, WEB_ORIGIN: origin }),
      interviewFixture: { service: controller, authenticate, assertReady: async () => {} },
      entitlements: { authenticate, assertReady: async () => {}, lookup: claims => service.lookup(claims) } });
    const post = (path: string, body: object, key = randomUUID()) => request(app).post('/api/v1' + path)
      .set('Origin', origin).set('Authorization', 'Bearer ' + token).set('Idempotency-Key', key).send(body);
    const get = (path: string, t = token) => request(app).get('/api/v1' + path).set('Authorization', 'Bearer ' + t);
    expect((await get('/entitlements/me')).body.data.available).toBe(1);
    const key = randomUUID();
    const created = await post('/interviews', config, key);
    expect(created.status).toBe(201);
    const c = created.body.data.interview;
    const id = c.interviewId, path = '/interviews/' + id;
    expect((await post('/interviews', config, key)).body.data.interview.interviewId).toBe(id);
    expect((await post('/interviews', { ...config, difficulty: 'HARD' }, key)).status).toBe(409);
    expect((await get(path, otherToken)).status).toBe(404);
    const pre = await post(path + '/preflight', { expectedVersion: c.version });
    expect(pre.status).toBe(200);
    const startKey = randomUUID(), startInput = { expectedVersion: pre.body.data.interview.version };
    const started = await post(path + '/start', startInput, startKey);
    expect(started.status).toBe(200);
    let state = started.body.data.interview;
    expect(state.status).toBe('ACTIVE');
    expect(Date.parse(state.effectiveDeadlineAt) - Date.parse(state.startedAt)).toBe(900000);
    expect((await post(path + '/start', startInput, startKey)).body.data.interview.currentQuestion.questionId).toBe(state.currentQuestion.questionId);
    const q = state.currentQuestion;
    const answerInput = { questionId: q.questionId, answerText: 'Synthetic test answer', revision: 1, expectedSequence: state.publicSequence };
    const final = await post(path + '/turns/' + q.turnId + '/finalize', answerInput);
    expect(final.status).toBe(200);
    state = final.body.data.interview;
    expect(state.recovery.closedTurnId).toBe(q.turnId);
    expect((await post(path + '/turns/' + q.turnId + '/finalize', { ...answerInput, answerText: 'changed' })).status).toBe(409);
    expect((await get(path + '/next')).body.data.generationStatus).toBe('LEASE_EXPIRED');
    const advanceInput = { expectedSequence: state.publicSequence };
    const advanced = await post(path + '/turns/' + q.turnId + '/advance', advanceInput);
    expect(advanced.status).toBe(200);
    state = advanced.body.data.interview;
    expect((await post(path + '/turns/' + q.turnId + '/advance', advanceInput)).body.data.interview.currentQuestion.questionId).toBe(state.currentQuestion.questionId);
    const completed = await post(path + '/complete', { expectedVersion: state.version });
    expect(completed.status).toBe(200);
    state = completed.body.data.interview;
    expect(state.status).toBe('COMPLETED');
    const evalKey = randomUUID(), evaluationInput = { expectedVersion: state.version };
    const evaluated = await post(path + '/evaluate', evaluationInput, evalKey);
    expect(evaluated.status).toBe(200);
    expect(evaluated.body.data.result).toEqual({ status: 'AVAILABLE', overallScore: 0 });
    expect((await post(path + '/evaluate', evaluationInput, evalKey)).body.data).toMatchObject({ operationReceipt: evaluated.body.data.operationReceipt, result: evaluated.body.data.result });
    expect((await get(path + '/result')).body.data).toEqual(evaluated.body.data.result);
    expect((await get(path + '/result', otherToken)).status).toBe(404);
    const history = await get('/interviews?limit=1');
    expect(history.status).toBe(200);
    expect(history.body.data.items[0]).toMatchObject({ interviewId: id, overallScore: 0 });
    expect(JSON.stringify(history.body)).not.toContain('scoringRubric');
    expect((await get('/interviews?cursor=invalid')).status).toBe(400);
    expect(await service.lookup(f.claims)).toMatchObject({ consumed: 1, reserved: 0 });
  }, 30000);
  it('concurrent create and start exactly once; post-start abort does not refund', async () => {
    const f = await fixture();
    const otherController = await PersistentInterviewFixture.createReplicaFixture(other, required, provider);
    const attempts = await Promise.allSettled([controller.create(ctx(f.claims), config), otherController.create(ctx(f.claims), config)]);
    const wins = attempts.flatMap(a => a.status === 'fulfilled' ? [a.value] : []);
    expect(wins).toHaveLength(1);
    const c = wins[0]!.interview, id = c.interviewId;
    const pre = await controller.preflight(ctx(f.claims), id, { expectedVersion: c.version });
    const input = { expectedVersion: pre.interview.version };
    const starts = await Promise.allSettled([controller.start(ctx(f.claims), id, input), otherController.start(ctx(f.claims), id, input)]);
    expect(starts.some(a => a.status === 'fulfilled')).toBe(true);
    const active = await controller.get(f.claims, id);
    expect(active.status).toBe('ACTIVE');
    expect(await conn.db!.collection('questions').countDocuments({ interviewId: id })).toBe(1);
    await expect(controller.abort(ctx(f.claims), id, { expectedVersion: active.version })).rejects.toMatchObject({ code: 'INTERVIEW_ALREADY_STARTED' });
    expect(await service.lookup(f.claims)).toMatchObject({ consumed: 1 });
  });
  it('START publication loses to abort, deletion or consent change, no credit consumed', async () => {
    for (const kind of ['abort', 'deletion', 'consent'] as const) {
      const f = await fixture();
      const pre = await ready(f.claims), id = pre.interview.interviewId;
      const paused = await PersistentInterviewFixture.createReplicaFixture(other, required, {
        ...provider, generate: async input => {
          if (kind === 'abort') {
            const state = await controller.get(f.claims, id);
            await controller.abort(ctx(f.claims), id, { expectedVersion: state.version });
          } else await getUserModel(conn).updateOne({ _id: f.user._id }, { $set: kind === 'deletion' ?
            { accountStatus: 'PENDING_DELETION' } : { consentVersion: 'withdrawn' } });
          return input.expected;
        },
      });
      await expect(paused.start(ctx(f.claims), id, { expectedVersion: pre.interview.version })).rejects.toBeDefined();
      expect(await conn.db!.collection('questions').countDocuments({ interviewId: id })).toBe(0);
      const period = await usageModels(conn).periods.findOne({ userId: f.user._id }).orFail();
      expect(period.consumed).toBe(0);
      expect(period.reserved).toBe(kind === 'abort' ? 0 : 1);
    }
  });
  it('restart after failed fixture dispatch: no GET inference; expired lease can be reclaimed', async () => {
    const f = await fixture(), pre = await ready(f.claims), id = pre.interview.interviewId;
    const fail = await PersistentInterviewFixture.createReplicaFixture(other, required, { ...provider, generate: async () => { throw Error('fixture failure'); } });
    const input = { expectedVersion: pre.interview.version };
    await expect(fail.start(ctx(f.claims), id, input)).rejects.toMatchObject({ statusCode: 503 });
    const pending = await controller.get(f.claims, id);
    expect(pending.status).toBe('READY');
    expect(pending.recovery?.kind).toBe('START');
    expect(await service.lookup(f.claims)).toMatchObject({ reserved: 1, consumed: 0 });
    await conn.db!.collection('interviews').updateOne({ interviewId: id }, { $set: {
      'claim.leaseUntil': new Date(Date.now() - 1000), 'claim.deadlineAt': new Date(Date.now() - 1000),
    } });
    const reconciled = await controller.reconcile(ctx(f.claims), id, { expectedVersion: pending.version });
    expect(reconciled.reconciliationAction).toBe('RETRY_ELIGIBLE');
    const started = await controller.start(ctx(f.claims), id, { expectedVersion: reconciled.interview.version });
    expect(started.interview.status).toBe('ACTIVE');
    expect(await conn.db!.collection('questions').countDocuments({ interviewId: id })).toBe(1);
  });
  it('unknown committed START admission never dispatches; fresh key recovery uses current version', async () => {
    const f = await fixture(), pre = await ready(f.claims), id = pre.interview.interviewId;
    const generate = vi.fn(provider.generate);
    const isolated = await PersistentInterviewFixture.createReplicaFixture(other, required, { ...provider, generate });
    const session = await other.startSession(), actual = session.commitTransaction.bind(session);
    let attempts = 0;
    const commit = vi.spyOn(session, 'commitTransaction').mockImplementation(async () => {
      if (++attempts === 1) await actual();
      throw Object.assign(new Error('synthetic lost commit acknowledgement'), { errorLabels: ['UnknownTransactionCommitResult'] });
    });
    const start = vi.spyOn(other, 'startSession').mockResolvedValueOnce(session);
    const key = randomUUID(), input = { expectedVersion: pre.interview.version };
    try { await expect(isolated.start(ctx(f.claims, key), id, input)).rejects.toMatchObject({ statusCode: 503 }); }
    finally { start.mockRestore(); commit.mockRestore(); }
    expect(generate).not.toHaveBeenCalled();
    const snapshot = await controller.get(f.claims, id);
    expect(snapshot.recovery?.kind).toBe('START');
    await expect(controller.start(ctx(f.claims, key), id, { expectedVersion: snapshot.version })).rejects.toMatchObject({ code: 'REPLAY_CONFLICT' });
    await conn.db!.collection('interviews').updateOne({ interviewId: id }, { $set: {
      'claim.leaseUntil': new Date(Date.now() - 1), 'claim.deadlineAt': new Date(Date.now() - 1),
    } });
    const result = await isolated.start(ctx(f.claims), id, { expectedVersion: snapshot.version });
    expect(result.interview.status).toBe('ACTIVE');
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await conn.db!.collection('questions').countDocuments({ interviewId: id })).toBe(1);
  });
  it('full five-answer progression reserves the sixth attempt for durable aggregate evaluation', async () => {
    const f = await fixture(), pre = await ready(f.claims), id = pre.interview.interviewId;
    let state = (await controller.start(ctx(f.claims), id, { expectedVersion: pre.interview.version })).interview;
    for (let i = 0; i < 5; i++) {
      const q = state.currentQuestion!;
      expect(q).not.toBeNull();
      const input = { questionId: q.questionId, answerText: 'Synthetic answer ' + i, revision: 1, expectedSequence: state.publicSequence };
      state = (await controller.finalize(ctx(f.claims), id, q.turnId, input)).interview;
      const advance = { expectedSequence: state.publicSequence };
      const result = await controller.advance(ctx(f.claims), id, q.turnId, advance);
      state = result.interview;
    }
    expect(state.status).toBe('COMPLETED');
    const row = await conn.db!.collection('interviews').findOne({ interviewId: id });
    expect(row).toMatchObject({ mainQuestions: 3, followUps: 2, finalizedAnswers: 5, attemptsUsedTotal: 5, slotActive: false });
    const input = { expectedVersion: state.version }, key = randomUUID();
    const first = await controller.evaluate(ctx(f.claims, key), id, input);
    const replay = await controller.evaluate(ctx(f.claims, key), id, input);
    expect(replay).toMatchObject({ operationReceipt: 'operationReceipt' in first ? first.operationReceipt : undefined, result: 'result' in first ? first.result : undefined });
    expect(await conn.db!.collection('interviews').findOne({ interviewId: id })).toMatchObject({ attemptsUsedTotal: 6 });
    expect(await conn.db!.collection('evaluations').countDocuments({ interviewId: id })).toBe(1);
  }, 30000);
});
