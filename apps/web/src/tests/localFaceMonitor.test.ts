// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { FACE_ASSETS, LocalFaceMonitor, type FaceDetection, type MediaPipeFaceRuntime } from '../lib/interview/localFaceMonitor';

function setup() {
  const detectForVideo = vi.fn<(_frame: HTMLVideoElement, _time: number) => { detections: FaceDetection[] }>();
  const close = vi.fn();
  const forVisionTasks = vi.fn(async (_path: string) => ({}));
  const createFromOptions = vi.fn(async (_fileset: unknown, _options: unknown) => ({ detectForVideo, close }));
  const runtime: MediaPipeFaceRuntime = { FilesetResolver: { forVisionTasks }, FaceDetector: { createFromOptions } };
  const frame = { readyState: 2, videoWidth: 640, videoHeight: 480, currentTime: 1, paused: false, ended: false };
  return { runtime, detectForVideo, close, forVisionTasks, createFromOptions, frame, video: frame as unknown as HTMLVideoElement };
}

describe('local MediaPipe adapter, injected synthetic runtime', () => {
  it('uses only local asset paths and returns coarse counts without returning images', async () => {
    const f = setup();
    const monitor = await LocalFaceMonitor.create(f.runtime);
    expect(f.forVisionTasks).toHaveBeenCalledWith(FACE_ASSETS.wasm);
    expect(f.createFromOptions).toHaveBeenCalledWith({}, {
      baseOptions: { modelAssetPath: FACE_ASSETS.model, delegate: 'CPU' },
      runningMode: 'VIDEO',
      minDetectionConfidence: 0.65,
    });
    f.detectForVideo.mockReturnValueOnce({ detections: [] })
      .mockReturnValueOnce({ detections: [{ categories: [{ score: 0.9 }], boundingBox: { originX: 100, originY: 100, width: 120, height: 120 } }] })
      .mockReturnValueOnce({ detections: [{ categories: [{ score: 0.9 }] }, { categories: [{ score: 0.85 }] }] });
    expect(monitor.sample(f.video, 1)).toBe('NO_FACE');
    f.frame.currentTime = 2; expect(monitor.sample(f.video, 2)).toBe('ONE_FACE');
    f.frame.currentTime = 3; expect(monitor.sample(f.video, 3)).toBe('MULTIPLE_FACES');
    monitor.close(); monitor.close(); expect(f.close).toHaveBeenCalledTimes(1);
    expect(monitor.sample(f.video, 4)).toBe('UNAVAILABLE');
  });

  it('filters low-confidence or tiny detections and detects contextual gaze-away without biometric storage', async () => {
    const f = setup();
    const monitor = await LocalFaceMonitor.create(f.runtime);
    f.detectForVideo
      .mockReturnValueOnce({
        detections: [
          { categories: [{ score: 0.92 }], boundingBox: { originX: 100, originY: 80, width: 150, height: 160 },
            keypoints: [{ x: 0.4, y: 0.4 }, { x: 0.6, y: 0.4 }, { x: 0.5, y: 0.5 }] },
          { categories: [{ score: 0.4 }], boundingBox: { originX: 10, originY: 10, width: 80, height: 80 } },
          { categories: [{ score: 0.95 }], boundingBox: { originX: 10, originY: 10, width: 10, height: 10 } },
        ],
      })
      .mockReturnValueOnce({
        detections: [
          { categories: [{ score: 0.91 }], boundingBox: { originX: 100, originY: 80, width: 150, height: 160 },
            keypoints: [{ x: 0.4, y: 0.4 }, { x: 0.6, y: 0.4 }, { x: 0.62, y: 0.5 }] },
        ],
      });
    expect(monitor.sampleWithContext(f.video, 1)).toEqual({ observation: 'ONE_FACE', gazeAway: false });
    f.frame.currentTime = 2;
    expect(monitor.sampleWithContext(f.video, 2)).toEqual({ observation: 'ONE_FACE', gazeAway: true });
    monitor.close();
  });

  it('does not convert exclusively low-confidence or tiny detections into confirmed absence', async () => {
    const f = setup();
    const monitor = await LocalFaceMonitor.create(f.runtime);
    f.detectForVideo
      .mockReturnValueOnce({ detections: [{ categories: [{ score: 0.4 }] }] })
      .mockReturnValueOnce({ detections: [{ categories: [{ score: 0.95 }], boundingBox: { originX: 10, originY: 10, width: 10, height: 10 } }] })
      .mockReturnValueOnce({ detections: [] });
    expect(monitor.sample(f.video, 1)).toBe('UNAVAILABLE');
    f.frame.currentTime = 2; expect(monitor.sample(f.video, 2)).toBe('UNAVAILABLE');
    f.frame.currentTime = 3; expect(monitor.sample(f.video, 3)).toBe('NO_FACE');
    monitor.close();
  });

  it('aborts and closes detector if cancelled during async initialization', async () => {
    const f = setup();
    const ac = new AbortController();
    f.createFromOptions.mockImplementationOnce(async () => {
      ac.abort();
      return { detectForVideo: f.detectForVideo, close: f.close };
    });
    await expect(LocalFaceMonitor.create(f.runtime, { signal: ac.signal })).rejects.toThrow('aborted');
    expect(f.close).toHaveBeenCalledTimes(1);
  });

  it('does not interpret stale frames, missing media or detector failure as face absence', async () => {
    const f = setup();
    const monitor = await LocalFaceMonitor.create(f.runtime);
    f.detectForVideo.mockReturnValueOnce({ detections: [{}] }).mockImplementationOnce(() => { throw Error('synthetic'); });
    expect(monitor.sample(f.video, 1)).toBe('ONE_FACE');
    expect(monitor.sample(f.video, 2)).toBe('NO_NEW_FRAME');
    f.frame.currentTime = 2; f.frame.paused = true;
    expect(monitor.sample(f.video, 3)).toBe('UNAVAILABLE');
    f.frame.paused = false;
    expect(monitor.sample(f.video, 4)).toBe('UNAVAILABLE');
    expect(f.detectForVideo).toHaveBeenCalledTimes(2);
    monitor.close();
  });
});
