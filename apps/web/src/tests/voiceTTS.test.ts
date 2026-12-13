import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  initializeKokoro,
  synthesizeKokoro,
  cancelAudio,
  playAudioBlob,
  getActiveKokoroDevice,
  resetKokoroStateForTesting,
  type ActiveAudio,
} from '../lib/voice/tts';
import { KokoroTTS } from 'kokoro-js';

vi.mock('kokoro-js', () => {
  return {
    KokoroTTS: {
      from_pretrained: vi.fn(),
    },
  };
});

describe('Kokoro TTS Adapter (Local Speech Synthesis)', () => {
  let mockTTSInstance: {
    generate: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    resetKokoroStateForTesting();
    mockTTSInstance = {
      generate: vi.fn().mockResolvedValue({
        toBlob: () => new Blob(['fake-audio-bytes'], { type: 'audio/wav' }),
      }),
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('initializes WebGPU-first when WebGPU is available', async () => {
    vi.stubGlobal('navigator', { gpu: {} });
    vi.mocked(KokoroTTS.from_pretrained).mockResolvedValueOnce(
      mockTTSInstance as unknown as KokoroTTS,
    );

    const result = await initializeKokoro();

    expect(result.device).toBe('webgpu');
    expect(getActiveKokoroDevice()).toBe('webgpu');
    expect(KokoroTTS.from_pretrained).toHaveBeenCalledWith(
      'onnx-community/Kokoro-82M-v1.0-ONNX',
      {
        device: 'webgpu',
        dtype: 'fp32',
      },
    );
  });

  it('falls back to WASM when WebGPU initialization throws (Requirement 4)', async () => {
    vi.stubGlobal('navigator', { gpu: {} });
    vi.mocked(KokoroTTS.from_pretrained)
      .mockRejectedValueOnce(new Error('WebGPU adapter not found'))
      .mockResolvedValueOnce(mockTTSInstance as unknown as KokoroTTS);

    const result = await initializeKokoro();

    expect(result.device).toBe('wasm');
    expect(getActiveKokoroDevice()).toBe('wasm');
    expect(KokoroTTS.from_pretrained).toHaveBeenCalledTimes(2);
    expect(KokoroTTS.from_pretrained).toHaveBeenLastCalledWith(
      'onnx-community/Kokoro-82M-v1.0-ONNX',
      {
        device: 'wasm',
        dtype: 'q8',
      },
    );
  });

  it('initializes WASM directly when WebGPU is absent', async () => {
    vi.stubGlobal('navigator', {});
    vi.mocked(KokoroTTS.from_pretrained).mockResolvedValueOnce(
      mockTTSInstance as unknown as KokoroTTS,
    );

    const result = await initializeKokoro();
    expect(result.device).toBe('wasm');
    expect(KokoroTTS.from_pretrained).toHaveBeenCalledTimes(1);
  });

  it('handles total Kokoro initialization failure (Requirement 4)', async () => {
    vi.stubGlobal('navigator', {});
    vi.mocked(KokoroTTS.from_pretrained).mockRejectedValueOnce(
      new Error('Failed to fetch ONNX model from Hugging Face'),
    );

    await expect(initializeKokoro()).rejects.toThrow('Failed to fetch ONNX model');
    expect(getActiveKokoroDevice()).toBe('not loaded');
  });

  it('reuses loaded model across subsequent syntheses without re-fetching', async () => {
    vi.stubGlobal('navigator', {});
    vi.mocked(KokoroTTS.from_pretrained).mockResolvedValue(
      mockTTSInstance as unknown as KokoroTTS,
    );

    const output1 = await synthesizeKokoro('First line', 'af_heart');
    expect(output1.device).toBe('wasm');
    expect(KokoroTTS.from_pretrained).toHaveBeenCalledTimes(1);

    const output2 = await synthesizeKokoro('Second line', 'af_heart');
    expect(output2.device).toBe('wasm');
    // Model is reused, not re-fetched
    expect(KokoroTTS.from_pretrained).toHaveBeenCalledTimes(1);
  });

  it('does not overlap native model inference after local cancellation', async () => {
    vi.stubGlobal('navigator', {});
    vi.mocked(KokoroTTS.from_pretrained).mockResolvedValue(mockTTSInstance as unknown as KokoroTTS);
    let settle!: (value: unknown) => void;
    mockTTSInstance.generate.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
    const abort = new AbortController();
    const first = synthesizeKokoro('First', 'af_heart', abort.signal);
    await vi.waitFor(() => expect(mockTTSInstance.generate).toHaveBeenCalledTimes(1));
    abort.abort();
    await expect(synthesizeKokoro('Second', 'af_heart')).rejects.toThrow('busy');
    settle({ toBlob: () => new Blob(['late']) });
    await expect(first).rejects.toThrow('cancelled');
    await expect(synthesizeKokoro('Third', 'af_heart')).resolves.toMatchObject({ device: 'wasm' });
  });
  it('revokes audio on rejected play and ignores late events after cancellation', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    let reject!: (reason: Error) => void;
    const play = vi.fn().mockImplementation(() => new Promise<void>((_, r) => { reject = r; }));
    vi.stubGlobal('Audio', function (this: HTMLAudioElement, src: string) {
      this.src = src; this.play = play; this.pause = vi.fn(); return this;
    });
    const error = vi.fn(), ended = vi.fn();
    const audio = playAudioBlob(new Blob(['fixture']), { onError: error, onEnded: ended });
    const lateEnd = audio.player.onended;
    reject(new Error('autoplay denied'));
    await Promise.resolve(); await Promise.resolve();
    expect(error).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith(audio.url);
    lateEnd?.call(audio.player, new Event('ended'));
    expect(ended).not.toHaveBeenCalled();
    cancelAudio(audio);
    expect(revoke).toHaveBeenCalledTimes(1);
  });
  it('cancelAudio stops playback, removes listeners, resets src and revokes URL', () => {
    const mockAudio: ActiveAudio = {
      player: {
        pause: vi.fn(),
        onended: vi.fn(),
        onerror: vi.fn(),
        onplaying: vi.fn(),
        src: 'blob:http://localhost/test-uuid',
      } as unknown as HTMLAudioElement,
      url: 'blob:http://localhost/test-uuid',
    };

    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    cancelAudio(mockAudio);

    expect(mockAudio.player.pause).toHaveBeenCalled();
    expect(mockAudio.player.src).toBe('');
    expect(mockAudio.player.onended).toBeNull();
    expect(mockAudio.player.onerror).toBeNull();
    expect(mockAudio.player.onplaying).toBeNull();
    expect(revokeSpy).toHaveBeenCalledWith('blob:http://localhost/test-uuid');
  });

  it('playAudioBlob plays audio and invokes callbacks', () => {
    const mockPlay = vi.fn().mockResolvedValue(undefined);
    const mockPause = vi.fn();

    vi.stubGlobal('Audio', function (this: HTMLAudioElement, src: string) {
      this.src = src;
      this.play = mockPlay;
      this.pause = mockPause;
      return this;
    });

    const onPlaying = vi.fn();
    const onEnded = vi.fn();

    const blob = new Blob(['sample'], { type: 'audio/wav' });
    const active = playAudioBlob(blob, { onPlaying, onEnded });

    expect(mockPlay).toHaveBeenCalled();
    expect(active.url).toBeDefined();

    active.player.onplaying?.(new Event('playing'));
    expect(onPlaying).toHaveBeenCalled();

    active.player.onended?.(new Event('ended'));
    expect(onEnded).toHaveBeenCalled();
    expect(mockPause).toHaveBeenCalled();
  });

  it('pre-caches same-origin voice .bin in kokoro-voices after verifying size and SHA-256, and replaces corrupt cache entries', async () => {
    vi.stubGlobal('navigator', {});
    vi.mocked(KokoroTTS.from_pretrained).mockResolvedValue(mockTTSInstance as unknown as KokoroTTS);
    const validBytes = new Uint8Array(522240);
    // Stub crypto.subtle.digest to return the pinned SHA-256 for validBytes (522240 bytes) and mismatch for corruptBytes
    const expectedHex = 'd583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b';
    const expectedDigest = new Uint8Array(expectedHex.match(/.{2}/g)!.map(h => parseInt(h, 16))).buffer;
    const wrongDigest = new Uint8Array(32).buffer;
    vi.stubGlobal('crypto', {
      subtle: {
        digest: vi.fn().mockImplementation(async (_alg: string, buf: ArrayBuffer) =>
          buf.byteLength === 522240 ? expectedDigest : wrongDigest),
      },
    });
    const put = vi.fn().mockResolvedValue(undefined);
    const del = vi.fn().mockResolvedValue(true);
    const match = vi.fn().mockResolvedValueOnce(new Response(new Uint8Array([9, 9, 9]).buffer));
    vi.stubGlobal('caches', { open: vi.fn().mockResolvedValue({ match, put, delete: del }) });
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => validBytes.buffer,
    });
    vi.stubGlobal('fetch', fetchSpy);

    await initializeKokoro({
      modelId: 'onnx-community/Kokoro-82M-v1.0-ONNX',
      localModelPath: '/voice-assets/v1/kokoro/',
      wasmPaths: '/voice-assets/v1/ort/kokoro/',
      allowRemoteModels: false,
    });
    await synthesizeKokoro('Hello', 'af_heart');

    expect(del).toHaveBeenCalledWith(
      'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/af_heart.bin',
    );
    expect(fetchSpy).toHaveBeenCalledWith(
      '/voice-assets/v1/kokoro/onnx-community/Kokoro-82M-v1.0-ONNX/voices/af_heart.bin',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(put).toHaveBeenCalledWith(
      'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/af_heart.bin',
      expect.any(Response),
    );
    expect(mockTTSInstance.generate).toHaveBeenCalledWith('Hello', { voice: 'af_heart' });
  });

  it('rejects corrupt fetched voice .bin without caching or calling Kokoro generate', async () => {
    vi.stubGlobal('navigator', {});
    vi.mocked(KokoroTTS.from_pretrained).mockResolvedValue(mockTTSInstance as unknown as KokoroTTS);
    const put = vi.fn();
    vi.stubGlobal('caches', {
      open: vi.fn().mockResolvedValue({ match: vi.fn().mockResolvedValue(undefined), put, delete: vi.fn() }),
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new Uint8Array(100).buffer,
    }));

    await initializeKokoro({
      modelId: 'onnx-community/Kokoro-82M-v1.0-ONNX',
      localModelPath: '/voice-assets/v1/kokoro/',
      wasmPaths: '/voice-assets/v1/ort/kokoro/',
      allowRemoteModels: false,
    });
    await expect(synthesizeKokoro('Hello', 'af_heart')).rejects.toThrow('Corrupt local voice asset: af_heart');
    expect(put).not.toHaveBeenCalled();
    expect(mockTTSInstance.generate).not.toHaveBeenCalled();
  });

  it('fails cleanly on missing/unapproved local voice .bin before calling Kokoro generate', async () => {
    vi.stubGlobal('navigator', {});
    vi.mocked(KokoroTTS.from_pretrained).mockResolvedValue(mockTTSInstance as unknown as KokoroTTS);
    vi.stubGlobal('caches', {
      open: vi.fn().mockResolvedValue({ match: vi.fn().mockResolvedValue(undefined), put: vi.fn(), delete: vi.fn() }),
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));

    await initializeKokoro({
      modelId: 'onnx-community/Kokoro-82M-v1.0-ONNX',
      localModelPath: '/voice-assets/v1/kokoro/',
      wasmPaths: '/voice-assets/v1/ort/kokoro/',
      allowRemoteModels: false,
    });
    await expect(synthesizeKokoro('Hello', 'unapproved_voice')).rejects.toThrow('Missing local voice asset: unapproved_voice');
    expect(mockTTSInstance.generate).not.toHaveBeenCalled();
  });
});
