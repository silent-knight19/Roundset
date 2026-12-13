import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose, { type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ensureIdentityIndexes,
  getUserModel,
  getSessionModel,
  getSecurityAuditEventModel,
  getAuthRateLimitModel,
  getVerificationChallengeModel,
} from '../src/modules/identity/models/index.js';
import { PersistentInterviewFixture } from '../src/modules/interview/controller.js';
import { RuntimeProviderBudgetLedger, type RuntimeProviderBudgetConfig } from '../src/modules/ai/budget/ledger.js';
import { GROQ_ENDPOINT, GROQ_MODEL_ID } from '../src/modules/ai/providers/groqProtocol.js';
import {
  AI_PROCESSING_POLICY,
  ProcessingGrantService,
  getProcessingConsentModel,
} from '../src/modules/auth/privacy/processing-grant.service.js';
import { purgePendingAccount } from '../src/modules/auth/privacy/operator.js';
import { StepUpService } from '../src/modules/auth/step-up/step-up.service.js';
import { createPasswordService } from '../src/modules/auth/password/password.service.js';
import { AuthRateLimitService } from '../src/modules/auth/rate-limit/rate-limit.service.js';
import { OtpChallengeService } from '../src/modules/auth/otp/otp.service.js';
import { SessionKeyring } from '../src/modules/auth/session/index.js';
import type { AccessTokenPayload } from '../src/modules/auth/session/types.js';
import { restrictedQuestion } from '../src/modules/ai/rubrics/restricted.js';
import { loadEnv } from '../src/config/env.js';
import { DurableEvaluationStore } from '../src/modules/evaluation/store.js';
import { EntitlementService } from '../src/modules/entitlements/service.js';

const docker = promisify(execFile);
const localUri = 'mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0';
const onCI = process.env.GITHUB_ACTIONS === 'true' && process.env.CI === 'true';
const enabled = onCI || process.env.RUN_AUTH_REPLICA_TESTS === 'true';
const name = 'roundset-consent-lifecycle-' + randomUUID();
let containerCreated = false;

const p2Policy = { policyId: 'roundset-account-privacy', version: '2026-12-11-v1' };
const config = { role: 'backend_engineer' as const, track: 'node_ts' as const, topic: 'api_design' as const, difficulty: 'EASY' as const, mode: 'TEXT' as const, durationMinutes: 15 as const };
const capabilities = { interview: true, evaluation: true, browserSpeechRecognition: true };

async function waitForMongo(args: string[]): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try { await docker('docker', args, { timeout: 5000 }); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw new Error('Disposable MongoDB did not become ready');
}

function makeQuestionProposal() {
  return restrictedQuestion(config, 0);
}

describe.skipIf(!enabled)('P2/P4/P11 enforceable consent, withdrawal, and account deletion lifecycle', () => {
  let conn: Connection;
  let grantService: ProcessingGrantService;
  let stepUp: StepUpService;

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
    grantService = new ProcessingGrantService(conn);
    await grantService.initialize();

    const env = loadEnv();
    const keyring = new SessionKeyring(env);
    await keyring.initialize();
    const hmacSecret = env.AUTH_CHALLENGE_HMAC_KEY ?? randomUUID();
    stepUp = new StepUpService({
      connection: conn,
      keyring,
      passwords: createPasswordService(),
      hmacSecret,
      rateLimits: new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(conn), hmacSecret }),
      otp: new OtpChallengeService({ challengeModel: getVerificationChallengeModel(conn), hmacSecret }),
      emailSender: null,
    });
  }, 240000);

  afterAll(async () => {
    try { await conn?.close(); }
    finally {
      if (containerCreated) await docker('docker', ['rm', '-f', '-v', name], { timeout: 15000 });
    }
  }, 30000);

  async function seedUser(consentAudit = true) {
    const now = new Date();
    const user = await getUserModel(conn).create({
      emailNormalized: randomUUID() + '@example.test',
      emailVerifiedAt: now,
      displayName: 'Consent Lifecycle Candidate',
      consentVersion: p2Policy.version,
      consentAt: now,
    });
    if (consentAudit) {
      await getSecurityAuditEventModel(conn).create({
        eventId: randomUUID(),
        eventType: 'CONSENT_ACCEPTED',
        targetId: String(user._id),
        requestId: randomUUID(),
        outcome: 'SUCCESS',
        at: now,
        metadata: { userId: String(user._id), policyId: p2Policy.policyId, consentVersion: p2Policy.version, consentAt: now },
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
    const claims: AccessTokenPayload = {
      sub: String(user._id),
      sid,
      epoch: user.sessionEpoch,
      exp: Math.floor(now.getTime() / 1000) + 3600,
    };
    return { user, sid, claims };
  }

  async function setupController(transport: (body: string, signal: AbortSignal) => Promise<Response>) {
    const accountId = 'consent-acct-' + randomUUID().slice(0, 8);
    const policyRevision = 'policy-rev-1';
    const now = Date.now();
    const budget: RuntimeProviderBudgetConfig = {
      budget: {
        provider: 'GROQ',
        accountId,
        policyVersion: policyRevision,
        limits: {
          rpm: 20, tpm: 250_000, rpd: 100, tpd: 1_000_000, concurrency: 4,
          syntheticRpm: 20, syntheticTpm: 100_000, syntheticRpd: 100, syntheticTpd: 1_000_000,
          syntheticConcurrency: 4, maxLeaseMs: 90_000, maxPermitMs: 30_000,
        },
      },
      evidence: {
        accountId,
        policyVersion: policyRevision,
        modelId: GROQ_MODEL_ID,
        evidenceReference: 'consent-lifecycle-test',
        freeTierVerified: true,
        sharedAccountLimitsVerified: true,
        paidInferenceDisabled: true,
        syntheticApproved: true,
        verifiedAt: now - 1,
        validUntil: now + 3_600_000,
      },
    };
    const ledger = await RuntimeProviderBudgetLedger.createReplicaFixture(conn, budget, () => Date.now());
    const rawConfig = {
      protocol: {
        provider: 'GROQ',
        modelId: GROQ_MODEL_ID,
        timeoutMs: 30_000,
        maxRequestBytes: 8192,
        maxResponseBytes: 8192,
        maxOutputTokens: 512,
      },
      endpoint: GROQ_ENDPOINT,
      verifiedInputOverheadTokens: 100,
      providerPolicyRevision: policyRevision,
      p2Consent: p2Policy,
    };
    return PersistentInterviewFixture.createConsentReplicaFixture(conn, p2Policy, ledger, rawConfig, transport);
  }

  it('rejects provider dispatch with no AI consent or browser-speech-only consent, and allows AI-only consent', async () => {
    const transport = vi.fn(async () => new Response(JSON.stringify({
      model: GROQ_MODEL_ID,
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(makeQuestionProposal()) } }],
      usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
    })));
    const ctrl = await setupController(transport);

    // 1. Account privacy consent alone -> grant shows all false, start() refuses without calling transport.
    const u1 = await seedUser(true);
    const g1 = await grantService.getProcessingGrant(u1.claims, p2Policy, capabilities);
    expect(g1.availability).toEqual({ interview: false, evaluation: false, browserSpeechRecognition: false });
    const created1 = await ctrl.create({ claims: u1.claims, key: randomUUID() }, config);
    const ready1 = await ctrl.preflight({ claims: u1.claims, key: randomUUID() }, created1.interview.interviewId, { expectedVersion: created1.interview.version });
    await expect(ctrl.start({ claims: u1.claims, key: randomUUID() }, ready1.interview.interviewId, { expectedVersion: ready1.interview.version })).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();

    // 2. Browser-speech-only consent -> browserSpeechRecognition true, AI interview still refused.
    const gSpeech = await grantService.updateProcessingConsent(u1.claims, p2Policy, capabilities, { scope: 'BROWSER_SPEECH', action: 'ACCEPT' }, randomUUID());
    expect(gSpeech.availability).toEqual({ interview: false, evaluation: false, browserSpeechRecognition: true });
    await expect(ctrl.start({ claims: u1.claims, key: randomUUID() }, ready1.interview.interviewId, { expectedVersion: ready1.interview.version })).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();

    // 3. AI-only consent -> interview & evaluation true, browserSpeechRecognition false, start() dispatches once.
    const u2 = await seedUser(true);
    const gAi = await grantService.updateProcessingConsent(u2.claims, p2Policy, capabilities, {
      scope: 'AI_PROCESSING', action: 'ACCEPT', policyId: AI_PROCESSING_POLICY.policyId, policyVersion: AI_PROCESSING_POLICY.version,
    }, randomUUID());
    expect(gAi.availability).toEqual({ interview: true, evaluation: true, browserSpeechRecognition: false });
    const created2 = await ctrl.create({ claims: u2.claims, key: randomUUID() }, config);
    const ready2 = await ctrl.preflight({ claims: u2.claims, key: randomUUID() }, created2.interview.interviewId, { expectedVersion: created2.interview.version });
    const started2 = await ctrl.start({ claims: u2.claims, key: randomUUID() }, ready2.interview.interviewId, { expectedVersion: ready2.interview.version });
    expect(started2.interview.status).toBe('ACTIVE');
    expect(started2.interview.currentQuestion).not.toBeNull();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('prevents stale publication when AI consent is withdrawn during an in-flight provider response', async () => {
    const u = await seedUser(true);
    await grantService.updateProcessingConsent(u.claims, p2Policy, capabilities, {
      scope: 'AI_PROCESSING', action: 'ACCEPT', policyId: AI_PROCESSING_POLICY.policyId, policyVersion: AI_PROCESSING_POLICY.version,
    }, randomUUID());

    const transport = vi.fn(async () => {
      // Withdraw consent while the provider HTTP call is in flight.
      await grantService.updateProcessingConsent(u.claims, p2Policy, capabilities, { scope: 'AI_PROCESSING', action: 'WITHDRAW' }, randomUUID());
      return new Response(JSON.stringify({
        model: GROQ_MODEL_ID,
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(makeQuestionProposal()) } }],
        usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
      }));
    });
    const ctrl = await setupController(transport);
    const created = await ctrl.create({ claims: u.claims, key: randomUUID() }, config);
    const ready = await ctrl.preflight({ claims: u.claims, key: randomUUID() }, created.interview.interviewId, { expectedVersion: created.interview.version });

    await expect(ctrl.start({ claims: u.claims, key: randomUUID() }, ready.interview.interviewId, { expectedVersion: ready.interview.version })).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);

    // Confirm Q1 was NOT published and interview remains in READY without currentQuestion.
    const snap = await ctrl.get(u.claims, created.interview.interviewId);
    expect(snap.currentQuestion).toBeNull();
    expect(snap.status).toBe('READY');
  });

  it('handles concurrent/duplicate consent mutations and keeps previously committed reads available when processing is unavailable', async () => {
    const u = await seedUser(true);
    const [r1, r2] = await Promise.all([
      grantService.updateProcessingConsent(u.claims, p2Policy, capabilities, {
        scope: 'AI_PROCESSING', action: 'ACCEPT', policyId: AI_PROCESSING_POLICY.policyId, policyVersion: AI_PROCESSING_POLICY.version,
      }, randomUUID()),
      grantService.updateProcessingConsent(u.claims, p2Policy, capabilities, {
        scope: 'AI_PROCESSING', action: 'ACCEPT', policyId: AI_PROCESSING_POLICY.policyId, policyVersion: AI_PROCESSING_POLICY.version,
      }, randomUUID()),
    ]);
    expect(r1.availability.interview).toBe(true);
    expect(r2.availability.interview).toBe(true);

    // Production read-only controller (no active provider runtime) still allows reading committed snapshots
    // while refusing new interview creation.
    const transport = vi.fn(async () => new Response(JSON.stringify({
      model: GROQ_MODEL_ID,
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(makeQuestionProposal()) } }],
      usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
    })));
    const ctrl = await setupController(transport);
    const created = await ctrl.create({ claims: u.claims, key: randomUUID() }, config);

    const quota = new EntitlementService(conn);
    await quota.initialize();
    const evalStore = await DurableEvaluationStore.createReplicaFixture(conn);
    const prodReadOnly = await PersistentInterviewFixture.createProduction(conn, p2Policy, quota, evalStore);
    await expect(prodReadOnly.create({ claims: u.claims, key: randomUUID() }, config)).rejects.toThrow();
    const readSnap = await prodReadOnly.get(u.claims, created.interview.interviewId);
    expect(readSnap.interviewId).toBe(created.interview.interviewId);
  });

  it('exports consent history, purges processingConsents on account deletion with owner isolation, and preserves audit trail', async () => {
    const target = await seedUser(true);
    const other = await seedUser(true);

    await grantService.updateProcessingConsent(target.claims, p2Policy, capabilities, {
      scope: 'AI_PROCESSING', action: 'ACCEPT', policyId: AI_PROCESSING_POLICY.policyId, policyVersion: AI_PROCESSING_POLICY.version,
    }, randomUUID());
    await grantService.updateProcessingConsent(target.claims, p2Policy, capabilities, { scope: 'BROWSER_SPEECH', action: 'ACCEPT' }, randomUUID());
    await grantService.updateProcessingConsent(other.claims, p2Policy, capabilities, {
      scope: 'AI_PROCESSING', action: 'ACCEPT', policyId: AI_PROCESSING_POLICY.policyId, policyVersion: AI_PROCESSING_POLICY.version,
    }, randomUUID());

    // Account export includes both P2 and AI_PROCESSING CONSENT_ACCEPTED receipts for target only.
    const exported = await stepUp.exportData(target.claims, '127.0.0.1');
    expect(exported.consentHistory.some(c => c.policyId === AI_PROCESSING_POLICY.policyId)).toBe(true);
    expect(exported.consentHistory.every(c => c.userId === target.claims.sub)).toBe(true);

    // Move target account to PENDING_DELETION and revoke active sessions (simulating deleteAccount transition).
    await getSessionModel(conn).updateMany({ userId: target.user._id }, { $set: { status: 'REVOKED' } }).exec();
    await getUserModel(conn).updateOne({ _id: target.user._id }, { $set: { accountStatus: 'PENDING_DELETION' } }).exec();

    // Purge succeeds (does not get stuck on processingConsents) and is idempotent on retry.
    await purgePendingAccount(conn, target.claims.sub);
    await purgePendingAccount(conn, target.claims.sub);

    // Target's processingConsents row is deleted; other user's row is untouched; audit events remain preserved.
    expect(await getProcessingConsentModel(conn).findOne({ userId: target.user._id }).exec()).toBeNull();
    expect(await getProcessingConsentModel(conn).findOne({ userId: other.user._id }).exec()).not.toBeNull();
    const auditCount = await getSecurityAuditEventModel(conn).countDocuments({ targetId: target.claims.sub, eventType: 'ACCOUNT_PURGED' }).exec();
    expect(auditCount).toBe(1);
  });
});
