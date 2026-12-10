import { randomUUID } from 'node:crypto';
import type { ClientSession, Connection } from 'mongoose';
import { INTERVIEW_MVP_POLICY as P, EvaluateInterviewResponseDataSchema, EvaluateInterviewPendingResponseDataSchema,
  FreeInterviewResultDataSchema, type EvaluateInterviewResponse, type EvaluateInterviewPendingResponse,
  type GetInterviewResponse, type FreeInterviewResultData } from '@roundset/contracts';
import type { EvaluationBoundary, InterviewCommandContext } from '../interview/boundary.js';
import { InterviewBoundaryError } from '../interview/boundary.js';
import { runAuthTransaction } from '../auth/transaction.js';
import { runAiTransaction } from '../ai/transaction.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../auth/authorizationFence.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import type { RuntimeProviderBudgetLedger, BudgetPermit, PrivateSendFenceReceipt } from '../ai/budget/ledger.js';
import { resolvePrivateAdmissionProof, type CompletedEvaluationClaimSnapshot, type PrivateAuthoritySnapshot,
  type PrivateAdmissionProof } from '../ai/privateAdmission.js';
import type { AuthoritativeSourceResolver } from '../ai/provenance.js';
import type { GenerationIntent } from '../ai/contracts.js';
import { GROQ_MODEL_ID, type GroqProtocolConfig } from '../ai/providers/groqProtocol.js';
import { prepareGroupedEvaluation, parseGroupedEvaluationInput, groupedEvidenceSufficient, type ValidatedGroupedEvaluation } from './grouped.js';
import { DurableEvaluationStore, type CompletedEvaluationScope, type EvaluationClaimResult } from './store.js';

type Snapshot = GetInterviewResponse['data'];
type ResponseData = EvaluateInterviewResponse['data'] | EvaluateInterviewPendingResponse['data'];
type Sources = Omit<Parameters<typeof prepareGroupedEvaluation>[0], 'authenticatedUserId' | 'metadata' | 'attemptsUsedTotal' | 'now' | 'maxContextBytes'>;
export interface CompletedEvaluationState {
  userId: string; interviewId: string; completedAt: number; stateVersion: number;
  generationEpoch: number; attemptsUsedTotal: number; claim: CompletedEvaluationClaimSnapshot | null;
}
/** Chat 2's authoritative completed interview and immutable history ports.
 * All mutations are actual guarded writes on the authoritative interview row.
 * No duplicate interview or attempt-count store is permitted. */
export interface PrivateEvaluationPorts {
  loadCompleted(userId: string, interviewId: string, session: ClientSession): Promise<CompletedEvaluationState>;
  /** Current P2 read-only authentication and owner/completion check. */
  readCompleted(claims: AccessTokenPayload, interviewId: string, session: ClientSession): Promise<CompletedEvaluationState>;
  projectCompleted(userId: string, interviewId: string, session: ClientSession): Promise<Snapshot>;
  loadEvaluationSources(state: CompletedEvaluationState, session: ClientSession): Promise<Sources & { resolver: AuthoritativeSourceResolver }>;
  loadSourceResolver(userId: string, interviewId: string, intent: GenerationIntent, session: ClientSession): Promise<AuthoritativeSourceResolver>;
  reserveCompletedAttempt(expected: CompletedEvaluationState, scope: CompletedEvaluationScope,
    operationId: string, deadlineAt: number, session: ClientSession): Promise<CompletedEvaluationClaimSnapshot>;
  /** Increments only internal stateVersion; preserves claim and attempt count. */
  fenceCurrentEvaluationClaim(expected: CompletedEvaluationClaimSnapshot, session: ClientSession): Promise<CompletedEvaluationClaimSnapshot>;
  /** Actual CAS: clear completed evaluation claim, or record no-attempt completion.
   * For expiry, require no different operation and never create/reclaim a claim. */
  closeEvaluation(expected: CompletedEvaluationState, operationId: string,
    scope: CompletedEvaluationScope, reason: 'RESULT' | 'NO_ATTEMPT' | 'EXPIRED', session: ClientSession): Promise<void>;
}
type Prepared = ReturnType<typeof prepareGroupedEvaluation>;
interface RuntimeAccess {
  connection: Connection; ledger: RuntimeProviderBudgetLedger; protocol: GroqProtocolConfig;
  inputOverheadTokens: number; policyRevision: string;
  check(): void;
  /** Actual P2 and provider-specific consent write fence, supplied only by the gated private runtime. */
  authorize(claims: AccessTokenPayload, session: ClientSession): Promise<PrivateAuthoritySnapshot>;
  dispatch(permit: BudgetPermit, prepared: Prepared, body: string, cutoff: number,
    fence: (session: ClientSession) => Promise<PrivateSendFenceReceipt>): Promise<ValidatedGroupedEvaluation>;
}
const conflict = () => new InterviewBoundaryError(409, 'INTERVIEW_STATE_CONFLICT');
const unavailable = () => new InterviewBoundaryError(503, 'AI_PROVIDER_UNAVAILABLE');
function scopeOf(claim: CompletedEvaluationClaimSnapshot): CompletedEvaluationScope {
  return { userId: claim.userId, interviewId: claim.interviewId, completedAt: claim.completedAt,
    stateVersion: claim.stateVersion, generationEpoch: claim.generationEpoch, claimNonce: claim.claimNonce };
}
function sameClaim(a: CompletedEvaluationClaimSnapshot, b: CompletedEvaluationClaimSnapshot, delta = 0) {
  return a.userId === b.userId && a.interviewId === b.interviewId && a.completedAt === b.completedAt &&
    a.operationId === b.operationId && a.generationEpoch === b.generationEpoch && a.claimNonce === b.claimNonce &&
    a.stateVersion + delta === b.stateVersion && a.attemptsUsed === b.attemptsUsed &&
    a.leaseUntil === b.leaseUntil && a.deadlineAt === b.deadlineAt && b.status === 'COMPLETED' && b.purpose === 'EVALUATION';
}
function authorizationBinding(proof: PrivateAdmissionProof) {
  return { userId: proof.userId, sessionId: proof.sessionId, sessionEpoch: proof.sessionEpoch,
    consentRevision: proof.consentRevision, policyRevision: proof.policyRevision };
}
function sameProof(a: PrivateAdmissionProof, b: PrivateAdmissionProof) {
  return a.requestIdentity === b.requestIdentity && a.userId === b.userId && a.sessionId === b.sessionId &&
    a.sessionEpoch === b.sessionEpoch && a.consentRevision === b.consentRevision && a.policyRevision === b.policyRevision &&
    a.deadlineAt === b.deadlineAt && a.claimNonce === b.claimNonce && a.generationEpoch === b.generationEpoch;
}
function checkState(state: CompletedEvaluationState, userId: string, interviewId: string) {
  if (state.userId !== userId || state.interviewId !== interviewId || !Number.isSafeInteger(state.completedAt) ||
      state.completedAt > Date.now() || !Number.isSafeInteger(state.stateVersion) || state.stateVersion < 0 ||
      !Number.isSafeInteger(state.generationEpoch) || state.generationEpoch < 0 ||
      !Number.isSafeInteger(state.attemptsUsedTotal) || state.attemptsUsedTotal < 0 || state.attemptsUsedTotal > P.maxProviderAttempts ||
      (state.claim && (state.claim.userId !== userId || state.claim.interviewId !== interviewId ||
        state.claim.completedAt !== state.completedAt || state.claim.stateVersion !== state.stateVersion ||
        state.claim.generationEpoch !== state.generationEpoch || state.claim.attemptsUsed !== state.attemptsUsedTotal ||
        state.claim.status !== 'COMPLETED' || state.claim.purpose !== 'EVALUATION'))) throw conflict();
}
type Work = { claim: CompletedEvaluationClaimSnapshot; prepared: Prepared; proof: PrivateAdmissionProof; body: string; cutoff: number };

/** Provider-independent recovery and read boundary. Compose this at server
 * startup even when no active provider runtime exists. The read port must
 * establish current owner authentication and applicable data-access policy.
 * Expiry is the only write here: real P2 fence + authoritative completed CAS,
 * never provider-specific consent, attempt reservation or remote dispatch. */
export function buildEvaluationRecoveryBoundary(connection: Connection, store: DurableEvaluationStore,
  ports: PrivateEvaluationPorts, requiredConsent: RequiredConsent, active?: EvaluationBoundary): EvaluationBoundary {
  store.assertCompositionConnection(connection);
  const consent = structuredClone(requiredConsent);
  const read = async (claims: AccessTokenPayload, id: string, tx: ClientSession) => {
    const state = await ports.readCompleted(claims, id, tx);
    checkState(state, claims.sub, id);
    return state;
  };
  const project = async (state: CompletedEvaluationState, receipt: Extract<EvaluationClaimResult, { result: unknown }>,
    tx: ClientSession): Promise<ResponseData> => EvaluateInterviewResponseDataSchema.parse({
    operationReceipt: { operationId: receipt.operationId, committedOutcome: receipt.result.status,
      committedAt: new Date(receipt.committedAt).toISOString() },
    interview: await ports.projectCompleted(state.userId, state.interviewId, tx),
    result: receipt.result,
  });
  const recover = (ctx: InterviewCommandContext, id: string, expectedVersion: number) =>
    runAuthTransaction(connection, async tx => {
      let state = await read(ctx.claims, id, tx);
      const lookup = () => store.lookupInTransaction(state.userId, id, state.completedAt, ctx.key, expectedVersion, tx);
      let receipt = await lookup();
      if (!receipt) return null;
      if ('result' in receipt) return project(state, receipt, tx);
      if (Date.now() < receipt.deadlineAt) {
        if (!state.claim || state.claim.operationId !== receipt.operationId) throw conflict();
        return EvaluateInterviewPendingResponseDataSchema.parse({
          operationId: receipt.operationId, generationStatus: 'PENDING',
          interview: await ports.projectCompleted(state.userId, id, tx), pollAfter: 1,
        });
      }
      // A read snapshot alone is not sufficient for expiry publication.
      await fenceAuthorizedMutation(connection, ctx.claims, tx, consent);
      state = await read(ctx.claims, id, tx);
      receipt = await lookup();
      if (!receipt) throw conflict();
      if ('result' in receipt) return project(state, receipt, tx);
      if (Date.now() < receipt.deadlineAt || (state.claim && state.claim.operationId !== receipt.operationId)) throw conflict();
      const scope = state.claim ? scopeOf(state.claim) : {
        userId: state.userId, interviewId: id, completedAt: state.completedAt, stateVersion: state.stateVersion,
        generationEpoch: state.generationEpoch + 1, claimNonce: randomUUID(),
      };
      await ports.closeEvaluation(state, receipt.operationId, scope, 'EXPIRED', tx);
      await store.expirePendingInTransaction(state.userId, id, state.completedAt, receipt.operationId, tx);
      const committed = await lookup();
      if (!committed || !('result' in committed)) throw conflict();
      return project(state, committed, tx);
    });
  return {
    async evaluate(rawCtx, id, input) {
      const ctx = structuredClone(rawCtx), expectedVersion = input.expectedVersion;
      const prior = await recover(ctx, id, expectedVersion);
      if (prior) return prior;
      if (!active) throw unavailable();
      try {
        return await active.evaluate(ctx, id, { expectedVersion });
      } catch (error) {
        // An ambiguous commit or outage racing a successful publication can
        // be reconciled by read; never re-enter the provider admission path.
        const committed = await recover(ctx, id, expectedVersion);
        if (committed) return committed;
        throw error;
      }
    },
    result(claims, id) {
      return runAuthTransaction(connection, async tx => {
        const state = await read(claims, id, tx);
        return FreeInterviewResultDataSchema.parse(await store.resultForOwner(state.userId, id, tx));
      });
    },
  };
}

/** Internal factory used by PrivateGroqQuestionRuntime.evaluationBoundary.
 * No exported fetch or generic egress capability. GET is read-only and
 * mutations compose the exact existing shared runtime admission. */
export function buildEvaluationBoundary(store: DurableEvaluationStore, ports: PrivateEvaluationPorts, access: RuntimeAccess): EvaluationBoundary {
  store.assertCompositionConnection(access.connection);
  const load = async (claims: AccessTokenPayload, id: string, tx: ClientSession) => {
    const state = await ports.loadCompleted(claims.sub, id, tx);
    checkState(state, claims.sub, id); return state;
  };
  const committed = async (state: CompletedEvaluationState, scope: CompletedEvaluationScope,
    ctx: InterviewCommandContext, expectedVersion: number, tx: ClientSession): Promise<ResponseData> => {
    const receipt = await store.claimInTransaction(scope, ctx.key, expectedVersion, tx);
    if (!('result' in receipt)) throw conflict();
    return projectReceipt(state, receipt, tx);
  };
  const projectReceipt = async (state: CompletedEvaluationState, receipt: Extract<EvaluationClaimResult, { result: unknown }>,
    tx: ClientSession): Promise<ResponseData> => EvaluateInterviewResponseDataSchema.parse({
    operationReceipt: { operationId: receipt.operationId, committedOutcome: receipt.result.status,
      committedAt: new Date(receipt.committedAt).toISOString() },
    interview: await ports.projectCompleted(state.userId, state.interviewId, tx),
    result: receipt.result,
  });
  return {
    async evaluate(rawCtx, interviewId, input) {
      access.check();
      const ctx = structuredClone(rawCtx), expectedVersion = input.expectedVersion;
      const attemptId = randomUUID(), newNonce = randomUUID();
      let work: Work | undefined;
      const admitted = await access.ledger.admitOrReturn<ResponseData>(async tx => {
        const authority = await access.authorize(ctx.claims, tx);
        const state = await load(ctx.claims, interviewId, tx);
        const scope: CompletedEvaluationScope = state.claim ? scopeOf(state.claim) : {
          userId: state.userId, interviewId, completedAt: state.completedAt, stateVersion: state.stateVersion,
          generationEpoch: state.generationEpoch + 1, claimNonce: newNonce,
        };
        const receipt = await store.claimInTransaction(scope, ctx.key, expectedVersion, tx);
        if ('result' in receipt) {
          if (receipt.kind === 'COMMITTED') {
            if (state.claim) throw conflict();
            await ports.closeEvaluation(state, receipt.operationId, scope, 'NO_ATTEMPT', tx);
          }
          return { kind: 'NO_DISPATCH', value: await projectReceipt(state, receipt, tx) };
        }
        if (receipt.kind === 'PENDING') {
          if (Date.now() >= receipt.deadlineAt) {
            if (state.claim && state.claim.operationId !== receipt.operationId) throw conflict();
            await ports.closeEvaluation(state, receipt.operationId, scope, 'EXPIRED', tx);
            await store.expirePendingInTransaction(state.userId, interviewId, state.completedAt, receipt.operationId, tx);
            return { kind: 'NO_DISPATCH', value: await committed(state, scope, ctx, expectedVersion, tx) };
          }
          if (!state.claim || state.claim.operationId !== receipt.operationId) throw conflict();
          return { kind: 'NO_DISPATCH', value: EvaluateInterviewPendingResponseDataSchema.parse({
            operationId: receipt.operationId, generationStatus: 'PENDING',
            interview: await ports.projectCompleted(state.userId, interviewId, tx), pollAfter: 1,
          }) };
        }
        if (state.claim) throw conflict();
        const source = await ports.loadEvaluationSources(state, tx);
        const grouped = parseGroupedEvaluationInput(source.snapshot);
        if (grouped.interviewId !== interviewId || grouped.completedAt !== state.completedAt) throw conflict();
        const enough = groupedEvidenceSufficient(grouped);
        if (!enough || state.attemptsUsedTotal >= P.maxProviderAttempts) {
          const result = { status: enough ? 'UNAVAILABLE' : 'INSUFFICIENT_EVIDENCE', overallScore: null };
          if (!await store.publishInTransaction(scope, receipt.operationId, result, tx)) throw conflict();
          await ports.closeEvaluation(state, receipt.operationId, scope, 'NO_ATTEMPT', tx);
          return { kind: 'NO_DISPATCH', value: await committed(state, scope, ctx, expectedVersion, tx) };
        }
        const now = Date.now(), cutoff = Math.min(receipt.deadlineAt, now + access.protocol.timeoutMs);
        const templateScope = source.templateDescriptor.scope;
        if (templateScope.type !== 'SERVER_TEMPLATE' || (!access.ledger.fixtureOnly && templateScope.templateVersion !== 'v2')) throw unavailable();
        const metadata: Prepared['intent'] = {
          operationId: receipt.operationId, generationEpoch: scope.generationEpoch, attemptId,
          attemptNo: state.attemptsUsedTotal + 1, interviewId, purpose: 'EVALUATION',
          promptVersion: templateScope.templateVersion === 'v2' ? 'restricted-evaluation-runtime-v2' : 'restricted-evaluation-runtime-v1', outputSchemaVersion: 'GroupedEvaluation.v1',
          maxOutputTokens: access.protocol.maxOutputTokens,
          estimatedInputTokens: access.protocol.maxRequestBytes + access.inputOverheadTokens,
          reasoningProfile: 'NO_REASONING', absoluteDeadlineAt: new Date(cutoff).toISOString(),
          messages: [], sourceManifest: [], dataClasses: [],
        };
        const prepared = prepareGroupedEvaluation({ ...source, snapshot: grouped, metadata,
          authenticatedUserId: state.userId, attemptsUsedTotal: state.attemptsUsedTotal, now,
          maxContextBytes: access.protocol.maxRequestBytes }, source.resolver);
        const claim = await ports.reserveCompletedAttempt(state, scope, receipt.operationId, receipt.deadlineAt, tx);
        if (claim.status !== 'COMPLETED' || claim.purpose !== 'EVALUATION' || claim.userId !== state.userId ||
            claim.interviewId !== interviewId || claim.completedAt !== state.completedAt || claim.operationId !== receipt.operationId ||
            claim.claimNonce !== scope.claimNonce || claim.generationEpoch !== scope.generationEpoch ||
            claim.stateVersion !== scope.stateVersion + 1 || claim.attemptsUsed !== state.attemptsUsedTotal + 1 ||
            claim.deadlineAt !== receipt.deadlineAt || claim.leaseUntil > claim.deadlineAt) throw conflict();
        const resolved = resolvePrivateAdmissionProof(authority, claim, prepared.intent, source.resolver, Date.now(), access.policyRevision);
        if (resolved.binding.requestIdentity !== prepared.requestIdentity) throw conflict();
        const body = JSON.stringify({ model: GROQ_MODEL_ID, messages: resolved.flattenedMessages,
          max_completion_tokens: prepared.intent.maxOutputTokens, response_format: { type: 'json_object' }, reasoning_effort: 'none', reasoning_format: 'hidden', stream: false });
        if (Buffer.byteLength(body) > access.protocol.maxRequestBytes) throw unavailable();
        await store.bindAttemptInTransaction(scope, scopeOf(claim), receipt.operationId, attemptId, tx);
        work = { claim, prepared, proof: resolved.binding, body, cutoff: resolved.binding.deadlineAt };
        return { kind: 'ADMIT', input: { attemptId, operationId: receipt.operationId, attemptNo: metadata.attemptNo,
          interviewId, generationEpoch: claim.generationEpoch, claimNonce: claim.claimNonce, stateVersion: claim.stateVersion,
          requestIdentity: resolved.binding.requestIdentity, dataClasses: ['USER_TRANSCRIPT'],
          privateAuthorization: authorizationBinding(resolved.binding),
          inputTokenUpperBound: metadata.estimatedInputTokens, maxOutputTokens: metadata.maxOutputTokens,
          deadlineAt: resolved.binding.deadlineAt } };
      });
      if (admitted.kind === 'NO_DISPATCH') return admitted.value;
      const job = work as Work | undefined;
      if (!job || job.proof.requestIdentity !== admitted.permit.requestIdentity || admitted.permit.attemptId !== attemptId) {
        try { await access.ledger.cancelBeforeSend(admitted.permit); } catch { /* retain uncertain reservation */ }
        throw unavailable();
      }
      let result: FreeInterviewResultData;
      let details: ValidatedGroupedEvaluation['details'];
      let sent: CompletedEvaluationClaimSnapshot | undefined;
      try {
        const evaluated = await access.dispatch(admitted.permit, job.prepared, job.body, Math.min(job.cutoff, admitted.permit.leaseUntil), async tx => {
          const authority = await access.authorize(ctx.claims, tx);
          const current = await load(ctx.claims, interviewId, tx);
          if (!current.claim || !sameClaim(job.claim, current.claim)) throw conflict();
          const resolver = await ports.loadSourceResolver(current.userId, interviewId, job.prepared.intent, tx);
          const fresh = resolvePrivateAdmissionProof(authority, current.claim, job.prepared.intent, resolver, Date.now(), access.policyRevision);
          if (!sameProof(job.proof, fresh.binding)) throw conflict();
          const fenced = await ports.fenceCurrentEvaluationClaim(current.claim, tx);
          if (!sameClaim(current.claim, fenced, 1)) throw conflict();
          await store.bindSendVersionInTransaction(scopeOf(current.claim), scopeOf(fenced), job.claim.operationId, attemptId, tx);
          sent = fenced;
          return { authorization: authorizationBinding(fresh.binding), stateVersion: fenced.stateVersion };
        });
        result = evaluated.result;
        details = evaluated.details;
        if (result.status === 'AVAILABLE' && !details) throw conflict();
      } catch { result = { status: 'UNAVAILABLE', overallScore: null }; details = undefined; }
      return runAiTransaction(access.connection, async tx => {
        const authority = await access.authorize(ctx.claims, tx);
        const state = await load(ctx.claims, interviewId, tx);
        if (!state.claim || state.claim.operationId !== job.claim.operationId ||
            !(sameClaim(job.claim, state.claim) || sameClaim(job.claim, state.claim, 1))) throw conflict();
        const scope = scopeOf(state.claim);
        if (Date.now() >= job.claim.deadlineAt) {
          await ports.closeEvaluation(state, job.claim.operationId, scope, 'EXPIRED', tx);
          await store.expirePendingInTransaction(state.userId, interviewId, state.completedAt, job.claim.operationId, tx);
          return committed(state, scope, ctx, expectedVersion, tx);
        }
        if (Date.now() >= job.cutoff) result = { status: 'UNAVAILABLE', overallScore: null };
        if (result.status === 'AVAILABLE') {
          if (!sent || !sameClaim(sent, state.claim)) throw conflict();
          const resolver = await ports.loadSourceResolver(state.userId, interviewId, job.prepared.intent, tx);
          const fresh = resolvePrivateAdmissionProof(authority, state.claim, job.prepared.intent, resolver, Date.now(), access.policyRevision);
          if (!sameProof(job.proof, fresh.binding)) throw conflict();
        }
        // UNAVAILABLE may reconcile a failed/ambiguous send, but never a score.
        if (!await store.publishInTransaction(scope, job.claim.operationId, result, tx, attemptId,
          access.ledger.fixtureOnly && result.status === 'AVAILABLE' ? details : undefined)) throw conflict();
        await ports.closeEvaluation(state, job.claim.operationId, scope, 'RESULT', tx);
        return committed(state, scope, ctx, expectedVersion, tx);
      });
    },
    result(claims, id) {
      return runAuthTransaction(access.connection, async tx => {
        const state = await ports.readCompleted(claims, id, tx);
        checkState(state, claims.sub, id);
        return FreeInterviewResultDataSchema.parse(await store.resultForOwner(claims.sub, id, tx));
      });
    },
  };
}
