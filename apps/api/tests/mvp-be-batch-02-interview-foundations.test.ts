import { describe, it, expect } from 'vitest';
import { preflightExpiry, readyExpiry, startLease, publicationClock, resolveTerminal, abortPreStart,
  assertAnswerWindow, projectSnapshot, projectHistory, type InterviewClockState } from '../src/modules/interview/lifecycle.js';
import { operationDigest, advanceDomainKey, assertReplayDigest, classifyGeneration, assertLiveClaim,
  type GenerationState } from '../src/modules/interview/operations.js';

const t = new Date('2026-12-06T12:00:00Z');
const at = (offset: number) => new Date(t.getTime() + offset);
const ready: InterviewClockState = { status: 'READY', periodEndAt: at(600_000), reservationExpiresAt: at(300_000),
  readyExpiresAt: at(180_000), startedAt: null, effectiveDeadlineAt: null, hardExpiryAt: null, finalizedAnswers: 0 };
const active: InterviewClockState = { ...ready, status: 'ACTIVE', startedAt: t,
  effectiveDeadlineAt: at(900_000), hardExpiryAt: at(900_000) };

describe('unmounted interview lifecycle policy', () => {
  it('bounds PREFLIGHT and READY by original period/reservation', () => {
    expect(preflightExpiry(t, at(60_000))).toEqual(at(60_000));
    expect(preflightExpiry(t, at(600_000))).toEqual(at(300_000));
    expect(readyExpiry(t, at(100_000), at(600_000))).toEqual(at(100_000));
    expect(readyExpiry(t, at(300_000), at(600_000))).toEqual(at(180_000));
  });
  it('START lease and frozen cutoff guard', () => {
    expect(startLease(t, ready, at(200_000))).toEqual(at(90_000));
    expect(() => startLease(t, { ...ready, periodEndAt: at(30_000) }, at(90_000))).toThrow();
  });
  it('Q1 committed decision clock is 900 seconds, no pre-start deduction', () => {
    expect(publicationClock(ready, at(10_000), at(90_000))).toEqual({
      startedAt: at(10_000), effectiveDeadlineAt: at(910_000), hardExpiryAt: at(910_000),
    });
    expect(() => publicationClock({ ...ready, periodEndAt: at(10_000) }, at(10_000), at(90_000))).toThrow();
    expect(() => publicationClock(ready, at(90_000), at(90_000))).toThrow();
  });
  it('enforces approved headroom at the committed Q1 decision independently of the claim', () => {
    // Each source deadline can independently be the earliest boundary.
    for (const field of ['readyExpiresAt', 'reservationExpiresAt', 'periodEndAt'] as const) {
      const constrained = { ...ready, [field]: at(50_000) };
      const lease = at(45_000);
      expect(publicationClock(constrained, at(20_000), lease).startedAt).toEqual(at(20_000));
      expect(() => publicationClock(constrained, at(20_001), lease)).toThrow('Reservation expired');
      expect(() => publicationClock(constrained, at(49_999), at(60_000))).toThrow('Reservation expired');
    }
    expect(() => publicationClock(ready, at(20_000), at(20_000))).toThrow('Reservation expired');
  });
  it('pre-start expiry and abort release; post-start abort is denied', () => {
    expect(resolveTerminal(ready, at(180_000))).toEqual({ status: 'ABORTED_PREFLIGHT', releaseReservation: true, clearSlot: true });
    expect(abortPreStart('READY').releaseReservation).toBe(true);
    expect(() => abortPreStart('ACTIVE')).toThrow();
  });
  it('terminal classification is deterministic, no pause/refund', () => {
    expect(resolveTerminal(active, at(899_999)).status).toBe('ACTIVE');
    expect(resolveTerminal(active, at(900_000))).toEqual({ status: 'EXPIRED', releaseReservation: false, clearSlot: true });
    expect(resolveTerminal({ ...active, finalizedAnswers: 1 }, at(900_000)).status).toBe('COMPLETED');
    expect(resolveTerminal({ ...active, status: 'COMPLETED' }, at(900_001)).clearSlot).toBe(false);
    expect(() => assertAnswerWindow(active, at(900_000))).toThrow();
    expect(() => assertAnswerWindow({ ...active, finalizedAnswers: 5 }, at(10))).toThrow();
  });
  it('only current playable candidate fields; history never contains rubric or question', () => {
    const row = { interviewId: 'i', status: 'ACTIVE' as const, stateVersion: 2, publicSequence: 1, startedAt: t,
      effectiveDeadlineAt: at(900_000), currentQuestion: { questionId: 'q', turnId: 'turn', type: 'CONCEPTUAL' as const,
        text: 'Explain an API design pattern.', rubric: 'private' }, privatePlan: 'private' };
    expect(projectSnapshot(row, at(1)).currentQuestion).not.toHaveProperty('rubric');
    expect(projectSnapshot(row, at(900_000)).currentQuestion).toBeNull();
    const history = projectHistory({ ...row, createdAt: t, config: { role: 'backend_engineer', track: 'node_ts',
      topic: 'api_design', difficulty: 'EASY', mode: 'TEXT', durationMinutes: 15 } }, at(1));
    expect(history).not.toHaveProperty('currentQuestion');
    expect(JSON.stringify(history)).not.toContain('private');
  });
});

describe('generation and replay policy', () => {
  const state: GenerationState = { status: 'ACTIVE', generationEpoch: 1, attemptsUsedTotal: 1,
    mainQuestions: 1, followUps: 0, operationId: 'op', claimNonce: 'nonce', leaseUntil: at(1000) };
  it('canonical digest binds route, resource and payload, domain key binds turn', () => {
    expect(operationDigest('x', 'i', { a: 1, b: 2 })).toBe(operationDigest('x', 'i', { b: 2, a: 1 }));
    expect(() => assertReplayDigest(operationDigest('x', 'i', { a: 1 }), operationDigest('x', 'i', { a: 2 }))).toThrow();
    expect(advanceDomainKey('i', 'turn1')).not.toBe(advanceDomainKey('i', 'turn2'));
  });
  it('reclaim after lease expiry, no stale publication or new attempt beyond budget', () => {
    expect(classifyGeneration(state, t, at(5000))).toBe('PENDING');
    expect(classifyGeneration(state, at(1000), at(5000))).toBe('RETRY_ELIGIBLE');
    expect(() => assertLiveClaim(state, { operationId: 'op', nonce: 'nonce', epoch: 1 }, at(1000), at(5000))).toThrow();
    expect(() => assertLiveClaim(state, { operationId: 'op', nonce: 'other', epoch: 1 }, t, at(5000))).toThrow();
    expect(classifyGeneration({ ...state, attemptsUsedTotal: 5 }, at(1000), at(5000))).toBe('RECOVERING');
    expect(classifyGeneration(state, at(5000), at(5000))).toBe('TERMINAL');
  });
});
