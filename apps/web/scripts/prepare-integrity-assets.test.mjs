import { describe, expect, it } from 'vitest';
import { npmIntegrityAssetInventory, BLAZEFACE_MODEL } from './prepare-integrity-assets.mjs';

describe('MediaPipe integrity asset provenance', () => {
  it('verifies pinned @mediapipe/tasks-vision WASM assets against package-lock.json', () => {
    const assets = npmIntegrityAssetInventory();
    expect(assets.length).toBe(4);
    expect(assets.map(a => a.path)).toEqual([
      'wasm/vision_wasm_internal.js',
      'wasm/vision_wasm_internal.wasm',
      'wasm/vision_wasm_module_internal.js',
      'wasm/vision_wasm_module_internal.wasm',
    ]);
    for (const asset of assets) {
      expect(asset.declaredPackageLicense).toBe('Apache-2.0');
      expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(asset.bytes).toBeGreaterThan(0);
    }
    expect(BLAZEFACE_MODEL.sha256).toBe('b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f');
  });
});
