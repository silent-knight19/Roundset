import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import mongoose, { type Connection } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { MockEmailSender } from '../src/modules/auth/email/mock-email.sender.js';
import { createPasswordAuthRuntime } from '../src/modules/auth/password/runtime.js';
import { SessionKeyring, SessionService } from '../src/modules/auth/session/index.js';
import { bootstrapAdmin } from '../src/modules/auth/privacy/operator.js';
import { EntitlementService } from '../src/modules/entitlements/service.js';
import { DurableEvaluationStore } from '../src/modules/evaluation/store.js';
import { ReportCandidateService } from '../src/modules/evaluation/reportCandidate.js';
import { PersistentInterviewFixture } from '../src/modules/interview/controller.js';
import { CodeSnapshotCandidate } from '../src/modules/interview/codeSnapshotCandidate.js';
import { PersonalizationTextCandidate } from '../src/modules/personalization/textCandidate.js';
import { SandboxBillingService } from '../src/modules/billing/service.js';
import { AdminService } from '../src/modules/admin/service.js';
import { CoachingAndMultiRoundService } from '../src/modules/coaching/service.js';
import { exportAllDomainData, purgeAllDomainData } from '../src/modules/privacy/lifecycle.js';
import { ensureIdentityIndexes, getUserModel } from '../src/modules/identity/models/index.js';
import { MockReadinessProvider } from '../src/core/readiness.js';

const testUri = 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0';
const runLive = process.env.RUN_AUTH_REPLICA_TESTS === 'true';

describe.skipIf(!runLive)('End-to-End Full Roundset Platform Integration (MongoDB 8.0 rs0)', () => {
  let conn: Connection;
  let app: ReturnType<typeof createApp>;
  let appWithoutPrivateAuthority: ReturnType<typeof createApp>;
  let emailSender: MockEmailSender;
  let passwordAuth: ReturnType<typeof createPasswordAuthRuntime>;
  let sessionService: SessionService;
  const origin = 'http://localhost:5173';
  const hmac1 = randomBytes(32).toString('hex');
  const hmac2 = randomBytes(32).toString('hex');
  const hmac3 = randomBytes(32).toString('hex');
  const hmac4 = randomBytes(32).toString('hex');
  const webhookSecret = 'sandbox-test-webhook-secret-123456';

  beforeAll(async () => {
    if (process.env.MONGODB_TEST_URI !== testUri) {
      throw new Error('Only disposable loopback replica set is permitted');
    }
    conn = await mongoose.createConnection(testUri, { serverSelectionTimeoutMS: 5000 }).asPromise();
    await conn.db!.dropDatabase();
    await ensureIdentityIndexes(conn);

    const env = loadEnv({
      NODE_ENV: 'test',
      MOCK_DATABASE: 'false',
      MONGODB_URI: testUri,
      WEB_ORIGIN: origin,
      INGRESS_MODE: 'LOCAL',
      TRUST_PROXY_HOPS: '0',
      AUTH_DEV_MOCK_EMAIL: 'true',
      AUTH_CHALLENGE_HMAC_KEY: hmac1,
      REFRESH_HMAC_KEY: hmac2,
      REFRESH_DIGEST_KEY: hmac3,
      CSRF_HMAC_KEY: hmac4,
      POLICY_ID: 'roundset-account-privacy',
      POLICY_CONSENT_VERSION: '2026-12-11-v1',
    });

    const keyring = new SessionKeyring(env);
    await keyring.initialize();
    sessionService = new SessionService(env, keyring, conn);
    emailSender = new MockEmailSender({ nodeEnv: 'test', enableTestOtpCapture: true });
    passwordAuth = createPasswordAuthRuntime({ config: env, keyring, connection: conn, emailSender });
    await passwordAuth.initialize();

    const stepUp = passwordAuth.createStepUp();
    const entitlements = new EntitlementService(conn);
    await entitlements.initialize();
    const evaluations = await DurableEvaluationStore.createProduction(conn);
    const consent = { policyId: env.POLICY_ID, version: env.POLICY_CONSENT_VERSION };
    const interviews = await PersistentInterviewFixture.createProduction(
      conn,
      consent,
      entitlements,
      evaluations,
      {
        generate: async input => input.expected,
        evaluate: async () => ({ status: 'AVAILABLE', overallScore: 5 }),
      },
    );
    const reports = await ReportCandidateService.createProduction(conn, entitlements, interviews['store'], evaluations);
    const code = await CodeSnapshotCandidate.createProduction(conn, consent, entitlements);
    const personalization = await PersonalizationTextCandidate.createProduction(conn, consent, entitlements);
    const billing = new SandboxBillingService(conn, entitlements, webhookSecret);
    await billing.initialize();
    const admin = new AdminService(conn, entitlements, hmac1);
    await admin.initialize();
    const coaching = new CoachingAndMultiRoundService(conn, entitlements);
    await coaching.initialize();

    const authenticate = stepUp.authenticate.bind(stepUp);
    const assertReady = passwordAuth.assertReady;

    const compose = (interviewController: PersistentInterviewFixture) => createApp({
      env,
      readinessProvider: new MockReadinessProvider(true),
      sessionService,
      passwordAuth,
      stepUp: { service: stepUp, assertReady },
      entitlements: {
        assertReady,
        authenticate,
        lookup: entitlements.lookup.bind(entitlements),
        lookupV2: entitlements.lookupV2.bind(entitlements),
      },
      phone: { service: passwordAuth.createPhone(), assertReady },
      runtimeServices: {
        assertReady,
        authenticate,
        interviews: interviewController,
        reports,
        code,
        personalization,
        billing,
        admin,
        coaching,
      },
    });
    app = compose(interviews);
    appWithoutPrivateAuthority = compose(
      await PersistentInterviewFixture.createProduction(conn, consent, entitlements, evaluations),
    );
  }, 30_000);

  afterAll(async () => {
    passwordAuth?.dispose();
    sessionService?.dispose();
    await conn?.close();
  });

  async function registerAndLogin(email: string, password = 'CorrectHorseBatteryStaple123!') {
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', origin)
      .send({
        email,
        password,
        displayName: 'E2E Candidate',
        consentVersion: '2026-12-11-v1',
      });
    expect(regRes.status).toBe(202);
    const registrationId = regRes.body.data.registrationId as string;
    const code = emailSender.getTestOtp(registrationId);
    expect(code).toMatch(/^\d{6}$/);

    const verifyRes = await request(app)
      .post('/api/v1/auth/verify-email')
      .set('Origin', origin)
      .set('Cookie', regRes.headers['set-cookie'] ?? [])
      .send({ registrationId, code });
    expect(verifyRes.status).toBe(204);

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', origin)
      .send({ email, password });
    expect(loginRes.status).toBe(200);
    const accessToken = loginRes.body.data.accessToken as string;
    const cookies = loginRes.headers['set-cookie'] ?? [];
    return { accessToken, cookies };
  }

  it('executes full user lifecycle: auth, free interview, sandbox billing, coding, personalization, analytics, coaching, admin, and privacy purge', async () => {
    const agentEmail = 'candidate-e2e@example.com';
    const adminEmail = 'admin-e2e@example.com';

    // 1. Register & Verify Candidate + Admin
    const { accessToken: token } = await registerAndLogin(agentEmail);
    const { accessToken: adminTokenRaw } = await registerAndLogin(adminEmail);

    const adminUser = await getUserModel(conn).findOne({ emailNormalized: adminEmail }).lean().exec();
    expect(adminUser).toBeTruthy();
    await bootstrapAdmin(conn, String(adminUser!._id), 'INITIAL_ADMIN_BOOTSTRAP');
    const adminLogin = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', origin)
      .send({ email: adminEmail, password: 'CorrectHorseBatteryStaple123!' });
    expect(adminLogin.status).toBe(200);
    const adminToken = adminLogin.body.data.accessToken as string;

    // 2. Check Free Entitlement
    const ent1 = await request(app).get('/api/v1/entitlements/me/v2').set('Authorization', `Bearer ${token}`);
    expect(ent1.status).toBe(200);
    expect(ent1.body.data.plan).toBe('FREE');
    expect(ent1.body.data.available).toBe(1);

    const denied = await request(appWithoutPrivateAuthority)
      .post('/api/v1/interviews')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({
        role: 'backend_engineer', track: 'node_ts', topic: 'api_design',
        difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15,
      });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('AI_PRIVACY_INELIGIBLE');
    const untouched = await request(appWithoutPrivateAuthority)
      .get('/api/v1/entitlements/me/v2').set('Authorization', `Bearer ${token}`);
    expect(untouched.body.data.available).toBe(1);

    // 3. Create & Run Free Interview
    const createRes = await request(app)
      .post('/api/v1/interviews')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({
        role: 'backend_engineer',
        track: 'node_ts',
        topic: 'api_design',
        difficulty: 'MEDIUM',
        mode: 'TEXT',
        durationMinutes: 15,
      });
    expect(createRes.status).toBe(201);
    const interviewId = createRes.body.data.interview.interviewId as string;
    const saved = await request(appWithoutPrivateAuthority)
      .get(`/api/v1/interviews/${interviewId}`).set('Authorization', `Bearer ${token}`);
    expect(saved.status).toBe(200);
    expect(saved.body.data.interviewId).toBe(interviewId);

    const preflightRes = await request(app)
      .post(`/api/v1/interviews/${interviewId}/preflight`)
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ expectedVersion: 0 });
    expect(preflightRes.status).toBe(200);
    expect(preflightRes.body.data.interview.status).toBe('READY');

    const startKey = randomUUID();
    const startRes = await request(app)
      .post(`/api/v1/interviews/${interviewId}/start`)
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', startKey)
      .send({ expectedVersion: 1 });
    expect(startRes.status).toBe(200);
    expect(startRes.body.data.interview.status).toBe('ACTIVE');

    // Replay start with same key -> no duplicate credit consumed
    const startReplay = await request(app)
      .post(`/api/v1/interviews/${interviewId}/start`)
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', startKey)
      .send({ expectedVersion: 1 });
    expect(startReplay.status).toBe(200);

    // Finalize answer for Q1
    const q1 = startRes.body.data.interview.currentQuestion as { questionId: string; turnId: string };
    expect(q1?.turnId).toBeTruthy();
    const finalizeRes = await request(app)
      .post(`/api/v1/interviews/${interviewId}/turns/${q1.turnId}/finalize`)
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({
        questionId: q1.questionId,
        revision: 1,
        expectedSequence: startRes.body.data.interview.publicSequence,
        answerText: 'Store an atomic idempotency key with request digest in the database transaction so retries replay safely.',
      });
    expect(finalizeRes.status).toBe(200);

    // Complete interview
    const completeRes = await request(app)
      .post(`/api/v1/interviews/${interviewId}/complete`)
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ expectedVersion: finalizeRes.body.data.interview.version });
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.data.interview.status).toBe('COMPLETED');

    const evaluationWithoutGrant = await request(appWithoutPrivateAuthority)
      .post(`/api/v1/interviews/${interviewId}/evaluate`)
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ expectedVersion: completeRes.body.data.interview.version });
    expect(evaluationWithoutGrant.status).toBe(403);
    expect(evaluationWithoutGrant.body.error.code).toBe('AI_PRIVACY_INELIGIBLE');

    const evalRes = await request(app)
      .post(`/api/v1/interviews/${interviewId}/evaluate`)
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ expectedVersion: completeRes.body.data.interview.version });
    expect(evalRes.status).toBe(200);

    // 4. Sandbox Billing Checkout -> PAID_250
    const checkoutFail = await request(app)
      .post('/api/v1/billing/checkout')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ plan: 'PAID_250', outcome: 'FAILED' });
    expect(checkoutFail.status).toBe(200);
    expect(checkoutFail.body.data.activated).toBe(false);

    const checkoutOk = await request(app)
      .post('/api/v1/billing/checkout')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({ plan: 'PAID_250', outcome: 'SUCCEEDED' });
    expect(checkoutOk.status).toBe(200);
    expect(checkoutOk.body.data.activated).toBe(true);

    // Signed webhook replay check
    const whPayload = JSON.stringify({
      eventId: randomUUID(),
      eventType: 'payment.succeeded',
      transactionId: checkoutOk.body.data.transaction.transactionId,
      occurredAt: new Date().toISOString(),
    });
    const whSig = 'sha256=' + createHmac('sha256', webhookSecret).update(whPayload).digest('hex');
    const whRes = await request(app)
      .post('/api/v1/billing/webhooks/sandbox')
      .set('Content-Type', 'application/json')
      .set('x-roundset-sandbox-signature', whSig)
      .send(whPayload);
    expect(whRes.status).toBe(200);
    expect(whRes.body.data.accepted).toBe(true);

    // Verify Premium entitlement
    const ent2 = await request(app).get('/api/v1/entitlements/me/v2').set('Authorization', `Bearer ${token}`);
    expect(ent2.status).toBe(200);
    expect(ent2.body.data.plan).toBe('PAID_250');
    expect(ent2.body.data.premium).toBe(true);

    // 5. Personalization (Resume + JD)
    const resumeRes = await request(app)
      .post('/api/v1/personalization/resume')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .send({ extractedText: 'Built distributed systems in TypeScript, Node.js, Redis caching, and PostgreSQL.' });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.data.detectedSkills).toContain('TYPESCRIPT');

    // 6. Analytics, Coaching & Multi-Round
    const analyticsRes = await request(app).get('/api/v1/analytics/overview').set('Authorization', `Bearer ${token}`);
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.data.totalInterviews).toBeGreaterThanOrEqual(1);

    const planRes = await request(app)
      .post('/api/v1/coaching/plan/generate')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`);
    expect(planRes.status).toBe(200);
    expect(planRes.body.data.items.length).toBeGreaterThan(0);

    const retryRes = await request(app)
      .post('/api/v1/coaching/retry-answer')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .send({
        questionText: 'Explain idempotency.',
        originalAnswer: 'Use a key.',
        revisedAnswer: 'Store an atomic idempotency key with request digest in the same database transaction to replay safely.',
      });
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data.source).toBe('LOCAL_RUBRIC');
    expect(retryRes.body.data.revisedScore).toBeGreaterThanOrEqual(retryRes.body.data.originalScore);

    const mrRes = await request(app)
      .post('/api/v1/multi-round')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .send({
        role: 'backend_engineer',
        level: 'mid',
        track: 'node_ts',
        rounds: [
          { kind: 'TECHNICAL', durationMinutes: 15 },
          { kind: 'CODING', durationMinutes: 20 },
        ],
      });
    expect(mrRes.status).toBe(201);
    expect(mrRes.body.data.rounds).toHaveLength(2);

    // 7. Admin Console & VIP Invite Redemption
    const forbiddenAdmin = await request(app).get('/api/v1/admin/overview').set('Authorization', `Bearer ${token}`);
    expect(forbiddenAdmin.status).toBe(403);

    const adminOv = await request(app).get('/api/v1/admin/overview').set('Authorization', `Bearer ${adminToken}`);
    expect(adminOv.status).toBe(200);
    expect(adminOv.body.data.users.total).toBeGreaterThanOrEqual(2);

    const inviteRes = await request(app)
      .post('/api/v1/admin/invites')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: agentEmail, kind: 'VIP', expiresInDays: 7, reason: 'E2E VIP test' });
    expect(inviteRes.status).toBe(201);

    const redeemRes = await request(app)
      .post('/api/v1/invites/redeem')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .send({ code: inviteRes.body.data.code });
    expect(redeemRes.status).toBe(200);
    expect(redeemRes.body.data.plan).toBe('VIP');

    // 8. All-Domain Privacy Export & Purge
    const candidateUser = await getUserModel(conn).findOne({ emailNormalized: agentEmail }).lean().exec();
    const exported = await exportAllDomainData(conn, String(candidateUser!._id));
    expect(exported.interviews.length).toBeGreaterThanOrEqual(1);
    expect(exported.billingTransactions.length).toBeGreaterThanOrEqual(2);

    const purged = await purgeAllDomainData(conn, String(candidateUser!._id));
    expect(purged.interviewsDeleted).toBeGreaterThanOrEqual(1);
    expect(purged.billingDeleted).toBeGreaterThanOrEqual(2);
    expect(purged.coachingDeleted).toBeGreaterThanOrEqual(1);
    void adminTokenRaw;
  }, 30_000);
});
