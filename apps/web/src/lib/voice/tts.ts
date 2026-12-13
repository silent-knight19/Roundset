import { KokoroTTS } from 'kokoro-js';
import { env } from '@huggingface/transformers';

export type KokoroDevice = 'webgpu' | 'wasm';

export interface KokoroInitOptions {
  modelId?: string;
  localModelPath?: string;
  wasmPaths?: string;
  allowRemoteModels?: boolean;
}

export interface TTSOutput {
  blob: Blob;
  device: KokoroDevice;
  modelLoadMs: number;
}

export interface ActiveAudio {
  player: HTMLAudioElement;
  url: string;
}

let loadedModel: KokoroTTS | null = null;
let initializingPromise: Promise<{
  tts: KokoroTTS;
  device: KokoroDevice;
}> | null = null;
let activeDevice: KokoroDevice = 'wasm';
let synthesisBusy = false;
let selfHostedConfig: { localModelPath: string; modelId: string } | null = null;
const cancelledPlayers = new WeakSet<HTMLAudioElement>();

const APPROVED_VOICE_FILES: Readonly<Record<string, { bytes: number; sha256: string }>> = {
  af_bella: {
    bytes: 522240,
    sha256: 'f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b',
  },
  af_heart: {
    bytes: 522240,
    sha256: 'd583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b',
  },
  am_michael: {
    bytes: 522240,
    sha256: '1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1',
  },
};

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle?.digest) {
    throw new Error('Local voice digest verification unavailable');
  }
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

async function isExpectedVoiceBytes(buf: ArrayBuffer, expected: { bytes: number; sha256: string }): Promise<boolean> {
  if (buf.byteLength !== expected.bytes) return false;
  return (await sha256Hex(buf)) === expected.sha256;
}

async function ensureLocalVoiceCached(
  voice: string,
  cfg: { localModelPath: string; modelId: string },
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new Error('Voice synthesis cancelled');
  const expected = Object.hasOwn(APPROVED_VOICE_FILES, voice) ? APPROVED_VOICE_FILES[voice] : undefined;
  if (!expected) throw new Error(`Missing local voice asset: ${voice}`);
  if (typeof caches === 'undefined') throw new Error('Local voice cache unavailable');
  const cache = await caches.open('kokoro-voices');
  const cacheKey = `https://huggingface.co/${cfg.modelId}/resolve/main/voices/${voice}.bin`;
  const existing = await cache.match(cacheKey);
  if (existing) {
    const cachedBuf = await existing.arrayBuffer();
    if (signal?.aborted) throw new Error('Voice synthesis cancelled');
    if (await isExpectedVoiceBytes(cachedBuf, expected)) return;
    await cache.delete(cacheKey);
  }
  const localUrl = `${cfg.localModelPath.replace(/\/+$/, '')}/${cfg.modelId}/voices/${voice}.bin`;
  const resp = await fetch(localUrl, { signal, cache: 'no-store' });
  if (!resp.ok) throw new Error(`Missing local voice asset: ${voice}`);
  const buf = await resp.arrayBuffer();
  if (signal?.aborted) throw new Error('Voice synthesis cancelled');
  if (!(await isExpectedVoiceBytes(buf, expected))) {
    throw new Error(`Corrupt local voice asset: ${voice}`);
  }
  await cache.put(cacheKey, new Response(buf, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }));
}

export function getActiveKokoroDevice(): string {
  if (!loadedModel) return 'not loaded';
  return activeDevice;
}

export async function initializeKokoro(options?: KokoroInitOptions): Promise<{
  tts: KokoroTTS;
  device: KokoroDevice;
}> {
  if (loadedModel) {
    return { tts: loadedModel, device: activeDevice };
  }

  if (initializingPromise) {
    return initializingPromise;
  }

  if (options?.allowRemoteModels === false) {
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    const localPath = options.localModelPath ?? '/voice-assets/v1/kokoro/';
    env.localModelPath = localPath;
    if (options.wasmPaths && env.backends?.onnx?.wasm) {
      env.backends.onnx.wasm.wasmPaths = options.wasmPaths;
    }
    const id = options.modelId ?? (import.meta.env.DEV ? 'onnx-community/Kokoro-82M-v1.0-ONNX' : '/voice-assets/v1/kokoro');
    selfHostedConfig = { localModelPath: localPath, modelId: id };
  }
  const modelId = options?.modelId ?? (import.meta.env.DEV ? 'onnx-community/Kokoro-82M-v1.0-ONNX' : '/voice-assets/v1/kokoro');

  initializingPromise = (async () => {
    const hasWebGPU =
      typeof navigator !== 'undefined' &&
      Boolean((navigator as Navigator & { gpu?: unknown }).gpu);

    if (hasWebGPU) {
      try {
        const tts = await KokoroTTS.from_pretrained(
          modelId,
          {
            device: 'webgpu',
            dtype: 'fp32',
          },
        );
        activeDevice = 'webgpu';
        loadedModel = tts;
        return { tts, device: activeDevice };
      } catch {
        // No provider/library exception details in logs.
      }
    }

    const tts = await KokoroTTS.from_pretrained(
      modelId,
      {
        device: 'wasm',
        dtype: 'q8',
      },
    );
    activeDevice = 'wasm';
    loadedModel = tts;
    return { tts, device: activeDevice };
  })();

  try {
    return await initializingPromise;
  } finally {
    initializingPromise = null;
  }
}

export async function synthesizeKokoro(
  text: string,
  voice: string,
  signal?: AbortSignal,
): Promise<TTSOutput> {
  if (signal?.aborted || !text.trim() || text.length > 4000) throw new Error('Voice synthesis unavailable');
  // Native inference cannot be reliably interrupted. Keep the ownership
  // until it actually settles; never queue stale private question text.
  if (synthesisBusy) throw new Error('Voice synthesis busy');
  synthesisBusy = true;
  try {
    const start = performance.now();
    const { tts, device } = await initializeKokoro();
    if (signal?.aborted) throw new Error('Voice synthesis cancelled');
    if (selfHostedConfig) {
      await ensureLocalVoiceCached(voice, selfHostedConfig, signal);
    }
    const modelLoadMs = performance.now() - start;
    const audio = await tts.generate(text, {
      voice: voice as Parameters<KokoroTTS['generate']>[1] extends { voice?: infer V } ? V : never,
    });
    if (signal?.aborted) throw new Error('Voice synthesis cancelled');
    return { blob: audio.toBlob(), device, modelLoadMs };
  } finally { synthesisBusy = false; }
}

export function cancelAudio(active: ActiveAudio | null): void {
  if (!active || cancelledPlayers.has(active.player)) return;
  cancelledPlayers.add(active.player);
  active.player.onended = null;
  active.player.onerror = null;
  active.player.onplaying = null;
  try { active.player.pause(); } catch { /* best effort */ }
  try { active.player.src = ''; } catch { /* best effort */ }
  try { URL.revokeObjectURL(active.url); } catch { /* best effort */ }
}

export function playAudioBlob(
  blob: Blob,
  callbacks?: { onPlaying?: () => void; onEnded?: () => void; onError?: (error: unknown) => void },
): ActiveAudio {
  const url = URL.createObjectURL(blob);
  let player: HTMLAudioElement;
  try { player = new Audio(url); }
  catch (error) { URL.revokeObjectURL(url); throw error; }
  const active = { player, url };
  const live = () => !cancelledPlayers.has(player);
  const fail = (error: unknown) => {
    if (!live()) return;
    cancelAudio(active);
    callbacks?.onError?.(error);
  };
  player.onplaying = () => { if (live()) callbacks?.onPlaying?.(); };
  player.onended = () => {
    if (!live()) return;
    cancelAudio(active);
    callbacks?.onEnded?.();
  };
  player.onerror = fail;
  try { void player.play().catch(fail); } catch (error) { fail(error); }
  return active;
}

export function resetKokoroStateForTesting(): void {
  loadedModel = null;
  initializingPromise = null;
  activeDevice = 'wasm';
  synthesisBusy = false;
  selfHostedConfig = null;
}
