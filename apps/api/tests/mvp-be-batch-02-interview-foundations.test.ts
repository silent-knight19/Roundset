import { describe, it, expect } from 'vitest';
import { preflightExpiry, readyExpiry, startLease, publicationClock, resolveTerminal, abortPreStart,
  assertAnswerWindow, projectSnapshot, projectHistory, type InterviewClockState } from '../src/modules/interview/lifecycle.js';
import { operationDigest, advanceDomainKey, assertReplayDigest, classifyGeneration, assertLiveClaim,
  type GenerationState } from '../src/modules/interview/operations.js';
import { resolveRecoveryClock, VERIFIED_RECOVERY_POLICY_V2 as V2, type RecoveryClockState, type OutageInterval } from '../src/modules/interview/recoveryClock.js';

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

describe('versioned verified recovery clock', () => {
  const start = t.getTime();
  const base = start + 900_000;
  const hard = base + 120_000;
  const empty: RecoveryClockState = { version: 2, startedAtMs: start, effectiveDeadlineAtMs: base,
    hardExpiryAtMs: hard, creditedPlatformPauseMs: 0, eligibleOutageIntervalUnion: [] };
  const range = (a: number, b: number): OutageInterval => ({ startMs: start + a, endMs: start + b });
  const persist = (result: ReturnType<typeof resolveRecoveryClock>): RecoveryClockState => ({
    version: 2, startedAtMs: start, effectiveDeadlineAtMs: result.effectiveDeadlineAtMs,
    hardExpiryAtMs: result.hardExpiryAtMs, creditedPlatformPauseMs: result.creditedPlatformPauseMs,
    eligibleOutageIntervalUnion: result.eligibleOutageIntervalUnion,
  });
  it('preserves V1 fixed deadline and rejects pause evidence for V1', () => {
    const v1: RecoveryClockState = { version: 1, startedAtMs: start, effectiveDeadlineAtMs: base, hardExpiryAtMs: base };
    expect(resolveRecoveryClock(v1, base - 1).deadlineReached).toBe(false);
    expect(resolveRecoveryClock(v1, base).deadlineReached).toBe(true);
    expect(() => resolveRecoveryClock(v1, base, [range(0, 1)])).toThrow();
  });
  it('does not credit elapsed absence or unverified time', () => {
    const result = resolveRecoveryClock(empty, base + 1);
    expect(result.creditedPlatformPauseMs).toBe(0);
    expect(result.deadlineReached).toBe(true);
  });
  it('deduplicates overlapping, adjacent, replayed and out-of-order evidence globally', () => {
    const first = resolveRecoveryClock(empty, start + 70_000, [range(30_000, 50_000), range(10_000, 40_000)]);
    expect(first.creditedPlatformPauseMs).toBe(40_000);
    const second = resolveRecoveryClock(persist(first), start + 80_000,
      [range(50_000, 60_000), range(10_000, 40_000), range(0, 10_000)]);
    expect(second.newCreditMs).toBe(20_000);
    expect(second.eligibleOutageIntervalUnion).toEqual([range(0, 60_000)]);
    expect(resolveRecoveryClock(persist(second), start + 90_000, [range(0, 60_000)]).newCreditMs).toBe(0);
  });
  it('clips at start and immutable hard expiry and never exceeds 120 seconds', () => {
    const result = resolveRecoveryClock(empty, hard, [range(-10_000, 200_000), range(800_000, 1_020_000)]);
    expect(result.creditedPlatformPauseMs).toBe(V2.maxPlatformPauseMs);
    expect(result.effectiveDeadlineAtMs).toBe(hard);
    expect(result.deadlineReached).toBe(true);
  });
  it('clips otherwise valid evidence at hard expiry when observed later', () => {
    const result = resolveRecoveryClock(empty, hard + 60_000, [range(800_000, 1_060_000)]);
    expect(result.eligibleOutageIntervalUnion).toEqual([range(800_000, 1_020_000)]);
    expect(result.effectiveDeadlineAtMs).toBe(hard);
  });
  it('never revives an expired clock with unrelated late evidence', () => {
    expect(resolveRecoveryClock(empty, hard, [range(900_000, 950_000)]).newCreditMs).toBe(0);
    const bridged = resolveRecoveryClock(empty, hard, [range(920_000, 970_000), range(850_000, 900_000)]);
    expect(bridged.creditedPlatformPauseMs).toBe(100_000);
    expect(bridged.effectiveDeadlineAtMs).toBe(base + 100_000);
  });
  it('rejects future, reversed, oversized and inconsistent persisted evidence', () => {
    const now = start + 200_000;
    for (const bad of [[range(5, 4)], [range(0, 200_001)], [{ startMs: NaN, endMs: now }],
      Array.from({ length: 129 }, () => range(0, 1))]) {
      expect(() => resolveRecoveryClock(empty, now, bad)).toThrow();
    }
    expect(() => resolveRecoveryClock({ ...empty, creditedPlatformPauseMs: 1, effectiveDeadlineAtMs: base + 1 }, now)).toThrow();
    expect(() => resolveRecoveryClock({ ...empty, creditedPlatformPauseMs: 20, effectiveDeadlineAtMs: base + 20,
      eligibleOutageIntervalUnion: [range(0, 10), range(10, 20)] }, now)).toThrow();
  });
});
