import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose, { type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SubmitIntegrityObservationRequest } from '@roundset/contracts';
import { EntitlementService } from '../src/modules/entitlements/service.js';
import { PersistentInterviewFixture } from '../src/modules/interview/controller.js';
import type { InterviewFixtureProvider } from '../src/modules/interview/fixtureGeneration.js';
import { ensureIdentityIndexes, getUserModel, getSessionModel, getSecurityAuditEventModel } from '../src/modules/identity/models/index.js';
import type { AccessTokenPayload } from '../src/modules/auth/session/types.js';

const docker = promisify(execFile);
const localUri = 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0';
const onCI = process.env.GITHUB_ACTIONS === 'true' && process.env.CI === 'true';
const enabled = onCI || process.env.RUN_AUTH_REPLICA_TESTS === 'true';
const required = { policyId: 'fence-test-policy', version: 'fence-v1' };
const name = 'roundset-p6-integrity-' + randomUUID();
let containerCreated = false;

async function waitForMongo(args: string[]): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try { await docker('docker', args, { timeout: 5000 }); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw new Error('Disposable MongoDB did not become ready');
}

function obs(epoch: string, sequence: number, overrides: Partial<SubmitIntegrityObservationRequest> = {}): SubmitIntegrityObservationRequest {
  return {
    epoch,
    sequence,
    clientDeltaMs: 1000,
    fullscreen: true,
    tabVisible: true,
    cameraState: 'LIVE',
    microphoneState: 'LIVE',
    faceState: 'ONE_FACE',
    gazeAway: false,
    backgroundNoise: 'NONE',
    clipboardObserved: false,
    ...overrides,
  };
}

describe.skipIf(!enabled)('Phase 6 persistent integrity controller integration (real MongoDB replica set)', () => {
  let conn: Connection;
  let controller: PersistentInterviewFixture;
  let quota: EntitlementService;

  beforeAll(async () => {
    let uri = localUri;
    if (onCI && process.env.RUN_AUTH_REPLICA_TESTS !== 'true') {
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
    await ensureIdentityIndexes(conn);
    quota = new EntitlementService(conn);
    await quota.initialize();
    const provider: InterviewFixtureProvider = {
      generate: async input => input.expected,
      evaluate: async input => ({
        schemaVersion: 'GroupedEvaluation.v1',
        questions: input.questions.map(q => ({
          questionId: q.questionId,
          criteria: q.rubric.map(c => ({ criterion: c.criterion, scoreTenths: 0, evidence: [] })),
        })),
      }),
    };
    controller = await PersistentInterviewFixture.createReplicaFixture(conn, required, provider);
  }, 240000);

  afterAll(async () => {
    try { await conn?.close(); }
    finally {
      if (containerCreated) await docker('docker', ['rm', '-f', '-v', name], { timeout: 15000 });
    }
  }, 30000);

  async function createUserSession(audit = true) {
    const now = new Date();
    const user = await getUserModel(conn).create({
      emailNormalized: randomUUID() + '@example.test',
      emailVerifiedAt: now,
      displayName: 'Integrity Candidate',
      consentVersion: required.version,
      consentAt: now,
    });
    // Match the real P2 authorization fence: user consent fields alone are not a grant.
    if (audit) await getSecurityAuditEventModel(conn).create({
      eventId: randomUUID(), eventType: 'CONSENT_ACCEPTED', targetId: String(user._id),
      requestId: randomUUID(), outcome: 'SUCCESS', at: now,
      metadata: { userId: String(user._id), policyId: required.policyId, consentVersion: required.version, consentAt: now },
    });
    const sid = randomUUID();
    await getSessionModel(conn).create({
      userId: user._id,
      sessionId: sid,
      epochAtIssue: user.sessionEpoch,
      lastUsedAt: now,
      idleExpiresAt: new Date(now.getTime() + 3_600_000),
      absoluteExpiresAt: new Date(now.getTime() + 86_400_000),
      currentRefreshDigest: randomUUID(),
    });
    const claims: AccessTokenPayload = {
      sub: String(user._id),
      sid,
      epoch: user.sessionEpoch,
      exp: Math.floor(now.getTime() / 1000) + 3600,
      iat: 0,
      jti: randomUUID(),
      iss: 'test',
      aud: 'test',
    };
    return claims;
  }

  function ctx(claims: AccessTokenPayload) {
    return { claims, key: randomUUID(), requestId: randomUUID() };
  }

  it('enforces epoch, sequence replay, recovery blocking, cross-user isolation, termination, and cooldown', async () => {
    const missingConsent = await createUserSession(false);
    await expect(controller.create(ctx(missingConsent), {
      role: 'backend_engineer', track: 'node_ts', topic: 'api_design',
      difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15,
    })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED', statusCode: 403 });
    const claims = await createUserSession();
    const otherClaims = await createUserSession();

    const created = await controller.create(ctx(claims), {
      role: 'backend_engineer',
      track: 'node_ts',
      topic: 'api_design',
      difficulty: 'MEDIUM',
      mode: 'TEXT',
      durationMinutes: 15,
    });
    const id = created.interview.interviewId;
    const ready = await controller.preflight(ctx(claims), id, { expectedVersion: created.interview.version });
    const started = await controller.start(ctx(claims), id, { expectedVersion: ready.interview.version });
    expect('interview' in started && started.interview.status).toBe('ACTIVE');
    const q = 'interview' in started ? started.interview.currentQuestion! : null;
    expect(q).not.toBeNull();

    // Cross-user access must fail with 404 NOT_FOUND
    await expect(controller.getIntegrity(otherClaims, id)).rejects.toMatchObject({ statusCode: 404 });

    const initialIntegrity = await controller.getIntegrity(claims, id);
    expect(initialIntegrity.integrity.status).toBe('MONITORING');
    const epoch = initialIntegrity.integrity.epoch!;
    expect(epoch).toBeTruthy();

    // Sequence 1: device missing -> YELLOW + recoveryRequired
    const firstCtx = ctx(claims);
    const s1 = await controller.observeIntegrity(firstCtx, id, obs(epoch, 1, { cameraState: 'ENDED' }));
    expect(s1.integrity.yellow).toBe(1);
    expect(s1.integrity.recoveryRequired).toBe(true);
    expect(s1.integrity.recoveryReason).toBe('DEVICE_MISSING');

    // Replay of sequence 1 with identical payload returns same projection; different payload conflicts
    const replay1 = await controller.observeIntegrity(ctx(claims), id, obs(epoch, 1, { cameraState: 'ENDED' }));
    expect(replay1.integrity.nextSequence).toBe(2);
    await expect(controller.observeIntegrity(ctx(claims), id, obs(epoch, 1, { cameraState: 'LIVE' }))).rejects.toMatchObject({ statusCode: 409 });

    // Answer finalization is blocked while recoveryRequired is true
    await expect(controller.finalize(ctx(claims), id, q!.turnId, {
      questionId: q!.questionId,
      answerText: 'Should be blocked during recovery',
      revision: 0,
      expectedSequence: s1.interview.publicSequence,
    })).rejects.toMatchObject({ code: 'INTEGRITY_RECOVERY_REQUIRED' });

    // Restore device -> recoveryRequired clears
    const s2 = await controller.observeIntegrity(ctx(claims), id, obs(epoch, 2, { cameraState: 'LIVE' }));
    expect(s2.integrity.recoveryRequired).toBe(false);

    // Escalate via 3 distinct MULTIPLE_FACES groups -> RED, RED, TERMINATE
    let seq = 3;
    for (let group = 0; group < 3; group++) {
      // Reset with ONE_FACE between groups
      await controller.observeIntegrity(ctx(claims), id, obs(epoch, seq++, { faceState: 'ONE_FACE' }));
      await controller.observeIntegrity(ctx(claims), id, obs(epoch, seq++, { faceState: 'MULTIPLE_FACES' }));
      const confirmed = await controller.observeIntegrity(ctx(claims), id, obs(epoch, seq++, { faceState: 'MULTIPLE_FACES' }));
      if (group === 2) {
        expect(confirmed.integrity.terminated).toBe(true);
        expect(confirmed.integrity.status).toBe('TERMINATED');
        expect(confirmed.integrity.cooldownUntil).not.toBeNull();
        expect(confirmed.interview.status).toBe('TERMINATED_INTEGRITY');
        expect(confirmed.interview.currentQuestion).toBeNull();
        expect(Date.parse(confirmed.integrity.cooldownUntil!) - Date.parse(confirmed.integrity.serverNow)).toBe(900_000);

        // Replay the terminal sample after reopening the controller's persistence ports.
        const reopened = await PersistentInterviewFixture.createReplicaFixture(conn, required, {
          generate: async input => input.expected,
        });
        const replay = await reopened.observeIntegrity(
          ctx(claims), id, obs(epoch, seq - 1, { faceState: 'MULTIPLE_FACES' }),
        );
        expect(replay.integrity).toMatchObject({
          cooldownUntil: confirmed.integrity.cooldownUntil,
          nextSequence: confirmed.integrity.nextSequence,
          version: confirmed.integrity.version,
          terminated: true,
        });
        expect(replay.interview.version).toBe(confirmed.interview.version);
      }
    }

    // Normal evaluation is forbidden after TERMINATED_INTEGRITY
    const afterTerm = await controller.get(claims, id);
    await expect(controller.evaluate(ctx(claims), id, { expectedVersion: afterTerm.version })).rejects.toMatchObject({ statusCode: 409 });

    // Integrity termination retains the consumed Free credit.
    expect(await quota.lookup(claims)).toMatchObject({ consumed: 1, reserved: 0, available: 0 });

    // New interview creation is blocked by persistent cooldown
    await expect(controller.create(ctx(claims), {
      role: 'backend_engineer',
      track: 'node_ts',
      topic: 'api_design',
      difficulty: 'MEDIUM',
      mode: 'TEXT',
      durationMinutes: 15,
    })).rejects.toMatchObject({ code: 'INTEGRITY_COOLDOWN_ACTIVE' });
  });
});
