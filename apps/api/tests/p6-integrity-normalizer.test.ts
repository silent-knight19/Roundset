import { describe, expect, it } from 'vitest';
import type { SubmitIntegrityObservationRequest } from '@roundset/contracts';
import { initialIntegrityState, warningCounts } from '../src/modules/integrity/policy.js';
import { initialNormalizerState, normalizeIntegritySample } from '../src/modules/integrity/normalizer.js';

function sample(sequence: number, overrides: Partial<SubmitIntegrityObservationRequest> = {}): SubmitIntegrityObservationRequest {
  return {
    epoch: 'epoch-1',
    sequence,
    clientDeltaMs: 1000,
    fullscreen: true,
    tabVisible: true,
    cameraState: 'LIVE',
    microphoneState: 'LIVE',
    faceState: 'ONE_FACE',
    gazeAway: false,
    backgroundNoise: 'NONE',
    clipboardObserved: false,
    ...overrides,
  };
}

describe('Phase 6 server-side integrity normalizer', () => {
  it('applies 3s fullscreen grace and groups related tab switches without double counting', () => {
    let norm = initialNormalizerState();
    let policy = initialIntegrityState();
    let t = 1_000_000;

    let res = normalizeIntegritySample(norm, policy, sample(1, { fullscreen: false }), new Date(t));
    expect(res.decision).toBe('NONE');
    norm = res.normalizer; policy = res.policyState;

    t += 2999;
    res = normalizeIntegritySample(norm, policy, sample(2, { fullscreen: false, tabVisible: false }), new Date(t));
    expect(res.decision).toBe('NONE');
    norm = res.normalizer; policy = res.policyState;

    t += 1;
    res = normalizeIntegritySample(norm, policy, sample(3, { fullscreen: false, tabVisible: false }), new Date(t));
    expect(res.decision).toBe('YELLOW');
    expect(res.recoveryRequired).toBe(true);
    expect(res.recoveryReason).toBe('FULLSCREEN_EXIT');
    expect(warningCounts(res.policyState)).toEqual({ yellow: 1, red: 0 });
  });

  it('enforces device disconnect recovery windows (immediate yellow, 30s red, 75s terminate)', () => {
    let norm = initialNormalizerState();
    let policy = initialIntegrityState();
    let t = 1_000_000;

    let res = normalizeIntegritySample(norm, policy, sample(1, { cameraState: 'ENDED' }), new Date(t));
    expect(res.decision).toBe('YELLOW');
    expect(res.recoveryRequired).toBe(true);
    expect(res.recoveryReason).toBe('DEVICE_MISSING');
    norm = res.normalizer; policy = res.policyState;

    for (let seq = 2; seq <= 7; seq++) {
      t += 4_999;
      res = normalizeIntegritySample(norm, policy, sample(seq, { cameraState: 'ENDED' }), new Date(t));
      norm = res.normalizer; policy = res.policyState;
    }
    expect(res.decision).toBe('NONE');

    t += 6;
    res = normalizeIntegritySample(norm, policy, sample(8, { cameraState: 'ENDED' }), new Date(t));
    expect(res.decision).toBe('RED');
    expect(warningCounts(res.policyState)).toEqual({ yellow: 0, red: 1 });
    norm = res.normalizer; policy = res.policyState;

    for (let seq = 9; seq <= 18; seq++) {
      t += 4_500;
      res = normalizeIntegritySample(norm, policy, sample(seq, { cameraState: 'ENDED' }), new Date(t));
      norm = res.normalizer; policy = res.policyState;
    }
    expect(res.decision).toBe('TERMINATE');
    expect(res.policyState.terminatedAt).not.toBeNull();
  });

  it('requires 5s for face absence red, 8s for terminate, and ignores UNAVAILABLE / NO_NEW_FRAME', () => {
    let norm = initialNormalizerState();
    let policy = initialIntegrityState();
    let t = 1_000_000;

    let res = normalizeIntegritySample(norm, policy, sample(1, { faceState: 'UNAVAILABLE' }), new Date(t));
    expect(res.decision).toBe('NONE');
    norm = res.normalizer; policy = res.policyState;

    t += 5000;
    res = normalizeIntegritySample(norm, policy, sample(2, { faceState: 'NO_NEW_FRAME' }), new Date(t));
    expect(res.decision).toBe('NONE');
    norm = res.normalizer; policy = res.policyState;

    t += 1000;
    res = normalizeIntegritySample(norm, policy, sample(3, { faceState: 'NO_FACE' }), new Date(t));
    expect(res.decision).toBe('NONE');
    norm = res.normalizer; policy = res.policyState;

    t += 4999;
    res = normalizeIntegritySample(norm, policy, sample(4, { faceState: 'NO_FACE' }), new Date(t));
    expect(res.decision).toBe('NONE');
    norm = res.normalizer; policy = res.policyState;

    t += 1;
    res = normalizeIntegritySample(norm, policy, sample(5, { faceState: 'NO_FACE' }), new Date(t));
    expect(res.decision).toBe('RED');
    expect(res.recoveryRequired).toBe(true);
    expect(res.recoveryReason).toBe('FACE_MISSING');
    norm = res.normalizer; policy = res.policyState;

    t += 3000;
    res = normalizeIntegritySample(norm, policy, sample(6, { faceState: 'NO_FACE' }), new Date(t));
    expect(res.decision).toBe('TERMINATE');
  });

  it('requires temporal stabilization for multiple faces and 10s silence reset for background noise', () => {
    let norm = initialNormalizerState();
    let policy = initialIntegrityState();
    let t = 1_000_000;

    // Single frame of MULTIPLE_FACES is debounced
    let res = normalizeIntegritySample(norm, policy, sample(1, { faceState: 'MULTIPLE_FACES' }), new Date(t));
    expect(res.decision).toBe('NONE');
    norm = res.normalizer; policy = res.policyState;

    // Second consecutive frame confirms MULTIPLE_FACES -> RED
    t += 1000;
    res = normalizeIntegritySample(norm, policy, sample(2, { faceState: 'MULTIPLE_FACES' }), new Date(t));
    expect(res.decision).toBe('RED');
    norm = res.normalizer; policy = res.policyState;

    // Third frame in same group does not double-count
    t += 1000;
    res = normalizeIntegritySample(norm, policy, sample(3, { faceState: 'MULTIPLE_FACES' }), new Date(t));
    expect(res.decision).toBe('NONE');
    norm = res.normalizer; policy = res.policyState;

    // Background noise: transient -> none, persistent -> yellow, 10s silence -> another yellow
    t += 1000;
    res = normalizeIntegritySample(norm, policy, sample(4, { faceState: 'ONE_FACE', backgroundNoise: 'TRANSIENT' }), new Date(t));
    expect(res.decision).toBe('NONE');
    norm = res.normalizer; policy = res.policyState;

    t += 1000;
    res = normalizeIntegritySample(norm, policy, sample(5, { backgroundNoise: 'PERSISTENT' }), new Date(t));
    expect(res.decision).toBe('YELLOW');
    norm = res.normalizer; policy = res.policyState;

    // 10s of silence (3 samples * 4s = 12s)
    for (let seq = 6; seq <= 8; seq++) {
      t += 4000;
      res = normalizeIntegritySample(norm, policy, sample(seq, { backgroundNoise: 'NONE' }), new Date(t));
      norm = res.normalizer; policy = res.policyState;
    }

    t += 1000;
    res = normalizeIntegritySample(norm, policy, sample(9, { backgroundNoise: 'PERSISTENT' }), new Date(t));
    expect(res.decision).toBe('YELLOW');
  });

  it('treats missing network samples (>5s gap) as UNKNOWN without fabricating continuous absence', () => {
    let norm = initialNormalizerState();
    let policy = initialIntegrityState();
    let t = 1_000_000;

    let res = normalizeIntegritySample(norm, policy, sample(1, { faceState: 'NO_FACE' }), new Date(t));
    expect(res.decision).toBe('NONE');
    norm = res.normalizer; policy = res.policyState;

    // 20-second network dropout: must NOT convert gap into 20s face absence!
    t += 20_000;
    res = normalizeIntegritySample(norm, policy, sample(2, { faceState: 'NO_FACE' }), new Date(t));
    expect(res.decision).toBe('NONE');
    expect(warningCounts(res.policyState)).toEqual({ yellow: 0, red: 0 });
  });

  it('keeps clipboard and gaze as REVIEW_ONLY', () => {
    const res = normalizeIntegritySample(
      initialNormalizerState(),
      initialIntegrityState(),
      sample(1, { clipboardObserved: true, gazeAway: true }),
      new Date(1_000_000),
    );
    expect(res.decision).toBe('REVIEW_ONLY');
    expect(warningCounts(res.policyState)).toEqual({ yellow: 0, red: 0 });
  });
});
