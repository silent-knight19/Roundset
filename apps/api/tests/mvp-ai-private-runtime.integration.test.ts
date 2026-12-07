import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import mongoose, { type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runAuthTransaction } from '../src/modules/auth/transaction.js';
import { ensureIdentityIndexes, getUserModel, getSessionModel, getSecurityAuditEventModel } from '../src/modules/identity/models/index.js';
import type { AccessTokenPayload } from '../src/modules/auth/session/types.js';
import { InterviewStore } from '../src/modules/interview/store.js';
import type { InterviewRecord } from '../src/modules/interview/storageSchemas.js';
import { RuntimeProviderBudgetLedger, type RuntimeProviderBudgetConfig } from '../src/modules/ai/budget/ledger.js';
import { PrivateGroqQuestionRuntime, type PrivateQuestionPorts } from '../src/modules/ai/providers/privateGroqRuntime.js';
import { DeterministicFakeSourceResolver } from '../src/modules/ai/provenance.js';
import type { SourceDescriptor } from '../src/modules/ai/contracts.js';
import { allocateRestrictedPlan, restrictedQuestion, restrictedMainTemplate } from '../src/modules/ai/rubrics/restricted.js';
import { serializeCanonicalCandidateConfig, serializeCanonicalPromptContext } from '../src/modules/ai/prompts/builders.js';
import { GROQ_ENDPOINT, GROQ_MODEL_ID } from '../src/modules/ai/providers/groqProtocol.js';

const exec = promisify(execFile);
const ci = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === 'silent-knight19/Roundset';
const local = process.env.RUN_PRIVATE_AI_REPLICA_TESTS === 'true';
const port = 27121;
const name = 'roundset-private-ai-' + randomUUID();
const uri = 'mongodb://127.0.0.1:' + port + '/roundset_test?replicaSet=rs0';
const docker = (...args: string[]) => exec('docker', args, { timeout: 90000 });
let conn: Connection; let other: Connection; let store: InterviewStore; let owns = false;
const required = { policyId: 'private-runtime-fixture', version: 'v1' };
const policyRevision = 'fixture-policy';
const runtimeConfig = { protocol: { provider: 'GROQ', modelId: GROQ_MODEL_ID, timeoutMs: 30000,
  maxRequestBytes: 8192, maxResponseBytes: 8192, maxOutputTokens: 512 }, endpoint: GROQ_ENDPOINT,
  verifiedInputOverheadTokens: 100, providerPolicyRevision: policyRevision, p2Consent: required };
async function waitMongo(command: string) {
  for (let i = 0; i < 40; i++) {
    try { await docker('exec', name, 'mongosh', '--port', String(port), '--quiet', '--eval', command); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 1000)); }
  }
  throw Error('Disposable private AI replica set unavailable');
}
function budgetConfig(rpm = 10): RuntimeProviderBudgetConfig {
  const now = Date.now(), accountId = randomUUID();
  return { budget: { provider: 'GROQ', accountId, policyVersion: policyRevision,
    limits: { rpm, tpm: 100000, rpd: 100, tpd: 1000000, concurrency: 4,
      syntheticRpm: rpm, syntheticTpm: 100000, syntheticRpd: 100, syntheticTpd: 1000000,
      syntheticConcurrency: 4, maxLeaseMs: 90000, maxPermitMs: 30000 } },
    evidence: { accountId, policyVersion: policyRevision, modelId: GROQ_MODEL_ID, evidenceReference: 'fixture-only',
      freeTierVerified: true, sharedAccountLimitsVerified: true, paidInferenceDisabled: true, syntheticApproved: true,
      verifiedAt: now - 1, validUntil: now + 3600000 } };
}
describe.skipIf(!ci && !local)('actual P2 + interview + budget private-runtime composition (isolated)', () => {
  beforeAll(async () => {
    if (ci) {
      await docker('run', '--rm', '-d', '--name', name, '-p', '127.0.0.1:' + port + ':' + port,
        'mongo:8.0', '--port', String(port), '--replSet', 'rs0', '--bind_ip_all');
      owns = true;
      await waitMongo('quit(db.adminCommand({ping:1}).ok === 1 ? 0 : 1)');
      await docker('exec', name, 'mongosh', '--port', String(port), '--quiet', '--eval',
        'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:' + port + '"}]})');
      await waitMongo('quit(db.hello().isWritablePrimary ? 0 : 1)');
    }
    conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
    other = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
    await ensureIdentityIndexes(conn);
    store = new InterviewStore(conn); await store.initialize();
  }, 180000);
  afterAll(async () => {
    try { await Promise.all([conn?.close(), other?.close()]); }
    finally { if (owns) await docker('rm', '-f', name); }
  }, 30000);

  async function setup(rpm = 10) {
    const now = new Date();
    const user = await getUserModel(conn).create({ emailNormalized: randomUUID() + '@example.test',
      emailVerifiedAt: now, displayName: 'Synthetic fixture', consentVersion: required.version, consentAt: now });
    const session = await getSessionModel(conn).create({ sessionId: randomUUID(), userId: user._id,
      epochAtIssue: user.sessionEpoch, lastUsedAt: now, idleExpiresAt: new Date(now.getTime() + 120000),
      absoluteExpiresAt: new Date(now.getTime() + 240000), currentRefreshDigest: randomUUID() });
    await getSecurityAuditEventModel(conn).create({ eventId: randomUUID(), eventType: 'CONSENT_ACCEPTED',
      targetId: String(user._id), requestId: randomUUID(), outcome: 'SUCCESS', at: now,
      metadata: { userId: String(user._id), policyId: required.policyId, consentVersion: required.version, consentAt: now } });
    const claims: AccessTokenPayload = { sub: String(user._id), sid: session.sessionId, epoch: user.sessionEpoch,
      exp: Math.floor(Date.now() / 1000) + 120, iat: 0, jti: randomUUID(), iss: 'test', aud: 'test' };
    const row: InterviewRecord = { userId: user._id, interviewId: randomUUID(),
      config: { role: 'backend_engineer', track: 'node_ts', topic: 'api_design', difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: 15 },
      planSnapshot: null, reservationId: randomUUID(), periodKey: '2026-12@Asia/Kolkata',
      periodEndAt: new Date(now.getTime() + 600000), slotActive: true, status: 'PREFLIGHT', createdAt: now,
      reservationExpiresAt: new Date(now.getTime() + 300000), readyExpiresAt: null,
      startedAt: null, effectiveDeadlineAt: null, hardExpiryAt: null, stateVersion: 0, publicSequence: 0,
      generationEpoch: 0, mainQuestions: 0, followUps: 0, finalizedAnswers: 0, attemptsUsedTotal: 0,
      generationNeeded: null, claim: null, currentQuestionId: null };
    const operationId = randomUUID(), nonce = randomUUID();
    const ready: InterviewRecord = { ...row, status: 'READY', readyExpiresAt: new Date(now.getTime() + 180000),
      stateVersion: 1, publicSequence: 1, generationEpoch: 1,
      generationNeeded: { operationId, closedTurnId: null, slotVersion: 1, purpose: 'START_BUNDLE' },
      claim: { nonce, leaseUntil: new Date(now.getTime() + 60000), deadlineAt: new Date(now.getTime() + 90000) } };
    await runAuthTransaction(conn, async tx => { await store.insert(row, tx); await store.replace(row, ready, tx); });
    const c = budgetConfig(rpm); const ledger = await RuntimeProviderBudgetLedger.createReplicaFixture(conn, c);
    const resolver = new DeterministicFakeSourceResolver();
    const templateDescriptor: SourceDescriptor = { ref: 'template', kind: 'TRUSTED_TEMPLATE', inheritedClasses: [],
      ancestorRefs: [], scope: { type: 'SERVER_TEMPLATE', templateId: 'template', templateVersion: 'v1' } };
    resolver.registerServerTemplate({ templateId: 'template', templateVersion: 'v1', content: restrictedMainTemplate(row.config, 0) });
    const source = (recordId: string, content: string): SourceDescriptor => {
      resolver.registerUserInterviewSource({ userId: claims.sub, interviewId: row.interviewId, recordId,
        recordVersion: 'v1', kind: 'CANDIDATE_CONFIGURATION', ancestorRefs: [], content });
      return { ref: recordId, kind: 'CANDIDATE_CONFIGURATION', inheritedClasses: ['USER_TRANSCRIPT'], ancestorRefs: [],
        scope: { type: 'USER_INTERVIEW', userId: claims.sub, interviewId: row.interviewId, recordId, recordVersion: 'v1' } };
    };
    const plan = allocateRestrictedPlan(row.config), slot = plan.slots[0]!;
    const candidateConfigDescriptor = source('config', serializeCanonicalCandidateConfig({ ...row.config, competency: slot.competency }));
    const slotContextDescriptor = source('slot', serializeCanonicalPromptContext({ assignedSlot: slot, usedSlotIds: [],
      usedTopicIds: [], usedCompetencyIds: [], difficultyHint: 'MAINTAIN' }));
    let withdrawn = false;
    const ports: PrivateQuestionPorts = {
      loadClaim: store.loadClaim, fenceInterviewClaim: store.fenceInterviewClaim,
      // Provider-specific consent persistence is not yet available. This is an
      // explicit isolated fixture, not a production consent implementation.
      async fenceProviderAuthority(c) {
        return { userId: c.sub, sessionId: c.sid, sessionEpoch: c.epoch, accountActive: true, sessionActive: true,
          tokenExpiresAt: c.exp * 1000, sessionExpiresAt: session.idleExpiresAt.getTime(),
          providerConsent: { provider: 'GROQ', modelId: GROQ_MODEL_ID, policyRevision, consentRevision: 'fixture-v1',
            allowedClasses: ['USER_TRANSCRIPT'], withdrawn } };
      },
      async loadGenerationSources(claim, _metadata, tx) {
        const current = await store.get(claim.userId, claim.interviewId, tx);
        return { kind: 'QUESTION', history: { config: current.config, mainQuestions: [], followUps: [],
          finalizedAnswers: current.finalizedAnswers, attemptsUsedTotal: current.attemptsUsedTotal },
          input: { templateDescriptor, candidateConfigDescriptor, slotContextDescriptor }, resolver };
      },
      async loadSourceResolver() { return resolver; },
      async fenceCurrentClaim(expected, tx) {
        const current = await store.get(expected.userId, expected.interviewId, tx);
        if (current.stateVersion !== expected.stateVersion) throw Error('stale fixture claim');
        await store.replace(current, { ...current, stateVersion: current.stateVersion + 1 }, tx);
        return { ...expected, stateVersion: expected.stateVersion + 1 };
      },
      async publishQuestion(expected, result, tx) {
        const current = await store.get(expected.userId, expected.interviewId, tx);
        if (current.stateVersion !== expected.stateVersion) throw Error('stale fixture publication');
        const at = new Date(), questionId = randomUUID(), turnId = randomUUID();
        // Storage-only publication fixture. No P3 credit mutation or production
        // controller claim is asserted; InterviewStore accepts only MOCK writes.
        await store.replace(current, { ...current, status: 'ACTIVE', planSnapshot: plan, startedAt: at,
          effectiveDeadlineAt: new Date(at.getTime() + 900000), hardExpiryAt: new Date(at.getTime() + 900000),
          stateVersion: current.stateVersion + 1, publicSequence: current.publicSequence + 1,
          mainQuestions: 1, currentQuestionId: questionId, generationNeeded: null, claim: null }, tx);
        await store.appendQuestion({ userId: row.userId, interviewId: row.interviewId, questionId, turnId,
          operationId, proposal: result.proposal, provider: 'MOCK', modelId: 'test-only', version: 1, createdAt: at }, tx);
      },
    };
    const response = () => new Response(JSON.stringify({ model: GROQ_MODEL_ID, choices: [{ finish_reason: 'stop',
      message: { content: JSON.stringify(restrictedQuestion(row.config, 0)) } }],
      usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } }));
    const transport = vi.fn(async () => response());
    const runtime = PrivateGroqQuestionRuntime.createReplicaFixture(conn, ledger, ports, runtimeConfig, transport);
    const command = { interviewId: row.interviewId, operationId, generationEpoch: 1, claimNonce: nonce, expectedStateVersion: 1 };
    return { row, claims, ledger, c, ports, runtime, command, transport, response, user,
      withdraw: () => { withdrawn = true; }, read: () => runAuthTransaction(conn, tx => store.get(claims.sub, row.interviewId, tx)) };
  }
  it('commits real P2 and interview write fences with budget, then publishes only after one-use send', async () => {
    const f = await setup();
    f.transport.mockImplementationOnce(async () => {
      expect(await f.read()).toMatchObject({ stateVersion: 3, attemptsUsedTotal: 1, publicSequence: 1 });
      expect(await conn.db!.collection('generationAttempts').countDocuments({ accountId: f.c.budget.accountId, state: 'SEND_CLAIMED' })).toBe(1);
      return f.response();
    });
    await f.runtime.generateAndPublish(f.claims, f.command);
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(await f.read()).toMatchObject({ status: 'ACTIVE', stateVersion: 4, attemptsUsedTotal: 1, publicSequence: 2 });
    expect(await conn.db!.collection('providerUsage').countDocuments({ accountId: f.c.budget.accountId })).toBe(1);
    await expect(f.runtime.generateAndPublish(f.claims, f.command)).rejects.toThrow();
    expect(f.transport).toHaveBeenCalledTimes(1);
  }, 30000);
  it('budget rejection rolls back real P2 user/session and interview attempt writes', async () => {
    const f = await setup(1);
    const now = Date.now();
    await f.ledger.admit(async () => ({ attemptId: randomUUID(), operationId: randomUUID(), attemptNo: 1,
      interviewId: randomUUID(), generationEpoch: 1, claimNonce: randomUUID(), stateVersion: 1,
      requestIdentity: 'a'.repeat(32), dataClasses: ['SYNTHETIC'], inputTokenUpperBound: 100,
      maxOutputTokens: 100, deadlineAt: now + 60000 }));
    const before = await getUserModel(conn).findById(f.user._id).orFail();
    const session = await getSessionModel(conn).findOne({ sessionId: f.claims.sid }).orFail();
    await expect(f.runtime.generateAndPublish(f.claims, f.command)).rejects.toThrow();
    expect(await f.read()).toMatchObject({ attemptsUsedTotal: 0, stateVersion: 1 });
    expect((await getUserModel(conn).findById(f.user._id).orFail()).updatedAt).toEqual(before.updatedAt);
    expect((await getSessionModel(conn).findOne({ sessionId: f.claims.sid }).orFail()).lastUsedAt).toEqual(session.lastUsedAt);
    expect(f.transport).not.toHaveBeenCalled();
  }, 30000);
  it.each(['revoked', 'withdrawn', 'stale'] as const)('rejects %s before send claim and never invokes transport', async kind => {
    const f = await setup();
    const claim = f.ledger.claimPrivateSend.bind(f.ledger);
    const spy = vi.spyOn(f.ledger, 'claimPrivateSend').mockImplementationOnce(async (permit, fence) => {
      if (kind === 'revoked') await getSessionModel(other).updateOne({ sessionId: f.claims.sid }, { $set: { status: 'REVOKED' } });
      else if (kind === 'withdrawn') f.withdraw();
      else await runAuthTransaction(conn, async tx => {
        const row = await store.get(f.claims.sub, f.row.interviewId, tx);
        await store.replace(row, { ...row, stateVersion: row.stateVersion + 1 }, tx);
      });
      return claim(permit, fence);
    });
    try { await expect(f.runtime.generateAndPublish(f.claims, f.command)).rejects.toThrow(); }
    finally { spy.mockRestore(); }
    expect(f.transport).not.toHaveBeenCalled();
    expect(await conn.db!.collection('generationAttempts').countDocuments({ accountId: f.c.budget.accountId, state: 'CANCELLED_BEFORE_SEND' })).toBe(1);
    expect(await f.read()).toMatchObject({ attemptsUsedTotal: 1, status: 'READY' });
  }, 30000);
  it('rejects publication after actual P2 deletion and retains known usage', async () => {
    const f = await setup();
    f.transport.mockImplementationOnce(async () => {
      await getUserModel(other).updateOne({ _id: f.user._id }, { $set: { accountStatus: 'PENDING_DELETION' } });
      return f.response();
    });
    await expect(f.runtime.generateAndPublish(f.claims, f.command)).rejects.toThrow();
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(await f.read()).toMatchObject({ status: 'READY', stateVersion: 3, attemptsUsedTotal: 1 });
    expect(await conn.db!.collection('providerUsage').countDocuments({ accountId: f.c.budget.accountId })).toBe(1);
    expect(await conn.db!.collection('questions').countDocuments({ interviewId: f.row.interviewId })).toBe(0);
  }, 30000);
  it('serializes concurrent last generation attempt and rejects stale owner/command', async () => {
    const f = await setup();
    const stranger = await setup();
    await expect(f.runtime.generateAndPublish(stranger.claims, f.command)).rejects.toThrow();
    for (let i = 0; i < 4; i++) await runAuthTransaction(conn, async tx => {
      const claim = await store.loadClaim(f.claims.sub, f.row.interviewId, f.command.operationId, tx);
      await store.fenceInterviewClaim(claim, tx);
    });
    const command = { ...f.command, expectedStateVersion: 5 };
    const both = await Promise.allSettled([f.runtime.generateAndPublish(f.claims, command), f.runtime.generateAndPublish(f.claims, command)]);
    expect(both.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(await f.read()).toMatchObject({ attemptsUsedTotal: 5, status: 'ACTIVE' });
  }, 30000);
  it('rejects runtime activation in CI and copied private permit', async () => {
    const f = await setup();
    expect(() => PrivateGroqQuestionRuntime.create(conn, f.ledger, f.ports, runtimeConfig, {})).toThrow();
    const now = Date.now(), permit = await f.ledger.admit(async () => ({ attemptId: randomUUID(),
      operationId: randomUUID(), attemptNo: 1, interviewId: f.row.interviewId, generationEpoch: 1,
      claimNonce: f.command.claimNonce, stateVersion: 1, requestIdentity: 'b'.repeat(32),
      dataClasses: ['USER_TRANSCRIPT'], inputTokenUpperBound: 100, maxOutputTokens: 100, deadlineAt: now + 60000 }));
    const fence = vi.fn(async () => undefined);
    await expect(f.ledger.claimPrivateSend({ ...permit }, fence)).rejects.toThrow();
    expect(fence).not.toHaveBeenCalled();
    await f.ledger.cancelBeforeSend(permit);
  }, 30000);
});
