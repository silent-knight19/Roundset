import { randomUUID } from 'node:crypto';
import mongoose, { Types, type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fenceAuthorizedMutation } from '../src/modules/auth/authorizationFence.js';
import { runAuthTransaction } from '../src/modules/auth/transaction.js';
import { EntitlementService } from '../src/modules/entitlements/service.js';
import { usageModels } from '../src/modules/entitlements/models.js';
import { ensureIdentityIndexes, verifyIdentityIndexes, getUserModel, getSessionModel, getSecurityAuditEventModel } from '../src/modules/identity/models/index.js';
import type { AccessTokenPayload } from '../src/modules/auth/session/types.js';

const DATABASE = 'roundset_batch1_test';
const required = { policyId: 'atlas-synthetic-test-only', version: 'atlas-fixture-v1' };
const enabled = process.env.RUN_BATCH1_ATLAS_TESTS === 'true';
const allowedOptions = new Set(['retrywrites', 'w', 'appname', 'authsource', 'tls', 'ssl']);

function validateUri(raw: string | undefined): string {
  const invalid = () => new Error('Dedicated Atlas test database and verified TLS required');
  if (!raw) throw invalid();
  let uri: URL;
  try { uri = new URL(raw); } catch { throw invalid(); }
  if (uri.protocol !== 'mongodb+srv:' || !uri.hostname.endsWith('.mongodb.net') ||
      !uri.username || !uri.password || uri.port || uri.hash || uri.pathname !== '/' + DATABASE) throw invalid();
  const seen = new Set<string>();
  for (const [key, value] of uri.searchParams) {
    const normalized = key.toLowerCase();
    if (!allowedOptions.has(normalized) || seen.has(normalized) ||
        (['tls', 'ssl'].includes(normalized) && value !== 'true') ||
        (normalized === 'w' && value !== 'majority')) throw invalid();
    seen.add(normalized);
  }
  return raw;
}

describe('Batch 1 Atlas target guard', () => {
  const valid = 'mongodb+srv://fixture:placeholder@cluster.example.mongodb.net/' + DATABASE;
  it('accepts only the explicit dedicated test database on Atlas SRV with TLS', () => {
    expect(validateUri(valid + '?retryWrites=true&w=majority')).toBe(valid + '?retryWrites=true&w=majority');
    for (const uri of [undefined, valid.replace(DATABASE, 'roundset'), valid.replace(DATABASE, 'roundset_test'),
      valid.replace('mongodb+srv:', 'mongodb:'), valid.replace('mongodb.net', 'example.com'),
      valid + '?tls=false', valid + '?tlsAllowInvalidCertificates=true', valid + '?tls=true&TLS=true',
      valid + '?w=1', valid + '?directConnection=true', valid + '?replicaSet=rs0']) {
      expect(() => validateUri(uri)).toThrow('Dedicated Atlas test database and verified TLS required');
    }
  });
});

describe.skipIf(!enabled)('Batch 1 Atlas: shared P2/P3 transaction evidence (synthetic only)', () => {
  let conn: Connection | undefined;
  let other: Connection | undefined;
  let service: EntitlementService;
  let second: EntitlementService;
  const ids: Types.ObjectId[] = [];
  const auditIds: string[] = [];

  beforeAll(async () => {
    if (process.env.CI || process.env.GITHUB_ACTIONS) throw Error('Owner-local Atlas invocation required');
    const uri = validateUri(process.env.ROUNDSET_BATCH1_ATLAS_URI);
    try {
      const options = { tls: true, tlsAllowInvalidCertificates: false, tlsAllowInvalidHostnames: false,
        serverSelectionTimeoutMS: 10000, timeoutMS: 10000, maxPoolSize: 10, autoCreate: false, autoIndex: false };
      conn = mongoose.createConnection(uri, options);
      await conn.asPromise();
      other = mongoose.createConnection(uri, options);
      await other.asPromise();
      if (conn.name !== DATABASE || other.name !== DATABASE) throw Error('Wrong database');
      const hello = await conn.db!.admin().command({ hello: 1 });
      if (!hello.setName || hello.isWritablePrimary !== true || hello.logicalSessionTimeoutMinutes == null)
        throw Error('Replica-set primary required');
      // No existing records, no production migration, no drop or broad cleanup.
      // The owner must dedicate this database exclusively to this suite.
      for (const collection of await conn.db!.listCollections().toArray()) {
        if (collection.type !== 'collection' ||
            await conn.db!.collection(collection.name).findOne({}, { projection: { _id: 1 } }))
          throw Error('Dedicated test database must contain no records');
      }
      await ensureIdentityIndexes(conn);
      if (!(await verifyIdentityIndexes(conn)).ok) throw Error('Identity indexes invalid');
      service = new EntitlementService(conn);
      second = new EntitlementService(other);
      await service.initialize();
      await second.initialize();
    } catch {
      throw Error('Atlas test initialization failed; verify dedicated empty DB, scoped access, TLS and index permissions');
    }
  }, 120000);

  afterAll(async () => {
    try {
      if (ids.length && conn?.readyState === 1 && conn.name === DATABASE) {
        const db = conn.db!;
        // Only exact generated synthetic principal/event IDs; no dropDatabase,
        // wildcard deletion, production migration or user-supplied selectors.
        const targets = [
          { name: 'usageLedger', filter: { userId: { $in: ids } } },
          { name: 'usagePeriods', filter: { userId: { $in: ids } } },
          { name: 'sessions', filter: { userId: { $in: ids } } },
          { name: 'securityAuditEvents', filter: { eventId: { $in: auditIds }, targetId: { $in: ids.map(String) } } },
          { name: 'users', filter: { _id: { $in: ids } } },
        ];
        for (const { name, filter } of targets) {
          const collection = db.collection(name);
          await collection.deleteMany(filter, { writeConcern: { w: 'majority' } });
          if (await collection.countDocuments(filter) !== 0) throw Error('Synthetic cleanup incomplete');
        }
      } else if (ids.length) {
        throw Error('Synthetic cleanup could not be verified');
      }
    } catch {
      throw Error('Synthetic cleanup failed; keep dedicated database isolated and inspect locally');
    } finally {
      try { await other?.close(); } finally { await conn?.close(); }
    }
  }, 120000);

  async function fixture(audit = true) {
    const db = conn!;
    const now = new Date();
    const id = new Types.ObjectId();
    const eventId = randomUUID();
    // Track IDs before any write, including ambiguous acknowledgements.
    ids.push(id);
    if (audit) auditIds.push(eventId);
    const user = await getUserModel(db).create({ _id: id, emailNormalized: randomUUID() + '@example.test',
      emailVerifiedAt: now, displayName: 'Atlas synthetic fixture', consentVersion: required.version, consentAt: now });
    const session = await getSessionModel(db).create({ sessionId: randomUUID(), userId: id,
      epochAtIssue: user.sessionEpoch, lastUsedAt: now, idleExpiresAt: new Date(now.getTime() + 600000),
      absoluteExpiresAt: new Date(now.getTime() + 600000), currentRefreshDigest: randomUUID() });
    if (audit) await getSecurityAuditEventModel(db).create({ eventId, eventType: 'CONSENT_ACCEPTED',
      targetId: String(id), requestId: randomUUID(), outcome: 'SUCCESS', at: now,
      metadata: { userId: String(id), policyId: required.policyId, consentVersion: required.version, consentAt: now } });
    const claims: AccessTokenPayload = { sub: String(id), sid: session.sessionId, epoch: user.sessionEpoch,
      exp: Math.floor(Date.now() / 1000) + 600, iat: 0, jti: randomUUID(), iss: 'test', aud: 'test' };
    return { id, claims };
  }

  const reserve = (claims: AccessTokenPayload, id: string) =>
    runAuthTransaction(conn!, tx => service.reserve(claims, tx, id, required));

  it('rejects missing consent receipt, foreign session, stale epoch and revoked session', async () => {
    const a = await fixture(), b = await fixture(false);
    await expect(reserve(b.claims, randomUUID())).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    await expect(reserve({ ...a.claims, sid: b.claims.sid }, randomUUID())).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(reserve({ ...a.claims, epoch: a.claims.epoch + 1 }, randomUUID())).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await getSessionModel(other!).updateOne({ sessionId: a.claims.sid, userId: a.id }, { $set: { status: 'REVOKED' } });
    await expect(reserve(a.claims, randomUUID())).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(await usageModels(conn!).ledger.countDocuments({ userId: { $in: [a.id, b.id] } })).toBe(0);
  }, 60000);

  it.each(['deletion', 'revocation', 'consent'] as const)('%s wins against stale P2/P3 transaction', async kind => {
    const f = await fixture();
    const tx = await conn!.startSession();
    try {
      tx.startTransaction({ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
      await getUserModel(conn!).findById(f.id).session(tx).orFail();
      await getSessionModel(conn!).findOne({ sessionId: f.claims.sid }).session(tx).orFail();
      await runAuthTransaction(other!, async mutation => {
        if (kind === 'revocation') {
          await getSessionModel(other!).updateOne({ sessionId: f.claims.sid, userId: f.id },
            { $set: { status: 'REVOKED' } }, { session: mutation });
        } else {
          await getUserModel(other!).updateOne({ _id: f.id }, { $set: kind === 'deletion'
            ? { accountStatus: 'PENDING_DELETION' } : { consentVersion: 'fixture-withdrawn', consentAt: new Date() } }, { session: mutation });
        }
      });
      await expect(fenceAuthorizedMutation(conn!, f.claims, tx, required)).rejects.toMatchObject({ code: 112 });
    } finally {
      try { if (tx.inTransaction()) await tx.abortTransaction(); } finally { await tx.endSession(); }
    }
    await expect(reserve(f.claims, randomUUID())).rejects.toMatchObject({
      code: kind === 'consent' ? 'CONSENT_REQUIRED' : 'AUTH_REQUIRED',
    });
    expect(await usageModels(conn!).ledger.countDocuments({ userId: f.id })).toBe(0);
  }, 60000);

  it('100 concurrent reservations across two connections commit exactly one effect; replay, release and commit remain once-only', async () => {
    const f = await fixture();
    const reservationIds = Array.from({ length: 100 }, () => randomUUID());
    const results = await Promise.allSettled(reservationIds.map((id, i) => {
      const db = i % 2 ? conn! : other!;
      const svc = i % 2 ? service : second;
      return runAuthTransaction(db, tx => svc.reserve(f.claims, tx, id, required));
    }));
    const winners = results.flatMap((result, i) => result.status === 'fulfilled' ? [i] : []);
    expect(winners).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') expect([403, 409, 503]).toContain(result.reason.statusCode);
    const id = reservationIds[winners[0]!]!;
    const receipt = await reserve(f.claims, id);
    expect(await service.lookup(f.claims)).toMatchObject({ reserved: 1, consumed: 0, available: 0 });
    expect(await usageModels(conn!).ledger.countDocuments({ userId: f.id })).toBe(1);
    const release = await runAuthTransaction(conn!, tx => service.release(f.claims, tx, id, receipt.periodKey));
    expect((await runAuthTransaction(other!, tx => second.release(f.claims, tx, id, receipt.periodKey))).opId).toBe(release.opId);
    const next = randomUUID(), nextReceipt = await reserve(f.claims, next);
    const commit = await runAuthTransaction(conn!, tx => service.consume(f.claims, tx, next, nextReceipt.periodKey, required));
    expect((await runAuthTransaction(other!, tx => second.consume(f.claims, tx, next, nextReceipt.periodKey, required))).opId).toBe(commit.opId);
    await expect(runAuthTransaction(conn!, tx => service.release(f.claims, tx, next, nextReceipt.periodKey))).rejects.toMatchObject({ statusCode: 409 });
    expect(await service.lookup(f.claims)).toMatchObject({ reserved: 0, consumed: 1, available: 0 });
    expect(await usageModels(conn!).ledger.countDocuments({ userId: f.id })).toBe(4);
  }, 120000);

  it('caller abort rolls back quota and authorization writes; lost commit ACK cannot double-debit', async () => {
    const f = await fixture(), id = randomUUID();
    const original = await getUserModel(conn!).findById(f.id).orFail();
    await expect(runAuthTransaction(conn!, async tx => {
      await service.reserve(f.claims, tx, id, required);
      throw Error('synthetic caller abort');
    })).rejects.toMatchObject({ statusCode: 503 });
    expect((await getUserModel(conn!).findById(f.id).orFail()).updatedAt).toEqual(original.updatedAt);
    expect(await usageModels(conn!).ledger.countDocuments({ userId: f.id })).toBe(0);
    const session = await conn!.startSession();
    const actual = session.commitTransaction.bind(session);
    let commits = 0;
    const commit = vi.spyOn(session, 'commitTransaction').mockImplementation(async () => {
      if (++commits === 1) await actual();
      throw Object.assign(Error('synthetic lost acknowledgement'), { errorLabels: ['UnknownTransactionCommitResult'] });
    });
    const start = vi.spyOn(conn!, 'startSession').mockResolvedValueOnce(session);
    try { await expect(reserve(f.claims, id)).rejects.toMatchObject({ statusCode: 503 }); }
    finally { start.mockRestore(); commit.mockRestore(); }
    expect(await service.lookup(f.claims)).toMatchObject({ reserved: 1, available: 0 });
    await reserve(f.claims, id);
    expect(await usageModels(conn!).ledger.countDocuments({ userId: f.id })).toBe(1);
  }, 60000);

  it('India month rollover denies old reservation commit and retains original receipt on replay', async () => {
    const f = await fixture(), id = randomUUID();
    let at = new Date('2026-12-31T18:29:59Z');
    const clocked = new EntitlementService(conn!, () => at);
    await clocked.initialize();
    const receipt = await runAuthTransaction(conn!, tx => clocked.reserve(f.claims, tx, id, required));
    at = new Date('2026-12-31T18:30:00Z');
    await expect(runAuthTransaction(conn!, tx => clocked.consume(f.claims, tx, id, receipt.periodKey, required)))
      .rejects.toMatchObject({ code: 'RESERVATION_EXPIRED' });
    await runAuthTransaction(conn!, tx => clocked.release(f.claims, tx, id, receipt.periodKey));
    expect((await runAuthTransaction(conn!, tx => clocked.reserve(f.claims, tx, id, required))).opId).toBe(receipt.opId);
    expect((await runAuthTransaction(conn!, tx => clocked.reserve(f.claims, tx, randomUUID(), required))).periodKey)
      .toBe('2027-01@Asia/Kolkata');
  }, 60000);
});
