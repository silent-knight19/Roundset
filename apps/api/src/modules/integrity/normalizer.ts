import type {
  IntegrityDecision,
  IntegrityRecoveryReason,
  SubmitIntegrityObservationRequest,
} from '@roundset/contracts';
import {
  INTEGRITY_LIMITS,
  decideIntegrity,
  type Evidence,
  type IntegrityState,
} from './policy.js';
import type { IntegrityIncidentRecord, IntegrityNormalizerState } from './storageSchemas.js';

/** Maximum server wall-clock gap between consecutive samples that can be credited
 * as continuous duration. Larger gaps are treated as UNKNOWN network dropouts. */
export const MAX_SAMPLE_GAP_MS = 5_000;
export const MULTI_FACE_CONFIRM_SAMPLES = 2;

export function initialNormalizerState(): IntegrityNormalizerState {
  return {
    lastSampleAt: null,
    fullscreenGroupId: null,
    fullscreenStartedAt: null,
    fullscreenContinuousMs: 0,
    deviceGroupId: null,
    deviceStartedAt: null,
    deviceContinuousMs: 0,
    faceGroupId: null,
    faceStartedAt: null,
    faceContinuousMs: 0,
    multiFaceGroupId: null,
    multiFaceStreak: 0,
    noiseGroupId: null,
    silenceMs: 0,
  };
}

export interface NormalizedOutcome {
  normalizer: IntegrityNormalizerState;
  policyState: IntegrityState;
  decision: IntegrityDecision;
  recoveryRequired: boolean;
  recoveryReason: IntegrityRecoveryReason | null;
  recoveryDeadlineAt: Date | null;
  incidents: IntegrityIncidentRecord[];
}

function decisionPriority(d: IntegrityDecision): number {
  switch (d) {
    case 'TERMINATE': return 4;
    case 'RED': return 3;
    case 'YELLOW': return 2;
    case 'REVIEW_ONLY': return 1;
    case 'NONE': return 0;
  }
}

/**
 * Normalizes untrusted browser observation samples into server-authoritative
 * integrity evidence, enforces contiguous-coverage limits, and evaluates the
 * canonical policy without trusting client timestamps or severities.
 */
export function normalizeIntegritySample(
  prevNorm: IntegrityNormalizerState,
  prevPolicy: IntegrityState,
  sample: SubmitIntegrityObservationRequest,
  serverNow: Date,
): NormalizedOutcome {
  const nowMs = serverNow.getTime();
  const prevMs = prevNorm.lastSampleAt ? prevNorm.lastSampleAt.getTime() : null;
  const rawElapsedMs = prevMs !== null ? Math.max(0, nowMs - prevMs) : 0;
  const gapTooLarge = prevMs !== null && rawElapsedMs > MAX_SAMPLE_GAP_MS;
  const creditedMs = prevMs === null || gapTooLarge ? 0 : rawElapsedMs;

  const norm: IntegrityNormalizerState = {
    ...prevNorm,
    lastSampleAt: serverNow,
    // Missing network samples are UNKNOWN: do not carry over unconfirmed streaks across gaps.
    ...(gapTooLarge ? {
      fullscreenContinuousMs: 0,
      fullscreenStartedAt: prevNorm.fullscreenGroupId ? serverNow : null,
      deviceContinuousMs: 0,
      deviceStartedAt: prevNorm.deviceGroupId ? serverNow : null,
      faceContinuousMs: 0,
      faceStartedAt: prevNorm.faceGroupId ? serverNow : null,
      multiFaceStreak: 0,
      silenceMs: 0,
    } : {}),
  };

  const evidenceList: Evidence[] = [];

  // 1. Required camera & microphone
  const cameraOk = sample.cameraState === 'LIVE';
  const micOk = sample.microphoneState === 'LIVE' || sample.microphoneState === 'VOICE_OWNED';
  if (!cameraOk || !micOk) {
    if (!norm.deviceGroupId) {
      norm.deviceGroupId = 'dev_' + sample.sequence;
      norm.deviceStartedAt = serverNow;
      norm.deviceContinuousMs = 0;
    } else {
      norm.deviceContinuousMs += creditedMs;
    }
    evidenceList.push({
      groupId: norm.deviceGroupId,
      kind: 'DEVICE_MISSING',
      continuousMs: norm.deviceContinuousMs,
    });
  } else {
    norm.deviceGroupId = null;
    norm.deviceStartedAt = null;
    norm.deviceContinuousMs = 0;
  }

  // 2. Face absence & multiple faces (only when camera is live and detector produced a frame)
  if (cameraOk && sample.faceState === 'NO_FACE') {
    if (!norm.faceGroupId) {
      norm.faceGroupId = 'face_' + sample.sequence;
      norm.faceStartedAt = serverNow;
      norm.faceContinuousMs = 0;
    } else {
      norm.faceContinuousMs += creditedMs;
    }
    evidenceList.push({
      groupId: norm.faceGroupId,
      kind: 'FACE_MISSING',
      continuousMs: norm.faceContinuousMs,
    });
    norm.multiFaceGroupId = null;
    norm.multiFaceStreak = 0;
  } else if (cameraOk && sample.faceState === 'MULTIPLE_FACES') {
    norm.faceGroupId = null;
    norm.faceStartedAt = null;
    norm.faceContinuousMs = 0;
    norm.multiFaceStreak += 1;
    if (norm.multiFaceStreak >= MULTI_FACE_CONFIRM_SAMPLES) {
      if (!norm.multiFaceGroupId) norm.multiFaceGroupId = 'mface_' + sample.sequence;
      evidenceList.push({
        groupId: norm.multiFaceGroupId,
        kind: 'MULTIPLE_FACES',
        continuousMs: creditedMs,
      });
    }
  } else if (cameraOk && sample.faceState === 'ONE_FACE') {
    norm.faceGroupId = null;
    norm.faceStartedAt = null;
    norm.faceContinuousMs = 0;
    norm.multiFaceGroupId = null;
    norm.multiFaceStreak = 0;
  } else {
    // UNAVAILABLE or NO_NEW_FRAME: never treat detector failure or stale frame as face absence.
    norm.faceGroupId = null;
    norm.faceStartedAt = null;
    norm.faceContinuousMs = 0;
    norm.multiFaceStreak = 0;
  }

  // 3. Fullscreen & tab visibility (grouped together so related tab switches do not double-count)
  if (!sample.fullscreen || !sample.tabVisible) {
    if (!norm.fullscreenGroupId) {
      norm.fullscreenGroupId = 'fs_' + sample.sequence;
      norm.fullscreenStartedAt = serverNow;
      norm.fullscreenContinuousMs = 0;
    } else {
      norm.fullscreenContinuousMs += creditedMs;
    }
    evidenceList.push({
      groupId: norm.fullscreenGroupId,
      kind: !sample.fullscreen ? 'FULLSCREEN_EXIT' : 'TAB_SWITCH',
      continuousMs: norm.fullscreenContinuousMs,
    });
  } else {
    norm.fullscreenGroupId = null;
    norm.fullscreenStartedAt = null;
    norm.fullscreenContinuousMs = 0;
  }

  // 4. Background voice / noise
  if (sample.backgroundNoise === 'NONE') {
    norm.silenceMs += creditedMs;
    norm.noiseGroupId = null;
  } else if (sample.backgroundNoise === 'TRANSIENT') {
    norm.silenceMs = 0;
  } else if (sample.backgroundNoise === 'PERSISTENT') {
    const precedingSilenceMs = norm.silenceMs;
    norm.silenceMs = 0;
    if (!norm.noiseGroupId) norm.noiseGroupId = 'noise_' + sample.sequence;
    evidenceList.push({
      groupId: norm.noiseGroupId,
      kind: 'BACKGROUND_VOICE',
      continuousMs: creditedMs,
      persistent: true,
      precedingSilenceMs,
    });
  }

  // 5. Contextual review-only observations (clipboard & gaze)
  if (sample.clipboardObserved) {
    evidenceList.push({ groupId: 'clip_' + sample.sequence, kind: 'CLIPBOARD', continuousMs: 0 });
  }
  if (sample.gazeAway) {
    evidenceList.push({ groupId: 'gaze_' + sample.sequence, kind: 'GAZE', continuousMs: 0 });
  }

  let policyState = prevPolicy;
  let topDecision: IntegrityDecision = 'NONE';
  const incidents: IntegrityIncidentRecord[] = [];
  const effectiveNow = Math.max(nowMs, policyState.lastDecisionAt);

  for (const ev of evidenceList) {
    const res = decideIntegrity(policyState, ev, effectiveNow);
    policyState = res.state;
    if (decisionPriority(res.decision) > decisionPriority(topDecision)) {
      topDecision = res.decision;
    }
    if (res.decision !== 'NONE') {
      incidents.push({
        sequence: sample.sequence,
        kind: ev.kind,
        decision: res.decision,
        at: serverNow,
        groupId: ev.groupId,
      });
    }
  }

  // Compute server-authoritative recovery requirements
  let recoveryRequired = false;
  let recoveryReason: IntegrityRecoveryReason | null = null;
  let recoveryDeadlineAt: Date | null = null;

  if (policyState.terminatedAt === null) {
    if (norm.deviceGroupId !== null && norm.deviceStartedAt !== null) {
      recoveryRequired = true;
      recoveryReason = 'DEVICE_MISSING';
      const remaining = Math.max(0, INTEGRITY_LIMITS.deviceTerminateMs - norm.deviceContinuousMs);
      recoveryDeadlineAt = new Date(nowMs + remaining);
    } else if (norm.faceGroupId !== null && norm.faceContinuousMs >= INTEGRITY_LIMITS.faceRedMs) {
      recoveryRequired = true;
      recoveryReason = 'FACE_MISSING';
      const remaining = Math.max(0, INTEGRITY_LIMITS.faceTerminateMs - norm.faceContinuousMs);
      recoveryDeadlineAt = new Date(nowMs + remaining);
    } else if (norm.fullscreenGroupId !== null && norm.fullscreenContinuousMs >= INTEGRITY_LIMITS.fullscreenGraceMs) {
      recoveryRequired = true;
      recoveryReason = 'FULLSCREEN_EXIT';
      recoveryDeadlineAt = null;
    }
  }

  return {
    normalizer: norm,
    policyState,
    decision: topDecision,
    recoveryRequired,
    recoveryReason,
    recoveryDeadlineAt,
    incidents,
  };
}
