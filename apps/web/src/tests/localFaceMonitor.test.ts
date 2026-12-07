// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { FACE_ASSETS, LocalFaceMonitor, type MediaPipeFaceRuntime } from '../lib/interview/localFaceMonitor';

function setup() {
  const detectForVideo = vi.fn<(_frame: HTMLVideoElement, _time: number) => { detections: unknown[] }>();
  const close = vi.fn();
  const forVisionTasks = vi.fn(async (_path: string) => ({}));
  const createFromOptions = vi.fn(async (_fileset: unknown, _options: unknown) => ({ detectForVideo, close }));
  const runtime: MediaPipeFaceRuntime = { FilesetResolver: { forVisionTasks }, FaceDetector: { createFromOptions } };
  const frame = { readyState: 2, videoWidth: 640, videoHeight: 480, currentTime: 1, paused: false, ended: false };
  return { runtime, detectForVideo, close, forVisionTasks, createFromOptions, frame, video: frame as unknown as HTMLVideoElement };
}
describe('local MediaPipe adapter, injected synthetic runtime', () => {
  it('uses only local asset paths and returns coarse counts without returning images', async () => {
    const f = setup(); const monitor = await LocalFaceMonitor.create(f.runtime);
    expect(f.forVisionTasks).toHaveBeenCalledWith(FACE_ASSETS.wasm);
    expect(f.createFromOptions).toHaveBeenCalledWith({}, {
      baseOptions: { modelAssetPath: FACE_ASSETS.model, delegate: 'CPU' },
      runningMode: 'VIDEO', minDetectionConfidence: 0.65,
    });
    f.detectForVideo.mockReturnValueOnce({ detections: [] }).mockReturnValueOnce({ detections: [{}] })
      .mockReturnValueOnce({ detections: [{}, {}] });
    expect(monitor.sample(f.video, 1)).toBe('NO_FACE');
    f.frame.currentTime = 2; expect(monitor.sample(f.video, 2)).toBe('ONE_FACE');
    f.frame.currentTime = 3; expect(monitor.sample(f.video, 3)).toBe('MULTIPLE_FACES');
    monitor.close(); monitor.close(); expect(f.close).toHaveBeenCalledTimes(1);
    expect(monitor.sample(f.video, 4)).toBe('UNAVAILABLE');
  });
  it('does not interpret stale frames, missing media or detector failure as face absence', async () => {
    const f = setup(); const monitor = await LocalFaceMonitor.create(f.runtime);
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
