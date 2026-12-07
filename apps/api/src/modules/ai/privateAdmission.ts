import type { ClientSession } from 'mongoose';
import { INTERVIEW_MVP_POLICY } from '@roundset/contracts';
import type { AccessTokenPayload } from '../auth/session/types.js';
import type { RequiredConsent } from '../auth/authorizationFence.js';
import { SanitizedAiError, PHASE4_ALLOWED_PURPOSES, type DataClass, type GenerationIntent } from './contracts.js';
import { resolveAndAuthorizeSourceManifest, type AuthoritativeSourceResolver } from './provenance.js';

const modelId = 'qwen/qwen3.8-27b';
const denied = () => new SanitizedAiError('AI_PRIVACY_INELIGIBLE', 'Private generation admission ineligible');

export interface PrivateAuthoritySnapshot {
  userId: string; sessionId: string; sessionEpoch: number;
  accountActive: boolean; sessionActive: boolean;
  tokenExpiresAt: number; sessionExpiresAt: number;
  providerConsent: {
    provider: 'GROQ'; modelId: typeof modelId; policyRevision: string;
    consentRevision: string; allowedClasses: readonly DataClass[]; withdrawn: boolean;
  };
}

export interface InterviewClaimSnapshot {
  userId: string; interviewId: string; operationId: string;
  status: 'READY' | 'ACTIVE'; generationEpoch: number; claimNonce: string;
  stateVersion: number; leaseUntil: number; deadlineAt: number;
  purpose: GenerationIntent['purpose']; attemptsUsed: number;
}

export interface CompletedEvaluationClaimSnapshot extends Omit<InterviewClaimSnapshot, 'status' | 'purpose'> {
  status: 'COMPLETED'; purpose: 'EVALUATION'; completedAt: number;
}
export type PrivateRuntimeClaim = InterviewClaimSnapshot | CompletedEvaluationClaimSnapshot;

export interface PrivateAdmissionProof {
  userId: string; sessionId: string; sessionEpoch: number;
  consentRevision: string; policyRevision: string;
  interviewId: string; operationId: string; generationEpoch: number; claimNonce: string;
  stateVersion: number; attemptId: string; attemptNo: number; attemptsUsed: number;
  requestIdentity: string; canonicalDataClasses: readonly DataClass[];
  deadlineAt: number;
}

export interface CommittedPrivatePermit extends PrivateAdmissionProof {
  accountId: string; permitId: string; permitNotAfter: number;
  admittedStateVersion: number;
}

/** Future accepted composition, not an implementation. All reads and actual writes
 * take the SAME ClientSession. The existing P2 fence is not provider consent.
 * The caller must abort on any rejection and only return a confirmed commit receipt.
 * Never perform HTTP inside a transaction callback. */
export interface PrivateAdmissionTransactionPorts {
  fenceP2(claims: AccessTokenPayload, requiredConsent: RequiredConsent, session: ClientSession): Promise<void>;
  loadProviderAuthority(claims: AccessTokenPayload, session: ClientSession): Promise<PrivateAuthoritySnapshot>;
  loadClaim(userId: string, interviewId: string, operationId: string, session: ClientSession): Promise<InterviewClaimSnapshot>;
  loadSourceResolver(userId: string, interviewId: string, intent: GenerationIntent, session: ClientSession): Promise<AuthoritativeSourceResolver>;
  /** Actual version-advancing guarded write; also reserves one of six interview attempts. */
  fenceInterviewClaim(expected: InterviewClaimSnapshot, session: ClientSession): Promise<InterviewClaimSnapshot>;
  /** Persist unique attempt, bound permit and account reservation all-or-none. */
  reserveAccountAndPermit(proof: PrivateAdmissionProof, updated: InterviewClaimSnapshot,
    intent: GenerationIntent, session: ClientSession): Promise<CommittedPrivatePermit>;
}

function privateProof(authority: PrivateAuthoritySnapshot, claim: PrivateRuntimeClaim,
  intent: GenerationIntent, resolver: AuthoritativeSourceResolver, now: number,
  policyRevision: string) {
  // Pure proof validation only; runtime must perform actual transactional fences.
  const consent = authority.providerConsent;
  const evaluation = claim.status === 'COMPLETED' && claim.purpose === 'EVALUATION' && intent.purpose === 'EVALUATION';
  const deadline = Math.min(claim.leaseUntil, claim.deadlineAt, Date.parse(intent.absoluteDeadlineAt));
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(deadline) || now >= deadline ||
      !Number.isSafeInteger(authority.tokenExpiresAt) || !Number.isSafeInteger(authority.sessionExpiresAt) ||
      now >= authority.tokenExpiresAt || now >= authority.sessionExpiresAt ||
      !authority.accountActive || !authority.sessionActive || !authority.userId || !authority.sessionId ||
      !Number.isSafeInteger(authority.sessionEpoch) || authority.sessionEpoch < 1 ||
      authority.userId !== claim.userId || claim.interviewId !== intent.interviewId ||
      claim.operationId !== intent.operationId || claim.generationEpoch !== intent.generationEpoch ||
      (claim.purpose !== intent.purpose && !(claim.status === 'READY' && claim.purpose === 'START_BUNDLE' && intent.purpose === 'QUESTION')) ||
      (!evaluation && !PHASE4_ALLOWED_PURPOSES.has(intent.purpose)) || !claim.claimNonce ||
      !Number.isSafeInteger(claim.stateVersion) || claim.stateVersion < 0 ||
      !Number.isSafeInteger(claim.generationEpoch) || claim.generationEpoch < 0 ||
      !Number.isSafeInteger(claim.attemptsUsed) || claim.attemptsUsed < 0 ||
      claim.attemptsUsed > INTERVIEW_MVP_POLICY.maxProviderAttempts ||
      !Number.isSafeInteger(intent.attemptNo) || intent.attemptNo < 1 ||
      intent.attemptNo > INTERVIEW_MVP_POLICY.maxProviderAttempts || !intent.attemptId ||
      (claim.status !== 'READY' && claim.status !== 'ACTIVE' && !evaluation) ||
      (claim.status === 'COMPLETED' && (!Number.isSafeInteger(claim.completedAt) || now < claim.completedAt ||
        claim.deadlineAt > claim.completedAt + 90000)) ||
      (claim.status === 'READY' && !['PLAN', 'QUESTION', 'START_BUNDLE'].includes(intent.purpose)) ||
      consent.withdrawn || consent.provider !== 'GROQ' || consent.modelId !== modelId ||
      !policyRevision || consent.policyRevision !== policyRevision || !consent.consentRevision) throw denied();

  const privileged = ['PLAN', 'QUESTION', 'START_BUNDLE'].includes(intent.purpose);
  // Restrict MVP private input to templates/configuration and transcript sources.
  // Raw answers and summaries are forbidden in main rubric authoring.
  if (privileged && intent.sourceManifest.some(d => !['TRUSTED_TEMPLATE', 'CANDIDATE_CONFIGURATION'].includes(d.kind))) throw denied();
  for (const message of intent.messages) {
    if (message.role !== 'system') continue;
    for (const part of message.parts) {
      const descriptor = intent.sourceManifest.find(d => d.ref === part.sourceRef);
      if (!descriptor || !['TRUSTED_TEMPLATE', 'CANDIDATE_CONFIGURATION'].includes(descriptor.kind)) throw denied();
    }
  }
  const proof = resolveAndAuthorizeSourceManifest({
    authenticatedUserId: authority.userId, interviewId: claim.interviewId,
    messages: intent.messages, descriptors: intent.sourceManifest, declaredDataClasses: intent.dataClasses,
    requestBinding: { operationId: intent.operationId, generationEpoch: intent.generationEpoch,
      attemptId: intent.attemptId, attemptNo: intent.attemptNo, provider: 'GROQ', purpose: intent.purpose,
      promptVersion: intent.promptVersion, outputSchemaVersion: intent.outputSchemaVersion,
      maxOutputTokens: intent.maxOutputTokens, estimatedInputTokens: intent.estimatedInputTokens,
      reasoningProfile: intent.reasoningProfile, absoluteDeadlineAt: intent.absoluteDeadlineAt },
  }, resolver);
  if (proof.canonicalDataClasses.length !== 1 || proof.canonicalDataClasses[0] !== 'USER_TRANSCRIPT' ||
      !proof.canonicalDataClasses.every(cls => consent.allowedClasses.includes(cls))) throw denied();
  const binding: PrivateAdmissionProof = { userId: authority.userId, sessionId: authority.sessionId, sessionEpoch: authority.sessionEpoch,
    consentRevision: consent.consentRevision, policyRevision, interviewId: claim.interviewId,
    operationId: claim.operationId, generationEpoch: claim.generationEpoch, claimNonce: claim.claimNonce,
    stateVersion: claim.stateVersion, attemptId: intent.attemptId, attemptNo: intent.attemptNo,
    attemptsUsed: claim.attemptsUsed, requestIdentity: proof.requestIdentity,
    canonicalDataClasses: proof.canonicalDataClasses, deadlineAt: deadline };
  return { binding, flattenedMessages: proof.flattenedMessages };
}

/** Pure validation shared by the isolated fixture and actual fenced composition. */
export function resolvePrivateAdmissionProof(authority: PrivateAuthoritySnapshot, claim: PrivateRuntimeClaim,
  intent: GenerationIntent, resolver: AuthoritativeSourceResolver, now: number, policyRevision: string) {
  return privateProof(authority, claim, intent, resolver, now, policyRevision);
}

/** Pure fixture validation only; does not write fences or issue dispatch permits. */
export function validatePrivateAdmissionFixture(authority: PrivateAuthoritySnapshot,
  claim: InterviewClaimSnapshot, intent: GenerationIntent, resolver: AuthoritativeSourceResolver,
  now: number, policyRevision: string): PrivateAdmissionProof {
  if (process.env.NODE_ENV !== 'test') throw denied();
  const { binding: proof } = privateProof(authority, claim, intent, resolver, now, policyRevision);
  if (proof.attemptsUsed >= INTERVIEW_MVP_POLICY.maxProviderAttempts) throw denied();
  return proof;
}

/** Test current authoritative snapshots against the post-admission version.
 * A send must additionally claim the durable permit once; publication must
 * independently apply P2+claim CAS. Neither operation is implemented here. */
export function validatePrivateFreshnessFixture(phase: 'PRE_SEND' | 'PUBLICATION',
  permit: CommittedPrivatePermit, authority: PrivateAuthoritySnapshot,
  claim: InterviewClaimSnapshot, intent: GenerationIntent, resolver: AuthoritativeSourceResolver,
  now: number, policyRevision: string): void {
  if (process.env.NODE_ENV !== 'test') throw denied();
  const { binding: current } = privateProof(authority, claim, intent, resolver, now, policyRevision);
  if (!permit.accountId || !permit.permitId || !Number.isSafeInteger(permit.permitNotAfter) ||
      permit.permitNotAfter > permit.deadlineAt || now >= permit.deadlineAt ||
      (phase !== 'PRE_SEND' && phase !== 'PUBLICATION') ||
      (phase === 'PRE_SEND' && now >= permit.permitNotAfter) ||
      permit.admittedStateVersion !== permit.stateVersion + 1 ||
      current.stateVersion !== permit.admittedStateVersion ||
      current.attemptsUsed !== permit.attemptsUsed + 1 ||
      current.userId !== permit.userId || current.sessionId !== permit.sessionId ||
      current.sessionEpoch !== permit.sessionEpoch || current.interviewId !== permit.interviewId ||
      current.operationId !== permit.operationId || current.generationEpoch !== permit.generationEpoch ||
      current.claimNonce !== permit.claimNonce || current.attemptId !== permit.attemptId ||
      current.attemptNo !== permit.attemptNo || current.requestIdentity !== permit.requestIdentity ||
      current.policyRevision !== permit.policyRevision || current.consentRevision !== permit.consentRevision ||
      current.deadlineAt !== permit.deadlineAt ||
      current.canonicalDataClasses.join(',') !== permit.canonicalDataClasses.join(',')) throw denied();
}
