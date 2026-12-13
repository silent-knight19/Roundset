import { randomUUID } from 'node:crypto';
import type { ClientSession, Connection } from 'mongoose';
import { z } from 'zod';
import { INTERVIEW_MVP_POLICY as P } from '@roundset/contracts';
import type { EvaluationBoundary } from '../../interview/boundary.js';
import type { DurableEvaluationStore } from '../../evaluation/store.js';
import { buildEvaluationBoundary, buildEvaluationRecoveryBoundary, type PrivateEvaluationPorts } from '../../evaluation/service.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../../auth/authorizationFence.js';
import { runAiTransaction } from '../transaction.js';
import type { AccessTokenPayload } from '../../auth/session/types.js';
import { RuntimeProviderBudgetLedger, type BudgetPermit, type PrivateSendFenceReceipt } from '../budget/ledger.js';
import { SanitizedAiError, type GenerationIntent } from '../contracts.js';
import { prepareMainQuestion, prepareFollowUp, type AuthoritativeGenerationHistory } from '../generation.js';
import { resolvePrivateAdmissionProof, type PrivateAdmissionProof, type InterviewClaimSnapshot,
  type PrivateAdmissionTransactionPorts, type PrivateAuthoritySnapshot, type PrivateRuntimeClaim } from '../privateAdmission.js';
import type { AuthoritativeSourceResolver } from '../provenance.js';
import type { QuestionProposalV1, FollowUpProposalV1 } from '../schemas/proposals.js';
import { GROQ_ENDPOINT, GROQ_MODEL_ID, GroqProtocolConfigSchema, knownGroqTerminalTokens, parseGroqProtocolResult, readGroqResponseBounded } from './groqProtocol.js';

type MainInput = Parameters<typeof prepareMainQuestion>[1];
type FollowInput = Parameters<typeof prepareFollowUp>[1];
type Metadata = MainInput['metadata'];
type Proposal = QuestionProposalV1 | FollowUpProposalV1;
export interface PrivateGenerationCommand {
  interviewId: string; operationId: string; generationEpoch: number; claimNonce: string; expectedStateVersion: number;
}
type GenerationSources =
  | { kind: 'QUESTION'; history: AuthoritativeGenerationHistory;
      input: Omit<MainInput, 'metadata' | 'now'>; resolver: AuthoritativeSourceResolver }
  | { kind: 'FOLLOW_UP'; history: AuthoritativeGenerationHistory;
      input: Omit<FollowInput, 'metadata' | 'now'>; resolver: AuthoritativeSourceResolver };
/** These ports are trusted server composition, not HTTP DTOs. Provider consent
 * must be write-fenced against withdrawal (same P2 row or its own durable CAS).
 * Chat 2 owns interview authority, source reconstruction and publication. */
export interface PrivateQuestionPorts extends Pick<PrivateAdmissionTransactionPorts,
  'loadClaim' | 'fenceInterviewClaim' | 'loadSourceResolver'> {
  fenceProviderAuthority(claims: AccessTokenPayload, session: ClientSession): Promise<PrivateAuthoritySnapshot>;
  loadGenerationSources(claim: InterviewClaimSnapshot, metadata: Metadata, session: ClientSession): Promise<GenerationSources>;
  /** Real guarded write; increments internal version only, never attempts or public sequence. */
  fenceCurrentClaim(expected: InterviewClaimSnapshot, session: ClientSession): Promise<InterviewClaimSnapshot>;
  /** Authoritative Q1/P3 or next-question CAS and event/receipt writes, all in this session.
   * The caller must reject stale state and abort on any rejection. */
  publishQuestion(expected: InterviewClaimSnapshot, result: { attemptId: string; proposal: Proposal;
    provider: 'GROQ'; modelId: typeof GROQ_MODEL_ID }, session: ClientSession): Promise<void>;
}

const configSchema = z.object({
  protocol: GroqProtocolConfigSchema, endpoint: z.literal(GROQ_ENDPOINT),
  verifiedInputOverheadTokens: z.number().int().min(1).max(32768),
  providerPolicyRevision: z.string().min(1).max(128),
  p2Consent: z.object({ policyId: z.string().min(1).max(128), version: z.string().min(1).max(128) }).strict(),
}).strict();
const approvalSchema = z.object({
  accountId: z.string().min(1).max(128), policyRevision: z.string().min(1).max(128),
  modelId: z.literal(GROQ_MODEL_ID), evidenceReference: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  privacyRetentionApproved: z.literal(true), consentApproved: z.literal(true),
  revocationWindowAccepted: z.literal(true), validUntil: z.number().int().positive(),
}).strict();
type Config = z.infer<typeof configSchema>;
type Approval = z.infer<typeof approvalSchema>;
type FixtureTransport = (body: string, signal: AbortSignal) => Promise<Response>;
const denied = () => new SanitizedAiError('AI_PRIVACY_INELIGIBLE', 'Private generation ineligible');
const unavailable = () => new SanitizedAiError('AI_PROVIDER_UNAVAILABLE', 'Private generation unavailable');
function sameClaim(a: InterviewClaimSnapshot, b: InterviewClaimSnapshot, attemptsDelta: number, versionDelta: number) {
  return a.userId === b.userId && a.interviewId === b.interviewId && a.operationId === b.operationId &&
    a.status === b.status && a.generationEpoch === b.generationEpoch && a.claimNonce === b.claimNonce &&
    a.leaseUntil === b.leaseUntil && a.deadlineAt === b.deadlineAt && a.purpose === b.purpose &&
    b.attemptsUsed === a.attemptsUsed + attemptsDelta && b.stateVersion === a.stateVersion + versionDelta;
}
function authorizationBinding(proof: PrivateAdmissionProof) {
  return { userId: proof.userId, sessionId: proof.sessionId, sessionEpoch: proof.sessionEpoch,
    consentRevision: proof.consentRevision, policyRevision: proof.policyRevision };
}
function sameProof(a: PrivateAdmissionProof, b: PrivateAdmissionProof) {
  return a.userId === b.userId && a.sessionId === b.sessionId && a.sessionEpoch === b.sessionEpoch &&
    a.consentRevision === b.consentRevision && a.policyRevision === b.policyRevision &&
    a.interviewId === b.interviewId && a.operationId === b.operationId && a.generationEpoch === b.generationEpoch &&
    a.claimNonce === b.claimNonce && a.attemptId === b.attemptId && a.attemptNo === b.attemptNo &&
    a.requestIdentity === b.requestIdentity && a.deadlineAt === b.deadlineAt &&
    a.canonicalDataClasses.join(',') === b.canonicalDataClasses.join(',');
}
type Prepared = { intent: GenerationIntent; validateProposal(raw: unknown, now: number): Proposal };
interface Admission {
  proof: PrivateAdmissionProof; claim: InterviewClaimSnapshot; prepared: Prepared; body: string;
}

/** No arbitrary-prompt API. Runtime sends only a canonical question service's
 * freshly re-resolved intent after actual P2 + consent + interview CAS.
 * The production factory is not mounted; it requires separate explicit privacy
 * evidence and activation. Isolated fixtures never execute the fetch path. */
export class PrivateGroqQuestionRuntime {
  #connection: Connection;
  #ledger: RuntimeProviderBudgetLedger;
  #ports: PrivateQuestionPorts;
  #config: Config;
  #approval: Approval | null;
  #credential: string | null;
  #fixture: FixtureTransport | null;
  private constructor(connection: Connection, ledger: RuntimeProviderBudgetLedger, ports: PrivateQuestionPorts,
    config: Config, approval: Approval | null, credential: string | null, fixture: FixtureTransport | null) {
    this.#connection = connection; this.#ledger = ledger; this.#ports = ports; this.#config = config;
    this.#approval = approval; this.#credential = credential; this.#fixture = fixture;
  }
  static create(connection: Connection, ledger: RuntimeProviderBudgetLedger, ports: PrivateQuestionPorts, raw: unknown, evidence: unknown) {
    const config = configSchema.safeParse(raw), approval = approvalSchema.safeParse(evidence);
    const credential = process.env.GROQ_API_KEY;
    if (process.env.NODE_ENV === 'test' || ledger.fixtureOnly || !config.success || !approval.success ||
        !credential || !/^[A-Za-z0-9_-]{20,256}$/.test(credential)) throw denied();
    const runtime = new PrivateGroqQuestionRuntime(connection, ledger, ports, config.data, approval.data, credential, null);
    runtime.#check();
    return runtime;
  }
  static createReplicaFixture(connection: Connection, ledger: RuntimeProviderBudgetLedger,
    ports: PrivateQuestionPorts, raw: unknown, transport: FixtureTransport) {
    const config = configSchema.safeParse(raw);
    if (process.env.NODE_ENV !== 'test' || !ledger.fixtureOnly || !config.success || typeof transport !== 'function') throw denied();
    const runtime = new PrivateGroqQuestionRuntime(connection, ledger, ports, config.data, null, null, transport);
    runtime.#check();
    return runtime;
  }
  #check() {
    if (this.#ledger.provider !== 'GROQ') throw denied();
    this.#ledger.assertCompositionConnection(this.#connection);
    if (this.#fixture) {
      if (process.env.NODE_ENV !== 'test' || !this.#ledger.fixtureOnly) throw denied();
    } else if (process.env.NODE_ENV === 'test' || this.#ledger.fixtureOnly || !this.#credential ||
        process.env.ROUNDSET_GROQ_PRIVATE_ENABLED !== 'true' || !this.#approval ||
        this.#approval.accountId !== this.#ledger.accountId ||
        this.#approval.policyRevision !== this.#config.providerPolicyRevision ||
        this.#approval.policyRevision !== this.#ledger.policyVersion ||
        Date.now() >= this.#approval.validUntil) throw denied();
  }
  async #authority(claims: AccessTokenPayload, tx: ClientSession) {
    this.#check();
    const required: RequiredConsent = this.#config.p2Consent;
    await fenceAuthorizedMutation(this.#connection, claims, tx, required);
    const authority = await this.#ports.fenceProviderAuthority(claims, tx);
    if (authority.userId !== claims.sub || authority.sessionId !== claims.sid ||
        authority.sessionEpoch !== claims.epoch || authority.tokenExpiresAt !== claims.exp * 1000) throw denied();
    return authority;
  }
  #proof(authority: PrivateAuthoritySnapshot, claim: PrivateRuntimeClaim, intent: GenerationIntent, resolver: AuthoritativeSourceResolver) {
    return resolvePrivateAdmissionProof(authority, claim, intent, resolver, Date.now(), this.#config.providerPolicyRevision);
  }
  /** Called with already authenticated server claims and durable operation ID.
   * Returns only after the authoritative publication transaction commits. No
   * model proposal is returned on stale/uncertain publication. */
  async generateAndPublish(claimsRaw: AccessTokenPayload, commandRaw: PrivateGenerationCommand, cancellation?: AbortSignal): Promise<void> {
    this.#check();
    const claims = structuredClone(claimsRaw);
    const command = structuredClone(commandRaw);
    const { interviewId, operationId } = command;
    const attemptId = randomUUID();
    const started = Date.now();
    let admission: Admission | undefined;
    let permit: BudgetPermit | undefined;
    try {
      if (cancellation?.aborted) throw denied();
      permit = await this.#ledger.admit(async tx => {
        const authority = await this.#authority(claims, tx);
        const claim = await this.#ports.loadClaim(claims.sub, interviewId, operationId, tx);
        if (claim.userId !== claims.sub || claim.interviewId !== interviewId || claim.operationId !== operationId ||
            claim.generationEpoch !== command.generationEpoch || claim.claimNonce !== command.claimNonce ||
            claim.stateVersion !== command.expectedStateVersion || claim.attemptsUsed >= P.maxProviderAttempts - 1 ||
            !['QUESTION', 'FOLLOW_UP', 'START_BUNDLE'].includes(claim.purpose)) throw denied();
        const cutoff = Math.min(claim.deadlineAt, claim.leaseUntil, started + this.#config.protocol.timeoutMs);
        const metadata: Metadata = { authenticatedUserId: claims.sub, interviewId, operationId,
          attemptId, attemptNo: claim.attemptsUsed + 1, generationEpoch: claim.generationEpoch,
          promptVersion: 'restricted-runtime-v1',
          outputSchemaVersion: claim.purpose === 'FOLLOW_UP' ? 'FollowUpProposal.v1' : 'QuestionProposal.v1',
          maxOutputTokens: this.#config.protocol.maxOutputTokens,
          estimatedInputTokens: this.#config.protocol.maxRequestBytes + this.#config.verifiedInputOverheadTokens,
          absoluteDeadlineAt: new Date(cutoff).toISOString(), reasoningProfile: 'NO_REASONING' };
        const sources = await this.#ports.loadGenerationSources(claim, metadata, tx);
        if (sources.history.attemptsUsedTotal !== claim.attemptsUsed ||
            (claim.purpose === 'FOLLOW_UP') !== (sources.kind === 'FOLLOW_UP') ||
            (claim.status === 'READY' && (sources.history.mainQuestions.length !== 0 || sources.history.finalizedAnswers !== 0))) throw denied();
        const prepared = sources.kind === 'QUESTION'
          ? prepareMainQuestion(sources.history, { ...sources.input, metadata, now: Date.now() }, sources.resolver)
          : prepareFollowUp(sources.history, { ...sources.input, metadata, now: Date.now() }, sources.resolver);
        const resolved = this.#proof(authority, claim, prepared.intent, sources.resolver);
        if (resolved.binding.requestIdentity !== prepared.requestIdentity) throw denied();
        const body = JSON.stringify({ model: GROQ_MODEL_ID, messages: resolved.flattenedMessages,
          max_completion_tokens: prepared.intent.maxOutputTokens, response_format: { type: 'json_object' }, reasoning_effort: 'none', reasoning_format: 'hidden', stream: false });
        if (Buffer.byteLength(body) > this.#config.protocol.maxRequestBytes || cancellation?.aborted) throw denied();
        const updated = await this.#ports.fenceInterviewClaim(claim, tx);
        if (!sameClaim(claim, updated, 1, 1)) throw denied();
        admission = { proof: resolved.binding, claim: updated, prepared, body };
        return { attemptId, operationId, attemptNo: metadata.attemptNo, interviewId,
          generationEpoch: claim.generationEpoch, claimNonce: claim.claimNonce, stateVersion: updated.stateVersion,
          requestIdentity: resolved.binding.requestIdentity, dataClasses: ['USER_TRANSCRIPT'],
          privateAuthorization: authorizationBinding(resolved.binding),
          inputTokenUpperBound: metadata.estimatedInputTokens, maxOutputTokens: metadata.maxOutputTokens,
          deadlineAt: resolved.binding.deadlineAt };
      });
      const committed = admission as Admission | undefined;
      if (!committed || permit.attemptId !== attemptId || permit.requestIdentity !== committed.proof.requestIdentity) throw denied();
      const cutoff = Math.min(committed.proof.deadlineAt, permit.leaseUntil);
      let sendClaim: InterviewClaimSnapshot | undefined;
      const result = await this.#dispatchAdmitted(permit, committed.prepared, committed.body, cutoff, async tx => {
        if (cancellation?.aborted) throw denied();
        const authority = await this.#authority(claims, tx);
        const current = await this.#ports.loadClaim(claims.sub, interviewId, operationId, tx);
        const resolver = await this.#ports.loadSourceResolver(claims.sub, interviewId, committed.prepared.intent, tx);
        const fresh = this.#proof(authority, current, committed.prepared.intent, resolver);
        if (!sameClaim(committed.claim, current, 0, 0) || !sameProof(committed.proof, fresh.binding)) throw denied();
        const fenced = await this.#ports.fenceCurrentClaim(current, tx);
        if (!sameClaim(current, fenced, 0, 1)) throw denied();
        sendClaim = fenced;
        return { authorization: authorizationBinding(fresh.binding), stateVersion: fenced.stateVersion };
      }, cancellation);
      const sent = sendClaim as InterviewClaimSnapshot | undefined;
      if (!sent) throw denied();
      await runAiTransaction(this.#connection, async tx => {
        if (cancellation?.aborted || Date.now() >= cutoff) throw denied();
        const authority = await this.#authority(claims, tx);
        const current = await this.#ports.loadClaim(claims.sub, interviewId, operationId, tx);
        const resolver = await this.#ports.loadSourceResolver(claims.sub, interviewId, committed.prepared.intent, tx);
        if (!sameClaim(sent, current, 0, 0) ||
            !sameProof(committed.proof, this.#proof(authority, current, committed.prepared.intent, resolver).binding)) throw denied();
        // Chat 2 publication performs the actual guarded domain write, including P3/Q1 if applicable.
        await this.#ports.publishQuestion(current, { attemptId, proposal: result, provider: 'GROQ', modelId: GROQ_MODEL_ID }, tx);
      });
    } catch (error) {
      if (permit) {
        try { await this.#ledger.cancelBeforeSend(permit); }
        catch { /* already claimed/settled/ambiguous: never release uncertain work */ }
      }
      if (error instanceof SanitizedAiError) throw new SanitizedAiError(error.code, 'Private generation failed');
      throw unavailable();
    }
  }

  /** Both private question generation and evaluation use this exact Groq
   * dispatcher. No arbitrary public body, credential or transport entrypoint. */
  async #dispatchAdmitted<T>(permit: BudgetPermit,
    prepared: { intent: GenerationIntent; validateProposal(raw: unknown, now: number): T },
    body: string, cutoff: number, freshFence: (tx: ClientSession) => Promise<PrivateSendFenceReceipt>, cancellation?: AbortSignal): Promise<T> {
    let sendClaimed = false;
    const controller = new AbortController();
    const signal = cancellation ? AbortSignal.any([controller.signal, cancellation]) : controller.signal;
    const aborted = () => new SanitizedAiError(cancellation?.aborted ? 'AI_ABORTED' : 'AI_TIMEOUT', 'Private generation interrupted');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let listener: (() => void) | undefined;
    try {
      this.#check();
      if (signal.aborted || Date.now() >= cutoff || Date.now() >= permit.permitNotAfter ||
          Buffer.byteLength(body) > this.#config.protocol.maxRequestBytes) throw aborted();
      timer = setTimeout(() => controller.abort(), Math.max(1, cutoff - Date.now()));
      const receipt = await this.#ledger.claimPrivateSend(permit, async tx => {
        if (signal.aborted) throw aborted();
        const fresh = await freshFence(tx);
        if (signal.aborted) throw aborted();
        return fresh;
      });
      sendClaimed = true;
      this.#check();
      if (signal.aborted || Date.now() >= cutoff || Date.now() >= receipt.permitNotAfter ||
          receipt.maxOutputTokens !== prepared.intent.maxOutputTokens ||
          receipt.inputTokenUpperBound !== prepared.intent.estimatedInputTokens) throw aborted();
      const interrupted = new Promise<never>((_, reject) => {
        listener = () => reject(aborted()); signal.addEventListener('abort', listener, { once: true });
      });
      const work = async () => {
        const response = this.#fixture ? await this.#fixture(body, signal) :
          await fetch(GROQ_ENDPOINT, { method: 'POST', redirect: 'error', signal,
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.#credential }, body });
        if (signal.aborted || Date.now() >= cutoff) {
          void response.body?.cancel().catch(() => undefined);
          throw aborted();
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          if (response.status === 429) throw new SanitizedAiError('AI_RATE_LIMITED', 'Groq rate limited');
          throw unavailable();
        }
        const raw = await readGroqResponseBounded(response, this.#config.protocol.maxResponseBytes, signal, () => Date.now() >= cutoff);
        const terminalTokens = knownGroqTerminalTokens(raw);
        // Exact terminal accounting is independent of proposal validity.
        // Keep the original conservative token reservation; settlement only
        // releases the completed concurrency slot and records actual usage.
        if (terminalTokens !== undefined) {
          await this.#ledger.settleKnown(permit, terminalTokens);
          if (terminalTokens > receipt.reservedTokens) throw unavailable();
        }
        if (signal.aborted || Date.now() >= cutoff) throw aborted();
        return parseGroqProtocolResult(raw, proposal => prepared.validateProposal(proposal, Date.now()));
      };
      const result = await Promise.race([work(), interrupted]);
      if (result.usage.estimated || result.usage.totalTokens === undefined) throw unavailable();
      if (result.usage.totalTokens > receipt.reservedTokens || signal.aborted || Date.now() >= cutoff) throw unavailable();
      return result.value;
    } catch (error) {
      try { if (sendClaimed) await this.#ledger.markUnknown(permit); else await this.#ledger.cancelBeforeSend(permit); }
      catch { /* ambiguous/settled: retain charges, never retry */ }
      if (signal.aborted) throw aborted();
      if (error instanceof SanitizedAiError) throw new SanitizedAiError(error.code, 'Private generation failed');
      throw unavailable();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (listener) signal.removeEventListener('abort', listener);
      controller.abort();
    }
  }

  /** Actual HTTP-facing business service; mounting and authoritative completed
   * claim ports remain Chat 2's responsibility. */
  evaluationBoundary(store: DurableEvaluationStore, ports: PrivateEvaluationPorts): EvaluationBoundary {
    store.assertCompositionConnection(this.#connection);
    const active = buildEvaluationBoundary(store, ports, {
      connection: this.#connection, ledger: this.#ledger, protocol: this.#config.protocol,
      inputOverheadTokens: this.#config.verifiedInputOverheadTokens,
      policyRevision: this.#config.providerPolicyRevision,
      check: () => this.#check(),
      authorize: (claims, tx) => this.#authority(claims, tx),
      dispatch: (permit, prepared, body, cutoff, freshFence) =>
        this.#dispatchAdmitted(permit, { intent: prepared.intent, validateProposal: prepared.validateDetailedProposal }, body, cutoff, freshFence),
    });
    return buildEvaluationRecoveryBoundary(this.#connection, store, ports, this.#config.p2Consent, active);
  }
}
