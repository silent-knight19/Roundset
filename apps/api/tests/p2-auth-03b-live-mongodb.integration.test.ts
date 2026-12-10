import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import mongoose, { Types, type Connection } from 'mongoose';
import { createApp } from '../src/app.js';
import { FirebaseGoogleVerifier } from '../src/modules/auth/google/firebase-verifier.js';
import { GoogleExchangeService } from '../src/modules/auth/google/exchange.service.js';
import { getSecurityAuditEventModel, getRegistrationAllowlistModel } from '../src/modules/identity/models/index.js';
import { loadEnv } from '../src/config/env.js';
import { createPasswordAuthRuntime, type PasswordAuthRuntime } from '../src/modules/auth/password/runtime.js';
import { MockEmailSender } from '../src/modules/auth/email/mock-email.sender.js';
import { SessionKeyring, SessionService } from '../src/modules/auth/session/index.js';
import { ensureIdentityIndexes, verifyIdentityIndexes, getUserModel, getAuthIdentityModel, getSessionModel,
  getAuthRateLimitModel, getEmailSendBudgetModel, getPendingRegistrationModel, getVerificationChallengeModel } from '../src/modules/identity/models/index.js';
import { AuthRateLimitService } from '../src/modules/auth/rate-limit/rate-limit.service.js';
import { PendingRegistrationService } from '../src/modules/auth/registration/registration.service.js';
import { OtpChallengeService } from '../src/modules/auth/otp/otp.service.js';
import { compareDigestConstantTime } from '../src/modules/auth/otp/crypto.js';
import { createPasswordService } from '../src/modules/auth/password/password.service.js';
import { PasswordLoginService } from '../src/modules/auth/password/login.service.js';
import { PasswordRecoveryService } from '../src/modules/auth/password/recovery.service.js';
import { BudgetedEmailSender } from '../src/modules/auth/email/budgeted-email.sender.js';
import { runAuthTransaction } from '../src/modules/auth/transaction.js';
import { OtpInvalidError } from '../src/modules/auth/otp/types.js';
import { getReauthTicketModel } from '../src/modules/identity/models/index.js';
import { signAccessToken } from '../src/modules/auth/session/jwt.js';
import { bootstrapAdmin, purgePendingAccount } from '../src/modules/auth/privacy/operator.js';
import { reconcileReplayAuditBatch } from '../src/modules/auth/privacy/replay-audit-operator.js';
import { closeExpiredAccountOperations } from '../src/modules/auth/privacy/operation-maintenance.js';
import { MockSmsSender } from '../src/modules/auth/phone/mock-sms.sender.js';
import { computeSubjectDigest } from '../src/modules/auth/otp/crypto.js';

// Deliberately restricted to an ephemeral loopback replica-set database.
// No Atlas credentials or shared production/development database are accepted.
const enabled = process.env.RUN_AUTH_REPLICA_TESTS === 'true';
const testUri = 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0';
const origin = 'http://localhost:5173';

describe.skipIf(!enabled)('P2-AUTH-03b replica-set HTTP lifecycle', () => {
  let conn: Connection | undefined;
  let runtime: PasswordAuthRuntime | undefined;
  let app: ReturnType<typeof createApp>;
  const sender = new MockEmailSender({ nodeEnv: 'test', enableTestOtpCapture: true });
  const email = 'auth-' + randomBytes(12).toString('hex') + '@example.test';
  const password = 'synthetic-passphrase-123!';
  const newPassword = 'synthetic-replacement-456!';
  const env = loadEnv({
    NODE_ENV: 'test', WEB_ORIGIN: origin, AUTH_DEV_MOCK_EMAIL: 'true', MONGODB_URI: testUri,
    AUTH_CHALLENGE_HMAC_KEY: randomBytes(32).toString('hex'),
    REFRESH_HMAC_KEY: randomBytes(32).toString('hex'),
    REFRESH_DIGEST_KEY: randomBytes(32).toString('hex'),
    CSRF_HMAC_KEY: randomBytes(32).toString('hex'),
  });

  beforeAll(async () => {
    if (process.env.MONGODB_TEST_URI !== testUri) throw new Error('Only the disposable loopback replica set is permitted');
    conn = await mongoose.createConnection(testUri, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 }).asPromise();
    await ensureIdentityIndexes(conn);
    const keyring = new SessionKeyring(env);
    runtime = createPasswordAuthRuntime({ config: env, connection: conn, keyring, emailSender: sender });
    await runtime.initialize();
    await runtime.assertReady();
    app = createApp({ env, passwordAuth: runtime, sessionService: new SessionService(env, keyring, conn) });
  }, 30000);

  afterAll(async () => {
    runtime?.dispose();
    await conn?.close();
    // The CI job removes its disposable container and all test data.
  });

  it('activates once, logs in twice, resets once and revokes both sessions', async () => {
    const post = (path: string) => request(app).post('/api/v1/auth' + path).set('Origin', origin);
    const users = getUserModel(conn!);
    const identities = getAuthIdentityModel(conn!);
    const sessions = getSessionModel(conn!);
    const registration = await post('/register').send({ email, password, consentVersion: env.POLICY_CONSENT_VERSION });
    expect(registration.status).toBe(202);
    expect(await users.countDocuments({ emailNormalized: email })).toBe(0);
    const registrationId = registration.body.data.registrationId as string;
    const receipt = registration.headers['set-cookie'][0].split(';')[0];
    const code = sender.getTestOtp(registrationId);
    expect(code).toMatch(/^\d{6}$/);
    const verified = await Promise.all([1, 2].map(() =>
      post('/verify-email').set('Cookie', receipt).send({ registrationId, code })
    ));
    expect(verified.map(res => res.status).sort()).toEqual([204, 400]);
    expect(verified.find(res => res.status === 400)?.body.error.code).toBe('OTP_INVALID');
    const user = await users.findOne({ emailNormalized: email }).orFail();
    expect(await identities.countDocuments({ userId: user._id, provider: 'PASSWORD' })).toBe(1);
    const first = await post('/login').send({ email, password });
    const second = await post('/login').send({ email, password });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await sessions.countDocuments({ userId: user._id, status: 'ACTIVE' })).toBe(2);
    const forgot = await post('/password/forgot').send({ email });
    expect(forgot.status).toBe(202);
    const record = sender.sentRecords.find(record => record.purpose === 'RESET_PASSWORD');
    expect(record).toBeDefined();
    const recoveryCode = sender.getTestOtp(record!.correlationId);
    expect(recoveryCode).toMatch(/^\d{6}$/);
    const resets = await Promise.all([1, 2].map(() =>
      post('/password/reset').send({ email, code: recoveryCode, newPassword })
    ));
    expect(resets.map(res => res.status).sort()).toEqual([204, 400]);
    expect(resets.find(res => res.status === 400)?.body.error.code).toBe('OTP_INVALID');
    const changed = await users.findById(user._id).orFail();
    expect(changed.identityVersion).toBe(user.identityVersion + 1);
    expect(changed.sessionEpoch).toBe(user.sessionEpoch + 1);
    expect(await sessions.countDocuments({ userId: user._id, status: 'REVOKED' })).toBe(2);
    const cookies = (first.headers['set-cookie'] as unknown as string[]).map(value => value.split(';')[0]);
    const csrf = cookies.find(value => value.startsWith('roundset_csrf='))!.split('=')[1];
    expect((await post('/refresh').set('Cookie', cookies.join('; ')).set('X-CSRF-Token', csrf).send({})).status).toBe(401);
    expect((await post('/logout-all').set('Authorization', 'Bearer ' + first.body.data.accessToken).send({})).status).toBe(401);
    expect((await post('/login').send({ email, password })).status).toBe(401);
    expect((await post('/login').send({ email, password: newPassword })).status).toBe(200);
  }, 30000);

  it('limits real concurrent OTP digest comparisons to five for both purposes', async () => {
    const secret = randomBytes(32).toString('hex');
    const testEmail = 'otp-' + randomBytes(12).toString('hex') + '@example.test';
    const rateLimits = new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(conn!), hmacSecret: secret });
    let registrationComparisons = 0;
    const pending = new PendingRegistrationService({
      pendingRegistrationModel: getPendingRegistrationModel(conn!), rateLimitService: rateLimits,
      passwordService: createPasswordService(), emailSender: sender, hmacSecret: secret,
      compareDigest: (a, b) => { registrationComparisons++; return compareDigestConstantTime(a, b); },
    });
    const receipt = await pending.startOrReplaceRegistration({
      emailNormalized: testEmail, password, consentVersion: env.POLICY_CONSENT_VERSION, trustedIp: 'otp-test',
    });
    const code = sender.getTestOtp(receipt.registrationId)!;
    const wrong = code === '000000' ? '000001' : '000000';
    const attempts = await Promise.allSettled(Array.from({ length: 20 }, () =>
      pending.claimAndVerifyRegistrationOtp({ registrationId: receipt.registrationId, nonce: receipt.nonce, otpCode: wrong })));
    expect(attempts.every(x => x.status === 'rejected' && x.reason instanceof OtpInvalidError)).toBe(true);
    expect(registrationComparisons).toBe(5);
    await expect(pending.claimAndVerifyRegistrationOtp({ registrationId: receipt.registrationId, nonce: receipt.nonce, otpCode: code })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    expect(registrationComparisons).toBe(5);

    let recoveryComparisons = 0;
    const otp = new OtpChallengeService({ challengeModel: getVerificationChallengeModel(conn!), hmacSecret: secret,
      compareDigest: (a, b) => { recoveryComparisons++; return compareDigestConstantTime(a, b); } });
    const binding = { purpose: 'RESET_PASSWORD' as const, emailNormalized: testEmail, userId: new Types.ObjectId(),
      passwordIdentityIdAtIssue: new Types.ObjectId(), identityVersionAtIssue: 1 };
    const issued = await otp.issueChallenge(binding);
    await otp.markDeliveryState(issued.challengeId, issued.generation, 'ACCEPTED');
    const incorrect = issued.otpCode === '000000' ? '000001' : '000000';
    const guesses = await Promise.allSettled(Array.from({ length: 20 }, () =>
      otp.claimAndVerifyAttempt(binding, issued.challengeId, issued.generation, incorrect)));
    expect(guesses.every(x => x.status === 'rejected' && x.reason instanceof OtpInvalidError)).toBe(true);
    expect(recoveryComparisons).toBe(5);
    await expect(otp.claimAndVerifyAttempt(binding, issued.challengeId, issued.generation, issued.otpCode)).rejects.toMatchObject({ code: 'OTP_INVALID' });
    expect(recoveryComparisons).toBe(5);
  }, 30000);

  it('enforces independent quota boundaries with simultaneous reservations', async () => {
    const model = getEmailSendBudgetModel(conn!);
    const dateKey = '2099-01-01';
    await model.deleteOne({ dateKey });
    await model.create({ dateKey, generalUsed: 179, recoveryUsed: 59 });
    const budgeted = new BudgetedEmailSender(model, sender, () => new Date(dateKey + 'T12:00:00Z'));
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => budgeted.sendOtpEmail({
      purpose: i < 8 ? 'REGISTER_VERIFY' : 'RESET_PASSWORD', toEmail: 'budget@example.test',
      otpCode: '123456', correlationId: 'quota-' + i, generation: 1,
    })));
    expect(results.filter(x => x.accepted)).toHaveLength(2);
    expect(results.slice(0, 8).filter(x => x.accepted)).toHaveLength(1);
    expect(results.slice(8).filter(x => x.accepted)).toHaveLength(1);
    const final = await model.findOne({ dateKey }).orFail();
    expect(final.generalUsed).toBe(180);
    expect(final.recoveryUsed).toBe(60);
  });

  it('normalizes real and decoy resend admission while only delivering for the genuine record', async () => {
    const secret = randomBytes(32).toString('hex');
    let clock = Date.now();
    const rateLimits = new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(conn!), hmacSecret: secret, now: () => new Date(clock) });
    const pending = new PendingRegistrationService({
      pendingRegistrationModel: getPendingRegistrationModel(conn!), rateLimitService: rateLimits,
      passwordService: createPasswordService(), emailSender: sender, hmacSecret: secret, now: () => new Date(clock),
    });
    const input = { password, consentVersion: env.POLICY_CONSENT_VERSION, trustedIp: 'resend-test' };
    const real = await pending.startOrReplaceRegistration({ ...input, emailNormalized: 'real-' + randomBytes(12).toString('hex') + '@example.test' }, async () => true);
    const decoy = await pending.startOrReplaceRegistration({ ...input, emailNormalized: 'decoy-' + randomBytes(12).toString('hex') + '@example.test' }, async () => false);
    for (const receipt of [real, decoy]) {
      await expect(pending.resendRegistrationOtp({ ...receipt, trustedIp: 'resend-test' }, async () => true)).rejects.toMatchObject({ statusCode: 429 });
    }
    clock += 61_000;
    const realResult = await pending.resendRegistrationOtp({ ...real, trustedIp: 'resend-test' }, async () => true);
    const decoyResult = await pending.resendRegistrationOtp({ ...decoy, trustedIp: 'resend-test' }, async () => false);
    expect(realResult.deliveryAccepted).toBe(true);
    expect(decoyResult.deliveryAccepted).toBe(false);
    expect(await getPendingRegistrationModel(conn!).countDocuments({ registrationId: decoy.registrationId })).toBe(0);
    expect(sender.sentRecords.filter(x => x.correlationId === real.registrationId)).toHaveLength(2);
    expect(sender.sentRecords.filter(x => x.correlationId === decoy.registrationId)).toHaveLength(0);
  });

  it('rejects a login whose proven password is replaced before session issuance', async () => {
    const users = getUserModel(conn!);
    const identities = getAuthIdentityModel(conn!);
    const sessions = getSessionModel(conn!);
    // Own fixture: a failed lifecycle test must not silently leave this
    // race test using an unexpected password or incomplete registration.
    const raceEmail = 'race-' + randomBytes(12).toString('hex') + '@example.test';
    const post = (path: string) => request(app).post('/api/v1/auth' + path).set('Origin', origin);
    const registration = await post('/register').send({
      email: raceEmail, password: newPassword, consentVersion: env.POLICY_CONSENT_VERSION,
    });
    expect(registration.status).toBe(202);
    const registrationId = registration.body.data.registrationId as string;
    const receipt = registration.headers['set-cookie'][0].split(';')[0];
    const code = sender.getTestOtp(registrationId);
    expect(code).toMatch(/^\d{6}$/);
    expect((await post('/verify-email').set('Cookie', receipt).send({ registrationId, code })).status).toBe(204);
    const subject = await users.findOne({ emailNormalized: raceEmail }).orFail();
    expect((await post('/login').send({ email: raceEmail, password: newPassword })).status).toBe(200);
    expect(await sessions.countDocuments({ userId: subject._id, status: 'ACTIVE' })).toBe(1);
    const secret = randomBytes(32).toString('hex');
    const passwords = createPasswordService();
    const rateLimits = new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(conn!), hmacSecret: secret });
    const otp = new OtpChallengeService({ challengeModel: getVerificationChallengeModel(conn!), hmacSecret: secret });
    const recovery = new PasswordRecoveryService({ connection: conn!, passwords, otp, rateLimits, emailSender: sender,
      hmacSecret: secret, emailAvailable: () => true });
    const sendCount = sender.sentRecords.length;
    await recovery.forgot({ email: raceEmail }, 'race-forgot');
    const records = sender.sentRecords.slice(sendCount).filter(x => x.purpose === 'RESET_PASSWORD');
    expect(records).toHaveLength(1);
    const recoveryCode = sender.getTestOtp(records[0].correlationId)!;
    expect(recoveryCode).toMatch(/^\d{6}$/);
    const verify = passwords.verifyPassword.bind(passwords);
    let resetCommitted = false;
    passwords.verifyPassword = async (candidate, hash) => {
      const valid = await verify(candidate, hash);
      if (valid) {
        await recovery.reset({ email: raceEmail, code: recoveryCode, newPassword: 'third-synthetic-password!' }, 'race-reset');
        resetCommitted = true;
      }
      return valid;
    };
    const keyring = new SessionKeyring(env);
    const login = new PasswordLoginService({ connection: conn!, config: env, keyring, passwords, rateLimits });
    const previousCount = await sessions.countDocuments({ userId: subject._id });
    await expect(login.login({ email: raceEmail, password: newPassword }, 'race-login', '00000000-0000-4000-8000-000000000005', false))
      .rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(resetCommitted).toBe(true);
    const changed = await users.findById(subject._id).orFail();
    expect(changed.identityVersion).toBe(subject.identityVersion + 1);
    expect(changed.sessionEpoch).toBe(subject.sessionEpoch + 1);
    expect(await sessions.countDocuments({ userId: subject._id })).toBe(previousCount);
    expect(await sessions.countDocuments({ userId: subject._id, status: 'ACTIVE' })).toBe(0);
    const credential = await identities.findOne({ userId: subject._id, provider: 'PASSWORD' }).orFail();
    expect(await verify('third-synthetic-password!', credential.passwordHash)).toBe(true);
  }, 30000);

  it('rolls back real database writes when a later step rejects', async () => {
    const model = getEmailSendBudgetModel(conn!);
    const dateKey = '2099-01-02';
    await model.deleteOne({ dateKey });
    await expect(runAuthTransaction(conn!, async session => {
      await model.create([{ dateKey, generalUsed: 1, recoveryUsed: 0 }], { session });
      throw new OtpInvalidError();
    })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    expect(await model.countDocuments({ dateKey })).toBe(0);
  });

  it('samples local known and unknown forgot-password response durations', async () => {
    const samples: Record<string, number[]> = { known: [], unknown: [] };
    const known = [email, email];
    for (let i = 0; i < known.length; i++) {
      for (const [kind, address] of [['known', known[i]!], ['unknown', 'missing-' + randomBytes(12).toString('hex') + '@example.test']] as const) {
        const start = performance.now();
        const response = await request(app).post('/api/v1/auth/password/forgot').set('Origin', origin).send({ email: address });
        samples[kind]!.push(performance.now() - start);
        expect(response.status).toBe(202);
        expect(response.body.data).toEqual({ message: 'If eligible, a verification code may be sent.' });
      }
    }
    expect([...samples.known!, ...samples.unknown!].every(ms => ms >= 290)).toBe(true);
    // Observations only, not a statistical equivalence claim or real-provider evidence.
    console.log('Local mock recovery latency samples (ms):', JSON.stringify(samples));
  });

  it('rejects a partial unique index substituted for an unconditional index', async () => {
    const model = getAuthRateLimitModel(conn!);
    const original = (await model.collection.indexes()).find(i => i.key.bucketKey === 1);
    expect(original?.name).toBeDefined();
    await model.collection.dropIndex(original!.name!);
    try {
      await model.collection.createIndex({ bucketKey: 1 }, { unique: true, partialFilterExpression: { count: { $gt: 10 } }, name: 'unsafe_partial_test' });
      const verification = await verifyIdentityIndexes(conn!);
      expect(verification.ok).toBe(false);
      expect(verification.issues.some(issue => issue.includes('authRateLimits') && issue.includes('index options mismatch'))).toBe(true);
      const otherRuntime = createPasswordAuthRuntime({ config: env, connection: conn!, keyring: new SessionKeyring(env), emailSender: sender });
      try {
        await otherRuntime.initialize();
        await expect(otherRuntime.assertReady()).rejects.toMatchObject({ statusCode: 503 });
      } finally { otherRuntime.dispose(); }
    } finally {
      await model.collection.dropIndex('unsafe_partial_test');
      await model.collection.createIndex({ bucketKey: 1 }, { unique: true, name: original!.name });
    }
  }, 30000);
});

describe.skipIf(!enabled)('P2-AUTH-02 Google exchange with real MongoDB and synthetic verified Firebase boundary', () => {
  let conn: Connection;
  let keyring: SessionKeyring;
  const env = loadEnv({ NODE_ENV: 'test', WEB_ORIGIN: origin });
  const project = 'roundset-test-fixture';
  const secret = randomBytes(32).toString('hex');
  const synthetic = () => 'google-' + randomBytes(12).toString('hex');
  const address = () => synthetic() + '@example.test';

  beforeAll(async () => {
    if (process.env.MONGODB_TEST_URI !== testUri) throw Error('Only disposable loopback replica set is permitted');
    conn = await mongoose.createConnection(testUri, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 }).asPromise();
    await ensureIdentityIndexes(conn);
    keyring = new SessionKeyring(env);
    await keyring.ensureInitialized();
  }, 30000);
  afterAll(async () => { await conn?.close(); });

  function fixture(uid: string, email: string, mode: 'PUBLIC' | 'INVITE_ONLY' = 'PUBLIC') {
    const verifier = new FirebaseGoogleVerifier({ verifyIdToken: async () => {
      const now = Math.floor(Date.now() / 1000);
      return { uid, sub: uid, aud: project, iss: 'https://securetoken.google.com/' + project,
        email, email_verified: true, auth_time: now - 10, iat: now, exp: now + 3600,
        firebase: { sign_in_provider: 'google.com' }, role: 'ADMIN' };
    } }, project);
    const service = new GoogleExchangeService({ connection: conn, config: { ...env, REGISTRATION_MODE: mode },
      keyring, verifier, rateLimits: new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(conn), hmacSecret: secret }) });
    const app = createApp({ env, sessionService: new SessionService(env, keyring, conn),
      googleAuth: { exchange: service.exchange.bind(service), assertReady: async () => {
        if (!(await verifyIdentityIndexes(conn)).ok) throw Error('Required indexes missing');
      } } });
    return (consentVersion?: string) => request(app).post('/api/v1/auth/google/exchange').set('Origin', origin)
      .send({ firebaseIdToken: 'synthetic.header.signature', ...(consentVersion === undefined ? {} : { consentVersion }) });
  }

  it('requires consent for new UID, creates one candidate and audit, returning UID never alters canonical email or consent', async () => {
    const uid = synthetic(), email = address();
    const post = fixture(uid, email);
    const users = getUserModel(conn), identities = getAuthIdentityModel(conn), sessions = getSessionModel(conn), audit = getSecurityAuditEventModel(conn);
    expect((await post()).body.error.code).toBe('CONSENT_REQUIRED');
    expect((await post('stale')).status).toBe(400);
    expect(await users.countDocuments({ emailNormalized: email })).toBe(0);
    const created = await post(env.POLICY_CONSENT_VERSION);
    expect(created.status).toBe(200);
    expect(created.body.data.user.role).toBe('CANDIDATE');
    expect(created.headers['set-cookie']).toHaveLength(2);
    const user = await users.findOne({ emailNormalized: email }).orFail();
    expect(await identities.countDocuments({ userId: user._id, provider: 'FIREBASE_GOOGLE', subject: uid })).toBe(1);
    expect(await identities.countDocuments({ userId: user._id, provider: 'PASSWORD' })).toBe(0);
    const returned = await fixture(uid, address())('stale');
    expect(returned.status).toBe(200);
    expect(returned.body.data.user.id).toBe(String(user._id));
    expect(returned.body.data.user.email).toBe(email);
    expect((await users.findById(user._id).orFail()).consentAt).toEqual(user.consentAt);
    expect(await audit.countDocuments({ targetId: String(user._id), eventType: 'CONSENT_ACCEPTED' })).toBe(1);
    expect(await sessions.countDocuments({ userId: user._id, status: 'ACTIVE' })).toBe(2);
    const conflict = await fixture(synthetic(), email)(env.POLICY_CONSENT_VERSION);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDENTITY_LINK_REQUIRED');
    expect(conflict.headers['set-cookie']).toBeUndefined();
    await users.updateOne({ _id: user._id }, { $set: { accountStatus: 'PENDING_DELETION' } });
    expect((await post()).status).toBe(401);
    expect(await sessions.countDocuments({ userId: user._id })).toBe(2);
  });

  it('enforces invite-only admission and atomically redeems a single allowlist entry', async () => {
    const email = address(), uid = synthetic();
    const post = fixture(uid, email, 'INVITE_ONLY');
    expect((await post(env.POLICY_CONSENT_VERSION)).body.error.code).toBe('REGISTRATION_RESTRICTED');
    expect(await getUserModel(conn).countDocuments({ emailNormalized: email })).toBe(0);
    const allowlist = getRegistrationAllowlistModel(conn);
    await allowlist.create({ emailNormalized: email, createdBy: 'test-operator', expiresAt: new Date(Date.now() + 60_000) });
    expect((await post(env.POLICY_CONSENT_VERSION)).status).toBe(200);
    const user = await getUserModel(conn).findOne({ emailNormalized: email }).orFail();
    expect(String((await allowlist.findOne({ emailNormalized: email }).orFail()).redeemedBy)).toBe(String(user._id));
    expect((await post()).status).toBe(200);
  });

  it('never duplicates a principal or consent event when two UID provisions race', async () => {
    const uid = synthetic(), email = address();
    const post = fixture(uid, email);
    const results = await Promise.all([post(env.POLICY_CONSENT_VERSION), post(env.POLICY_CONSENT_VERSION)]);
    expect(results.some(r => r.status === 200)).toBe(true);
    expect(results.every(r => r.status === 200 || (r.status === 409 && r.body.error.code === 'STATE_CONFLICT'))).toBe(true);
    const users = getUserModel(conn), identities = getAuthIdentityModel(conn);
    const user = await users.findOne({ emailNormalized: email }).orFail();
    expect(await users.countDocuments({ emailNormalized: email })).toBe(1);
    expect(await identities.countDocuments({ provider: 'FIREBASE_GOOGLE', subject: uid })).toBe(1);
    expect(await getSecurityAuditEventModel(conn).countDocuments({ targetId: String(user._id), eventType: 'CONSENT_ACCEPTED' })).toBe(1);
    expect(await getSessionModel(conn).countDocuments({ userId: user._id })).toBe(results.filter(r => r.status === 200).length);
  });

  it('does not activate a pending attacker-selected password or merge an existing password user', async () => {
    const email = address(), uid = synthetic();
    const sender = new MockEmailSender({ nodeEnv: 'test', enableTestOtpCapture: true });
    const local = loadEnv({ NODE_ENV: 'test', WEB_ORIGIN: origin, AUTH_DEV_MOCK_EMAIL: 'true', MONGODB_URI: testUri,
      AUTH_CHALLENGE_HMAC_KEY: randomBytes(32).toString('hex'), REFRESH_HMAC_KEY: randomBytes(32).toString('hex'),
      REFRESH_DIGEST_KEY: randomBytes(32).toString('hex'), CSRF_HMAC_KEY: randomBytes(32).toString('hex') });
    const localKeys = new SessionKeyring(local);
    const runtime = createPasswordAuthRuntime({ config: local, keyring: localKeys, connection: conn, emailSender: sender });
    try {
      await runtime.initialize();
      const app = createApp({ env: local, passwordAuth: runtime, sessionService: new SessionService(local, localKeys, conn) });
      const post = (path: string) => request(app).post('/api/v1/auth' + path).set('Origin', origin);
      const password = 'synthetic-unverified-passphrase!';
      const pending = await post('/register').send({ email, password, consentVersion: local.POLICY_CONSENT_VERSION });
      expect(pending.status).toBe(202);
      const id = pending.body.data.registrationId;
      const receipt = pending.headers['set-cookie'][0].split(';')[0];
      expect((await fixture(uid, email)(env.POLICY_CONSENT_VERSION)).status).toBe(200);
      const activation = await post('/verify-email').set('Cookie', receipt).send({ registrationId: id, code: sender.getTestOtp(id) });
      expect(activation.status).toBe(409);
      expect(activation.headers['set-cookie']).toBeUndefined();
      const user = await getUserModel(conn).findOne({ emailNormalized: email }).orFail();
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: user._id, provider: 'PASSWORD' })).toBe(0);
      expect((await post('/login').send({ email, password })).status).toBe(401);

      const otherEmail = address();
      const reg = await post('/register').send({ email: otherEmail, password, consentVersion: local.POLICY_CONSENT_VERSION });
      expect(reg.status).toBe(202);
      const otherId = reg.body.data.registrationId;
      expect((await post('/verify-email').set('Cookie', reg.headers['set-cookie'][0].split(';')[0])
        .send({ registrationId: otherId, code: sender.getTestOtp(otherId) })).status).toBe(204);
      const conflict = await fixture(synthetic(), otherEmail)(env.POLICY_CONSENT_VERSION);
      expect(conflict.status).toBe(409);
      expect(conflict.body.error.code).toBe('IDENTITY_LINK_REQUIRED');
      const other = await getUserModel(conn).findOne({ emailNormalized: otherEmail }).orFail();
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: other._id, provider: 'FIREBASE_GOOGLE' })).toBe(0);
    } finally { runtime.dispose(); }
  }, 30000);
});

describe.skipIf(!enabled)('P2-AUTH-07a real MongoDB step-up and identity operations', () => {
  let conn: Connection;
  let keyring: SessionKeyring;
  const env = loadEnv({ NODE_ENV: 'test', WEB_ORIGIN: origin, AUTH_DEV_MOCK_EMAIL: 'true', MONGODB_URI: testUri,
    AUTH_CHALLENGE_HMAC_KEY: randomBytes(32).toString('hex'), REFRESH_HMAC_KEY: randomBytes(32).toString('hex'),
    REFRESH_DIGEST_KEY: randomBytes(32).toString('hex'), CSRF_HMAC_KEY: randomBytes(32).toString('hex') });
  const oldPassword = 'synthetic-current-password!';
  const newPassword = 'synthetic-changed-password!';
  const passwords = createPasswordService();
  let storedHash: string;
  const project = 'roundset-test-fixture';
  beforeAll(async () => {
    if (process.env.MONGODB_TEST_URI !== testUri) throw Error('Only disposable loopback replica set permitted');
    conn = await mongoose.createConnection(testUri, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 }).asPromise();
    await ensureIdentityIndexes(conn);
    keyring = new SessionKeyring(env);
    await keyring.ensureInitialized();
    storedHash = await passwords.hashPassword(oldPassword);
  }, 30000);
  afterAll(async () => { await conn?.close(); });

  async function fixture(factors: Array<'PASSWORD' | 'FIREBASE_GOOGLE'> = ['PASSWORD', 'FIREBASE_GOOGLE']) {
    const id = new Types.ObjectId();
    const email = id.toHexString() + '@example.test';
    const uid = 'google-' + id.toHexString();
    const now = new Date();
    const user = await getUserModel(conn).create({
      _id: id, emailNormalized: email, emailVerifiedAt: now, displayName: 'Candidate', role: 'CANDIDATE',
      accountStatus: 'ACTIVE', sessionEpoch: 1, identityVersion: 1, consentVersion: env.POLICY_CONSENT_VERSION, consentAt: now,
    });
    await getAuthIdentityModel(conn).create(factors.map(provider => ({ userId: id, provider,
      subject: provider === 'PASSWORD' ? email : uid, ...(provider === 'PASSWORD' ? { passwordHash: storedHash } : {}),
      linkedAt: now, lastUsedAt: now })));
    async function createSession() {
      const sessionId = crypto.randomUUID();
      await getSessionModel(conn).create({ sessionId, userId: id, status: 'ACTIVE', generation: 1,
        currentRefreshDigest: randomBytes(32).toString('hex'), epochAtIssue: 1, createdAt: now, lastUsedAt: now,
        idleExpiresAt: new Date(Date.now() + 3600000), absoluteExpiresAt: new Date(Date.now() + 7200000) });
      return { sessionId, token: await signAccessToken(keyring, { userId: String(id), sessionId, epoch: 1 }) };
    }
    const first = await createSession(), second = await createSession();
    const sender = new MockEmailSender({ nodeEnv: 'test', enableTestOtpCapture: true });
    const proof = { uid, email, authTime: Math.floor(Date.now() / 1000) - 10 };
    const verifier = new FirebaseGoogleVerifier({ verifyIdToken: async () => {
      const at = Math.floor(Date.now() / 1000);
      return { uid: proof.uid, sub: proof.uid, aud: project, iss: 'https://securetoken.google.com/' + project,
        email: proof.email, email_verified: true, auth_time: proof.authTime, iat: at, exp: at + 3600,
        firebase: { sign_in_provider: 'google.com' } };
    } }, project);
    // Independent HMAC rate buckets per test fixture; no inherited IP exhaustion.
    const local = { ...env, AUTH_CHALLENGE_HMAC_KEY: randomBytes(32).toString('hex') };
    const runtime = createPasswordAuthRuntime({ config: local, connection: conn, keyring, emailSender: sender });
    await runtime.initialize();
    const app = createApp({ env: local, passwordAuth: runtime, sessionService: new SessionService(local, keyring, conn),
      stepUp: { service: runtime.createStepUp(verifier), assertReady: runtime.assertReady } });
    const post = (path: string, body: object, token = first.token) => request(app).post('/api/v1/auth' + path)
      .set('Origin', origin).set('Authorization', 'Bearer ' + token).send(body);
    async function issue(action: string, method: 'PASSWORD' | 'FIREBASE_GOOGLE' = 'PASSWORD', target?: string, token = first.token) {
      const res = await post('/reauth', { action, ...(target ? { target } : {}), method,
        ...(method === 'PASSWORD' ? { password: oldPassword } : { firebaseIdToken: 'synthetic.header.signature' }) }, token);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.data.reauthTicket).toMatch(/^[A-Za-z0-9_-]{43}$/);
      return res.body.data.reauthTicket as string;
    }
    return { user, first, second, proof, sender, runtime, post, issue, app, local, verifier };
  }

  function phoneFixture(f: Awaited<ReturnType<typeof fixture>>, accept = true) {
    const sms = new MockSmsSender({ nodeEnv: 'test', enableTestOtpCapture: true, shouldAccept: accept });
    const phoneApp = createApp({ env: f.local, sessionService: new SessionService(f.local, keyring, conn),
      phone: { service: f.runtime.createPhone(sms), assertReady: f.runtime.assertReady } });
    const post = (path: string, body: object, token = f.first.token) =>
      request(phoneApp).post('/api/v1/auth/phone/' + path).set('Origin', origin).set('Authorization', 'Bearer ' + token).send(body);
    async function challenge(userId: Types.ObjectId, phoneE164: string) {
      return getVerificationChallengeModel(conn).findOne({ purpose: 'PHONE_VERIFY',
        subjectDigest: computeSubjectDigest(f.local.AUTH_CHALLENGE_HMAC_KEY!, { purpose: 'PHONE_VERIFY', userId, phoneE164 }),
        userId }).orFail();
    }
    return { sms, post, challenge };
  }

  it('A06: starts and atomically verifies an own contact without issuing authentication credentials', async () => {
    const f = await fixture(['PASSWORD']);
    const p = phoneFixture(f);
    const phoneE164 = '+12025550101';
    try {
      const started = await p.post('start', { phoneE164 });
      expect(started.status).toBe(202);
      expect(started.body.data.message).toContain('no SMS was sent');
      expect(started.headers['x-roundset-phone-verification']).toBe('development-mock');
      expect(started.headers['cache-control']).toBe('no-store');
      expect(started.headers['set-cookie']).toBeUndefined();
      const challenge = await p.challenge(f.user._id, phoneE164);
      expect(challenge.deliveryState).toBe('ACCEPTED');
      const code = p.sms.getTestOtp(challenge.challengeId)!;
      expect(code).toMatch(/^\d{6}$/);
      expect(challenge.otpDigest).not.toBe(code);
      expect(JSON.stringify(challenge.toObject())).not.toContain(phoneE164);
      expect(JSON.stringify(started.body)).not.toContain(code);
      expect((await getUserModel(conn).findById(f.user._id))?.phoneE164).toBeUndefined();
      const body = { phoneE164, code };
      const results = await Promise.all([p.post('verify', body), p.post('verify', body)]);
      expect(results.map(r => r.status).sort()).toEqual([200, 400]);
      const ok = results.find(r => r.status === 200)!;
      expect(ok.body.data).toEqual({ phoneE164, phoneVerifiedAt: expect.any(String) });
      expect(ok.headers['set-cookie']).toBeUndefined();
      expect(ok.headers['x-roundset-phone-verification']).toBe('development-mock');
      expect((await p.challenge(f.user._id, phoneE164)).state).toBe('CONSUMED');
      const user = await getUserModel(conn).findById(f.user._id).orFail();
      expect(user.phoneE164).toBe(phoneE164);
      expect(user.phoneVerifiedAt?.toISOString()).toBe(ok.body.data.phoneVerifiedAt);
      expect(user.sessionEpoch).toBe(f.user.sessionEpoch);
      expect(user.identityVersion).toBe(f.user.identityVersion);
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: user._id })).toBe(1);
      expect(await getSessionModel(conn).countDocuments({ userId: user._id, status: 'ACTIVE' })).toBe(2);
      const audit = await getSecurityAuditEventModel(conn).findOne({ targetId: String(user._id), eventType: 'PHONE_CONTACT_VERIFIED' }).orFail();
      expect(audit.reasonCode).toBe('DEVELOPMENT_MOCK');
      expect(JSON.stringify(audit.toObject())).not.toContain(phoneE164);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('A06: isolates same-phone challenge slots and enforces unique ownership in concurrent verification', async () => {
    const f = await fixture(['PASSWORD']), g = await fixture(['PASSWORD']);
    const p = phoneFixture(f);
    const phoneE164 = '+12025550102';
    try {
      // Deliberately use ONE service/HMAC for both principals.
      expect((await p.post('start', { phoneE164 })).status).toBe(202);
      const a = await p.challenge(f.user._id, phoneE164);
      const codeA = p.sms.getTestOtp(a.challengeId)!;
      expect((await p.post('verify', { phoneE164, code: codeA }, g.first.token)).status).toBe(400);
      expect((await p.post('start', { phoneE164 }, g.first.token)).status).toBe(202);
      const b = await p.challenge(g.user._id, phoneE164);
      expect(a.subjectDigest).not.toBe(b.subjectDigest);
      expect((await p.challenge(f.user._id, phoneE164)).challengeId).toBe(a.challengeId);
      const codeB = p.sms.getTestOtp(b.challengeId)!;
      const results = await Promise.all([
        p.post('verify', { phoneE164, code: codeA }),
        p.post('verify', { phoneE164, code: codeB }, g.first.token),
      ]);
      expect(results.map(r => r.status).sort()).toEqual([200, 400]);
      const winner = results[0]!.status === 200 ? f : g;
      const loser = winner === f ? g : f;
      expect(await getUserModel(conn).countDocuments({ phoneE164 })).toBe(1);
      expect((await getUserModel(conn).findById(winner.user._id))?.phoneE164).toBe(phoneE164);
      expect((await getUserModel(conn).findById(loser.user._id))?.phoneE164).toBeUndefined();
      expect((await p.challenge(winner.user._id, phoneE164)).state).toBe('CONSUMED');
      expect((await p.challenge(loser.user._id, phoneE164)).state).toBe('ISSUED');
    } finally { f.runtime.dispose(); g.runtime.dispose(); }
  }, 30000);

  it('A06: replacement, failed delivery, expiry and five-guess exhaustion cannot verify', async () => {
    const f = await fixture(['PASSWORD']);
    const p = phoneFixture(f);
    const rejected = phoneFixture(f, false);
    const phoneE164 = '+12025550103';
    try {
      expect((await p.post('start', { phoneE164 })).status).toBe(202);
      const first = await p.challenge(f.user._id, phoneE164);
      const firstCode = p.sms.getTestOtp(first.challengeId)!;
      expect((await rejected.post('start', { phoneE164 })).status).toBe(503);
      const failed = await p.challenge(f.user._id, phoneE164);
      expect(failed.generation).toBe(first.generation + 1);
      expect(failed.deliveryState).toBe('FAILED');
      expect((await p.post('verify', { phoneE164, code: firstCode })).status).toBe(400);
      expect((await p.post('start', { phoneE164 })).status).toBe(202);
      const third = await p.challenge(f.user._id, phoneE164);
      expect(third.generation).toBe(failed.generation + 1);
      const code = p.sms.getTestOtp(third.challengeId)!;
      const wrong = code === '000000' ? '000001' : '000000';
      // The correct code is rejected after five prior guesses.
      for (let i = 0; i < 6; i++) expect((await p.post('verify', { phoneE164, code: wrong })).status).toBe(400);
      expect((await p.challenge(f.user._id, phoneE164)).attempts).toBe(5);
      expect((await p.post('verify', { phoneE164, code })).status).toBe(400);
      const capped = await p.post('start', { phoneE164: '+12025550104' });
      expect(capped.status).toBe(429);
      expect(Number(capped.headers['retry-after'])).toBeGreaterThan(0);
      expect((await getUserModel(conn).findById(f.user._id))?.phoneE164).toBeUndefined();
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('A06: rejects expired and revoked authority, and rolls back contact plus OTP on audit failure', async () => {
    const f = await fixture(['PASSWORD']);
    const p = phoneFixture(f);
    const phoneE164 = '+12025550105';
    try {
      expect((await p.post('start', { phoneE164 })).status).toBe(202);
      const c = await p.challenge(f.user._id, phoneE164);
      const code = p.sms.getTestOtp(c.challengeId)!;
      const audit = vi.spyOn(getSecurityAuditEventModel(conn), 'create').mockRejectedValueOnce(new Error('synthetic audit failure'));
      try {
        expect((await p.post('verify', { phoneE164, code })).status).toBe(503);
      } finally { audit.mockRestore(); }
      expect((await getUserModel(conn).findById(f.user._id))?.phoneE164).toBeUndefined();
      expect((await p.challenge(f.user._id, phoneE164)).state).toBe('ISSUED');
      expect((await p.challenge(f.user._id, phoneE164)).attempts).toBe(1);
      await getVerificationChallengeModel(conn).updateOne({ challengeId: c.challengeId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await p.post('verify', { phoneE164, code })).status).toBe(400);
      expect((await p.post('start', { phoneE164 })).status).toBe(202);
      const next = await p.challenge(f.user._id, phoneE164);
      await getSessionModel(conn).updateOne({ sessionId: f.first.sessionId }, { $set: { status: 'REVOKED' } });
      expect((await p.post('verify', { phoneE164, code: p.sms.getTestOtp(next.challengeId)! })).status).toBe(401);
      expect((await p.challenge(f.user._id, phoneE164)).attempts).toBe(0);
      expect((await p.post('start', { phoneE164 })).status).toBe(401);
      await getUserModel(conn).updateOne({ _id: f.user._id }, { $set: { accountStatus: 'PENDING_DELETION' }, $inc: { sessionEpoch: 1 } });
      expect((await p.post('verify', { phoneE164, code: p.sms.getTestOtp(next.challengeId)! }, f.second.token)).status).toBe(401);
      expect((await getUserModel(conn).findById(f.user._id))?.phoneE164).toBeUndefined();
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('A06: enforces persistent shared IP start cap before challenge issuance', async () => {
    const f = await fixture(['PASSWORD']);
    const p = phoneFixture(f);
    const phoneE164 = '+12025550106';
    try {
      const limiter = new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(conn), hmacSecret: f.local.AUTH_CHALLENGE_HMAC_KEY! });
      // The real loopback ingress normalizes IPv4-mapped IPv6 to IPv4.
      // Seed exactly the durable buckets consumed by the endpoint.
      const ips = ['127.0.0.1', '::ffff:127.0.0.1', '::1', 'unknown'];
      for (const ip of ips) for (let i = 0; i < 20; i++) await limiter.consumeOrThrow('PHONE_START_IP', ip);
      const blocked = await p.post('start', { phoneE164 });
      expect(blocked.status).toBe(429);
      expect(await getVerificationChallengeModel(conn).countDocuments({ userId: f.user._id, purpose: 'PHONE_VERIFY' })).toBe(0);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('profile and consent are self-only; export preserves policy history and enforces durable caps', async () => {
    const f = await fixture(), other = await fixture();
    const bearer = 'Bearer ' + f.first.token;
    try {
      const get = (path: string) => request(f.app).get('/api/v1' + path).set('Authorization', bearer);
      const patch = (body: object) => request(f.app).patch('/api/v1/me').set('Authorization', bearer).set('Origin', origin).send(body);
      expect((await request(f.app).get('/api/v1/me')).status).toBe(401);
      const profile = await get('/me');
      expect(profile.status).toBe(200);
      expect(profile.headers['cache-control']).toBe('no-store');
      expect(profile.body.data.id).toBe(String(f.user._id));
      expect(profile.body.data.linkedProviders.sort()).toEqual(['FIREBASE_GOOGLE', 'PASSWORD']);
      for (const body of [{ role: 'ADMIN' }, { plan: 'VIP' }, { emailVerified: true }, { sessionEpoch: 99 }, { consentVersion: 'fake' },
        { userId: String(other.user._id) }, { preferences: { timezone: 'not-a-zone' } }, { displayName: '   ' }]) {
        expect((await patch(body)).status).toBe(400);
      }
      expect((await request(f.app).patch('/api/v1/me').set('Authorization', bearer).send({ displayName: 'Denied' })).status).toBe(403);
      const saved = await patch({ displayName: 'Updated', preferences: { timezone: 'Asia/Kolkata', reducedMotion: true } });
      expect(saved.status).toBe(200);
      expect(saved.body.data.displayName).toBe('Updated');
      expect(saved.body.data.preferences.timezone).toBe('Asia/Kolkata');
      expect((await getUserModel(conn).findById(other.user._id))?.displayName).toBe('Candidate');
      const consent = (target: ReturnType<typeof createApp>, version: string, token = f.first.token) =>
        request(target).post('/api/v1/me/consent').set('Authorization', 'Bearer ' + token).set('Origin', origin).send({ consentVersion: version });
      expect((await consent(f.app, 'obsolete')).status).toBe(400);
      const first = await consent(f.app, f.local.POLICY_CONSENT_VERSION);
      expect(first.status).toBe(200);
      const nextVersion = '2026-12-05';
      const nextApp = createApp({ env: { ...f.local, POLICY_ID: 'roundset-revised-policy', POLICY_CONSENT_VERSION: nextVersion },
        stepUp: { service: f.runtime.createStepUp(f.verifier), assertReady: f.runtime.assertReady } });
      expect((await consent(nextApp, nextVersion)).status).toBe(200);
      expect((await consent(other.app, other.local.POLICY_CONSENT_VERSION, other.first.token)).status).toBe(200);
      const exported = await get('/me/data-export');
      expect(exported.status).toBe(200);
      expect(exported.headers['cache-control']).toBe('no-store');
      expect(exported.body.data.identityProfile.id).toBe(String(f.user._id));
      expect(exported.body.data.consentHistory).toHaveLength(2);
      const history = exported.body.data.consentHistory as Array<{ userId: string; consentVersion: string; consentAt: string; policyId: string }>;
      expect(history.every(e => e.userId === String(f.user._id))).toBe(true);
      expect(history[0]!.consentAt).toBe(first.body.data.consentAt);
      expect(history.map(e => e.consentVersion)).toEqual([f.local.POLICY_CONSENT_VERSION, nextVersion]);
      expect(history[1]!.policyId).toBe('roundset-revised-policy');
      const serialized = JSON.stringify(exported.body);
      for (const secret of [storedHash, f.proof.uid, other.proof.email, f.first.token, 'passwordHash', 'currentRefreshDigest', 'ticketDigest']) {
        expect(serialized).not.toContain(secret);
      }
      expect((await get('/me/data-export')).status).toBe(200);
      expect((await get('/me/data-export')).status).toBe(200);
      expect((await get('/me/data-export')).status).toBe(429);
    } finally { f.runtime.dispose(); other.runtime.dispose(); }
  }, 30000);

  it('atomically commits operation receipts, fences cancellation and rejects foreign or mismatched operations', async () => {
    const f = await fixture(['PASSWORD']), other = await fixture(['PASSWORD']);
    const base = '/api/v1/auth/operations';
    const bearer = 'Bearer ' + f.first.token;
    const reserve = (body: object) => request(f.app).post(base).set('Authorization', bearer).set('Origin', origin).send(body);
    const status = (id: string, token = f.first.token) => request(f.app).get(base + '/' + id).set('Authorization', 'Bearer ' + token);
    const cancel = (id: string) => request(f.app).post(base + '/' + id + '/cancel').set('Authorization', bearer).set('Origin', origin).send({});
    const patch = (id?: string) => {
      const req = request(f.app).patch('/api/v1/me').set('Authorization', bearer).set('Origin', origin);
      if (id) req.set('X-Roundset-Operation-Id', id);
      return req.send({ displayName: 'Operation fixture' });
    };
    try {
      expect((await reserve({ action: 'REVOKE_SESSION', target: other.first.sessionId })).status).toBe(404);
      const a = await reserve({ action: 'PATCH_PROFILE' });
      expect(a.status).toBe(201);
      const id = a.body.data.operationId;
      expect((await status(id, other.first.token)).status).toBe(404);
      expect((await status(id, f.second.token)).body.data.state).toBe('RESERVED');
      expect((await patch()).status).toBe(409);
      expect((await patch(crypto.randomUUID())).status).toBe(409);
      expect((await status(id)).body.data.state).toBe('RESERVED');
      expect((await patch(id)).status).toBe(200);
      expect((await status(id)).body.data.state).toBe('COMMITTED');
      expect((await patch(id)).status).toBe(409);
      expect((await cancel(id)).body.data.state).toBe('COMMITTED');
      const b = await reserve({ action: 'PATCH_PROFILE' });
      expect(b.status).toBe(201);
      const cancelled = b.body.data.operationId;
      expect((await cancel(cancelled)).body.data.state).toBe('CANCELLED');
      expect((await patch(cancelled)).status).toBe(409);
      expect((await status(cancelled)).body.data.state).toBe('CANCELLED');
      const c = await reserve({ action: 'ACCEPT_CONSENT' });
      expect(c.status).toBe(201);
      const wrongAction = c.body.data.operationId;
      expect((await patch(wrongAction)).status).toBe(409);
      expect((await cancel(wrongAction)).body.data.state).toBe('CANCELLED');
    } finally { f.runtime.dispose(); other.runtime.dispose(); }
  }, 30000);

  it('P2 isolated maintenance atomically closes expired reservations and never commits or cancels a live action', async () => {
    const f = await fixture(['PASSWORD']), other = await fixture(['PASSWORD']);
    const rows = conn.db!.collection('authOperations');
    const bearer = 'Bearer ' + f.first.token, base = '/api/v1/auth/operations';
    const reserve = (x: typeof f) => request(x.app).post(base).set('Authorization', 'Bearer ' + x.first.token).set('Origin', origin).send({ action: 'PATCH_PROFILE' });
    try {
      const expired = await reserve(f), live = await reserve(other);
      expect(expired.status).toBe(201); expect(live.status).toBe(201);
      const expiredId = expired.body.data.operationId, liveId = live.body.data.operationId;
      await rows.updateOne({ operationId: expiredId }, { $set: { expiresAt: new Date(Date.now() - 60_000) } });
      // No TTL before the durable CAS.
      expect(await rows.findOne({ operationId: expiredId })).not.toHaveProperty('physicalDeleteAt');
      const result = await closeExpiredAccountOperations(conn);
      expect(result).toMatchObject({ scanned: 1, cancelled: 1, failed: 0, more: false });
      const cancelled = await rows.findOne({ operationId: expiredId });
      expect(cancelled?.state).toBe('CANCELLED');
      expect(cancelled?.physicalDeleteAt.getTime() - cancelled?.resolvedAt.getTime()).toBe(24 * 60 * 60_000);
      expect((await rows.findOne({ operationId: liveId }))?.state).toBe('RESERVED');
      const late = await request(f.app).patch('/api/v1/me').set('Authorization', bearer).set('Origin', origin)
        .set('X-Roundset-Operation-Id', expiredId).send({ displayName: 'Late synthetic mutation' });
      expect(late.status).toBe(409);
      expect((await getUserModel(conn).findById(f.user._id))?.displayName).not.toBe('Late synthetic mutation');
      const before = await rows.findOne({ operationId: expiredId });
      expect(await closeExpiredAccountOperations(conn)).toMatchObject({ scanned: 0, cancelled: 0, more: false });
      expect(await rows.findOne({ operationId: expiredId })).toEqual(before);
      await request(other.app).post(base + '/' + liveId + '/cancel').set('Authorization', 'Bearer ' + other.first.token).set('Origin', origin).send({});
    } finally { f.runtime.dispose(); other.runtime.dispose(); }
  }, 30000);

  it('exports more than 1000 consent events by bound cursor without disclosing another principal', async () => {
    const f = await fixture(['PASSWORD']), other = await fixture(['PASSWORD']);
    const audit = getSecurityAuditEventModel(conn);
    const owner = String(f.user._id);
    const prefix = crypto.randomUUID();
    const at = new Date();
    const base = '/api/v1/me/data-export/exports';
    try {
      await audit.insertMany(Array.from({ length: 1001 }, (_, i) => ({
        eventId: prefix + '-' + String(i).padStart(4, '0'), eventType: 'CONSENT_ACCEPTED',
        actorId: owner, targetId: owner, requestId: crypto.randomUUID(), outcome: 'SUCCESS', at,
        metadata: { userId: owner, policyId: 'synthetic-policy', consentVersion: 'synthetic-v1', consentAt: at },
      })));
      const start = await request(f.app).post(base).set('Authorization', 'Bearer ' + f.first.token).set('Origin', origin).send({});
      expect(start.status).toBe(201);
      const descriptor = start.body.data;
      expect(descriptor.totalRecords).toBe(1001);
      expect(descriptor.identityProfile.id).toBe(owner);
      const path = base + '/' + descriptor.exportId;
      const page = (token: string, cursor?: string) => request(f.app).get(path + '/pages')
        .set('Authorization', 'Bearer ' + token).query(cursor ? { cursor } : {});
      expect((await page(other.first.token)).status).toBe(404);
      expect((await page(f.second.token)).status).toBe(404);
      const ids: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 11; i++) {
        const response = await page(f.first.token, cursor);
        expect(response.status).toBe(200);
        expect(response.body.data.offset).toBe(ids.length);
        for (const event of response.body.data.consentHistory) {
          expect(event.userId).toBe(owner); ids.push(event.eventId);
        }
        expect(response.body.data.done).toBe(i === 10);
        cursor = response.body.data.nextCursor ?? undefined;
        if (i === 0) expect((await page(f.first.token, cursor + 'x')).status).toBe(400);
      }
      expect(ids).toHaveLength(1001);
      expect(new Set(ids).size).toBe(1001);
      expect(cursor).toBeUndefined();
      expect((await request(f.app).post('/api/v1/me/consent').set('Authorization', 'Bearer ' + f.first.token)
        .set('Origin', origin).send({ consentVersion: f.local.POLICY_CONSENT_VERSION })).status).toBe(200);
      expect((await page(f.first.token)).status).toBe(409);
      expect((await request(f.app).delete(path).set('Authorization', 'Bearer ' + f.first.token).set('Origin', origin)).status).toBe(204);
      expect((await page(f.first.token)).status).toBe(404);
    } finally { f.runtime.dispose(); other.runtime.dispose(); }
  }, 30000);

  it('lists only active own sessions and requires an exact single-use ticket for another device', async () => {
    const f = await fixture(), other = await fixture();
    try {
      const get = () => request(f.app).get('/api/v1/auth/sessions').set('Authorization', 'Bearer ' + f.first.token);
      const list = await get();
      expect(list.status).toBe(200);
      expect(list.body.data.sessions).toHaveLength(2);
      expect(list.body.data.sessions.filter((x: { isCurrent: boolean }) => x.isCurrent)).toHaveLength(1);
      expect(JSON.stringify(list.body)).not.toContain(other.first.sessionId);
      const revoke = (target: string, reauthTicket?: string) => f.post('/sessions/' + target + '/revoke', reauthTicket ? { reauthTicket } : {});
      expect((await revoke(other.first.sessionId)).status).toBe(404);
      expect((await revoke(crypto.randomUUID())).status).toBe(404);
      expect((await revoke(f.second.sessionId)).status).toBe(403);
      const ticket = await f.issue('REVOKE_OTHER_SESSION', 'PASSWORD', f.second.sessionId);
      expect((await revoke(other.first.sessionId, ticket)).status).toBe(404);
      expect((await revoke(f.second.sessionId, ticket)).status).toBe(204);
      expect((await revoke(f.second.sessionId, ticket)).status).toBe(403);
      expect((await get()).body.data.sessions).toHaveLength(1);
      expect((await request(f.app).get('/api/v1/me').set('Authorization', 'Bearer ' + f.second.token)).status).toBe(401);
      const own = await revoke(f.first.sessionId);
      expect(own.status).toBe(204);
      expect(own.headers['set-cookie']).toHaveLength(2);
      expect((await get()).status).toBe(401);
      expect((await getSessionModel(conn).findOne({ sessionId: other.first.sessionId }))?.status).toBe('ACTIVE');
    } finally { f.runtime.dispose(); other.runtime.dispose(); }
  }, 30000);

  it('deletion consumes exact proof, retains ownership without a provider and purges only after synthetic confirmation', async () => {
    const f = await fixture(), other = await fixture();
    try {
      const ticket = await f.issue('DELETE_ACCOUNT');
      const remove = (token: string, proof: string, confirmation = 'DELETE MY ACCOUNT') =>
        request(f.app).post('/api/v1/me/account/delete').set('Authorization', 'Bearer ' + token).set('Origin', origin)
          .send({ reauthTicket: proof, confirmation });
      expect((await remove(f.first.token, ticket, 'wrong')).status).toBe(400);
      expect((await remove(f.second.token, ticket)).status).toBe(403);
      const response = await remove(f.first.token, ticket);
      expect(response.status).toBe(202);
      expect(response.body.data.status).toBe('PENDING_DELETION');
      expect(response.headers['set-cookie']).toHaveLength(2);
      expect((await remove(f.first.token, ticket)).status).toBe(401);
      const pending = await getUserModel(conn).findById(f.user._id).orFail();
      expect(pending.accountStatus).toBe('PENDING_DELETION');
      expect(pending.sessionEpoch).toBe(f.user.sessionEpoch + 1);
      expect(pending.identityVersion).toBe(f.user.identityVersion + 1);
      expect(pending.emailNormalized).toBe(f.proof.email);
      expect(await getSessionModel(conn).countDocuments({ userId: f.user._id, status: 'ACTIVE' })).toBe(0);
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id, consumedAt: { $exists: true } })).toBe(1);
      const markerId = crypto.randomUUID();
      const revokedAt = new Date();
      await getSessionModel(conn).create({
        sessionId: markerId, userId: f.user._id, status: 'REVOKED', generation: 2, epochAtIssue: 1,
        revokedReason: 'SESSION_REPLAY_DETECTED', revokedAt,
        idleExpiresAt: new Date(Date.now() + 60_000), absoluteExpiresAt: new Date(Date.now() + 120_000),
      });
      const held = await getSessionModel(conn).findOne({ sessionId: markerId }).lean().orFail();
      expect(held.replayAuditState).toBe('PENDING');
      expect(held.physicalDeleteAt).toBeUndefined();
      const calls: string[] = [];
      const cleanup = { revokeRefreshTokens: async (uid: string) => { expect(uid).toBe(f.proof.uid); calls.push('revoke'); },
        deleteUser: async (uid: string) => { expect(uid).toBe(f.proof.uid); calls.push('delete'); } };
      // Mismatched immutable evidence must not authorize purge or suppress recovery.
      const audit = getSecurityAuditEventModel(conn);
      const goodEvidence = { eventType: 'SESSION_REPLAY_DETECTED', targetId: markerId,
        actorId: String(f.user._id), outcome: 'FAILURE' as const, at: revokedAt };
      for (const mismatch of [
        { actorId: String(other.user._id) },
        { outcome: 'SUCCESS' as const },
        { at: new Date(revokedAt.getTime() - 1) },
      ]) {
        await audit.create({ ...goodEvidence, ...mismatch,
          eventId: crypto.randomUUID(), requestId: crypto.randomUUID() });
      }
      // A surviving replay marker must never be purged before its matching audit exists.
      await expect(purgePendingAccount(conn, String(f.user._id), cleanup)).rejects.toMatchObject({ statusCode: 503 });
      expect(calls).toEqual([]);
      expect(await getSessionModel(conn).exists({ sessionId: markerId })).toBeTruthy();
      const service = new SessionService(f.local, keyring, conn);
      const before = await reconcileReplayAuditBatch(conn, {
        reconcileReplayAuditForSession: async (sessionId, requestId) => {
          if (sessionId === markerId) throw new Error('Synthetic audit outage');
          await service.reconcileReplayAuditForSession(sessionId, requestId);
        },
      });
      expect(before.failed).toBeGreaterThanOrEqual(1);
      expect(before.oldestFailedAgeMs).not.toBeNull();
      expect(before.shortestFailedTtlMs).not.toBeNull();
      expect(await audit.countDocuments(goodEvidence)).toBe(0);
      const recovered = await reconcileReplayAuditBatch(conn, {
        reconcileReplayAuditForSession: async (sessionId, requestId) => {
          await service.reconcileReplayAuditForSession(sessionId, requestId);
          if (sessionId === markerId) throw new Error('Synthetic lost audit acknowledgement');
        },
      });
      expect(recovered.confirmed).toBeGreaterThanOrEqual(1);
      expect(recovered.failed).toBe(0);
      expect(await audit.countDocuments(goodEvidence)).toBe(1);
      const replay = await reconcileReplayAuditBatch(conn, service);
      expect(replay).toMatchObject({ scanned: 0, confirmed: 0, failed: 0, more: false });
      expect(await audit.countDocuments(goodEvidence)).toBe(1);
      await expect(purgePendingAccount(conn, String(f.user._id))).rejects.toMatchObject({ statusCode: 503 });
      expect(calls).toEqual([]);
      expect((await getUserModel(conn).findById(f.user._id))?.emailNormalized).toBe(f.proof.email);
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: f.user._id })).toBe(2);
      await purgePendingAccount(conn, String(f.user._id), cleanup);
      const deleted = await getUserModel(conn).findById(f.user._id).orFail();
      expect(deleted.accountStatus).toBe('DELETED');
      expect(deleted.emailNormalized).toBeUndefined();
      expect(deleted.displayName).toBe('Deleted account');
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: f.user._id })).toBe(0);
      expect(await getSessionModel(conn).countDocuments({ userId: f.user._id })).toBe(0);
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id })).toBe(0);
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: other.user._id })).toBe(2);
      expect(await getSecurityAuditEventModel(conn).countDocuments({ targetId: String(f.user._id), eventType: 'ACCOUNT_PURGED' })).toBe(1);
      expect(await audit.countDocuments(goodEvidence)).toBe(1);
      expect(await audit.countDocuments({ targetId: markerId, eventType: 'SESSION_REPLAY_DETECTED' })).toBe(4);
      await purgePendingAccount(conn, String(f.user._id), cleanup);
      expect(calls).toEqual(['revoke', 'delete']);
    } finally { f.runtime.dispose(); other.runtime.dispose(); }
  }, 30000);

  it('bounds replay audit batches, recognizes legacy audits and drains the backlog', async () => {
    const f = await fixture(['PASSWORD']);
    const sessions = getSessionModel(conn);
    const audit = getSecurityAuditEventModel(conn);
    const ids = Array.from({ length: 102 }, () => crypto.randomUUID());
    try {
      const now = Date.now();
      await sessions.insertMany(ids.map((sessionId, i) => ({
        sessionId, userId: f.user._id, status: 'REVOKED' as const, generation: 2, epochAtIssue: 1,
        revokedReason: 'SESSION_REPLAY_DETECTED', revokedAt: new Date(now),
        idleExpiresAt: new Date(now + 120_000), absoluteExpiresAt: new Date(now + 180_000 + i * 1000),
      })));
      // A historical non-deterministic ID must be recognized without creating another audit.
      await audit.create({ eventId: crypto.randomUUID(), eventType: 'SESSION_REPLAY_DETECTED',
        actorId: String(f.user._id), targetId: ids[0], requestId: crypto.randomUUID(),
        outcome: 'FAILURE', at: new Date(now) });
      const service = new SessionService(f.local, keyring, conn);
      const first = await reconcileReplayAuditBatch(conn, service);
      expect(first).toMatchObject({ scanned: 100, confirmed: 100, failed: 0, more: true });
      expect(await audit.countDocuments({ targetId: ids[101], eventType: 'SESSION_REPLAY_DETECTED' })).toBe(0);
      const next = await reconcileReplayAuditBatch(conn, service);
      expect(next).toMatchObject({ scanned: 2, confirmed: 2, failed: 0, more: false });
      expect(await audit.countDocuments({ targetId: { $in: ids }, eventType: 'SESSION_REPLAY_DETECTED' })).toBe(102);
      expect(await reconcileReplayAuditBatch(conn, service)).toMatchObject({ scanned: 0, more: false, failed: 0 });
    } finally {
      // Synthetic disposable fixtures only; never remove production audit evidence.
      await sessions.deleteMany({ sessionId: { $in: ids } });
      f.runtime.dispose();
    }
  }, 120000);

  it('P2 replay keyset continuation reaches later holds despite 100 persistently failed oldest records', async () => {
    const f = await fixture(['PASSWORD']);
    const sessions = getSessionModel(conn), audit = getSecurityAuditEventModel(conn);
    const ids = Array.from({ length: 102 }, () => crypto.randomUUID());
    try {
      const now = Date.now();
      await sessions.insertMany(ids.map((sessionId, i) => ({
        sessionId, userId: f.user._id, status: 'REVOKED' as const, generation: 2, epochAtIssue: 1,
        revokedReason: 'SESSION_REPLAY_DETECTED', revokedAt: new Date(now),
        idleExpiresAt: new Date(now + 120_000), absoluteExpiresAt: new Date(now + 180_000 + i * 1000),
      })));
      const service = new SessionService(f.local, keyring, conn);
      const failing = new Set(ids.slice(0, 100));
      const adapter = { reconcileReplayAuditForSession: async (sessionId: string, requestId: string) => {
        if (failing.has(sessionId)) throw Error('Synthetic persistent failure');
        await service.reconcileReplayAuditForSession(sessionId, requestId);
      } };
      const first = await reconcileReplayAuditBatch(conn, adapter);
      expect(first).toMatchObject({ scanned: 100, failed: 100, more: true, pending: true });
      expect(first.continuation).not.toBeNull();
      const other = await mongoose.createConnection(testUri, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 }).asPromise();
      try {
        const next = await reconcileReplayAuditBatch(other, adapter, first.continuation);
        expect(next).toMatchObject({ scanned: 2, confirmed: 2, more: false, pending: true, continuation: null });
      } finally { await other.close(); }
      expect(await audit.countDocuments({ targetId: { $in: ids.slice(100) }, eventType: 'SESSION_REPLAY_DETECTED' })).toBe(2);
      expect(await sessions.countDocuments({ sessionId: { $in: ids.slice(0, 100) }, replayAuditState: 'PENDING' })).toBe(100);
      failing.clear();
      const restarted = await reconcileReplayAuditBatch(conn, adapter);
      expect(restarted).toMatchObject({ scanned: 100, confirmed: 100, pending: false, continuation: null });
    } finally { await sessions.deleteMany({ sessionId: { $in: ids } }); f.runtime.dispose(); }
  }, 120000);

  it('keeps an expired replay marker beyond logical expiry and releases only after exact audit', async () => {
    const f = await fixture(['PASSWORD']);
    const sessions = getSessionModel(conn);
    const audit = getSecurityAuditEventModel(conn);
    const sessionId = crypto.randomUUID();
    const ordinaryId = crypto.randomUUID();
    const expired = new Date(Date.now() - 60_000);
    const revokedAt = new Date(Date.now() - 120_000);
    try {
      await sessions.create([
        { sessionId, userId: f.user._id, status: 'REVOKED', generation: 2, epochAtIssue: 1,
          revokedReason: 'SESSION_REPLAY_DETECTED', revokedAt,
          idleExpiresAt: expired, absoluteExpiresAt: expired },
        { sessionId: ordinaryId, userId: f.user._id, status: 'EXPIRED', generation: 1, epochAtIssue: 1,
          idleExpiresAt: expired, absoluteExpiresAt: expired },
      ]);
      const deadline = Date.now() + 85_000;
      while (await sessions.exists({ sessionId: ordinaryId })) {
        if (Date.now() >= deadline) throw Error('TTL monitor did not delete ordinary expired fixture');
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      const held = await sessions.findOne({ sessionId }).lean().orFail();
      expect(held.replayAuditState).toBe('PENDING');
      expect(held.physicalDeleteAt).toBeUndefined();
      expect(await audit.countDocuments({ targetId: sessionId })).toBe(0);
      const service = new SessionService(f.local, keyring, conn);
      await service.reconcileReplayAuditForSession(sessionId, crypto.randomUUID());
      expect(await audit.countDocuments({ targetId: sessionId, eventType: 'SESSION_REPLAY_DETECTED',
        actorId: String(f.user._id), outcome: 'FAILURE', at: revokedAt })).toBe(1);
      const released = await sessions.findOne({ sessionId }).lean();
      if (released) {
        expect(released.replayAuditState).toBe('CONFIRMED');
        expect(released.physicalDeleteAt).toEqual(expired);
      }
    } finally {
      await sessions.deleteMany({ sessionId: { $in: [sessionId, ordinaryId] } });
      f.runtime.dispose();
    }
  }, 100000);

  it('fails closed when the deterministic replay audit ID is occupied by mismatched evidence', async () => {
    const f = await fixture(['PASSWORD']);
    const sessions = getSessionModel(conn);
    const audit = getSecurityAuditEventModel(conn);
    const sessionId = crypto.randomUUID();
    const revokedAt = new Date();
    try {
      await sessions.create({ sessionId, userId: f.user._id, status: 'REVOKED', generation: 2,
        epochAtIssue: 1, revokedReason: 'SESSION_REPLAY_DETECTED', revokedAt,
        idleExpiresAt: new Date(Date.now() + 120_000), absoluteExpiresAt: new Date(Date.now() + 180_000) });
      await audit.create({ eventId: 'session-replay:' + sessionId, eventType: 'SESSION_REPLAY_DETECTED',
        targetId: sessionId, actorId: String(new Types.ObjectId()), outcome: 'FAILURE',
        at: revokedAt, requestId: crypto.randomUUID() });
      const service = new SessionService(f.local, keyring, conn);
      await expect(service.reconcileReplayAuditForSession(sessionId, crypto.randomUUID())).rejects.toMatchObject({ statusCode: 503 });
      expect(await reconcileReplayAuditBatch(conn, service)).toMatchObject({ scanned: 1, confirmed: 0, failed: 1, more: false });
      expect(await sessions.exists({ sessionId })).toBeTruthy();
      expect(await audit.countDocuments({ targetId: sessionId, eventType: 'SESSION_REPLAY_DETECTED' })).toBe(1);
    } finally {
      await sessions.deleteMany({ sessionId });
      f.runtime.dispose();
    }
  }, 30000);

  async function pendingFixture() {
    const f = await fixture();
    try {
      const ticket = await f.issue('DELETE_ACCOUNT');
      const res = await request(f.app).post('/api/v1/me/account/delete')
        .set('Authorization', 'Bearer ' + f.first.token).set('Origin', origin)
        .send({ reauthTicket: ticket, confirmation: 'DELETE MY ACCOUNT' });
      expect(res.status).toBe(202);
      return f;
    } catch (error) { f.runtime.dispose(); throw error; }
  }

  function deferredCleanup() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  async function expectQuarantined(f: Awaited<ReturnType<typeof fixture>>, connection: Connection = conn) {
    const current = await getUserModel(connection).findById(f.user._id).orFail();
    expect(current.accountStatus).toBe('PENDING_DELETION');
    expect(current.emailNormalized).toBe(f.proof.email);
    expect(await getAuthIdentityModel(connection).exists({ userId: f.user._id, provider: 'FIREBASE_GOOGLE', subject: f.proof.uid })).toBeTruthy();
    expect(await getSecurityAuditEventModel(connection).exists({ eventId: 'firebase-cleanup-confirmed-v1:' + String(f.user._id) })).toBeNull();
    expect(await getSecurityAuditEventModel(connection).countDocuments({ targetId: String(f.user._id), eventType: 'ACCOUNT_PURGED' })).toBe(0);
  }

  it.each([
    ['revoke', 'success'], ['revoke', 'failure'], ['delete', 'success'], ['delete', 'failure'],
  ] as const)('R1: %s timeout then late %s preserves ownership and blocks concurrent/restarted cleanup', async (step, outcome) => {
    const f = await pendingFixture();
    const entered = deferredCleanup(), operation = deferredCleanup();
    const delayed = () => { entered.resolve(); return operation.promise; };
    const cleanup = {
      revokeRefreshTokens: vi.fn(step === 'revoke' ? delayed : async () => {}),
      deleteUser: vi.fn(step === 'delete' ? delayed : async () => {}),
    };
    const replacement = { revokeRefreshTokens: vi.fn(async () => {}), deleteUser: vi.fn(async () => {}) };
    let restarted: Connection | undefined;
    try {
      const attempt = purgePendingAccount(conn, String(f.user._id), cleanup);
      // Attach rejection handler immediately to avoid an unhandled timeout.
      const failure = expect(attempt).rejects.toMatchObject({ statusCode: 503 });
      await entered.promise;
      await expect(purgePendingAccount(conn, String(f.user._id), replacement)).rejects.toMatchObject({ statusCode: 503 });
      await failure;
      await expectQuarantined(f);
      const exchangeBefore = new GoogleExchangeService({ connection: conn, config: f.local, keyring, verifier: f.verifier,
        rateLimits: new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(conn), hmacSecret: f.local.AUTH_CHALLENGE_HMAC_KEY! }) });
      await expect(exchangeBefore.exchange({ firebaseIdToken: 'synthetic.header.signature', consentVersion: f.local.POLICY_CONSENT_VERSION },
        '127.0.0.1', crypto.randomUUID(), false)).rejects.toMatchObject({ statusCode: 401 });
      if (outcome === 'success') operation.resolve();
      else operation.reject(new Error('late synthetic rejection'));
      await operation.promise.catch(() => undefined);
      // New connection represents a fresh operator without process-local state.
      restarted = await mongoose.createConnection(testUri, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 }).asPromise();
      await expect(purgePendingAccount(restarted, String(f.user._id), replacement)).rejects.toMatchObject({ statusCode: 503 });
      await expectQuarantined(f, restarted);
      expect(cleanup.revokeRefreshTokens).toHaveBeenCalledTimes(1);
      expect(cleanup.deleteUser).toHaveBeenCalledTimes(step === 'delete' ? 1 : 0);
      expect(replacement.revokeRefreshTokens).not.toHaveBeenCalled();
      expect(replacement.deleteUser).not.toHaveBeenCalled();
      const audit = getSecurityAuditEventModel(restarted);
      expect(await audit.countDocuments({ eventId: 'firebase-cleanup-intent-v1:' + String(f.user._id) })).toBe(1);
      expect(await audit.countDocuments({ eventId: 'firebase-cleanup-unconfirmed-v1:' + String(f.user._id) })).toBe(1);
      // A valid proof for the still-reserved UID cannot reprovision the principal.
      const exchange = new GoogleExchangeService({ connection: restarted, config: f.local, keyring, verifier: f.verifier,
        rateLimits: new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(restarted), hmacSecret: f.local.AUTH_CHALLENGE_HMAC_KEY! }) });
      await expect(exchange.exchange({ firebaseIdToken: 'synthetic.header.signature', consentVersion: f.local.POLICY_CONSENT_VERSION },
        '127.0.0.1', crypto.randomUUID(), false)).rejects.toMatchObject({ statusCode: 401 });
      expect(await getUserModel(restarted).countDocuments({ emailNormalized: f.proof.email })).toBe(1);
    } finally { operation.resolve(); await restarted?.close(); f.runtime.dispose(); }
  }, 30000);

  it('R1: persisted intent without confirmation (crash window) and legacy failure both deny another provider invocation', async () => {
    const a = await pendingFixture(), b = await pendingFixture();
    const cleanup = { revokeRefreshTokens: vi.fn(async () => {}), deleteUser: vi.fn(async () => {}) };
    try {
      const audit = getSecurityAuditEventModel(conn);
      // Simulate process death after durable intent and before diagnostic write.
      await audit.create({ eventId: 'firebase-cleanup-intent-v1:' + String(a.user._id), eventType: 'ACCOUNT_FIREBASE_CLEANUP',
        actorId: 'OPERATOR', targetId: String(a.user._id), requestId: crypto.randomUUID(),
        outcome: 'SUCCESS', reasonCode: 'SYNTHETIC_CLEANUP_INTENT', at: new Date() });
      await audit.create({ eventId: crypto.randomUUID(), eventType: 'ACCOUNT_FIREBASE_CLEANUP',
        actorId: 'OPERATOR', targetId: String(b.user._id), requestId: crypto.randomUUID(),
        outcome: 'FAILURE', reasonCode: 'EXTERNAL_CLEANUP_UNCONFIRMED', at: new Date() });
      for (const f of [a, b]) {
        await expect(purgePendingAccount(conn, String(f.user._id), cleanup)).rejects.toMatchObject({ statusCode: 503 });
        await expectQuarantined(f);
      }
      expect(cleanup.revokeRefreshTokens).not.toHaveBeenCalled();
      expect(cleanup.deleteUser).not.toHaveBeenCalled();
    } finally { a.runtime.dispose(); b.runtime.dispose(); }
  }, 30000);

  it('P2 purge refuses later-domain records before provider dispatch and preserves ownership', async () => {
    const f = await pendingFixture(), other = await fixture();
    const cleanup = { revokeRefreshTokens: vi.fn(async () => {}), deleteUser: vi.fn(async () => {}) };
    const db = conn.db!;
    const target = String(f.user._id);
    const cases = [
      ['interviews', { userId: f.user._id }],
      ['evaluations', { userId: target }],
      ['generationAttempts', { privateAuthorization: { userId: target } }],
      ['usageLedger', { actorId: f.user._id, userId: other.user._id }],
      ['authOperations', { userId: f.user._id, operationId: crypto.randomUUID(), state: 'RESERVED' }],
      ['authExportSnapshots', { userId: f.user._id, exportId: crypto.randomUUID() }],
    ] as const;
    try {
      for (const [name, data] of cases) {
        const rows = db.collection(name);
        const inserted = await rows.insertOne({ ...data });
        try {
          await expect(purgePendingAccount(conn, target, cleanup)).rejects.toMatchObject({ statusCode: 503 });
          await expectQuarantined(f);
          expect(await rows.findOne({ _id: inserted.insertedId })).toBeTruthy();
          expect(cleanup.revokeRefreshTokens).not.toHaveBeenCalled();
          expect(cleanup.deleteUser).not.toHaveBeenCalled();
        } finally { await rows.deleteOne({ _id: inserted.insertedId }); }
      }
      const unknown = 'unclassifiedPurgeFixture';
      await db.createCollection(unknown);
      try {
        await expect(purgePendingAccount(conn, target, cleanup)).rejects.toMatchObject({ statusCode: 503 });
        expect(cleanup.deleteUser).not.toHaveBeenCalled();
      } finally { await db.dropCollection(unknown); }
      const unrelated = await db.collection('interviews').insertOne({ userId: other.user._id });
      try {
        await purgePendingAccount(conn, target, cleanup);
        expect((await getUserModel(conn).findById(f.user._id))?.accountStatus).toBe('DELETED');
        expect(await db.collection('interviews').findOne({ _id: unrelated.insertedId })).toBeTruthy();
        expect(cleanup.deleteUser).toHaveBeenCalledTimes(1);
      } finally { await db.collection('interviews').deleteOne({ _id: unrelated.insertedId }); }
    } finally { f.runtime.dispose(); other.runtime.dispose(); }
  }, 30000);

  it('P2 purge rechecks later-domain ownership after a settled synthetic provider operation', async () => {
    const f = await pendingFixture();
    const rows = conn.db!.collection('interviews');
    let inserted: Types.ObjectId | undefined;
    const cleanup = { revokeRefreshTokens: vi.fn(async () => {}), deleteUser: vi.fn(async () => {
      inserted = (await rows.insertOne({ userId: f.user._id })).insertedId;
    }) };
    try {
      await expect(purgePendingAccount(conn, String(f.user._id), cleanup)).rejects.toMatchObject({ statusCode: 503 });
      expect((await getUserModel(conn).findById(f.user._id))?.accountStatus).toBe('PENDING_DELETION');
      expect(await getAuthIdentityModel(conn).exists({ userId: f.user._id, provider: 'FIREBASE_GOOGLE' })).toBeTruthy();
      expect(await getSecurityAuditEventModel(conn).exists({ eventId: 'firebase-cleanup-confirmed-v1:' + String(f.user._id) })).toBeTruthy();
      if (!inserted) throw Error('Missing synthetic domain fixture');
      await rows.deleteOne({ _id: inserted });
      await purgePendingAccount(conn, String(f.user._id), cleanup);
      expect(cleanup.deleteUser).toHaveBeenCalledTimes(1);
    } finally { if (inserted) await rows.deleteOne({ _id: inserted }); f.runtime.dispose(); }
  }, 30000);

  it('R1: durable confirmation allows local-only retry after final transaction failure; no provider work repeats', async () => {
    const f = await pendingFixture();
    const cleanup = { revokeRefreshTokens: vi.fn(async () => {}), deleteUser: vi.fn(async () => {}) };
    const audit = getSecurityAuditEventModel(conn);
    try {
      // This write is reached only in the final local purge transaction.
      const fault = vi.spyOn(getSessionModel(conn), 'deleteMany').mockImplementationOnce(() => {
        throw new Error('synthetic local purge failure');
      });
      try {
        await expect(purgePendingAccount(conn, String(f.user._id), cleanup)).rejects.toMatchObject({ statusCode: 503 });
      } finally { fault.mockRestore(); }
      const pending = await getUserModel(conn).findById(f.user._id).orFail();
      expect(pending.accountStatus).toBe('PENDING_DELETION');
      expect(pending.emailNormalized).toBe(f.proof.email);
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: f.user._id })).toBe(2);
      expect(await audit.exists({ eventId: 'firebase-cleanup-confirmed-v1:' + String(f.user._id) })).toBeTruthy();
      await purgePendingAccount(conn, String(f.user._id));
      const deleted = await getUserModel(conn).findById(f.user._id).orFail();
      expect(deleted.accountStatus).toBe('DELETED');
      expect(deleted.emailNormalized).toBeUndefined();
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: f.user._id })).toBe(0);
      expect(await audit.countDocuments({ eventType: 'ACCOUNT_PURGED', targetId: String(f.user._id) })).toBe(1);
      expect(cleanup.revokeRefreshTokens).toHaveBeenCalledTimes(1);
      expect(cleanup.deleteUser).toHaveBeenCalledTimes(1);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('R1: missing durable intent commit prevents any destructive submission', async () => {
    const f = await pendingFixture();
    const cleanup = { revokeRefreshTokens: vi.fn(async () => {}), deleteUser: vi.fn(async () => {}) };
    try {
      const fault = vi.spyOn(getSecurityAuditEventModel(conn), 'create').mockRejectedValueOnce(new Error('synthetic intent write failure'));
      try {
        await expect(purgePendingAccount(conn, String(f.user._id), cleanup)).rejects.toMatchObject({ statusCode: 503 });
      } finally { fault.mockRestore(); }
      await expectQuarantined(f);
      expect(cleanup.revokeRefreshTokens).not.toHaveBeenCalled();
      expect(cleanup.deleteUser).not.toHaveBeenCalled();
      await purgePendingAccount(conn, String(f.user._id), cleanup);
      expect((await getUserModel(conn).findById(f.user._id))?.accountStatus).toBe('DELETED');
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('R1: two operators racing for the first durable intent can submit provider work only once', async () => {
    const f = await pendingFixture();
    const cleanup = { revokeRefreshTokens: vi.fn(async () => {}), deleteUser: vi.fn(async () => {}) };
    let other: Connection | undefined;
    try {
      other = await mongoose.createConnection(testUri, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 }).asPromise();
      const results = await Promise.allSettled([
        purgePendingAccount(conn, String(f.user._id), cleanup),
        purgePendingAccount(other, String(f.user._id), cleanup),
      ]);
      expect(results.some(result => result.status === 'fulfilled')).toBe(true);
      expect(cleanup.revokeRefreshTokens).toHaveBeenCalledTimes(1);
      expect(cleanup.deleteUser).toHaveBeenCalledTimes(1);
      expect((await getUserModel(conn).findById(f.user._id))?.accountStatus).toBe('DELETED');
      const audit = getSecurityAuditEventModel(conn);
      expect(await audit.countDocuments({ eventId: 'firebase-cleanup-intent-v1:' + String(f.user._id) })).toBe(1);
      expect(await audit.countDocuments({ eventId: 'firebase-cleanup-confirmed-v1:' + String(f.user._id) })).toBe(1);
      expect(await audit.countDocuments({ targetId: String(f.user._id), eventType: 'ACCOUNT_PURGED' })).toBe(1);
    } finally { await other?.close(); f.runtime.dispose(); }
  }, 30000);

  it('R1: linked cleanup is disabled outside tests and password-only purge still anonymizes without a provider', async () => {
    const linked = await pendingFixture(), local = await fixture(['PASSWORD']);
    const cleanup = { revokeRefreshTokens: vi.fn(async () => {}), deleteUser: vi.fn(async () => {}) };
    try {
      const ticket = await local.issue('DELETE_ACCOUNT');
      expect((await request(local.app).post('/api/v1/me/account/delete')
        .set('Authorization', 'Bearer ' + local.first.token).set('Origin', origin)
        .send({ reauthTicket: ticket, confirmation: 'DELETE MY ACCOUNT' })).status).toBe(202);
      vi.stubEnv('NODE_ENV', 'development');
      try {
        await expect(purgePendingAccount(conn, String(linked.user._id), cleanup)).rejects.toMatchObject({ statusCode: 503 });
        await purgePendingAccount(conn, String(local.user._id));
      } finally { vi.unstubAllEnvs(); }
      await expectQuarantined(linked);
      expect(cleanup.revokeRefreshTokens).not.toHaveBeenCalled();
      expect(cleanup.deleteUser).not.toHaveBeenCalled();
      expect(await getSecurityAuditEventModel(conn).exists({ eventId: 'firebase-cleanup-intent-v1:' + String(linked.user._id) })).toBeNull();
      const deleted = await getUserModel(conn).findById(local.user._id).orFail();
      expect(deleted.accountStatus).toBe('DELETED');
      expect(deleted.emailNormalized).toBeUndefined();
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: local.user._id })).toBe(0);
    } finally { linked.runtime.dispose(); local.runtime.dispose(); }
  }, 30000);

  it('serializes initial operator bootstrap and revokes pre-elevation sessions', async () => {
    const f = await fixture(), g = await fixture();
    try {
      const results = await Promise.allSettled([f, g].map(x => bootstrapAdmin(conn, String(x.user._id), 'INITIAL_ADMIN_BOOTSTRAP')));
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      const winner = results[0]!.status === 'fulfilled' ? f : g;
      const loser = winner === f ? g : f;
      expect((await getUserModel(conn).findById(winner.user._id))?.role).toBe('ADMIN');
      expect((await getUserModel(conn).findById(winner.user._id))?.sessionEpoch).toBe(2);
      expect((await getUserModel(conn).findById(loser.user._id))?.role).toBe('CANDIDATE');
      expect(await getSessionModel(conn).countDocuments({ userId: winner.user._id, status: 'ACTIVE' })).toBe(0);
      expect((await request(winner.app).get('/api/v1/me').set('Authorization', 'Bearer ' + winner.first.token)).status).toBe(401);
      expect(await getSecurityAuditEventModel(conn).countDocuments({ eventType: 'ADMIN_BOOTSTRAPPED' })).toBe(1);
      await expect(bootstrapAdmin(conn, String(loser.user._id), 'INITIAL_ADMIN_BOOTSTRAP')).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      // Test-only fixture reset, never a runtime role mutation path.
      await getUserModel(conn).updateMany({ _id: { $in: [f.user._id, g.user._id] } }, { $set: { role: 'CANDIDATE' } });
      f.runtime.dispose(); g.runtime.dispose();
    }
  }, 30000);

  it('cannot concurrently delete both remaining administrators', async () => {
    const f = await fixture(), g = await fixture();
    try {
      // Synthetic disposable DB setup; no public role mutation endpoint.
      await getUserModel(conn).updateMany({ _id: { $in: [f.user._id, g.user._id] } }, { $set: { role: 'ADMIN' } });
      const tickets = await Promise.all([f.issue('DELETE_ACCOUNT'), g.issue('DELETE_ACCOUNT')]);
      const results = await Promise.all([f, g].map((x, i) => request(x.app).post('/api/v1/me/account/delete')
        .set('Authorization', 'Bearer ' + x.first.token).set('Origin', origin)
        .send({ confirmation: 'DELETE MY ACCOUNT', reauthTicket: tickets[i] })));
      expect(results.filter(r => r.status === 202)).toHaveLength(1);
      expect(results.filter(r => r.status === 409)).toHaveLength(1);
      expect(await getUserModel(conn).countDocuments({ role: 'ADMIN', accountStatus: 'ACTIVE' })).toBe(1);
    } finally {
      await getUserModel(conn).updateMany({ _id: { $in: [f.user._id, g.user._id] } }, { $set: { role: 'CANDIDATE' } });
      f.runtime.dispose(); g.runtime.dispose();
    }
  }, 30000);

  it('binds password change to action, session, owner and epoch and revokes every session', async () => {
    const f = await fixture(), other = await fixture();
    try {
      const ticket = await f.issue('CHANGE_PASSWORD');
      const rows = await getReauthTicketModel(conn).find({ userId: f.user._id });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.ticketDigest).not.toBe(ticket);
      expect(rows[0]!.methodUsed).toBe('PASSWORD');
      expect(rows[0]!.sessionId).toBe(f.first.sessionId);
      expect(rows[0]!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(300000);
      const body = { newPassword, reauthTicket: ticket };
      expect((await f.post('/password/change', body, f.second.token)).body.error.code).toBe('REAUTH_REQUIRED');
      expect((await other.post('/password/change', body)).body.error.code).toBe('REAUTH_REQUIRED');
      expect((await f.post('/identities/FIREBASE_GOOGLE/unlink', { reauthTicket: ticket })).body.error.code).toBe('REAUTH_REQUIRED');
      const recovery = await f.post('/password/forgot', { email: f.user.emailNormalized });
      expect(recovery.status).toBe(202);
      const resetRecord = f.sender.sentRecords.find(record => record.purpose === 'RESET_PASSWORD')!;
      const resetCode = f.sender.getTestOtp(resetRecord.correlationId)!;
      expect(resetCode).toMatch(/^\d{6}$/);
      const changed = await f.post('/password/change', body);
      expect(changed.status).toBe(204);
      expect(changed.headers['set-cookie']).toHaveLength(2);
      expect((await getUserModel(conn).findById(f.user._id).orFail()).sessionEpoch).toBe(2);
      expect((await getUserModel(conn).findById(f.user._id).orFail()).identityVersion).toBe(2);
      expect(await getSessionModel(conn).countDocuments({ userId: f.user._id, status: 'ACTIVE' })).toBe(0);
      expect((await getReauthTicketModel(conn).findOne({ userId: f.user._id }).orFail()).consumedAt).toBeInstanceOf(Date);
      expect(await passwords.verifyPassword(newPassword, (await getAuthIdentityModel(conn).findOne({ userId: f.user._id, provider: 'PASSWORD' }).orFail()).passwordHash)).toBe(true);
      expect((await f.post('/password/change', body)).status).toBe(401);
      expect((await f.post('/password/reset', { email: f.user.emailNormalized, code: resetCode,
        newPassword: 'synthetic-old-recovery-rejected!' })).body.error.code).toBe('OTP_INVALID');
    } finally { f.runtime.dispose(); other.runtime.dispose(); }
  }, 30000);

  it('requires same email, fresh Google proof and unused UID; linking invalidates other tickets without revoking session', async () => {
    const f = await fixture(['PASSWORD']), other = await fixture(['FIREBASE_GOOGLE']);
    try {
      const ticket = await f.issue('LINK_GOOGLE'), old = await f.issue('CHANGE_PASSWORD');
      const body = { firebaseIdToken: 'synthetic.header.signature', reauthTicket: ticket };
      const original = { ...f.proof };
      f.proof.email = 'other@example.test';
      expect((await f.post('/identities/link-google', body)).body.error.code).toBe('REAUTH_REQUIRED');
      f.proof.email = original.email; f.proof.authTime = Math.floor(Date.now() / 1000) - 301;
      expect((await f.post('/identities/link-google', body)).body.error.code).toBe('REAUTH_REQUIRED');
      f.proof.authTime = original.authTime; f.proof.uid = other.proof.uid;
      expect((await f.post('/identities/link-google', body)).status).toBe(409);
      f.proof.uid = original.uid;
      expect((await f.post('/identities/link-google', body)).status).toBe(200);
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: f.user._id })).toBe(2);
      expect(await getSessionModel(conn).countDocuments({ userId: f.user._id, status: 'ACTIVE' })).toBe(2);
      expect((await f.post('/password/change', { newPassword, reauthTicket: old })).body.error.code).toBe('REAUTH_REQUIRED');
      expect((await f.post('/identities/link-google', body)).body.error.code).toBe('REAUTH_REQUIRED');
    } finally { f.runtime.dispose(); other.runtime.dispose(); }
  }, 30000);

  it('uses only ticket-bound LINK_PASSWORD OTP and consumes both proofs atomically', async () => {
    const f = await fixture(['FIREBASE_GOOGLE']);
    try {
      const ticket = await f.issue('LINK_PASSWORD', 'FIREBASE_GOOGLE');
      const other = await f.issue('LINK_PASSWORD', 'FIREBASE_GOOGLE');
      expect((await f.post('/identities/link-password/start', { reauthTicket: ticket })).status).toBe(202);
      const issued = f.sender.sentRecords.at(-1)!;
      expect(issued.purpose).toBe('LINK_PASSWORD');
      const code = f.sender.getTestOtp(issued.correlationId)!;
      expect(code).toMatch(/^\d{6}$/);
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id, consumedAt: { $exists: true } })).toBe(0);
      expect((await f.post('/identities/link-password', { newPassword, emailCode: code, reauthTicket: other })).body.error.code).toBe('OTP_INVALID');
      const wrong = code === '000000' ? '000001' : '000000';
      expect((await f.post('/identities/link-password', { newPassword, emailCode: wrong, reauthTicket: ticket })).body.error.code).toBe('OTP_INVALID');
      const body = { newPassword, emailCode: code, reauthTicket: ticket };
      const result = await Promise.all([f.post('/identities/link-password', body), f.post('/identities/link-password', body)]);
      expect(result.filter(r => r.status === 200)).toHaveLength(1);
      expect(result.every(r => [200, 400, 403, 409].includes(r.status))).toBe(true);
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: f.user._id, provider: 'PASSWORD' })).toBe(1);
      const linked = await getAuthIdentityModel(conn).findOne({ userId: f.user._id, provider: 'PASSWORD' }).orFail();
      expect(linked.passwordHash).toMatch(/^\$argon2id\$/);
      expect(await passwords.verifyPassword(newPassword, linked.passwordHash)).toBe(true);
      expect(await passwords.verifyPassword(oldPassword, linked.passwordHash)).toBe(false);
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id, consumedAt: { $exists: true } })).toBe(1);
      expect(await getVerificationChallengeModel(conn).countDocuments({ userId: f.user._id, purpose: 'LINK_PASSWORD', state: 'CONSUMED' })).toBe(1);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('serializes concurrent opposite-factor unlinks and never removes the last factor', async () => {
    const f = await fixture();
    try {
      const passwordTicket = await f.issue('UNLINK_IDENTITY', 'FIREBASE_GOOGLE', 'PASSWORD');
      const googleTicket = await f.issue('UNLINK_IDENTITY', 'PASSWORD', 'FIREBASE_GOOGLE', f.second.token);
      const results = await Promise.all([
        f.post('/identities/PASSWORD/unlink', { reauthTicket: passwordTicket }),
        f.post('/identities/FIREBASE_GOOGLE/unlink', { reauthTicket: googleTicket }, f.second.token),
      ]);
      expect(results.filter(r => r.status === 204)).toHaveLength(1);
      expect(results.every(r => [204, 401, 403, 409].includes(r.status))).toBe(true);
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: f.user._id })).toBe(1);
      expect(await getSessionModel(conn).countDocuments({ userId: f.user._id, status: 'ACTIVE' })).toBe(0);
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id, consumedAt: { $exists: true } })).toBe(1);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('rejects expired ticket and expired OTP independently without consuming either', async () => {
    const f = await fixture(['FIREBASE_GOOGLE']);
    try {
      const first = await f.issue('LINK_PASSWORD', 'FIREBASE_GOOGLE');
      expect((await f.post('/identities/link-password/start', { reauthTicket: first })).status).toBe(202);
      const record = f.sender.sentRecords.at(-1)!;
      const code = f.sender.getTestOtp(record.correlationId)!;
      await getReauthTicketModel(conn).updateOne({ userId: f.user._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await f.post('/identities/link-password', { newPassword, emailCode: code, reauthTicket: first })).body.error.code).toBe('REAUTH_REQUIRED');
      const next = await f.issue('LINK_PASSWORD', 'FIREBASE_GOOGLE');
      expect((await f.post('/identities/link-password/start', { reauthTicket: next })).status).toBe(202);
      const nextRecord = f.sender.sentRecords.at(-1)!;
      const nextCode = f.sender.getTestOtp(nextRecord.correlationId)!;
      await getVerificationChallengeModel(conn).updateOne({ challengeId: nextRecord.correlationId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await f.post('/identities/link-password', { newPassword, emailCode: nextCode, reauthTicket: next })).body.error.code).toBe('OTP_INVALID');
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id, consumedAt: { $exists: true } })).toBe(0);
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: f.user._id, provider: 'PASSWORD' })).toBe(0);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('cannot use a ticket after the issuing session has been revoked or transfer it to another session', async () => {
    const f = await fixture(['PASSWORD']);
    try {
      const ticket = await f.issue('CHANGE_PASSWORD');
      await getSessionModel(conn).updateOne({ sessionId: f.first.sessionId }, {
        $set: { status: 'REVOKED', revokedAt: new Date(), revokedReason: 'TEST_LOGOUT' },
        $unset: { currentRefreshDigest: 1 },
      });
      const body = { newPassword, reauthTicket: ticket };
      expect((await f.post('/password/change', body)).status).toBe(401);
      expect((await f.post('/password/change', body, f.second.token)).body.error.code).toBe('REAUTH_REQUIRED');
      expect((await getUserModel(conn).findById(f.user._id).orFail()).identityVersion).toBe(1);
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id, consumedAt: { $exists: true } })).toBe(0);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('rejects a ticket whose proving method is corrupted and leaves identity state intact', async () => {
    const f = await fixture();
    try {
      const ticket = await f.issue('UNLINK_IDENTITY', 'PASSWORD', 'FIREBASE_GOOGLE');
      await getReauthTicketModel(conn).updateOne({ userId: f.user._id, action: 'UNLINK_IDENTITY' },
        { $set: { methodUsed: 'FIREBASE_GOOGLE' } });
      const result = await f.post('/identities/FIREBASE_GOOGLE/unlink', { reauthTicket: ticket });
      expect(result.status).toBe(403);
      expect(result.body.error.code).toBe('REAUTH_REQUIRED');
      expect(await getAuthIdentityModel(conn).countDocuments({ userId: f.user._id })).toBe(2);
      expect(await getSessionModel(conn).countDocuments({ userId: f.user._id, status: 'ACTIVE' })).toBe(2);
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id, consumedAt: { $exists: true } })).toBe(0);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('rejects a malformed stored password hash as step-up proof', async () => {
    const f = await fixture();
    try {
      await getAuthIdentityModel(conn).updateOne({ userId: f.user._id, provider: 'PASSWORD' },
        { $set: { passwordHash: 'synthetic-invalid-encoded-hash' } });
      const result = await f.post('/reauth', { action: 'CHANGE_PASSWORD', method: 'PASSWORD', password: oldPassword });
      expect(result.status).toBe(403);
      expect(result.body.error.code).toBe('REAUTH_REQUIRED');
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id })).toBe(0);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('enforces the durable reauth user budget before password proof', async () => {
    const f = await fixture(['PASSWORD']);
    try {
      for (let i = 0; i < 5; i++) {
        expect((await f.post('/reauth', { action: 'CHANGE_PASSWORD', method: 'PASSWORD', password: 'synthetic-wrong-password!' })).status).toBe(403);
      }
      const blocked = await f.post('/reauth', { action: 'CHANGE_PASSWORD', method: 'PASSWORD', password: oldPassword });
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('AUTH_RATE_LIMITED');
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id })).toBe(0);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('caps repeated password-link starts at three and does not consume the reauth ticket', async () => {
    const f = await fixture(['FIREBASE_GOOGLE']);
    try {
      const ticket = await f.issue('LINK_PASSWORD', 'FIREBASE_GOOGLE');
      for (let i = 0; i < 3; i++) expect((await f.post('/identities/link-password/start', { reauthTicket: ticket })).status).toBe(202);
      const blocked = await f.post('/identities/link-password/start', { reauthTicket: ticket });
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('OTP_RATE_LIMITED');
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(f.sender.sentRecords.filter(r => r.purpose === 'LINK_PASSWORD')).toHaveLength(3);
      expect(await getReauthTicketModel(conn).countDocuments({ userId: f.user._id, consumedAt: { $exists: true } })).toBe(0);
    } finally { f.runtime.dispose(); }
  }, 30000);

  it('rejects foreign and missing device targets identically, invalid factor combinations and stale Google proof', async () => {
    const f = await fixture(), other = await fixture();
    try {
      const requestBody = { action: 'REVOKE_OTHER_SESSION', method: 'PASSWORD', password: oldPassword };
      const foreign = await f.post('/reauth', { ...requestBody, target: other.first.sessionId });
      const missing = await f.post('/reauth', { ...requestBody, target: crypto.randomUUID() });
      expect(foreign.status).toBe(404); expect(missing.status).toBe(404);
      expect(foreign.body.error.code).toBe(missing.body.error.code);
      expect(foreign.body.error.message).toBe(missing.body.error.message);
      expect((await f.post('/reauth', { action: 'UNLINK_IDENTITY', target: 'PASSWORD', method: 'PASSWORD', password: oldPassword })).status).toBe(403);
      const originalUid = f.proof.uid;
      f.proof.uid = other.proof.uid;
      expect((await f.post('/reauth', { action: 'UNLINK_IDENTITY', target: 'PASSWORD', method: 'FIREBASE_GOOGLE',
        firebaseIdToken: 'synthetic.header.signature' })).body.error.code).toBe('REAUTH_REQUIRED');
      f.proof.uid = originalUid;
      f.proof.authTime = Math.floor(Date.now() / 1000) - 301;
      expect((await f.post('/reauth', { action: 'UNLINK_IDENTITY', target: 'PASSWORD', method: 'FIREBASE_GOOGLE',
        firebaseIdToken: 'synthetic.header.signature' })).status).toBe(403);
    } finally { f.runtime.dispose(); other.runtime.dispose(); }
  }, 30000);
});
