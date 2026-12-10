import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose, { type Connection } from 'mongoose';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { UnauthorizedError } from '../src/core/errors.js';
import { GetEntitlementV2ResponseSchema } from '@roundset/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EntitlementService } from '../src/modules/entitlements/service.js';
import { Phase3EntitlementCandidate } from '../src/modules/entitlements/phase3Candidate.js';
import { IntegrityService } from '../src/modules/integrity/service.js';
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

  it('P3 candidate grants all paid tiers, enforces exact credits and common premium policy', async () => {
    const svc = new Phase3EntitlementCandidate(conn); await svc.initialize();
    const admin = await fixture(); await getUserModel(conn).updateOne({ _id: admin.user._id }, { $set: { role: 'ADMIN' } });
    const candidate = await fixture(), now = new Date();
    await expect(runAuthTransaction(conn, tx => svc.requirePremium(candidate.claims, tx))).rejects.toMatchObject({ code: 'PREMIUM_REQUIRED' });
    const grant = (actor: AccessTokenPayload, target: string, plan: 'PAID_250' | 'PAID_500' | 'PAID_1000', id: string) =>
      svc.grant(actor, target, id, 'Synthetic sandbox grant', { plan, startsAt: now, endsAt: new Date(now.getTime() + 86400000) });
    await expect(grant(candidate.claims, admin.claims.sub, 'PAID_250', randomUUID())).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const [plan, credits] of [['PAID_250', 10], ['PAID_500', 25], ['PAID_1000', 50]] as const) {
      const f = await fixture(), grantId = randomUUID();
      const receipt = await grant(admin.claims, f.claims.sub, plan, grantId);
      expect((await grant(admin.claims, f.claims.sub, plan, grantId)).opId).toBe(receipt.opId);
      expect(await svc.lookup(f.claims)).toMatchObject({ plan, limit: credits, available: credits, premium: true });
      await runAuthTransaction(conn, tx => svc.requirePremium(f.claims, tx));
      await expect(grant(admin.claims, f.claims.sub, plan, randomUUID())).rejects.toMatchObject({ statusCode: 409 });
      if (plan !== 'PAID_250') continue;
      for (let i = 0; i < credits; i++) {
        const id = randomUUID();
        const r = await runAuthTransaction(conn, tx => svc.reserve(f.claims, tx, id, 30, required));
        const committed = await runAuthTransaction(conn, tx => svc.consume(f.claims, tx, id, r.periodKey, required));
        expect((await runAuthTransaction(conn, tx => svc.consume(f.claims, tx, id, r.periodKey, required))).opId).toBe(committed.opId);
      }
      expect(await svc.lookup(f.claims)).toMatchObject({ available: 0, consumed: 10 });
      await expect(runAuthTransaction(conn, tx => svc.reserve(f.claims, tx, randomUUID(), 30, required))).rejects.toMatchObject({ code: 'QUOTA_EXHAUSTED' });
      expect(await runAuthTransaction(conn, tx => svc.reconcile(f.claims, tx, receipt.periodKey))).toMatchObject({ ok: true });
    }
  }, 40000);

  it('P3 candidate VIP expiry, admin adjustment, and cooldown deny before charging', async () => {
    const svc = new Phase3EntitlementCandidate(conn); await svc.initialize();
    const admin = await fixture(), f = await fixture(), free = await fixture();
    await getUserModel(conn).updateOne({ _id: admin.user._id }, { $set: { role: 'ADMIN' } });
    await svc.grant(admin.claims, f.claims.sub, randomUUID(), 'Synthetic VIP grant', {
      plan: 'VIP', startsAt: new Date(Date.now() - 1000), endsAt: null });
    expect(await svc.lookup(f.claims)).toMatchObject({ plan: 'VIP', limit: null, available: null, premium: true });
    const id = randomUUID(), r = await runAuthTransaction(conn, tx => svc.reserve(f.claims, tx, id, 60, required));
    await svc.revoke(admin.claims, f.claims.sub, randomUUID(), 'Synthetic VIP revoke');
    await expect(runAuthTransaction(conn, tx => svc.consume(f.claims, tx, id, r.periodKey, required))).rejects.toMatchObject({ code: 'RESERVATION_EXPIRED' });
    await runAuthTransaction(conn, tx => svc.release(f.claims, tx, id, r.periodKey));
    await expect(runAuthTransaction(conn, tx => svc.requirePremium(f.claims, tx))).rejects.toMatchObject({ code: 'PREMIUM_REQUIRED' });
    const adjustment = randomUUID();
    const a = await svc.adjust(admin.claims, free.claims.sub, adjustment, 'Synthetic credit grant', 2);
    expect((await svc.adjust(admin.claims, free.claims.sub, adjustment, 'Synthetic credit grant', 2)).opId).toBe(a.opId);
    await expect(svc.adjust(admin.claims, free.claims.sub, adjustment, 'Synthetic credit grant', 3)).rejects.toMatchObject({ statusCode: 409 });
    expect(await svc.lookup(free.claims)).toMatchObject({ limit: 3, available: 3, premium: false });
    await expect(runAuthTransaction(conn, tx => svc.reserve(free.claims, tx, randomUUID(), 30, required))).rejects.toMatchObject({ code: 'PREMIUM_REQUIRED' });
    const integrity = new IntegrityService(conn); await integrity.initialize();
    const now = new Date();
    await runAuthTransaction(conn, tx => integrity.persistCooldown(free.user._id, randomUUID(), new Date(now.getTime() + 60000), now, tx));
    await expect(runAuthTransaction(conn, tx => svc.reserve(free.claims, tx, randomUUID(), 15, required))).rejects.toMatchObject({ code: 'INTEGRITY_COOLDOWN_ACTIVE' });
    expect(await svc.lookup(free.claims)).toMatchObject({ available: 3 });
  }, 30000);

  it('P3 candidate admin HTTP boundary: authenticated persisted role, origin, idempotency and no default mounting', async () => {
    const svc = new Phase3EntitlementCandidate(conn); await svc.initialize();
    const admin = await fixture(), f = await fixture();
    await getUserModel(conn).updateOne({ _id: admin.user._id }, { $set: { role: 'ADMIN' } });
    const config = loadEnv();
    const app = createApp({ env: config, phase3Candidate: { service: svc, authenticate: async raw => {
      // Synthetic signed-claims adapter: DB authority checks are real.
      if (raw === 'Bearer fixture-admin') return admin.claims;
      if (raw === 'Bearer fixture-user') return f.claims;
      throw new UnauthorizedError();
    } } });
    const base = '/api/v1/admin/users/' + f.claims.sub, key = randomUUID(), body = {
      plan: 'PAID_500', startsAt: new Date(Date.now() - 1000).toISOString(),
      endsAt: new Date(Date.now() + 86400000).toISOString(), reason: 'Synthetic sandbox grant',
    };
    const send = (token: string, data: object, origin = config.WEB_ORIGIN) => request(app).put(base + '/entitlement')
      .set('Origin', origin).set('Authorization', token).set('Idempotency-Key', key).send(data);
    expect((await request(createApp({ env: config })).get('/api/v1/entitlements/me/v2')).status).toBe(404);
    expect(() => createApp({ env: config, phase3Candidate: { service: svc, authenticate: async () => admin.claims },
      entitlements: { assertReady: async () => undefined, authenticate: async () => admin.claims, lookup: service.lookup.bind(service) } })).toThrow('Invalid Phase 3 test composition');
    expect((await request(app).get('/api/v1/entitlements/me/v2')).status).toBe(401);
    expect((await send('Bearer fixture-user', body)).status).toBe(400); // self-grant forbidden
    expect((await request(app).put('/api/v1/admin/users/' + admin.claims.sub + '/entitlement')
      .set('Origin', config.WEB_ORIGIN).set('Authorization', 'Bearer fixture-user').set('Idempotency-Key', key).send(body)).status).toBe(403);
    expect((await send('Bearer fixture-admin', body, 'https://foreign.example')).status).toBe(403);
    expect((await send('Bearer fixture-admin', { ...body, userId: admin.claims.sub })).status).toBe(400);
    const first = await send('Bearer fixture-admin', body);
    expect(first.status).toBe(200);
    expect((await send('Bearer fixture-admin', body)).body.data).toEqual(first.body.data);
    expect((await send('Bearer fixture-admin', { ...body, plan: 'PAID_1000' })).status).toBe(409);
    const read = await request(app).get('/api/v1/entitlements/me/v2').set('Authorization', 'Bearer fixture-user');
    expect(GetEntitlementV2ResponseSchema.parse(read.body).data).toMatchObject({ plan: 'PAID_500', available: 25, candidateOnly: true });
    const revoked = await request(app).post(base + '/entitlement/revoke').set('Origin', config.WEB_ORIGIN)
      .set('Authorization', 'Bearer fixture-admin').set('Idempotency-Key', randomUUID()).send({ reason: 'Synthetic revoke' });
    expect(revoked.status).toBe(200);
    expect((await request(app).get('/api/v1/entitlements/me/v2').set('Authorization', 'Bearer fixture-user')).body.data.plan).toBe('FREE');
  }, 30000);

  it('P3 candidate 100-way last-credit race and admin adjustment preserve one ledger effect', async () => {
    const svc = new Phase3EntitlementCandidate(conn), peer = new Phase3EntitlementCandidate(other);
    await svc.initialize(); await peer.initialize();
    const f = await fixture(), admin = await fixture();
    await getUserModel(conn).updateOne({ _id: admin.user._id }, { $set: { role: 'ADMIN' } });
    const ids = Array.from({ length: 100 }, () => randomUUID());
    const outcomes = await Promise.allSettled(ids.map((id, i) => runAuthTransaction(i % 2 ? conn : other,
      tx => (i % 2 ? svc : peer).reserve(f.claims, tx, id, 15, required))));
    const winners = outcomes.flatMap((outcome, i) => outcome.status === 'fulfilled' ? [i] : []);
    expect(winners).toHaveLength(1);
    const id = ids[winners[0]!]!, first = await runAuthTransaction(conn, tx => svc.reserve(f.claims, tx, id, 15, required));
    await runAuthTransaction(conn, tx => svc.consume(f.claims, tx, id, first.periodKey, required));
    expect(await svc.lookup(f.claims)).toMatchObject({ consumed: 1, available: 0 });
    const nextId = randomUUID(), adjustment = randomUUID();
    const [adjusted, reserved] = await Promise.allSettled([
      svc.adjust(admin.claims, f.claims.sub, adjustment, 'Synthetic extra credit', 1),
      runAuthTransaction(other, tx => peer.reserve(f.claims, tx, nextId, 15, required)),
    ]);
    if (adjusted.status === 'rejected') await svc.adjust(admin.claims, f.claims.sub, adjustment, 'Synthetic extra credit', 1);
    if (reserved.status === 'rejected') await runAuthTransaction(conn, tx => svc.reserve(f.claims, tx, nextId, 15, required));
    expect(await svc.lookup(f.claims)).toMatchObject({ consumed: 1, reserved: 1, available: 0 });
    expect(await runAuthTransaction(conn, tx => svc.reconcile(f.claims, tx, first.periodKey))).toMatchObject({ ok: true });
    await runAuthTransaction(conn, tx => svc.release(f.claims, tx, nextId, first.periodKey));
    expect(await svc.lookup(f.claims)).toMatchObject({ available: 1 });
  }, 45000);

  it('P3 candidate paid renewal and VIP expiry never carry unspent credits or authorize old reservations', async () => {
    let clock = new Date();
    const svc = new Phase3EntitlementCandidate(conn, () => clock); await svc.initialize();
    const admin = await fixture(), f = await fixture(), vip = await fixture();
    await getUserModel(conn).updateOne({ _id: admin.user._id }, { $set: { role: 'ADMIN' } });
    const start = new Date(clock), end = new Date(clock.getTime() + 10000);
    await svc.grant(admin.claims, f.claims.sub, randomUUID(), 'Synthetic paid period', { plan: 'PAID_250', startsAt: start, endsAt: end });
    await svc.grant(admin.claims, vip.claims.sub, randomUUID(), 'Synthetic VIP period', { plan: 'VIP', startsAt: start, endsAt: end });
    const a = randomUUID(), b = randomUUID();
    const paid = await runAuthTransaction(conn, tx => svc.reserve(f.claims, tx, a, 45, required));
    const unlimited = await runAuthTransaction(conn, tx => svc.reserve(vip.claims, tx, b, 60, required));
    clock = end;
    for (const [owner, id, receipt] of [[f, a, paid], [vip, b, unlimited]] as const) {
      await expect(runAuthTransaction(conn, tx => svc.consume(owner.claims, tx, id, receipt.periodKey, required))).rejects.toMatchObject({ code: 'RESERVATION_EXPIRED' });
      await runAuthTransaction(conn, tx => svc.release(owner.claims, tx, id, receipt.periodKey));
      await expect(runAuthTransaction(conn, tx => svc.requirePremium(owner.claims, tx))).rejects.toMatchObject({ code: 'PREMIUM_REQUIRED' });
    }
    await svc.grant(admin.claims, f.claims.sub, randomUUID(), 'Synthetic renewal', { plan: 'PAID_250', startsAt: end, endsAt: new Date(end.getTime() + 86400000) });
    const next = await svc.lookup(f.claims);
    expect(next).toMatchObject({ plan: 'PAID_250', available: 10, consumed: 0, reserved: 0 });
    expect(next.periodKey).not.toBe(paid.periodKey);
    expect(await runAuthTransaction(conn, tx => svc.reconcile(f.claims, tx, paid.periodKey))).toMatchObject({ ok: true });
  }, 30000);

  it('P3 candidate refund requires durable system-abort evidence, never integrity termination', async () => {
    const svc = new Phase3EntitlementCandidate(conn); await svc.initialize();
    const f = await fixture(), id = randomUUID();
    const r = await runAuthTransaction(conn, tx => svc.reserve(f.claims, tx, id, 15, required));
    const committed = await runAuthTransaction(conn, tx => svc.consume(f.claims, tx, id, r.periodKey, required));
    const refund = () => runAuthTransaction(conn, tx => svc.refundVerified(f.claims, tx, id, r.periodKey));
    await expect(refund()).rejects.toMatchObject({ statusCode: 409 });
    const now = new Date(), row = { userId: f.user._id, interviewId: id, reservationId: id, periodKey: r.periodKey,
      slotActive: false, status: 'ABORTED_SYSTEM', startedAt: committed.createdAt, publicSequence: 4 };
    await conn.db!.collection('interviews').insertOne(row);
    await conn.db!.collection('interviewEvents').insertOne({ userId: f.user._id, interviewId: id, publicSequence: 4, type: 'TERMINATED_INTEGRITY', at: now });
    await expect(refund()).rejects.toMatchObject({ statusCode: 409 });
    // Synthetic disposable DB evidence only; no real system-abort controller path claimed.
    await conn.db!.collection('interviewEvents').deleteOne({ userId: f.user._id, interviewId: id });
    await conn.db!.collection('interviewEvents').insertOne({ userId: f.user._id, interviewId: id, publicSequence: 4, type: 'ABORTED_SYSTEM', at: now });
    const result = await refund();
    expect((await refund()).opId).toBe(result.opId);
    expect(await svc.lookup(f.claims)).toMatchObject({ available: 1, consumed: 0 });
    expect(await runAuthTransaction(conn, tx => svc.reconcile(f.claims, tx, r.periodKey))).toMatchObject({ ok: true });
  }, 30000);

  it('rejects revoked or stale consent before reservation', async () => {
    const f = await fixture();
    await getUserModel(conn).updateOne({ _id: f.user._id }, { $set: { consentVersion: 'other' } });
    await expect(reserve(f.claims, randomUUID())).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    await getSessionModel(conn).updateOne({ sessionId: f.claims.sid }, { $set: { status: 'REVOKED' } });
    await expect(service.lookup(f.claims)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(await usageModels(conn).ledger.countDocuments({ userId: f.user._id })).toBe(0);
  });
});
