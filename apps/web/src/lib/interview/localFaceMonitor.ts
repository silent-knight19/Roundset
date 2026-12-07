/** MediaPipe Tasks Vision port; caller must supply independently approved local runtime assets.
 * No camera acquisition, recording, upload, biometric matching or automatic startup here. */
export interface FaceKeypoint {
  x: number;
  y: number;
  score?: number;
  label?: string;
}

export interface FaceDetection {
  categories?: readonly { score?: number }[];
  boundingBox?: { originX: number; originY: number; width: number; height: number };
  keypoints?: readonly FaceKeypoint[];
}

export interface LocalFaceDetector {
  detectForVideo(frame: HTMLVideoElement, timestampMs: number): { detections: readonly FaceDetection[] };
  close(): void;
}

export interface MediaPipeFaceRuntime {
  FilesetResolver: { forVisionTasks(path: string): Promise<unknown> };
  FaceDetector: {
    createFromOptions(fileset: unknown, options: {
      baseOptions: { modelAssetPath: string; delegate: 'CPU' };
      runningMode: 'VIDEO';
      minDetectionConfidence: number;
    }): Promise<LocalFaceDetector>;
  };
}

export type FaceObservation = 'UNAVAILABLE' | 'NO_NEW_FRAME' | 'NO_FACE' | 'ONE_FACE' | 'MULTIPLE_FACES';

export interface FaceSampleResult {
  observation: FaceObservation;
  gazeAway: boolean;
}

/** Self-hosted same-origin asset layout; verified by prepare-integrity-assets.mjs. */
export const FACE_ASSETS = Object.freeze({
  wasm: '/integrity-assets/v1/wasm',
  model: '/integrity-assets/v1/blaze_face_short_range.tflite',
});

export const FACE_THRESHOLDS = Object.freeze({
  minConfidence: 0.65,
  minBoxWidthRatio: 0.06,
  minBoxHeightRatio: 0.06,
  gazeYawThreshold: 0.28,
});

/** Dynamically loads the pinned @mediapipe/tasks-vision runtime only when face monitoring is initialized. */
export async function loadMediaPipeFaceRuntime(): Promise<MediaPipeFaceRuntime> {
  const mod = await import('@mediapipe/tasks-vision');
  return {
    FilesetResolver: mod.FilesetResolver as MediaPipeFaceRuntime['FilesetResolver'],
    FaceDetector: mod.FaceDetector as unknown as MediaPipeFaceRuntime['FaceDetector'],
  };
}

function isQualifyingDetection(d: FaceDetection, videoWidth: number, videoHeight: number): boolean {
  const score = d.categories?.[0]?.score;
  if (score !== undefined && (!Number.isFinite(score) || score < FACE_THRESHOLDS.minConfidence)) {
    return false;
  }
  if (d.boundingBox && videoWidth > 0 && videoHeight > 0) {
    const wRatio = d.boundingBox.width / videoWidth;
    const hRatio = d.boundingBox.height / videoHeight;
    if (!Number.isFinite(wRatio) || !Number.isFinite(hRatio) ||
        wRatio < FACE_THRESHOLDS.minBoxWidthRatio || hRatio < FACE_THRESHOLDS.minBoxHeightRatio) {
      return false;
    }
  }
  return true;
}

/** Contextual head-pose/gaze estimation from BlazeFace keypoints (right eye, left eye, nose tip).
 * Never stores biometric landmarks; returns only a coarse boolean for review-only observation. */
function isGazeAway(d: FaceDetection): boolean {
  const kp = d.keypoints;
  if (!kp || kp.length < 3) return false;
  const rightEye = kp[0];
  const leftEye = kp[1];
  const nose = kp[2];
  if (!rightEye || !leftEye || !nose) return false;
  const eyeSpan = Math.abs(leftEye.x - rightEye.x);
  if (!Number.isFinite(eyeSpan) || eyeSpan < 0.02) return false;
  const eyeMidX = (rightEye.x + leftEye.x) / 2;
  const yawRatio = Math.abs(nose.x - eyeMidX) / eyeSpan;
  return Number.isFinite(yawRatio) && yawRatio > FACE_THRESHOLDS.gazeYawThreshold;
}

export class LocalFaceMonitor {
  private closed = false;
  private previousFrame = -1;
  private previousTimestamp = -1;

  private constructor(private readonly detector: LocalFaceDetector) {}

  static async create(runtime: MediaPipeFaceRuntime, options?: { signal?: AbortSignal }): Promise<LocalFaceMonitor> {
    if (options?.signal?.aborted) throw new Error('Face monitor initialization aborted');
    const fileset = await runtime.FilesetResolver.forVisionTasks(FACE_ASSETS.wasm);
    if (options?.signal?.aborted) throw new Error('Face monitor initialization aborted');
    const detector = await runtime.FaceDetector.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: FACE_ASSETS.model, delegate: 'CPU' },
      runningMode: 'VIDEO',
      minDetectionConfidence: FACE_THRESHOLDS.minConfidence,
    });
    if (options?.signal?.aborted) {
      try { detector.close(); } catch { /* ignore cleanup failure on abort */ }
      throw new Error('Face monitor initialization aborted');
    }
    return new LocalFaceMonitor(detector);
  }

  sampleWithContext(video: HTMLVideoElement, timestampMs: number): FaceSampleResult {
    if (this.closed || !Number.isFinite(timestampMs) || timestampMs < 0 ||
        video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0 ||
        !Number.isFinite(video.currentTime) || video.paused || video.ended) {
      return { observation: 'UNAVAILABLE', gazeAway: false };
    }
    if (video.currentTime === this.previousFrame || timestampMs <= this.previousTimestamp) {
      return { observation: 'NO_NEW_FRAME', gazeAway: false };
    }
    this.previousFrame = video.currentTime;
    this.previousTimestamp = timestampMs;
    try {
      const result = this.detector.detectForVideo(video, timestampMs);
      if (!Array.isArray(result.detections)) return { observation: 'UNAVAILABLE', gazeAway: false };
      const valid = result.detections.filter(d => isQualifyingDetection(d, video.videoWidth, video.videoHeight));
      // A rejected detection is ambiguous, not proof the person is absent.
      if (valid.length === 0) return { observation: result.detections.length === 0 ? 'NO_FACE' : 'UNAVAILABLE', gazeAway: false };
      if (valid.length === 1) return { observation: 'ONE_FACE', gazeAway: isGazeAway(valid[0]!) };
      return { observation: 'MULTIPLE_FACES', gazeAway: false };
    } catch {
      return { observation: 'UNAVAILABLE', gazeAway: false };
    }
  }

  sample(video: HTMLVideoElement, timestampMs: number): FaceObservation {
    return this.sampleWithContext(video, timestampMs).observation;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detector.close();
  }
}
