import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose, { type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EntitlementService } from '../src/modules/entitlements/service.js';
import { usageModels } from '../src/modules/entitlements/models.js';
import { runAuthTransaction } from '../src/modules/auth/transaction.js';
import { ensureIdentityIndexes, getUserModel, getSessionModel, getSecurityAuditEventModel } from '../src/modules/identity/models/index.js';
import type { AccessTokenPayload } from '../src/modules/auth/session/types.js';

const docker = promisify(execFile);
const localUri = 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0';
const onCI = process.env.GITHUB_ACTIONS === 'true' && process.env.CI === 'true';
const enabled = onCI || process.env.RUN_AUTH_REPLICA_TESTS === 'true';
const required = { policyId: 'fence-test-policy', version: 'fence-v1' };
const name = 'roundset-quota-' + randomUUID();
let containerCreated = false;

async function waitForMongo(args: string[]): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try { await docker('docker', args, { timeout: 5000 }); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw new Error('Disposable MongoDB did not become ready');
}

describe.skipIf(!enabled)('MVP-BE-BATCH-02 real replica-set entitlement', () => {
  let conn: Connection;
  let other: Connection;
  let service: EntitlementService;
  let second: EntitlementService;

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

  const reserve = (claims: AccessTokenPayload, id: string) =>
    runAuthTransaction(conn, tx => service.reserve(claims, tx, id, required));

  it('100 concurrent last-credit reservations: exactly one effect, replay and release', async () => {
    const f = await fixture();
    const ids = Array.from({ length: 100 }, () => randomUUID());
    const outcomes = await Promise.allSettled(ids.map((id, i) => {
      const db = i % 2 ? conn : other;
      const svc = i % 2 ? service : second;
      return runAuthTransaction(db, tx => svc.reserve(f.claims, tx, id, required));
    }));
    const won = outcomes.flatMap((x, i) => x.status === 'fulfilled' ? [i] : []);
    expect(won).toHaveLength(1);
    for (const x of outcomes) if (x.status === 'rejected') expect([403, 409, 503]).toContain(x.reason.statusCode);
    const id = ids[won[0]!]!;
    const first = await reserve(f.claims, id);
    expect(await service.lookup(f.claims)).toMatchObject({ reserved: 1, consumed: 0, available: 0 });
    expect(await usageModels(conn).ledger.countDocuments({ userId: f.user._id })).toBe(1);
    await runAuthTransaction(conn, tx => service.release(f.claims, tx, id, first.periodKey));
    await runAuthTransaction(other, tx => second.release(f.claims, tx, id, first.periodKey));
    expect(await reserve(f.claims, id)).toMatchObject({ opId: first.opId });
    expect(await service.lookup(f.claims)).toMatchObject({ available: 1 });
    expect(await usageModels(conn).ledger.countDocuments({ userId: f.user._id })).toBe(2);
  }, 30000);

  it('consume is once only; no post-start release; owner isolation', async () => {
    const f = await fixture(), otherUser = await fixture(), id = randomUUID();
    const first = await reserve(f.claims, id);
    const consume = () => runAuthTransaction(conn, tx => service.consume(f.claims, tx, id, first.periodKey, required));
    expect((await consume()).opId).toBe((await consume()).opId);
    await expect(runAuthTransaction(conn, tx => service.release(f.claims, tx, id, first.periodKey))).rejects.toMatchObject({ statusCode: 409 });
    await expect(runAuthTransaction(conn, tx => service.release(otherUser.claims, tx, id, first.periodKey))).rejects.toMatchObject({ statusCode: 409 });
    expect(await service.lookup(f.claims)).toMatchObject({ consumed: 1, available: 0 });
    expect(await service.lookup(otherUser.claims)).toMatchObject({ consumed: 0, available: 1 });
  });

  it('rollover never consumes a prior-month reservation; release settles original period', async () => {
    const f = await fixture(), id = randomUUID();
    // Use the real auth clock for claims; injected business clock controls only quota attribution.
    let at = new Date('2026-12-31T18:29:59Z');
    const clocked = new EntitlementService(conn, () => at);
    await clocked.initialize();
    const receipt = await runAuthTransaction(conn, tx => clocked.reserve(f.claims, tx, id, required));
    at = new Date('2026-12-31T18:30:00Z');
    await expect(runAuthTransaction(conn, tx => clocked.consume(f.claims, tx, id, receipt.periodKey, required)))
      .rejects.toMatchObject({ code: 'RESERVATION_EXPIRED' });
    await runAuthTransaction(conn, tx => clocked.release(f.claims, tx, id, receipt.periodKey));
    expect((await usageModels(conn).periods.findOne({ userId: f.user._id, periodKey: receipt.periodKey }).orFail()).reserved).toBe(0);
    // Old-key replay remains an original receipt and cannot reserve the new month.
    expect((await runAuthTransaction(conn, tx => clocked.reserve(f.claims, tx, id, required))).opId).toBe(receipt.opId);
    const next = await runAuthTransaction(conn, tx => clocked.reserve(f.claims, tx, randomUUID(), required));
    expect(next.periodKey).toBe('2027-01@Asia/Kolkata');
  });

  it('commit uses one late server timestamp and replay preserves it across month rollover', async () => {
    const f = await fixture(), id = randomUUID();
    let at = new Date('2026-12-31T18:29:59.998Z');
    const clocked = new EntitlementService(conn, () => at);
    await clocked.initialize();
    const reserved = await runAuthTransaction(conn, tx => clocked.reserve(f.claims, tx, id, required));
    const original = at;
    const committed = await runAuthTransaction(conn, async tx => {
      const receipt = await clocked.consume(f.claims, tx, id, reserved.periodKey, required);
      // Physical commit occurs after the business-effective decision boundary.
      at = new Date('2026-12-31T18:30:00.001Z');
      return receipt;
    });
    expect(committed.createdAt).toEqual(original);
    expect(committed.periodKey).toBe('2026-12@Asia/Kolkata');
    const replay = await runAuthTransaction(conn, tx => clocked.consume(f.claims, tx, id, reserved.periodKey, required));
    expect(replay.opId).toBe(committed.opId);
    expect(replay.createdAt).toEqual(original);
    expect((await usageModels(conn).periods.findOne({ userId: f.user._id, periodKey: reserved.periodKey }).orFail()).consumed).toBe(1);
  });

  it('transaction abort rolls back both counter and ledger', async () => {
    const f = await fixture(), id = randomUUID();
    await expect(runAuthTransaction(conn, async tx => {
      await service.reserve(f.claims, tx, id, required);
      throw new Error('synthetic caller failure');
    })).rejects.toMatchObject({ statusCode: 503 });
    expect(await service.lookup(f.claims)).toMatchObject({ available: 1 });
    expect(await usageModels(conn).ledger.countDocuments({ userId: f.user._id })).toBe(0);
  });

  it('lost commit acknowledgement retains real committed debit; stable retry never charges twice', async () => {
    const f = await fixture(), id = randomUUID();
    const session = await conn.startSession();
    const actual = session.commitTransaction.bind(session);
    let commits = 0;
    const commit = vi.spyOn(session, 'commitTransaction').mockImplementation(async () => {
      if (++commits === 1) await actual();
      throw Object.assign(new Error('synthetic lost commit acknowledgement'), { errorLabels: ['UnknownTransactionCommitResult'] });
    });
    const start = vi.spyOn(conn, 'startSession').mockResolvedValueOnce(session);
    try { await expect(reserve(f.claims, id)).rejects.toMatchObject({ statusCode: 503 }); }
    finally { start.mockRestore(); commit.mockRestore(); }
    expect(commits).toBe(3);
    expect(await service.lookup(f.claims)).toMatchObject({ reserved: 1, available: 0 });
    await reserve(f.claims, id);
    expect(await usageModels(conn).ledger.countDocuments({ userId: f.user._id })).toBe(1);
  });

  it('rejects revoked or stale consent before reservation', async () => {
    const f = await fixture();
    await getUserModel(conn).updateOne({ _id: f.user._id }, { $set: { consentVersion: 'other' } });
    await expect(reserve(f.claims, randomUUID())).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    await getSessionModel(conn).updateOne({ sessionId: f.claims.sid }, { $set: { status: 'REVOKED' } });
    await expect(service.lookup(f.claims)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(await usageModels(conn).ledger.countDocuments({ userId: f.user._id })).toBe(0);
  });
});
