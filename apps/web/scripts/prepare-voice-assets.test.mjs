/* global console */
import { describe, it, expect } from 'vitest';
import { npmAssetInventory, parseLfsPointer, safeRelative, sha256 } from './prepare-voice-assets.mjs';
describe('voice asset provisioning helpers', () => {
  it('parses an immutable LFS pointer and rejects oversized declarations', () => {
    const digest = 'a'.repeat(64);
    const ptr = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + digest + '\nsize ';
    expect(parseLfsPointer(ptr + '522240\n')).toEqual({ sha256: digest, bytes: 522240 });
    expect(() => parseLfsPointer(ptr + '999999999999999999999')).toThrow();
    expect(parseLfsPointer('mutable URL')).toBeNull();
  });
  it('rejects traversal, absolute paths, empty segments and encoded paths', () => {
    for (const path of ['../a', 'a/../b', '/a', 'a//b', 'a/%2e%2e/b', 'a\\b', '']) expect(() => safeRelative(path)).toThrow();
    expect(safeRelative('ort/vad/ort-wasm-simd-threaded.wasm')).toBe('ort/vad/ort-wasm-simd-threaded.wasm');
  });
  it('hashes actual bytes with SHA-256', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('hashes actual version-matched npm VAD and WASM assets from the installed lock graph', () => {
    const assets = npmAssetInventory();
    expect(assets.map(x => x.path)).toContain('vad/silero_vad_v6.onnx');
    expect(assets.map(x => x.path)).toContain('vad/vad.worklet.bundle.min.js');
    for (const prefix of ['ort/vad/', 'ort/kokoro/']) {
      expect(assets.map(x => x.path)).toContain(prefix + 'ort-wasm-simd-threaded.wasm');
      expect(assets.map(x => x.path)).toContain(prefix + 'ort-wasm-simd-threaded.mjs');
    }
    expect(assets.every(x => x.bytes > 0 && /^[a-f0-9]{64}$/.test(x.sha256))).toBe(true);
    console.log('ROUNDSET_VOICE_NPM_ASSETS=' + JSON.stringify(assets));
  });
});
