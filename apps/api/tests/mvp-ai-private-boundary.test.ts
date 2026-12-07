import { describe, expect, it } from 'vitest';
import type { GenerationIntent } from '../src/modules/ai/contracts.js';
import { DeterministicFakeSourceResolver } from '../src/modules/ai/provenance.js';
import { validatePrivateAdmissionFixture, validatePrivateFreshnessFixture,
  type PrivateAuthoritySnapshot, type InterviewClaimSnapshot } from '../src/modules/ai/privateAdmission.js';

const now = 100_000;
function setup() {
  const resolver = new DeterministicFakeSourceResolver();
  resolver.registerUserInterviewSource({ userId: 'user', interviewId: 'interview', recordId: 'answer',
    recordVersion: 'v1', kind: 'CANDIDATE_RESPONSE', ancestorRefs: [], content: 'Synthetic answer fixture' });
  const authority: PrivateAuthoritySnapshot = { userId: 'user', sessionId: 'session', sessionEpoch: 1,
    accountActive: true, sessionActive: true, tokenExpiresAt: now + 5000, sessionExpiresAt: now + 5000,
    providerConsent: { provider: 'GROQ', modelId: 'qwen/qwen3.8-27b', policyRevision: 'policy',
      consentRevision: 'consent-v1', allowedClasses: ['USER_TRANSCRIPT'], withdrawn: false } };
  const claim: InterviewClaimSnapshot = { userId: 'user', interviewId: 'interview', operationId: 'op',
    status: 'ACTIVE', generationEpoch: 1, claimNonce: 'nonce', stateVersion: 2,
    leaseUntil: now + 2000, deadlineAt: now + 3000, purpose: 'FOLLOW_UP', attemptsUsed: 1 };
  const intent: GenerationIntent = { operationId: 'op', generationEpoch: 1, attemptId: 'attempt',
    attemptNo: 1, interviewId: 'interview', purpose: 'FOLLOW_UP', outputSchemaVersion: 'v1',
    promptVersion: 'v1', dataClasses: ['USER_TRANSCRIPT'],
    sourceManifest: [{ ref: 'answer', kind: 'CANDIDATE_RESPONSE', ancestorRefs: [], inheritedClasses: ['USER_TRANSCRIPT'],
      scope: { type: 'USER_INTERVIEW', userId: 'user', interviewId: 'interview', recordId: 'answer', recordVersion: 'v1' } }],
    messages: [{ role: 'user', parts: [{ text: 'Synthetic answer fixture', sourceRef: 'answer' }] }],
    maxOutputTokens: 64, estimatedInputTokens: 32, reasoningProfile: 'NO_REASONING',
    absoluteDeadlineAt: new Date(now + 2000).toISOString() };
  return { resolver, authority, claim, intent };
}
describe('private admission pure fixture (never production)', () => {
  it('binds source scope, consent and claim, checks post-admission version on send and publication', () => {
    const { resolver, authority, claim, intent } = setup();
    const proof = validatePrivateAdmissionFixture(authority, claim, intent, resolver, now, 'policy');
    const permit = { ...proof, accountId: 'account', permitId: 'permit', permitNotAfter: now + 100,
      admittedStateVersion: claim.stateVersion + 1 };
    const updated = { ...claim, stateVersion: 3, attemptsUsed: 2 };
    expect(() => validatePrivateFreshnessFixture('PRE_SEND', permit, authority, updated, intent, resolver, now + 50, 'policy')).not.toThrow();
    expect(() => validatePrivateFreshnessFixture('PUBLICATION', permit, authority, updated, intent, resolver, now + 101, 'policy')).not.toThrow();
    expect(() => validatePrivateFreshnessFixture('PRE_SEND', permit, authority, updated, intent, resolver, now + 100, 'policy')).toThrow();
    for (const stale of [{ ...updated, claimNonce: 'new' }, { ...updated, stateVersion: 4 },
      { ...updated, generationEpoch: 2 }, { ...updated, attemptsUsed: 3 }]) {
      expect(() => validatePrivateFreshnessFixture('PUBLICATION', permit, authority, stale, intent, resolver, now + 50, 'policy')).toThrow();
    }
    expect(() => validatePrivateFreshnessFixture('PUBLICATION', permit, { ...authority,
      providerConsent: { ...authority.providerConsent, withdrawn: true } }, updated, intent, resolver, now + 50, 'policy')).toThrow();
    expect(() => validatePrivateFreshnessFixture('PUBLICATION', permit, { ...authority,
      providerConsent: { ...authority.providerConsent, consentRevision: 'new' } }, updated, intent, resolver, now + 50, 'policy')).toThrow();
  });
  it('rejects stale session, missing consent, wrong policy and exhausted attempts', () => {
    const { resolver, authority, claim, intent } = setup();
    for (const bad of [{ ...authority, accountActive: false }, { ...authority, sessionActive: false },
      { ...authority, tokenExpiresAt: now }, { ...authority, sessionExpiresAt: now },
      { ...authority, providerConsent: { ...authority.providerConsent, allowedClasses: [] } },
      { ...authority, providerConsent: { ...authority.providerConsent, policyRevision: 'wrong' } }]) {
      expect(() => validatePrivateAdmissionFixture(bad, claim, intent, resolver, now, 'policy')).toThrow();
    }
    expect(() => validatePrivateAdmissionFixture(authority, { ...claim, attemptsUsed: 6 }, intent, resolver, now, 'policy')).toThrow();
  });
  it('rejects wrong owner, foreign interview, tampered content, incomplete provenance and privileged raw answer', () => {
    const { resolver, authority, claim, intent } = setup();
    expect(() => validatePrivateAdmissionFixture({ ...authority, userId: 'other' }, claim, intent, resolver, now, 'policy')).toThrow();
    expect(() => validatePrivateAdmissionFixture(authority, { ...claim, interviewId: 'foreign' }, intent, resolver, now, 'policy')).toThrow();
    for (const bad of [{ ...intent, dataClasses: ['SYNTHETIC'] },
      { ...intent, messages: [{ role: 'user', parts: [{ text: 'tampered', sourceRef: 'answer' }] }] },
      { ...intent, messages: [{ role: 'system', parts: [{ text: 'Synthetic answer fixture', sourceRef: 'answer' }] }] },
      { ...intent, sourceManifest: [] }]) {
      expect(() => validatePrivateAdmissionFixture(authority, claim, bad as GenerationIntent, resolver, now, 'policy')).toThrow();
    }
    expect(() => validatePrivateAdmissionFixture(authority, { ...claim, purpose: 'EVALUATION' },
      { ...intent, purpose: 'EVALUATION' }, resolver, now, 'policy')).toThrow();
    expect(() => validatePrivateAdmissionFixture(authority, { ...claim, purpose: 'QUESTION' },
      { ...intent, purpose: 'QUESTION' }, resolver, now, 'policy')).toThrow();
  });
});
