/** Offline Phase 6 policy reference. Only server-normalized evidence may enter a future adapter. */
export const INTEGRITY_LIMITS = Object.freeze({
  yellow: 5, red: 2, fullscreenGraceMs: 3_000, deviceRedMs: 30_000,
  deviceTerminateMs: 75_000, faceRedMs: 5_000, faceTerminateMs: 8_000,
  noiseResetMs: 10_000, cooldownMs: 900_000,
});
export type EvidenceKind = 'FULLSCREEN_EXIT' | 'TAB_SWITCH' | 'DEVICE_MISSING' | 'FACE_MISSING' |
  'MULTIPLE_FACES' | 'BACKGROUND_VOICE' | 'CLIPBOARD' | 'GAZE';
export type Severity = 'YELLOW' | 'RED';
export interface Evidence {
  /** Internal correlation identifier, never a caller-supplied authority. */
  groupId: string;
  kind: EvidenceKind;
  /** Confirmed continuous duration, not elapsed time since an unconfirmed report. */
  continuousMs: number;
  /** For background voice only: normalizer confirms persistence and prior silence. */
  persistent?: boolean;
  precedingSilenceMs?: number;
}
export interface IntegrityState {
  readonly groups: readonly { readonly id: string; readonly severity: Severity }[];
  readonly noiseSeen: boolean;
  readonly lastDecisionAt: number;
  readonly terminatedAt: number | null;
  readonly cooldownUntil: number | null;
}
export function initialIntegrityState(): IntegrityState {
  return { groups: [], noiseSeen: false, lastDecisionAt: 0, terminatedAt: null, cooldownUntil: null };
}
export function warningCounts(state: IntegrityState) {
  return { yellow: state.groups.filter(g => g.severity === 'YELLOW').length,
    red: state.groups.filter(g => g.severity === 'RED').length };
}
export type Decision = 'NONE' | 'REVIEW_ONLY' | 'YELLOW' | 'RED' | 'TERMINATE';
export interface IntegrityResult { state: IntegrityState; decision: Decision; pauseActions: boolean }
function validTime(value: number) { return Number.isSafeInteger(value) && value >= 0; }
function classify(e: Evidence): Decision {
  switch (e.kind) {
    case 'FULLSCREEN_EXIT': case 'TAB_SWITCH': return e.continuousMs >= INTEGRITY_LIMITS.fullscreenGraceMs ? 'YELLOW' : 'NONE';
    case 'DEVICE_MISSING': return e.continuousMs >= INTEGRITY_LIMITS.deviceTerminateMs ? 'TERMINATE' : e.continuousMs >= INTEGRITY_LIMITS.deviceRedMs ? 'RED' : 'YELLOW';
    case 'FACE_MISSING': return e.continuousMs >= INTEGRITY_LIMITS.faceTerminateMs ? 'TERMINATE' : e.continuousMs >= INTEGRITY_LIMITS.faceRedMs ? 'RED' : 'NONE';
    case 'MULTIPLE_FACES': return 'RED';
    case 'BACKGROUND_VOICE': return e.persistent === true ? 'YELLOW' : 'NONE';
    case 'CLIPBOARD': case 'GAZE': return 'REVIEW_ONLY';
    default: throw new Error('Unknown integrity evidence');
  }
}
/** Pure decision; no clock, persistence, browser trust or interview mutation inside this module. */
export function decideIntegrity(state: IntegrityState, e: Evidence, serverNow: number): IntegrityResult {
  if (!validTime(serverNow) || serverNow < state.lastDecisionAt || serverNow > Number.MAX_SAFE_INTEGER - INTEGRITY_LIMITS.cooldownMs ||
      !validTime(e.continuousMs) || (e.precedingSilenceMs !== undefined && !validTime(e.precedingSilenceMs)) ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(e.groupId)) throw new Error('Invalid integrity evidence');
  if (state.terminatedAt !== null) return { state, decision: 'NONE', pauseActions: false };
  const next = { ...state, lastDecisionAt: serverNow };
  const pauseActions = e.kind === 'DEVICE_MISSING';
  const old = state.groups.find(g => g.id === e.groupId);
  let decision = classify(e);
  if (e.kind === 'BACKGROUND_VOICE' && decision === 'YELLOW') {
    if (!old && state.noiseSeen && (e.precedingSilenceMs ?? 0) < INTEGRITY_LIMITS.noiseResetMs) decision = 'NONE';
    if (decision === 'YELLOW') next.noiseSeen = true;
  }
  const terminate = (): IntegrityResult => ({ state: { ...next, terminatedAt: serverNow,
    cooldownUntil: serverNow + INTEGRITY_LIMITS.cooldownMs }, decision: 'TERMINATE', pauseActions: false });
  if (decision === 'TERMINATE') return terminate();
  if (decision === 'NONE' || decision === 'REVIEW_ONLY') return { state: next, decision, pauseActions };
  // A continuing group never receives a new warning merely for another sample.
  // It may upgrade once to red; remove the prior yellow rather than double-count.
  if (old?.severity === 'RED' || (old?.severity === 'YELLOW' && decision === 'YELLOW')) return { state: next, decision: 'NONE', pauseActions };
  const counts = warningCounts(state);
  if (counts.red >= INTEGRITY_LIMITS.red) return terminate();
  const severity: Severity = decision === 'RED' || counts.yellow >= INTEGRITY_LIMITS.yellow ? 'RED' : 'YELLOW';
  return { state: { ...next, groups: [...state.groups.filter(g => g.id !== e.groupId), { id: e.groupId, severity }] },
    decision: severity, pauseActions };
}
export function cooldownActive(state: IntegrityState, serverNow: number): boolean {
  if (!validTime(serverNow)) throw new Error('Invalid server time');
  return state.cooldownUntil !== null && serverNow < state.cooldownUntil;
}
