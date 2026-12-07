/** MediaPipe Tasks Vision port; caller must supply independently approved local runtime assets.
 * No module import, camera acquisition, recording, upload or automatic startup here. */
export interface LocalFaceDetector {
  detectForVideo(frame: HTMLVideoElement, timestampMs: number): { detections: readonly unknown[] };
  close(): void;
}
export interface MediaPipeFaceRuntime {
  FilesetResolver: { forVisionTasks(path: string): Promise<unknown> };
  FaceDetector: { createFromOptions(fileset: unknown, options: {
    baseOptions: { modelAssetPath: string; delegate: 'CPU' }; runningMode: 'VIDEO';
    minDetectionConfidence: number;
  }): Promise<LocalFaceDetector> };
}
export type FaceObservation = 'UNAVAILABLE' | 'NO_NEW_FRAME' | 'NO_FACE' | 'ONE_FACE' | 'MULTIPLE_FACES';

/** Provisional self-hosted asset layout. Not provisioned or approved for live use. */
export const FACE_ASSETS = Object.freeze({
  wasm: '/integrity-assets/v1/wasm',
  model: '/integrity-assets/v1/blaze_face_short_range.tflite',
});
export class LocalFaceMonitor {
  private closed = false;
  private previousFrame = -1;
  private previousTimestamp = -1;
  private constructor(private readonly detector: LocalFaceDetector) {}
  static async create(runtime: MediaPipeFaceRuntime): Promise<LocalFaceMonitor> {
    const fileset = await runtime.FilesetResolver.forVisionTasks(FACE_ASSETS.wasm);
    const detector = await runtime.FaceDetector.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: FACE_ASSETS.model, delegate: 'CPU' },
      runningMode: 'VIDEO', minDetectionConfidence: 0.65,
    });
    return new LocalFaceMonitor(detector);
  }
  sample(video: HTMLVideoElement, timestampMs: number): FaceObservation {
    if (this.closed || !Number.isFinite(timestampMs) || timestampMs < 0 ||
        video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0 ||
        !Number.isFinite(video.currentTime) || video.paused || video.ended) return 'UNAVAILABLE';
    if (video.currentTime === this.previousFrame || timestampMs <= this.previousTimestamp) return 'NO_NEW_FRAME';
    this.previousFrame = video.currentTime;
    this.previousTimestamp = timestampMs;
    try {
      const result = this.detector.detectForVideo(video, timestampMs);
      if (!Array.isArray(result.detections)) return 'UNAVAILABLE';
      return result.detections.length === 0 ? 'NO_FACE' :
        result.detections.length === 1 ? 'ONE_FACE' : 'MULTIPLE_FACES';
    } catch { return 'UNAVAILABLE'; }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detector.close();
  }
}
