import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose, { Types, type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InterviewStore } from '../src/modules/interview/store.js';
import { IntegrityReplicaFixture } from '../src/modules/integrity/replicaFixture.js';
import { allocateRestrictedPlan, restrictedQuestion } from '../src/modules/ai/rubrics/restricted.js';
import type { InterviewRecord, IdempotencyRecord } from '../src/modules/interview/storageSchemas.js';
import { runAuthTransaction } from '../src/modules/auth/transaction.js';

const docker = promisify(execFile);
const localUri = 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0';
const onCI = process.env.GITHUB_ACTIONS === 'true' && process.env.CI === 'true';
const enabled = onCI || process.env.RUN_AUTH_REPLICA_TESTS === 'true';
const name = 'roundset-interview-' + randomUUID();
let containerCreated = false;

async function waitForMongo(args: string[]): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try { await docker('docker', args, { timeout: 5000 }); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw new Error('Disposable MongoDB did not become ready');
}

describe.skipIf(!enabled)('MVP-BE-BATCH-03 D-01 real replica-set storage', () => {
  let conn: Connection;
  let other: Connection;
  let service: InterviewStore;
  let second: InterviewStore;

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
    service = new InterviewStore(conn);
    second = new InterviewStore(other);
    await service.initialize();
    await second.initialize();
  }, 240000);

  afterAll(async () => {
    try { await conn?.close(); await other?.close(); }
    finally {
      if (containerCreated) await docker('docker', ['rm', '-f', '-v', name], { timeout: 15000 });
    }
  }, 30000);

  function fixture(userId = new Types.ObjectId()): InterviewRecord {
    const now = new Date();
    return { userId, interviewId: randomUUID(), config: { role: 'backend_engineer', track: 'node_ts',
      topic: 'api_design', difficulty: 'EASY', mode: 'TEXT', durationMinutes: 15 },
      planSnapshot: null, reservationId: randomUUID(), periodKey: '2026-12@Asia/Kolkata',
      periodEndAt: new Date(now.getTime() + 600_000), slotActive: true, status: 'PREFLIGHT', createdAt: now,
      reservationExpiresAt: new Date(now.getTime() + 300_000), readyExpiresAt: null,
      startedAt: null, effectiveDeadlineAt: null, hardExpiryAt: null, stateVersion: 0, publicSequence: 0,
      generationEpoch: 0, mainQuestions: 0, followUps: 0, finalizedAnswers: 0, attemptsUsedTotal: 0,
      generationNeeded: null, claim: null, currentQuestionId: null };
  }
  const read = (row: InterviewRecord) => runAuthTransaction(conn, tx => service.get(String(row.userId), row.interviewId, tx));
  const insert = (row: InterviewRecord) => runAuthTransaction(conn, tx => service.insert(row, tx));
  const event = (row: InterviewRecord) => ({ userId: row.userId, interviewId: row.interviewId,
    publicSequence: row.publicSequence, type: 'PREFLIGHT' as const, at: row.createdAt, data: {} });
  it('one active slot per owner across independent connections and months', async () => {
    const a = fixture(), b = { ...fixture(a.userId), periodKey: '2027-01@Asia/Kolkata' };
    const results = await Promise.allSettled([insert(a), runAuthTransaction(other, tx => second.insert(b, tx))]);
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    const won = await runAuthTransaction(conn, tx => service.getActive(String(a.userId), tx));
    expect([a.interviewId, b.interviewId]).toContain(won?.interviewId);
    const unrelated = fixture();
    await insert(unrelated);
    expect(await read(unrelated)).toMatchObject({ interviewId: unrelated.interviewId });
  });
  it('transaction rollback includes interview, initial event and receipt', async () => {
    const a = fixture();
    const receipt: IdempotencyRecord = { userId: a.userId, interviewId: a.interviewId, route: 'CREATE', resource: 'create',
      keyHash: 'a'.repeat(64), payloadDigest: 'b'.repeat(64), operationId: 'operation', status: 'COMPLETED',
      lockedUntil: null, receipt: { operationId: 'operation', committedOutcome: 'PREFLIGHT', committedAt: a.createdAt.toISOString() } };
    await expect(runAuthTransaction(conn, async tx => {
      await service.insert(a, tx); await service.appendEvent(event(a), tx); await service.insertReceipt(receipt, tx);
      throw new Error('synthetic rollback');
    })).rejects.toMatchObject({ statusCode: 503 });
    await expect(read(a)).rejects.toMatchObject({ statusCode: 404 });
    expect(await conn.db!.collection('interviewEvents').countDocuments({ interviewId: a.interviewId })).toBe(0);
    expect(await conn.db!.collection('idempotencyRecords').countDocuments({ interviewId: a.interviewId })).toBe(0);
    await runAuthTransaction(conn, async tx => {
      await service.insert(a, tx); await service.appendEvent(event(a), tx); await service.insertReceipt(receipt, tx);
    });
    expect(await read(a)).toMatchObject({ interviewId: a.interviewId });
  });
  it('owner lookup is exact, duplicate event and receipt fail, no foreign mutation', async () => {
    const a = fixture(), b = fixture();
    await insert(a); await insert(b);
    await expect(runAuthTransaction(conn, tx => service.get(String(b.userId), a.interviewId, tx))).rejects.toMatchObject({ statusCode: 404 });
    await expect(runAuthTransaction(conn, tx => service.appendEvent({ ...event(a), userId: b.userId }, tx))).rejects.toMatchObject({ statusCode: 404 });
    await runAuthTransaction(conn, tx => service.appendEvent(event(a), tx));
    await expect(runAuthTransaction(conn, tx => service.appendEvent(event(a), tx))).rejects.toMatchObject({ statusCode: 409 });
    const pending: IdempotencyRecord = { userId: a.userId, interviewId: a.interviewId, route: 'START',
      resource: a.interviewId, keyHash: 'c'.repeat(64), payloadDigest: 'd'.repeat(64), operationId: 'start',
      status: 'IN_PROGRESS', lockedUntil: a.reservationExpiresAt, receipt: null };
    await runAuthTransaction(conn, tx => service.insertReceipt(pending, tx));
    expect(await runAuthTransaction(conn, tx => service.getReceipt(String(b.userId), 'START', a.interviewId, pending.keyHash, tx))).toBeNull();
    const receipt = { operationId: 'start', committedOutcome: 'ACTIVE' as const, committedAt: a.createdAt.toISOString() };
    await runAuthTransaction(conn, tx => service.completeReceipt(pending, receipt, tx));
    await expect(runAuthTransaction(conn, tx => service.completeReceipt(pending, receipt, tx))).rejects.toMatchObject({ statusCode: 409 });
    await expect(runAuthTransaction(conn, tx => service.insertReceipt(pending, tx))).rejects.toMatchObject({ statusCode: 409 });
  });
  it('CAS version and terminal slot clearing are durable across connections', async () => {
    const a = fixture();
    await insert(a);
    const ready: InterviewRecord = { ...a, status: 'READY', readyExpiresAt: new Date(a.createdAt.getTime() + 180_000),
      stateVersion: 1, publicSequence: 1 };
    await runAuthTransaction(conn, tx => service.replace(a, ready, tx));
    await expect(runAuthTransaction(other, tx => second.replace(a, ready, tx))).rejects.toMatchObject({ statusCode: 409 });
    const terminal: InterviewRecord = { ...ready, status: 'ABORTED_PREFLIGHT', slotActive: false,
      stateVersion: 2, publicSequence: 2 };
    await runAuthTransaction(other, tx => second.replace(ready, terminal, tx));
    expect(await read(a)).toMatchObject({ status: 'ABORTED_PREFLIGHT', slotActive: false });
    await insert(fixture(a.userId));
    await expect(runAuthTransaction(conn, tx => service.replace(terminal, { ...ready, stateVersion: 3, publicSequence: 3 }, tx)))
      .rejects.toMatchObject({ statusCode: 409 });
  });
  it('real claim CAS increments attempt and internal version only, rollback preserves authority', async () => {
    const a = fixture();
    await insert(a);
    const ready: InterviewRecord = { ...a, status: 'READY',
      readyExpiresAt: new Date(a.createdAt.getTime() + 180_000),
      stateVersion: 1, publicSequence: 1, generationEpoch: 1,
      generationNeeded: { operationId: 'start', closedTurnId: null, slotVersion: 1, purpose: 'QUESTION' },
      claim: { nonce: 'nonce', leaseUntil: new Date(a.createdAt.getTime() + 60_000),
        deadlineAt: new Date(a.createdAt.getTime() + 90_000) } };
    await runAuthTransaction(conn, tx => service.replace(a, ready, tx));
    const expected = await runAuthTransaction(conn, tx => service.loadClaim(String(a.userId), a.interviewId, 'start', tx));
    await expect(runAuthTransaction(conn, async tx => {
      await service.fenceInterviewClaim(expected, tx);
      throw new Error('account permit reservation rejected');
    })).rejects.toMatchObject({ statusCode: 503 });
    expect((await read(a)).attemptsUsedTotal).toBe(0);
    const [first, secondResult] = await Promise.allSettled([
      runAuthTransaction(conn, tx => service.fenceInterviewClaim(expected, tx)),
      runAuthTransaction(other, tx => second.fenceInterviewClaim(expected, tx)),
    ]);
    expect([first, secondResult].filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(await read(a)).toMatchObject({ attemptsUsedTotal: 1, stateVersion: 2, publicSequence: 1 });
    await expect(runAuthTransaction(conn, tx => service.loadClaim(String(new Types.ObjectId()), a.interviewId, 'start', tx)))
      .rejects.toMatchObject({ statusCode: 404 });
    for (let i = 1; i < 5; i++) {
      await runAuthTransaction(conn, async tx => {
        const current = await service.loadClaim(String(a.userId), a.interviewId, 'start', tx);
        await service.fenceInterviewClaim(current, tx);
      });
    }
    await expect(runAuthTransaction(conn, async tx => service.fenceInterviewClaim(
      await service.loadClaim(String(a.userId), a.interviewId, 'start', tx), tx))).rejects.toMatchObject({ statusCode: 409 });
    expect(await read(a)).toMatchObject({ attemptsUsedTotal: 5, publicSequence: 1 });
  });
  it('persisted questions and finalized answers bind exact turn/owner; duplicate writes roll back', async () => {
    const a = fixture();
    await insert(a);
    const ready: InterviewRecord = { ...a, status: 'READY', readyExpiresAt: new Date(a.createdAt.getTime() + 180_000),
      stateVersion: 1, publicSequence: 1 };
    await runAuthTransaction(conn, tx => service.replace(a, ready, tx));
    const question = { userId: a.userId, interviewId: a.interviewId, questionId: 'q', turnId: 'turn',
      operationId: 'start', proposal: restrictedQuestion(a.config, 0), provider: 'MOCK' as const,
      modelId: 'test-only', version: 1, createdAt: new Date() };
    const active: InterviewRecord = { ...ready, status: 'ACTIVE', planSnapshot: allocateRestrictedPlan(a.config),
      startedAt: question.createdAt, effectiveDeadlineAt: new Date(question.createdAt.getTime() + 900_000),
      hardExpiryAt: new Date(question.createdAt.getTime() + 900_000), stateVersion: 2, publicSequence: 2,
      mainQuestions: 1, currentQuestionId: question.questionId };
    await runAuthTransaction(conn, async tx => {
      await service.replace(ready, active, tx);
      await service.appendQuestion(question, tx);
    });
    await expect(runAuthTransaction(conn, tx => service.appendQuestion(question, tx))).rejects.toMatchObject({ statusCode: 409 });
    const closed: InterviewRecord = { ...active, stateVersion: 3, publicSequence: 3, currentQuestionId: null,
      finalizedAnswers: 1, generationNeeded: { operationId: 'advance', closedTurnId: 'turn', slotVersion: 3, purpose: 'QUESTION' } };
    const response = { userId: a.userId, interviewId: a.interviewId, questionId: 'q', turnId: 'turn',
      answerText: 'Synthetic answer', revision: 1, finalizedAt: new Date(), publicSequence: 3 };
    await runAuthTransaction(conn, async tx => {
      await service.replace(active, closed, tx);
      await service.appendResponse(response, tx);
    });
    expect(await runAuthTransaction(other, tx => second.getFinalizedResponse(String(a.userId), a.interviewId, 'turn', tx)))
      .toMatchObject({ answerText: response.answerText, revision: 1 });
    await expect(runAuthTransaction(conn, tx => service.appendResponse({ ...response, answerText: 'altered' }, tx)))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(runAuthTransaction(conn, tx => service.appendResponse({ ...response, turnId: 'wrong' }, tx)))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(runAuthTransaction(conn, tx => service.getFinalizedResponse(String(new Types.ObjectId()), a.interviewId, 'turn', tx)))
      .rejects.toMatchObject({ statusCode: 404 });
  });
  it('P6 synthetic integrity decision persists, terminates atomically and is visible across connections', async () => {
    const a = fixture();
    const policy = new IntegrityReplicaFixture(conn);
    const reader = new IntegrityReplicaFixture(other);
    await policy.initialize(); await reader.initialize();
    await insert(a);
    const ready: InterviewRecord = { ...a, status: 'READY', readyExpiresAt: new Date(a.createdAt.getTime() + 180_000),
      stateVersion: 1, publicSequence: 1 };
    const startedAt = new Date();
    const active: InterviewRecord = { ...ready, status: 'ACTIVE', planSnapshot: allocateRestrictedPlan(a.config),
      startedAt, effectiveDeadlineAt: new Date(startedAt.getTime() + 900_000),
      hardExpiryAt: new Date(startedAt.getTime() + 900_000), stateVersion: 2, publicSequence: 2,
      mainQuestions: 1, currentQuestionId: 'q' };
    await runAuthTransaction(conn, async tx => { await service.replace(a, ready, tx); await service.replace(ready, active, tx); });
    const owner = String(a.userId);
    const red = { kind: 'MULTIPLE_FACES' as const, groupId: 'first', continuousMs: 0 };
    await runAuthTransaction(conn, tx => policy.apply(owner, a.interviewId, 1, red, tx));
    expect(await runAuthTransaction(other, tx => reader.get(owner, a.interviewId, tx))).toMatchObject({ red: 1, sequence: 1 });
    await expect(runAuthTransaction(other, tx => reader.get(String(new Types.ObjectId()), a.interviewId, tx))).rejects.toMatchObject({ statusCode: 404 });
    const terminal = { kind: 'DEVICE_MISSING' as const, groupId: 'device', continuousMs: 75000 };
    await expect(runAuthTransaction(conn, async tx => {
      await policy.apply(owner, a.interviewId, 2, terminal, tx); throw Error('synthetic rollback');
    })).rejects.toMatchObject({ statusCode: 503 });
    expect((await read(a)).status).toBe('ACTIVE');
    expect(await runAuthTransaction(other, tx => reader.hasCooldown(owner, tx))).toBe(false);
    const committed = await runAuthTransaction(conn, tx => policy.apply(owner, a.interviewId, 2, terminal, tx));
    expect(committed.decision).toBe('TERMINATE');
    expect(committed.cooldownUntil! - committed.terminatedAt!).toBe(900000);
    expect(await read(a)).toMatchObject({ status: 'TERMINATED_INTEGRITY', slotActive: false, currentQuestionId: null });
    expect(await runAuthTransaction(other, tx => reader.hasCooldown(owner, tx))).toBe(true);
    expect(await runAuthTransaction(other, tx => reader.apply(owner, a.interviewId, 2, terminal, tx))).toEqual(committed);
    expect(await conn.db!.collection('interviewEvents').countDocuments({ interviewId: a.interviewId, type: 'TERMINATED_INTEGRITY' })).toBe(1);
    await expect(runAuthTransaction(other, tx => reader.apply(owner, a.interviewId, 2, red, tx))).rejects.toMatchObject({ statusCode: 409 });
  });
  it('rejects invalid state, uninitialized access, and TTL index drift', async () => {
    const a = fixture();
    await expect(insert({ ...a, slotActive: false })).rejects.toMatchObject({ statusCode: 503 });
    const notReady = new InterviewStore(conn);
    await expect(runAuthTransaction(conn, tx => notReady.insert(a, tx))).rejects.toMatchObject({ statusCode: 503 });
    const collection = conn.db!.collection('idempotencyRecords');
    await collection.createIndex({ lockedUntil: 1 }, { expireAfterSeconds: 0 });
    try { await expect(notReady.initialize()).rejects.toMatchObject({ statusCode: 503 }); }
    finally { await collection.dropIndex('lockedUntil_1'); }
  });
});
