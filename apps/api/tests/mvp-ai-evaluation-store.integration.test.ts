import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import mongoose, { type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAuthTransaction } from '../src/modules/auth/transaction.js';
import { DurableEvaluationStore, type CompletedEvaluationScope } from '../src/modules/evaluation/store.js';

const exec = promisify(execFile);
const ci = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === 'silent-knight19/Roundset';
const local = process.env.RUN_EVALUATION_REPLICA_TESTS === 'true';
const port = 27119;
const name = 'roundset-evaluation-test-' + randomUUID();
const uri = 'mongodb://127.0.0.1:' + port + '/roundset_test?replicaSet=rs0';
const docker = (...args: string[]) => exec('docker', args, { timeout: 90000 });
let a: Connection; let b: Connection; let owns = false;
async function waitMongo(command: string) {
  for (let i = 0; i < 40; i++) {
    try { await docker('exec', name, 'mongosh', '--port', String(port), '--quiet', '--eval', command); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw Error('Disposable evaluation replica set unavailable');
}
const scope = (now: number): CompletedEvaluationScope => ({
  userId: 'owner', interviewId: randomUUID(), completedAt: now, stateVersion: 1, generationEpoch: 1, claimNonce: randomUUID(),
});
describe.skipIf(!ci && !local)('durable aggregate on real disposable MongoDB replica set', () => {
  beforeAll(async () => {
    if (ci) {
      await docker('run', '--rm', '-d', '--name', name, '-p', '127.0.0.1:' + port + ':' + port,
        'mongo:8.0', '--port', String(port), '--replSet', 'rs0', '--bind_ip_all');
      owns = true;
      await waitMongo('quit(db.adminCommand({ping:1}).ok === 1 ? 0 : 1)');
      await docker('exec', name, 'mongosh', '--port', String(port), '--quiet', '--eval',
        'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:' + port + '"}]})');
      await waitMongo('quit(db.hello().isWritablePrimary ? 0 : 1)');
    }
    a = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
    b = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  }, 150000);
  afterAll(async () => {
    try { await Promise.all([a?.close(), b?.close()]); }
    finally { if (owns) await docker('rm', '-f', name); }
  }, 30000);
  it('claims once across connections, replays the committed aggregate and isolates owner', async () => {
    const now = Date.now(); const s = scope(now); const key = randomUUID();
    const x = await DurableEvaluationStore.createReplicaFixture(a, () => now);
    const y = await DurableEvaluationStore.createReplicaFixture(b, () => now);
    const both = await Promise.allSettled([
      runAuthTransaction(a, session => x.claimInTransaction(s, key, 1, session)),
      runAuthTransaction(b, session => y.claimInTransaction(s, key, 1, session)),
    ]);
    const claimed = both.find(v => v.status === 'fulfilled' && v.value.kind === 'CLAIMED');
    expect(both.filter(v => v.status === 'fulfilled' && v.value.kind === 'CLAIMED')).toHaveLength(1);
    if (!claimed || claimed.status !== 'fulfilled') throw Error('missing claim');
    const op = claimed.value.operationId;
    const attemptId = randomUUID(); const updated = { ...s, stateVersion: 2 };
    expect(await runAuthTransaction(a, session => x.publishInTransaction(s, op, { status: 'AVAILABLE', overallScore: 7.3 }, session))).toBe(false);
    await runAuthTransaction(a, session => x.bindAttemptInTransaction(s, updated, op, attemptId, session));
    await expect(runAuthTransaction(b, session => y.bindAttemptInTransaction(s, updated, op, randomUUID(), session))).rejects.toThrow();
    expect(await runAuthTransaction(a, session => x.publishInTransaction(s, op, { status: 'AVAILABLE', overallScore: 7.3 }, session, attemptId))).toBe(false);
    expect(await runAuthTransaction(a, session => x.publishInTransaction(updated, op, { status: 'AVAILABLE', overallScore: 7.3 }, session, randomUUID()))).toBe(false);
    expect(await runAuthTransaction(a, session => x.publishInTransaction(updated, op, { status: 'AVAILABLE', overallScore: 7.3 }, session, attemptId))).toBe(true);
    const replay = await runAuthTransaction(b, session => y.claimInTransaction(s, key, 1, session));
    expect(replay).toMatchObject({ kind: 'REPLAY', operationId: op, result: { status: 'AVAILABLE', overallScore: 7.3 } });
    expect(await y.resultForOwner('other', s.interviewId)).toEqual({ status: 'PENDING', overallScore: null });
    expect(await y.resultForOwner('owner', s.interviewId)).toEqual({ status: 'AVAILABLE', overallScore: 7.3 });
    await expect(runAuthTransaction(b, session => y.claimInTransaction(s, key, 2, session))).rejects.toThrow();
    expect(await runAuthTransaction(b, session => y.publishInTransaction(updated, op, { status: 'AVAILABLE', overallScore: 10 }, session, attemptId))).toBe(false);
  }, 20000);
  it('rolls back caller-owned mutation and rejects stale or expired publication', async () => {
    let now = Date.now(); const s = scope(now); const x = await DurableEvaluationStore.createReplicaFixture(a, () => now);
    const key = randomUUID();
    await expect(runAuthTransaction(a, async session => {
      await x.claimInTransaction(s, key, 1, session); throw Error('rollback');
    })).rejects.toThrow();
    expect(await a.db!.collection('evaluations').countDocuments({ interviewId: s.interviewId })).toBe(0);
    const p = await runAuthTransaction(a, session => x.claimInTransaction(s, key, 1, session));
    expect(p.kind).toBe('CLAIMED');
    const score = { status: 'AVAILABLE', overallScore: 5 };
    expect(await runAuthTransaction(a, session => x.publishInTransaction({ ...s, generationEpoch: 2 }, p.operationId, score, session))).toBe(false);
    now += 90000;
    expect(await runAuthTransaction(a, session => x.publishInTransaction(s, p.operationId, score, session))).toBe(false);
    expect(await runAuthTransaction(a, session => x.publishInTransaction(s, p.operationId, { status: 'UNAVAILABLE', overallScore: null }, session))).toBe(true);
    expect(await x.resultForOwner(s.userId, s.interviewId)).toEqual({ status: 'UNAVAILABLE', overallScore: null });
    await expect(DurableEvaluationStore.create(a)).rejects.toThrow();
  }, 20000);
  it('records late first request unavailable without admitting an attempt', async () => {
    let now = Date.now(); const s = scope(now); const x = await DurableEvaluationStore.createReplicaFixture(a, () => now);
    now += 90000;
    const key = randomUUID();
    const result = await runAuthTransaction(a, session => x.claimInTransaction(s, key, 1, session));
    expect(result).toMatchObject({ kind: 'COMMITTED', result: { status: 'UNAVAILABLE', overallScore: null } });
    expect(await runAuthTransaction(a, session => x.claimInTransaction(s, key, 1, session)))
      .toMatchObject({ kind: 'REPLAY', operationId: result.operationId });
  }, 20000);
});
