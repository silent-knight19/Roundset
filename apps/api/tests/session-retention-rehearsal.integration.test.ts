import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose, { Types, type Connection } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { ensureIdentityIndexes, verifyIdentityIndexes } from '../src/modules/identity/models/index.js';
import { migrateSessionRetentionBatch } from '../src/modules/auth/privacy/session-retention-migration.js';
import { installIsolatedRetentionValidator } from '../src/modules/auth/privacy/session-retention-validator.js';

const uri = 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0';
describe.skipIf(process.env.RUN_SESSION_RETENTION_REHEARSAL !== 'true')('isolated legacy TTL migration rehearsal', () => {
  let conn: Connection;
  beforeAll(async () => {
    if (process.env.MONGODB_TEST_URI !== uri) throw Error('Fresh isolated migration replica required');
    conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 }).asPromise();
    if ((await conn.db!.listCollections().toArray()).length) throw Error('Migration rehearsal requires an empty disposable database');
    await ensureIdentityIndexes(conn);
  }, 30000);
  afterAll(async () => { await conn?.close(); });

  it('resumes interrupted bounded backfill, rejects legacy TTL recreation at startup and rejects malformed direct writes', async () => {
    const db = conn.db!, sessions = db.collection('sessions');
    const now = Date.now(), owner = new Types.ObjectId();
    const future = new Date(now + 600_000), revokedAt = new Date(now - 1000);
    const normal = Array.from({ length: 101 }, () => ({
      sessionId: randomUUID(), userId: owner, status: 'EXPIRED', generation: 1, epochAtIssue: 1,
      createdAt: revokedAt, lastUsedAt: revokedAt, idleExpiresAt: future, absoluteExpiresAt: future,
    }));
    const held = { ...normal[0]!, sessionId: randomUUID(), status: 'REVOKED', generation: 2,
      revokedReason: 'SESSION_REPLAY_DETECTED', revokedAt, currentRefreshDigest: 'synthetic-legacy-digest',
      approxDeviceLabel: 'synthetic legacy device' };
    await sessions.dropIndex('sessions_physical_ttl_v2');
    await sessions.createIndex({ absoluteExpiresAt: 1 }, { expireAfterSeconds: 0 });
    await sessions.insertMany([...normal, held]);
    expect((await verifyIdentityIndexes(conn)).ok).toBe(false);
    await expect(ensureIdentityIndexes(conn)).rejects.toThrow('Explicit session retention migration required');
    await expect(installIsolatedRetentionValidator(conn, 'exclusive-isolated-maintenance')).rejects.toMatchObject({ statusCode: 503 });
    const first = await migrateSessionRetentionBatch(conn, 'exclusive-isolated-maintenance');
    expect(first).toEqual({ converted: 100, more: true });
    expect((await sessions.indexes()).some(i => i.expireAfterSeconds !== undefined)).toBe(false);
    expect((await verifyIdentityIndexes(conn)).ok).toBe(false);
    // Simulate an interrupted invocation by reconnecting without restoring old TTL.
    await conn.close();
    conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 }).asPromise();
    const resumed = await migrateSessionRetentionBatch(conn, 'exclusive-isolated-maintenance');
    expect(resumed).toEqual({ converted: 2, more: false });
    expect(await migrateSessionRetentionBatch(conn, 'exclusive-isolated-maintenance')).toEqual({ converted: 0, more: false });
    expect((await verifyIdentityIndexes(conn)).ok).toBe(true);
    const current = conn.db!.collection('sessions');
    expect(await current.countDocuments({ userId: owner })).toBe(102);
    expect(await current.countDocuments({ userId: owner, status: 'EXPIRED', physicalDeleteAt: future })).toBe(101);
    const marker = await current.findOne({ sessionId: held.sessionId });
    expect(marker).toMatchObject({ replayAuditState: 'PENDING', absoluteExpiresAt: future });
    expect(marker).not.toHaveProperty('physicalDeleteAt');
    expect(marker).not.toHaveProperty('currentRefreshDigest');
    expect(marker).not.toHaveProperty('approxDeviceLabel');
    await installIsolatedRetentionValidator(conn, 'exclusive-isolated-maintenance');
    await installIsolatedRetentionValidator(conn, 'exclusive-isolated-maintenance');
    for (const update of [
      { $set: { physicalDeleteAt: future } },
      { $set: { currentRefreshDigest: 'synthetic-forbidden' } },
      { $set: { approxDeviceLabel: 'synthetic-forbidden' } },
      { $set: { status: 'ACTIVE' } },
      { $set: { replayAuditState: 'CONFIRMED' } },
    ]) await expect(current.updateOne({ sessionId: held.sessionId }, update)).rejects.toMatchObject({ code: 121 });
    await expect(current.updateOne({ sessionId: normal[0]!.sessionId }, { $unset: { physicalDeleteAt: '' } })).rejects.toMatchObject({ code: 121 });
    expect(await current.findOne({ sessionId: held.sessionId })).toMatchObject({ replayAuditState: 'PENDING' });
    // A valid v2 shape is admitted. Validator is not an authorization fence:
    // it cannot prove the separate immutable audit or prevent privileged DDL.
    await current.insertOne({ ...normal[0]!, _id: new Types.ObjectId(), sessionId: randomUUID(), physicalDeleteAt: future });
  }, 60000);
});
