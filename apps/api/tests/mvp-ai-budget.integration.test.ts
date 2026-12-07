import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import mongoose, { type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MockProviderBudgetLedger, RuntimeProviderBudgetLedger, type RuntimeProviderBudgetConfig, type BudgetAdmission, type ProviderBudgetConfig } from '../src/modules/ai/budget/ledger.js';

import { runAuthTransaction } from '../src/modules/auth/transaction.js';

const exec = promisify(execFile);
const ci = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === 'silent-knight19/Roundset';
const local = process.env.RUN_AI_REPLICA_TESTS === 'true';
const port = 27117;
const uri = 'mongodb://127.0.0.1:' + port + '/roundset_test?replicaSet=rs0';
const name = 'roundset-ai-test-' + randomUUID();
let a: Connection; let b: Connection; let ownsContainer = false;
const docker = (...args: string[]) => exec('docker', args, { timeout: 90_000 });
async function awaitMongo(command: string) {
  for (let i = 0; i < 40; i++) {
    try { await docker('exec', name, 'mongosh', '--port', String(port), '--quiet', '--eval', command); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw new Error('Disposable AI MongoDB did not become ready');
}
const config = (overrides: Partial<ProviderBudgetConfig['limits']> = {}): ProviderBudgetConfig => ({
  provider: 'GROQ', accountId: randomUUID(), policyVersion: 'test-v1',
  limits: { rpm: 10, tpm: 1000, rpd: 10, tpd: 1000, concurrency: 2,
    syntheticRpm: 10, syntheticTpm: 1000, syntheticRpd: 10, syntheticTpd: 1000,
    syntheticConcurrency: 2, maxLeaseMs: 90000, maxPermitMs: 5000, ...overrides },
});
const input = (now: number, dataClasses: BudgetAdmission['dataClasses'] = ['SYNTHETIC']): BudgetAdmission => ({
  attemptId: randomUUID(), operationId: randomUUID(), attemptNo: 1, interviewId: 'fixture',
  generationEpoch: 1, claimNonce: 'fixture-claim', stateVersion: 1, requestIdentity: 'a'.repeat(32),
  dataClasses, inputTokenUpperBound: 50, maxOutputTokens: 50, deadlineAt: now + 90000,
});

describe.skipIf(!ci && !local)('AI shared account on disposable MongoDB replica set', () => {
  beforeAll(async () => {
    if (ci) {
      // CI's existing replica set starts after ordinary tests. Use a separate,
      // loopback-only disposable container so no workflow modification is needed.
      await docker('run', '--rm', '-d', '--name', name, '-p', '127.0.0.1:' + port + ':' + port,
        'mongo:8.0', '--port', String(port), '--replSet', 'rs0', '--bind_ip_all');
      ownsContainer = true;
      await awaitMongo('quit(db.adminCommand({ping:1}).ok === 1 ? 0 : 1)');
      await docker('exec', name, 'mongosh', '--port', String(port), '--quiet', '--eval',
        'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:' + port + '"}]})');
      await awaitMongo('quit(db.hello().isWritablePrimary ? 0 : 1)');
    }
    a = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
    b = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  }, 150000);
  afterAll(async () => {
    try { await Promise.all([a?.close(), b?.close()]); }
    finally { if (ownsContainer) await docker('rm', '-f', name); }
  }, 30000);

  it('serializes synthetic and candidate last-slot admission across connections', async () => {
    const now = Date.now();
    const c = config({ rpm: 1, syntheticRpm: 1 });
    const x = await MockProviderBudgetLedger.create(a, c, () => now);
    const y = await MockProviderBudgetLedger.create(b, c, () => now);
    const both = await Promise.allSettled([x.reserveMock(input(now)), y.reserveMock(input(now, ['USER_TRANSCRIPT']))]);
    expect(both.filter(v => v.status === 'fulfilled')).toHaveLength(1);
    expect(both.filter(v => v.status === 'rejected')).toHaveLength(1);
    const rows = await a.db!.collection('generationAttempts').countDocuments({ accountId: c.accountId });
    expect(rows).toBe(1);
  }, 20000);

  it('rejects duplicate operation/attempt, races a one-use send, settles once', async () => {
    const now = Date.now(); const c = config();
    const x = await MockProviderBudgetLedger.create(a, c, () => now);
    const y = await MockProviderBudgetLedger.create(b, c, () => now);
    const req = input(now); const permit = await x.reserveMock(req);
    await expect(y.reserveMock(req)).rejects.toThrow();
    await expect(y.reserveMock({ ...req, attemptId: randomUUID() })).rejects.toThrow();
    await expect(x.claimMockSend({ ...permit, requestIdentity: 'b'.repeat(32) })).rejects.toThrow();
    const claims = await Promise.allSettled([x.claimMockSend(permit), y.claimMockSend(permit)]);
    expect(claims.filter(v => v.status === 'fulfilled')).toHaveLength(1);
    await x.markUnknown(permit);
    await y.settleKnown(permit, 120);
    await x.settleKnown(permit, 120);
    await expect(x.settleKnown(permit, 121)).rejects.toThrow();
    expect(await a.db!.collection('providerUsage').countDocuments({ _id: permit.attemptId })).toBe(1);
  }, 20000);

  it('retains rolling charges across minute boundaries, unknown lease expiry and late overage', async () => {
    let now = 60_000 * 100 + 55_000; const c = config({ tpm: 150, syntheticTpm: 150 });
    const x = await MockProviderBudgetLedger.create(a, c, () => now);
    const p = await x.reserveMock(input(now));
    await x.claimMockSend(p); await x.markUnknown(p);
    now += 6000;
    await expect(x.reserveMock(input(now))).rejects.toThrow();
    now += 60_000;
    const q = await x.reserveMock(input(now));
    await x.cancelBeforeSend(q);
    await expect(x.claimMockSend(q)).rejects.toThrow();
    now += 86_400_000;
    await x.settleKnown(p, 300);
    const fresh = await x.reserveMock(input(now));
    expect(fresh.attemptId).not.toBe(p.attemptId);
    expect(await a.db!.collection('providerUsage').countDocuments({ _id: p.attemptId })).toBe(1);
  }, 20000);

  it('charges the latest possible send window even when admission was earlier', async () => {
    let now = 100_000;
    const c = config({ rpm: 1, syntheticRpm: 1 });
    const x = await MockProviderBudgetLedger.create(a, c, () => now);
    const p = await x.reserveMock(input(now));
    now += 4_999;
    await x.claimMockSend(p);
    now += 55_001;
    await expect(x.reserveMock(input(now))).rejects.toThrow();
    now += 5_000;
    await x.reserveMock(input(now));
  }, 20000);

  it('enforces synthetic subcap, expiry and shared daily/concurrency limits', async () => {
    let now = Date.now(); const c = config({ rpd: 2, syntheticRpd: 1, concurrency: 1, syntheticConcurrency: 1 });
    const x = await MockProviderBudgetLedger.create(a, c, () => now);
    const p = await x.reserveMock(input(now));
    await expect(x.reserveMock(input(now, ['USER_TRANSCRIPT']))).rejects.toThrow();
    now += 5000;
    await expect(x.claimMockSend(p)).rejects.toThrow();
    await x.cancelBeforeSend(p);
    await expect(x.reserveMock(input(now))).rejects.toThrow();
    await x.reserveMock(input(now, ['USER_TRANSCRIPT']));
    now += 90000;
    await expect(x.reserveMock(input(now, ['USER_TRANSCRIPT']))).rejects.toThrow();
  }, 20000);
  const runtimeConfig = (budget: ProviderBudgetConfig, now: number): RuntimeProviderBudgetConfig => ({
    budget, evidence: { accountId: budget.accountId, policyVersion: budget.policyVersion,
      modelId: 'qwen/qwen3.8-27b', evidenceReference: 'fixture-only', freeTierVerified: true,
      sharedAccountLimitsVerified: true, paidInferenceDisabled: true, syntheticApproved: true,
      verifiedAt: now - 1, validUntil: now + 172800000 },
  });

  it('runtime repository shares capacity, rolls back caller writes, and refuses private send', async () => {
    const now = Date.now(); const c = runtimeConfig(config({ rpm: 1, syntheticRpm: 1 }), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const y = await RuntimeProviderBudgetLedger.createReplicaFixture(b, c, () => now);
    const rolledBack = input(now);
    await expect(runAuthTransaction(a, async session => {
      await x.reserveInTransaction(rolledBack, session);
      throw new Error('force rollback');
    })).rejects.toThrow();
    expect(await a.db!.collection('generationAttempts').countDocuments({ _id: rolledBack.attemptId })).toBe(0);
    const candidate = input(now, ['USER_TRANSCRIPT']);
    const synthetic = input(now);
    const results = await Promise.allSettled([
      x.admit(async () => candidate),
      y.admit(async () => synthetic),
    ]);
    expect(results.filter(v => v.status === 'fulfilled')).toHaveLength(1);
    const p = results.find(v => v.status === 'fulfilled');
    if (!p || p.status !== 'fulfilled') throw Error('missing committed permit');
    if (p.value.attemptId === candidate.attemptId) {
      await expect(x.claimSyntheticSend(p.value)).rejects.toThrow();
    } else {
      const claims = await Promise.allSettled([x.claimSyntheticSend(p.value), y.claimSyntheticSend(p.value)]);
      expect(claims.filter(v => v.status === 'fulfilled')).toHaveLength(1);
    }
  }, 20000);

  it('runtime unknown send retains concurrency after lease; late overage freezes further admission', async () => {
    let now = Date.now(); const c = runtimeConfig(config({ concurrency: 1, syntheticConcurrency: 1 }), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const p = await x.admit(async () => input(now));
    await expect(x.claimSyntheticSend({ ...p })).rejects.toThrow();
    await x.claimSyntheticSend(p); await x.markUnknown(p);
    now += 91000;
    await expect(runAuthTransaction(a, session => x.reserveInTransaction(input(now), session))).rejects.toThrow();
    await x.settleKnown(p, 101); await x.settleKnown(p, 101);
    await expect(runAuthTransaction(a, session => x.reserveInTransaction(input(now), session))).rejects.toThrow();
  }, 20000);

  it('raw committed provisional reservation is not a confirmed dispatch handle', async () => {
    const now = Date.now(); const c = runtimeConfig(config(), now);
    const x = await RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => now);
    const p = await runAuthTransaction(a, session => x.reserveInTransaction(input(now), session));
    await expect(x.claimSyntheticSend(p)).rejects.toThrow();
    await x.cancelBeforeSend(p);
  }, 20000);

  it('runtime factory refuses ordinary CI and mismatched/expired evidence', async () => {
    const now = Date.now(); const c = runtimeConfig(config(), now);
    await expect(RuntimeProviderBudgetLedger.create(a, c)).rejects.toThrow();
    await expect(RuntimeProviderBudgetLedger.createReplicaFixture(a, { ...c, evidence: { ...c.evidence, accountId: 'wrong' } }, () => now)).rejects.toThrow();
    await expect(RuntimeProviderBudgetLedger.createReplicaFixture(a, c, () => c.evidence.validUntil)).rejects.toThrow();
  });
});
