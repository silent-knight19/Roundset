import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose, { type Connection, type ClientSession } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fenceAuthorizedMutation } from '../src/modules/auth/authorizationFence.js';
import { runAuthTransaction } from '../src/modules/auth/transaction.js';
import { ensureIdentityIndexes, getUserModel, getSessionModel, getSecurityAuditEventModel } from '../src/modules/identity/models/index.js';
import type { AccessTokenPayload } from '../src/modules/auth/session/types.js';

const docker = promisify(execFile);
const localUri = 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0';
const onCI = process.env.GITHUB_ACTIONS === 'true' && process.env.CI === 'true';
const enabled = onCI || process.env.RUN_AUTH_REPLICA_TESTS === 'true';
const required = { policyId: 'fence-test-policy', version: 'fence-v1' };
const name = 'roundset-fence-' + randomUUID();
let containerCreated = false;

async function waitForMongo(args: string[]): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try { await docker('docker', args, { timeout: 5000 }); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw new Error('Disposable MongoDB did not become ready');
}

describe.skipIf(!enabled)('MVP-BE-01a real replica-set authorization fence', () => {
  let conn: Connection;
  let other: Connection;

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

  function fence(claims: AccessTokenPayload) {
    return runAuthTransaction(conn, session => fenceAuthorizedMutation(conn, claims, session, required));
  }

  it('commits actual writes without changing identity, expiry or refresh credentials', async () => {
    const f = await fixture();
    await fence(f.claims);
    const user = await getUserModel(conn).findById(f.user._id).orFail();
    const active = await getSessionModel(conn).findOne({ sessionId: f.session.sessionId }).orFail();
    expect(user.updatedAt!.getTime()).toBeGreaterThan(f.user.updatedAt!.getTime());
    expect(active.lastUsedAt.getTime()).toBeGreaterThan(f.session.lastUsedAt.getTime());
    expect(user.identityVersion).toBe(f.user.identityVersion);
    expect(user.sessionEpoch).toBe(f.user.sessionEpoch);
    expect(active.generation).toBe(f.session.generation);
    expect(active.currentRefreshDigest).toBe(f.session.currentRefreshDigest);
    expect(active.idleExpiresAt).toEqual(f.session.idleExpiresAt);
    expect(active.absoluteExpiresAt).toEqual(f.session.absoluteExpiresAt);
  });

  it('rejects foreign session and stale epoch', async () => {
    const a = await fixture(), b = await fixture();
    await expect(fence({ ...a.claims, sid: b.claims.sid })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(fence({ ...a.claims, epoch: a.claims.epoch + 1 })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it.each(['REVOKED', 'idle', 'absolute'] as const)('rejects %s session', async kind => {
    const f = await fixture();
    await getSessionModel(conn).updateOne({ sessionId: f.claims.sid }, { $set:
      kind === 'REVOKED' ? { status: 'REVOKED' } :
      kind === 'idle' ? { idleExpiresAt: new Date(Date.now() - 1000) } :
      { absoluteExpiresAt: new Date(Date.now() - 1000) } });
    await expect(fence(f.claims)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('rejects missing receipt, wrong version and wrong policy', async () => {
    const missing = await fixture(false);
    await expect(fence(missing.claims)).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    const f = await fixture();
    for (const consent of [{ ...required, version: 'other' }, { ...required, policyId: 'other' }]) {
      await expect(runAuthTransaction(conn, tx => fenceAuthorizedMutation(conn, f.claims, tx, consent)))
        .rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    }
  });

  type Mutation = 'deletion' | 'suspension' | 'revocation' | 'consent';
  async function snapshot(f: Awaited<ReturnType<typeof fixture>>, db: Connection, tx: ClientSession) {
    await getUserModel(db).findById(f.user._id).session(tx).orFail();
    await getSessionModel(db).findOne({ sessionId: f.claims.sid }).session(tx).orFail();
  }

  async function mutate(f: Awaited<ReturnType<typeof fixture>>, kind: Mutation, tx: ClientSession) {
    if (kind === 'revocation') {
      await getSessionModel(other).updateOne({ sessionId: f.claims.sid }, { $set: { status: 'REVOKED' } }, { session: tx });
    } else {
      await getUserModel(other).updateOne({ _id: f.user._id }, { $set:
        kind === 'deletion' ? { accountStatus: 'PENDING_DELETION' } :
        kind === 'suspension' ? { accountStatus: 'SUSPENDED' } :
        { consentVersion: 'fence-v2', consentAt: new Date() } }, { session: tx });
    }
  }

  async function open(db: Connection) {
    const tx = await db.startSession();
    tx.startTransaction({ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
    return tx;
  }

  async function close(tx: ClientSession) {
    if (tx.inTransaction()) await tx.abortTransaction();
    await tx.endSession();
  }

  for (const kind of ['deletion', 'suspension', 'revocation', 'consent'] as const) {
    it(kind + ' wins: stale fence conflicts and fresh retry denies', async () => {
      const f = await fixture();
      const stale = await open(conn);
      try {
        await snapshot(f, conn, stale);
        await runAuthTransaction(other, tx => mutate(f, kind, tx));
        await expect(fenceAuthorizedMutation(conn, f.claims, stale, required)).rejects.toMatchObject({ code: 112 });
      } finally { await close(stale); }
      await expect(fence(f.claims)).rejects.toMatchObject({
        code: kind === 'consent' ? 'CONSENT_REQUIRED' : 'AUTH_REQUIRED',
      });
      // Revocation conflicts after the user write: that write must roll back.
      if (kind === 'revocation') {
        expect((await getUserModel(conn).findById(f.user._id).orFail()).updatedAt).toEqual(f.user.updatedAt);
      }
    });

    it('fence wins: stale ' + kind + ' conflicts; fresh mutation succeeds and blocks later fence', async () => {
      const f = await fixture();
      const stale = await open(other);
      try {
        await snapshot(f, other, stale);
        await fence(f.claims);
        await expect(mutate(f, kind, stale)).rejects.toMatchObject({ code: 112 });
      } finally { await close(stale); }
      await runAuthTransaction(other, tx => mutate(f, kind, tx));
      await expect(fence(f.claims)).rejects.toMatchObject({
        code: kind === 'consent' ? 'CONSENT_REQUIRED' : 'AUTH_REQUIRED',
      });
    });
  }

  it('caller abort rolls back both guarded writes', async () => {
    const f = await fixture();
    const tx = await open(conn);
    try { await fenceAuthorizedMutation(conn, f.claims, tx, required); }
    finally { await close(tx); }
    expect((await getUserModel(conn).findById(f.user._id).orFail()).updatedAt).toEqual(f.user.updatedAt);
    expect((await getSessionModel(conn).findOne({ sessionId: f.claims.sid }).orFail()).lastUsedAt).toEqual(f.session.lastUsedAt);
  });
});
