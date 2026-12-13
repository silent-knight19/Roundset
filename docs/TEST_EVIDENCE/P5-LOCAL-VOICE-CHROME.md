# Phase 5 Local Kokoro and Silero Same-Origin Integration Evidence

- **Release units:** `RS-P05-01`, `RS-P05-02` (related: `RS-P05-03`, `RS-P11-03`)
- **Baseline `origin/main` SHA:** `8dc03dec82222fcc8990f2218efe5a6a74bc012f` (Merge PR #127)
- **Task branch:** `task/local-kokoro-silero-integration`
- **Environment:** macOS `27.2.1` (`26B131`), Google Chrome `158.0.8127.108`, Node `v22.23.5`, npm `10.9.9`
- **Asset manifest:** `docs/TEST_EVIDENCE/p5-voice-asset-inventory-candidate.json` (SHA-256 `fa63efbed45dd9a412a1b175e918fbfd5ce4db52ce899e934a484216771108c2`, `Kokoro-82M-v1.0-ONNX` rev `1939ad2a8e416c0acfeecc08a694d14ef25f2231`, `@ricky0123/vad-web@0.0.31`, `onnxruntime-web@1.22.0` & `1.22.0-dev.20250409-89f8206ba4`)

## Changes Implemented

1. **Same-origin Kokoro voice `.bin` resolution without remote fallback (`apps/web/src/lib/voice/tts.ts`, `apps/web/src/lib/interview/candidateVoiceRuntime.ts`)**
   - Reproduced that `kokoro-js@1.2.1` (`node_modules/kokoro-js/dist/kokoro.web.js`) resolves `voices/${voice}.bin` via `caches.open('kokoro-voices')` and otherwise fetches `https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/${voice}.bin`.
   - Added `ensureLocalVoiceCached()` in `tts.ts` when `allowRemoteModels: false`: fetches `/voice-assets/v1/kokoro/onnx-community/Kokoro-82M-v1.0-ONNX/voices/${voice}.bin` from same-origin, validates non-empty bytes, and caches it under `kokoro-voices` before `tts.generate()` runs—avoiding global `fetch` monkey-patching and `node_modules` edits. Missing/empty local voice files throw before `tts.generate()` is called.
   - Aligned `SELF_HOSTED_KOKORO_OPTIONS` in `candidateVoiceRuntime.ts` (`modelId: 'onnx-community/Kokoro-82M-v1.0-ONNX'`, `localModelPath: '/voice-assets/v1/kokoro/'`, `wasmPaths: '/voice-assets/v1/ort/kokoro/'`, `allowRemoteModels: false`) with `prepare-voice-assets.mjs`.
2. **Production bundle isolation preserved (`apps/web/src/lib/interview/processingAuthority.ts`)**
   - Reproduced that bundling `kokoro-js` and `onnxruntime-web` into `dist/` embeds `'onnx-community/Kokoro-82M-v1.0-ONNX'` and emits `ort-wasm-simd-threaded.jsep-*.wasm` (21.6 MB), failing `verify-bundle-isolation.mjs` and `voiceLabSecurityAndIsolation.test.ts`.
   - Production `dist/` therefore retains `browserVoiceRuntime` behind `import.meta.env.DEV` until an architect-approved bundle-isolation update and native `.wasm` allowlist are authorized; isolated dev/test composition (`vite` dev server) exercises `candidateVoiceRuntime` with Kokoro + Silero VAD.
3. **Regression tests (`apps/web/src/tests/voiceTTS.test.ts`)**
   - Added unit tests verifying same-origin `.bin` pre-caching into `kokoro-voices` without remote fetch and fail-closed rejection on `404` missing voice assets before `tts.generate()`.

## Desktop Chrome 158 Verification (Under `connect-src 'self'` CSP, Synthetic Fake Audio Stream)

Served `apps/web` (Vite dev middleware) + `/voice-assets/v1/` (staged & SHA-256 verified via `prepare-voice-assets.mjs`) + synthetic `/api/v1/` session on `127.0.0.1` with `Content-Security-Policy: ... connect-src 'self'`:

- **Cold load & real Kokoro synthesis (WebGPU):** `initializeKokoro(SELF_HOSTED_KOKORO_OPTIONS)` initialized in `1193ms`; `synthesizeKokoro('Explain idempotency in HTTP APIs.', 'af_heart')` produced a `388,844`-byte `audio/wav` Blob in `994ms`.
- **Same-origin asset URLs observed (`200`):** `/voice-assets/v1/kokoro/onnx-community/Kokoro-82M-v1.0-ONNX/{config.json,tokenizer.json,tokenizer_config.json,onnx/model.onnx,voices/af_heart.bin}` and `/voice-assets/v1/ort/kokoro/ort-wasm-simd-threaded.jsep.{mjs,wasm}`.
- **Warm load:** `kokoro-voices` CacheStorage hit confirmed (`cachedVoiceOk: true`); second synthesis completed in `347ms` (`153,644`-byte `audio/wav`).
- **Missing asset failure:** `synthesizeKokoro('Test', 'missing_voice_xyz')` returned `404` on `/voice-assets/v1/kokoro/.../voices/missing_voice_xyz.bin` and threw `Missing local voice asset: missing_voice_xyz` with `0` external requests.
- **Silero VAD (`--use-fake-device-for-media-stream`):** `VADAdapter.initialize(SELF_HOSTED_VAD_OPTIONS)` + `start()` succeeded in `284ms` (`ok: true`, `started: true`, `running: true`), loading `/voice-assets/v1/vad/silero_vad_v6.onnx`, `/voice-assets/v1/ort/vad/ort-wasm-simd-threaded.{mjs,wasm}` (`200`).
- **External requests:** `0` (`externalResponsesCount: 0`).
- **Not run in this pass:** Physical MacBook microphone speech detection / speaker echo comparison, browser `SpeechRecognition` (which may depend on Chrome's online speech service), and live 15-minute authenticated AI interview.

## Automated Checks (Exact Commands & Exit Codes)

| Command | Exit Code | Result |
|---|---|---|
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npx vitest run apps/web/src/tests/voiceTTS.test.ts apps/web/src/tests/voiceVAD.test.ts` | 0 | 2 files, 26 tests passed |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run lint` | 0 | Clean |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run typecheck` | 0 | Clean |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm test` | 0 | 107 files passed (1,036 tests), 16 skipped (215 live/replica tests), 0 failed |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run build` | 0 | Clean (`verify-bundle-isolation.mjs` passed, 17 files checked) |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" node scripts/project-status.mjs --check` | 0 | Clean |
| `git diff --check` | 0 | Clean |
