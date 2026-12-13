import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose, { type Connection } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import {
  ensureIdentityIndexes,
  getUserModel,
  getSessionModel,
  getSecurityAuditEventModel,
  getAuthRateLimitModel,
  getVerificationChallengeModel,
} from '../src/modules/identity/models/index.js';
import { StepUpService } from '../src/modules/auth/step-up/step-up.service.js';
import { createPasswordService } from '../src/modules/auth/password/password.service.js';
import { AuthRateLimitService } from '../src/modules/auth/rate-limit/rate-limit.service.js';
import { OtpChallengeService } from '../src/modules/auth/otp/otp.service.js';
import { SessionKeyring, SessionService, signAccessToken } from '../src/modules/auth/session/index.js';
import {
  AI_PROCESSING_POLICY,
  ProcessingGrantService,
} from '../src/modules/auth/privacy/processing-grant.service.js';

const docker = promisify(execFile);
const localUri = 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0';
const onCI = process.env.GITHUB_ACTIONS === 'true' && process.env.CI === 'true';
const enabled = onCI || process.env.RUN_AUTH_REPLICA_TESTS === 'true';
const name = 'roundset-p2-grant-' + randomUUID();
let containerCreated = false;

async function waitForMongo(args: string[]): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try { await docker('docker', args, { timeout: 5000 }); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw new Error('Disposable MongoDB did not become ready');
}

describe.skipIf(!enabled)('Session-bound processing grant integration (real MongoDB replica set)', () => {
  let conn: Connection;
  let keyring: SessionKeyring;
  let sessionService: SessionService;
  let grantService: ProcessingGrantService;
  let app: ReturnType<typeof createApp>;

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
    const config = loadEnv();
    keyring = new SessionKeyring(config);
    await keyring.initialize();
    sessionService = new SessionService(keyring, { accessTokenTtlSeconds: 600 });
    const hmacSecret = config.AUTH_CHALLENGE_HMAC_KEY ?? randomUUID();
    const stepUp = new StepUpService({
      connection: conn,
      keyring,
      passwords: createPasswordService(),
      hmacSecret,
      rateLimits: new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(conn), hmacSecret }),
      otp: new OtpChallengeService({ challengeModel: getVerificationChallengeModel(conn), hmacSecret }),
      emailSender: null,
    });
    grantService = new ProcessingGrantService(conn);
    await grantService.initialize();

    app = createApp({
      env: { ...config, NODE_ENV: 'test', POLICY_ID: 'roundset-account-privacy', POLICY_CONSENT_VERSION: '2026-12-11-v1' },
      sessionService,
      stepUp: { service: stepUp, assertReady: async () => undefined },
      processingGrant: grantService,
      processingCapabilities: { interview: true, evaluation: true, browserSpeechRecognition: true },
    });
  }, 240000);

  afterAll(async () => {
    try { sessionService?.dispose(); await conn?.close(); }
    finally {
      if (containerCreated) await docker('docker', ['rm', '-f', '-v', name], { timeout: 15000 });
    }
  }, 30000);

  async function seedUser(withAuditReceipt = true) {
    const now = new Date();
    const user = await getUserModel(conn).create({
      emailNormalized: randomUUID() + '@example.test',
      emailVerifiedAt: now,
      displayName: 'Grant Test Candidate',
      consentVersion: '2026-12-11-v1',
      consentAt: now,
    });
    if (withAuditReceipt) {
      await getSecurityAuditEventModel(conn).create({
        eventId: randomUUID(),
        eventType: 'CONSENT_ACCEPTED',
        targetId: String(user._id),
        requestId: randomUUID(),
        outcome: 'SUCCESS',
        at: now,
        metadata: { userId: String(user._id), policyId: 'roundset-account-privacy', consentVersion: '2026-12-11-v1', consentAt: now },
      });
    }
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
    const token = await signAccessToken(keyring, {
      userId: String(user._id),
      sessionId: sid,
      epoch: user.sessionEpoch,
    }, 600);
    return { user, sid, token };
  }

  it('keeps account profile insufficient, separates AI and speech consent, and enforces revocation and session binding', async () => {
    const { user, sid, token } = await seedUser(true);
    const origin = 'http://localhost:5173';

    // 1. Account profile consent alone grants neither private AI nor browser speech.
    const initial = await request(app)
      .get('/api/v1/me/processing-grant')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(initial.body.data.userId).toBe(String(user._id));
    expect(initial.body.data.sessionId).toBe(sid);
    expect(initial.body.data.availability).toEqual({
      interview: false,
      evaluation: false,
      browserSpeechRecognition: false,
    });

    // 2. Reject wrong AI processing policy version.
    await request(app)
      .post('/api/v1/me/processing-consent')
      .set('Origin', origin)
      .set('Sec-Fetch-Site', 'same-origin')
      .set('Authorization', `Bearer ${token}`)
      .send({ scope: 'AI_PROCESSING', action: 'ACCEPT', policyId: 'wrong', policyVersion: '1' })
      .expect(400);

    // 3. Accepting AI_PROCESSING enables interview & evaluation, leaving browserSpeechRecognition false.
    const aiAccepted = await request(app)
      .post('/api/v1/me/processing-consent')
      .set('Origin', origin)
      .set('Sec-Fetch-Site', 'same-origin')
      .set('Authorization', `Bearer ${token}`)
      .send({
        scope: 'AI_PROCESSING',
        action: 'ACCEPT',
        policyId: AI_PROCESSING_POLICY.policyId,
        policyVersion: AI_PROCESSING_POLICY.version,
      })
      .expect(200);
    expect(aiAccepted.body.data.availability).toEqual({
      interview: true,
      evaluation: true,
      browserSpeechRecognition: false,
    });

    // 4. Accepting BROWSER_SPEECH enables browserSpeechRecognition separately.
    const bothAccepted = await request(app)
      .post('/api/v1/me/processing-consent')
      .set('Origin', origin)
      .set('Sec-Fetch-Site', 'same-origin')
      .set('Authorization', `Bearer ${token}`)
      .send({ scope: 'BROWSER_SPEECH', action: 'ACCEPT' })
      .expect(200);
    expect(bothAccepted.body.data.availability).toEqual({
      interview: true,
      evaluation: true,
      browserSpeechRecognition: true,
    });

    // 5. Withdrawing AI_PROCESSING revokes interview & evaluation while keeping browserSpeechRecognition.
    const aiWithdrawn = await request(app)
      .post('/api/v1/me/processing-consent')
      .set('Origin', origin)
      .set('Sec-Fetch-Site', 'same-origin')
      .set('Authorization', `Bearer ${token}`)
      .send({ scope: 'AI_PROCESSING', action: 'WITHDRAW' })
      .expect(200);
    expect(aiWithdrawn.body.data.availability).toEqual({
      interview: false,
      evaluation: false,
      browserSpeechRecognition: true,
    });

    // 6. Session revocation immediately blocks grant issuance.
    await getSessionModel(conn).updateOne({ sessionId: sid }, { $set: { status: 'REVOKED' } }).exec();
    await request(app)
      .get('/api/v1/me/processing-grant')
      .set('Authorization', `Bearer ${token}`)
      .expect(401);

    // 7. Missing P2 CONSENT_ACCEPTED audit receipt is refused.
    const noReceipt = await seedUser(false);
    await request(app)
      .get('/api/v1/me/processing-grant')
      .set('Authorization', `Bearer ${noReceipt.token}`)
      .expect(403);
  });
});
