import { describe, expect, it } from 'vitest';
import { initialIntegrityState, decideIntegrity, warningCounts, cooldownActive, type Evidence, type EvidenceKind } from '../src/modules/integrity/policy.js';

const event = (kind: EvidenceKind, groupId: string, continuousMs = 0, extra: Partial<Evidence> = {}): Evidence =>
  ({ kind, groupId, continuousMs, ...extra });

describe('offline integrity policy (no runtime enforcement)', () => {
  it('issues five yellow then two red warnings, then terminates and fixes cooldown', () => {
    let state = initialIntegrityState();
    for (let i = 0; i < 7; i++) {
      const result = decideIntegrity(state, event('FULLSCREEN_EXIT', 'g' + i, 3000), 100 + i);
      expect(result.decision).toBe(i < 5 ? 'YELLOW' : 'RED');
      state = result.state;
    }
    expect(warningCounts(state)).toEqual({ yellow: 5, red: 2 });
    const result = decideIntegrity(state, event('FULLSCREEN_EXIT', 'g7', 3000), 107);
    expect(result.decision).toBe('TERMINATE');
    expect(result.state.cooldownUntil).toBe(900107);
    expect(cooldownActive(result.state, 900106)).toBe(true);
    expect(cooldownActive(result.state, 900107)).toBe(false);
    expect(decideIntegrity(result.state, event('MULTIPLE_FACES', 'late'), 108).state).toBe(result.state);
  });
  it('groups device warnings, requests immediate action suspension and enforces threshold boundaries in the reference model', () => {
    const yellow = decideIntegrity(initialIntegrityState(), event('DEVICE_MISSING', 'device'), 100);
    expect(yellow.pauseActions).toBe(true);
    expect(yellow.decision).toBe('YELLOW');
    expect(decideIntegrity(yellow.state, event('DEVICE_MISSING', 'device', 29999), 101).decision).toBe('NONE');
    const red = decideIntegrity(yellow.state, event('DEVICE_MISSING', 'device', 30000), 102);
    expect(red.decision).toBe('RED');
    expect(warningCounts(red.state)).toEqual({ yellow: 0, red: 1 });
    expect(decideIntegrity(red.state, event('DEVICE_MISSING', 'device', 74999), 103).decision).toBe('NONE');
    expect(decideIntegrity(red.state, event('DEVICE_MISSING', 'device', 75000), 104).decision).toBe('TERMINATE');
  });
  it('does not count face absence before five seconds and terminates after eight confirmed seconds', () => {
    const state = initialIntegrityState();
    expect(decideIntegrity(state, event('FACE_MISSING', 'face', 4999), 100).decision).toBe('NONE');
    const red = decideIntegrity(state, event('FACE_MISSING', 'face', 5000), 100);
    expect(red.decision).toBe('RED');
    expect(decideIntegrity(red.state, event('FACE_MISSING', 'face', 7999), 101).decision).toBe('NONE');
    expect(decideIntegrity(red.state, event('FACE_MISSING', 'face', 8000), 101).decision).toBe('TERMINATE');
  });
  it('deduplicates overlapping evidence under a normalized group, upgrades once, and never counts replay as another red', () => {
    const yellow = decideIntegrity(initialIntegrityState(), event('FULLSCREEN_EXIT', 'g', 3000), 100);
    expect(decideIntegrity(yellow.state, event('TAB_SWITCH', 'g', 3000), 101).decision).toBe('NONE');
    const red = decideIntegrity(yellow.state, event('MULTIPLE_FACES', 'g'), 102);
    expect(warningCounts(red.state)).toEqual({ yellow: 0, red: 1 });
    const other = decideIntegrity(red.state, event('MULTIPLE_FACES', 'g2'), 103);
    expect(decideIntegrity(other.state, event('MULTIPLE_FACES', 'g'), 104).decision).toBe('NONE');
    expect(decideIntegrity(other.state, event('MULTIPLE_FACES', 'g3'), 105).decision).toBe('TERMINATE');
  });
  it('keeps paste and gaze as review-only, respects fullscreen grace, and treats multiple faces as severe', () => {
    const state = initialIntegrityState();
    expect(decideIntegrity(state, event('FULLSCREEN_EXIT', 'exit', 2999), 100).decision).toBe('NONE');
    expect(decideIntegrity(state, event('CLIPBOARD', 'paste'), 100).decision).toBe('REVIEW_ONLY');
    expect(decideIntegrity(state, event('GAZE', 'gaze'), 100).decision).toBe('REVIEW_ONLY');
    expect(decideIntegrity(state, event('MULTIPLE_FACES', 'face'), 100).decision).toBe('RED');
  });
  it('requires confirmed persistence and ten continuous seconds of silence before another noise incident', () => {
    const state = initialIntegrityState();
    expect(decideIntegrity(state, event('BACKGROUND_VOICE', 'noise'), 100).decision).toBe('NONE');
    const first = decideIntegrity(state, event('BACKGROUND_VOICE', 'noise', 100, { persistent: true }), 100);
    expect(first.decision).toBe('YELLOW');
    expect(decideIntegrity(first.state, event('BACKGROUND_VOICE', 'noise', 100, { persistent: true }), 101).decision).toBe('NONE');
    expect(decideIntegrity(first.state, event('BACKGROUND_VOICE', 'other', 100, { persistent: true, precedingSilenceMs: 9999 }), 101).decision).toBe('NONE');
    expect(decideIntegrity(first.state, event('BACKGROUND_VOICE', 'other', 100, { persistent: true, precedingSilenceMs: 10000 }), 101).decision).toBe('YELLOW');
  });
  it('rejects invalid duration and backward server time', () => {
    const state = decideIntegrity(initialIntegrityState(), event('CLIPBOARD', 'paste'), 100).state;
    expect(() => decideIntegrity(state, event('GAZE', 'bad', -1), 102)).toThrow();
    expect(() => decideIntegrity(state, event('GAZE', 'bad'), 99)).toThrow();
  });
});
