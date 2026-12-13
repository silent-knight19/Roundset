# Production Voice Packaging & Built Chrome Verification

- **Branch:** `task/prod-voice-recruiter-demo`
- **Baseline `origin/main` SHA:** `9f3d65358b4e35b7e85ea570f5652529fd4d9e01` (PR #130 merged)
- **Toolchain:** Node `v22.23.5` / npm `10.9.9` (`/opt/homebrew/opt/node@22/bin`)
- **Browser:** Desktop Google Chrome (`--headless=new`)

## 1. Production Voice Packaging Changes

- `apps/web/src/lib/interview/processingAuthority.ts` — Updated `createDefaultProcessingAuthority().loadVoiceRuntime()` to lazy-load `candidateVoiceRuntime` in production builds as well as dev, behind the existing server-backed `ProcessingLease` (`voice: true`) and user-initiated workspace action.
- `apps/web/scripts/verify-bundle-isolation.mjs` — Replaced the blanket `.wasm` rejection with an exact content-addressed allowlist for `assets/ort-wasm-simd-threaded.jsep-*.wasm` (`bytes: 21596019`, `sha256: c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39`, matching `docs/TEST_EVIDENCE/p5-voice-asset-inventory-candidate.json`). Preserved rejections for any other `.wasm`, `.onnx`, `.ort`, `.bin`, `voice-assets/` inside `dist/`, CDN URLs (`cdn.jsdelivr.net/npm/@ricky0123/vad-web`, `cdn.jsdelivr.net/npm/onnxruntime-web`), and laboratory markers (`dev/voice-lab`, `VoiceLabPage`, `Welcome to your practice interview.`, `ROUNDSET_P8_SYNTHETIC_REHEARSAL_ONLY`).
- `apps/web/src/tests/bundleIsolationVerifier.test.ts` & `apps/web/src/tests/voiceLabSecurityAndIsolation.test.ts` — Added negative test for tampered `ort-wasm-simd-threaded.jsep-FAKE0000.wasm`, kept nested `.wasm` / `.onnx` / CDN / lab rejections, and verified `dist/assets/` emits only the pinned Kokoro JSEP WASM binary.
- `apps/web/scripts/p5-built-chrome-verify.mjs` — Fixed Chrome profile directory cleanup race (`ENOTEMPTY`) after `SIGKILL`.
- `apps/web/scripts/p5-built-voice-edge-verify.mjs` — Added reproducible verification for Silero v6 ONNX speech-sample detection, corrupt local voice asset fallback to typed input, zero external requests, and navigation media-track cleanup.

## 2. Built-App Chrome Verification (Separate Typed vs. Local-Voice Verdicts)

Voice asset tree provisioned via `prepare-voice-assets.mjs provision` from pinned Kokoro revision `1939ad2a8e416c0acfeecc08a694d14ef25f2231` and manifest SHA-256 `fa63efbed45dd9a412a1b175e918fbfd5ce4db52ce899e934a484216771108c2` into `/tmp/roundset-voice-assets` (outside repo).

### 2a. Typed Mode (`node apps/web/scripts/p5-built-chrome-verify.mjs`) — PASS (Exit `0`)
- `check: "typed"`, `q1Rendered: true`, `integrityMonitoringActive: true`
- `submitted: { ok: true, buttonText: "Done answering" }`, `finalizeCount: 1`, `advanceCount: 1`, `q2RenderedAfterSubmit: true`
- `externalRequestAttempts: 0`, `blockedExternalConnections: 0`

### 2b. Strict Local Voice Mode (`ROUNDSET_VOICE_ASSET_DIR=/tmp/roundset-voice-assets node apps/web/scripts/p5-built-chrome-verify.mjs --require-local-voice`) — PASS (Exit `0`)
- `check: "local-voice"`, `q1Rendered: true`, `integrityMonitoringActive: true`
- `openedVoiceWorkspace: true`, `voiceStarted: true`
- `localBlobPlaybackObserved: true`, `localVoiceObserved: true` (`af_heart.bin`), `vadModelObserved: true` (`silero_vad_v6.onnx`), `vadRuntimeObserved: true` (`ort/vad/*.wasm`)
- `submitted: { ok: true, buttonText: "Done answering" }`, `finalizeCount: 1`, `advanceCount: 1`, `q2RenderedAfterSubmit: true`
- `externalRequestAttempts: 0`, `blockedExternalConnections: 0`

### 2c. Silero Speech Sample, Corrupt Asset Fallback & Cleanup (`p5-built-voice-edge-verify.mjs`) — PASS (Exit `0`)
- `sileroResult`: `totalFrames: 140`, `speechFrames: 133`, `maxSpeechProb: 1`, `maxSilenceProb: 0.0089`, `sileroDetectedSpeech: true` (16 kHz PCM WAV generated via macOS `say` + `afconvert` vs silence)
- `micActiveInBuiltChrome: true`, `trackStates: [{ kind: "audio", readyState: "ended" }]`, `allTracksEnded: true` on navigation away to `/dashboard`
- Corrupt `voices/af_heart.bin`: `corruptHandled: true`, `typedFallbackReady: true`, `submittedFallback: true`, `q2AfterCorrupt: true`, `externalAttempts2: 0`

## 3. Disposable MongoDB `7.0.26` (`rs0`) Replica-Set Suites

Executed sequentially with `RUN_AUTH_REPLICA_TESTS=true` and `MONGODB_TEST_URI="mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0"` (container removed after run):
- `p2-processing-grant.integration.test.ts`, `p2-p4-consent-lifecycle.integration.test.ts`, `mvp-be-batch-04-controller.integration.test.ts`, `p6-integrity-controller.integration.test.ts`, `mvp-be-batch-02-entitlement.integration.test.ts`, `mvp-be-batch-03-storage.integration.test.ts`, `e2e-full-platform.integration.test.ts`: **7 files passed, 51 passed | 1 skipped (52)** (Exit `0`).

## 4. Remaining Blockers for Live 15-Minute Interview & Recruiter Demo

- `.env` on this MacBook contains placeholders (`MOCK_DATABASE=true`, `FIREBASE_PROJECT_ID=placeholder-roundset-dev`, `EMAIL_PROVIDER_LIVE_READY=false`, `RESEND_FROM_EMAIL=no-reply@example.test`, placeholder `GROQ_API_KEY`, no `OPENROUTER_API_KEY`).
- Live Firebase Google sign-in, Resend email delivery, Atlas, live Groq/OpenRouter candidate inference, F-04 production processing-grant activation (`!options.isProduction` in `profile.ts`), `PrivateGroqQuestionRuntime.create()` `approvalSchema` sign-off, and the physical 15-minute MacBook session remain **BLOCKED** pending owner credentials and approvals.
