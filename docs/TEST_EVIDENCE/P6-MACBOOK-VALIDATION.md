# Phase 6 MacBook Offline Validation & Integration Evidence

- **Release units:** `RS-P06-01`, `RS-P06-02`, `RS-P06-03` (related: `RS-P05-01`, `RS-P05-02`, `RS-P11-03`)
- **Base `main` SHA:** `d33e3caff777394c585b7ed60f26dbd073dbe3ea`
- **Task branch:** `task/p6-integrity-macbook-validation`
- **Status:** Scoped engineering fixes and automated/offline MacBook checks completed; physical hardware scenarios require one manual pass (marked `NOT RUN` below). No independent acceptance or deployment approval is claimed.

## Environment & Asset Revisions

| Item | Observed Version / Revision |
|---|---|
| OS | macOS 27.2.1 (`26B131`) |
| Browser | Google Chrome `158.0.8127.108` |
| Node / npm | `v26.13.1` / `11.20.0` |
| Disposable MongoDB | `mongo:7.0.26` single-node replica set `rs0` on `127.0.0.1:27017` via Colima |
| Integrity assets | `@mediapipe/tasks-vision@1.3.0` + `blaze_face_short_range.tflite` (229,746 bytes, SHA-256 `b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f`) |
| Voice assets | `onnx-community/Kokoro-82M-v1.0-ONNX` rev `1939ad2a8e416c0acfeecc08a694d14ef25f2231`, `@ricky0123/vad-web@0.0.31`, `onnxruntime-web@1.22.0` & `1.22.0-dev.20250409-89f8206ba4`; verified against `docs/TEST_EVIDENCE/p5-voice-asset-inventory-candidate.json` (SHA-256 `fa63efbed45dd9a412a1b175e918fbfd5ce4db52ce899e934a484216771108c2`) |

## Engineering Fixes

1. **Voice-to-integrity microphone ownership handoff (`apps/web/src/lib/interview/integrityMonitor.ts`)**
   - **Defect:** When `microphoneReserved` transitioned from `true` back to `false` (leaving the voice workspace during an active interview), `useIntegrityMonitor` immediately set `micState` to `UNAVAILABLE` without re-acquiring the microphone, causing the 1Hz observation loop to emit a false `DEVICE_MISSING` warning and lock the user into `RECOVERY_REQUIRED`.
   - **Fix:** Track prior reservation state and automatically call `requestDevice('microphone')` when `microphoneReserved` transitions `true -> false` while `active && !terminated && !pageSuspended && client.isCurrent()`, keeping `VOICE_OWNED` until `getUserMedia` resolves (`LIVE`) or rejects (`DENIED`/`UNAVAILABLE`).
   - **Regression test:** `apps/web/src/tests/p6IntegrityMonitor.test.tsx` (`re-acquires microphone without emitting UNAVAILABLE when voice releases ownership during an active interview`).
2. **Actionable permission-denial & device-recovery UI (`apps/web/src/components/interview/InterviewSession.tsx`)**
   - **Gap:** Permission denial (`DENIED`) or device disconnection/mute (`ENDED`/`MUTED`) in preflight or active recovery only rendered the raw state token without `role="alert"` guidance.
   - **Fix:** Added `deviceGuidance()` rendering concise `role="alert"` instructions for `DENIED`, `ENDED`/`MUTED`, and active-recovery `UNAVAILABLE` states.
   - **Regression test:** `apps/web/src/tests/p6IntegrityUi.test.tsx` (`shows actionable permission-denied guidance in preflight when camera access is denied`).

## Automated Checks (Exact Commands & Exit Codes)

| Command | Exit Code | Result |
|---|---|---|
| `npx vitest run apps/api/tests/p6-integrity-normalizer.test.ts apps/api/tests/p6-integrity-policy.test.ts apps/web/src/tests/localFaceMonitor.test.ts apps/web/src/tests/integrityStatusPanel.test.tsx apps/web/src/tests/interviewCandidateFlow.test.tsx apps/web/scripts/prepare-integrity-assets.test.mjs` | 0 | 6 files, 47 tests passed |
| `npx vitest run apps/web/src/tests/p6IntegrityMonitor.test.tsx apps/web/src/tests/p6IntegrityUi.test.tsx` | 0 | 2 files, 11 tests passed (includes 2 new regressions) |
| `npx vitest run apps/web/src/tests/voiceConversationController.test.ts apps/web/src/tests/voiceInterviewConsumer.test.tsx apps/web/src/tests/voiceLabComponent.test.tsx apps/web/src/tests/voiceLabSecurityAndIsolation.test.ts apps/web/src/tests/voiceRecognition.test.ts apps/web/src/tests/voiceRouteIntegration.test.tsx apps/web/src/tests/voiceTTS.test.ts apps/web/src/tests/voiceTurnSource.test.ts apps/web/src/tests/voiceVAD.test.ts apps/web/scripts/prepare-voice-assets.test.mjs apps/api/tests/p45-synthetic-voice-handoff.test.ts` | 0 | 11 files, 115 tests passed |
| `RUN_AUTH_REPLICA_TESTS=true MONGODB_TEST_URI='mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0' npx vitest run apps/api/tests/p6-integrity-controller.integration.test.ts` | 0 | 1 file, 1 test passed (epoch, replay, recovery block, cross-user isolation, termination, 900s cooldown, retained Free credit) |
| `npm test` | 1 | 106 files passed (1,033 tests), 14 skipped (210 tests, live DB/replica suites), 1 failed: `apps/web/scripts/verify-voice-lock.test.mjs` (`npm install --package-lock-only` under npm `11.20.0` differs from committed npm `10.x` lockfile) |
| `npm run lint` | 0 | Clean |
| `npm run typecheck` | 0 | Clean (`@roundset/contracts`, `@roundset/api`, `@roundset/web`) |
| `npm run build` | 0 | Clean; `verify-bundle-isolation.mjs` passed (17 files checked) |
| `npm audit --omit=dev` & `npm audit --include=dev` | 0 | 0 vulnerabilities |
| `node scripts/project-status.mjs --check` | 0 | Clean |
| `git diff --check` | 0 | Clean |

## MacBook Offline Scenario Results

| Scenario | Status | Evidence / Notes |
|---|---|---|
| Local MediaPipe assets + CSP egress block | PASS | Desktop Chrome 158 loaded `/integrity-assets/v1/wasm/vision_wasm_internal.{js,wasm}` and `/integrity-assets/v1/blaze_face_short_range.tflite` (`200`), ran `FaceDetector.detectForVideo` on blank canvas (`0` detections), and blocked `https://odml.pa.googleapis.com/v1/log` under `connect-src 'self'`. Local CSP does not verify deployed origin headers. |
| Local voice assets (cold & warm, offline) | PASS | Desktop Chrome 158 fetched `/voice-assets/v1/vad/silero_vad_v6.onnx` (6ms cold / 3ms warm), `vad.worklet.bundle.min.js` (1ms / 0ms), `ort/vad/ort-wasm-simd-threaded.wasm` (22ms / 8ms), `ort/kokoro/ort-wasm-simd-threaded.wasm` (22ms / 8ms), `config.json` (1ms / 0ms), and `onnx/model_quantized.onnx` (127ms / 41ms) all `200` under `connect-src 'self'`. Note: `tts.ts` and `vad.ts` still default to remote Hugging Face / jsDelivr URLs unless configured with local paths. |
| Offline voice fallback | PASS | Missing asset returned `404`; `browserVoiceRuntime` and `InterviewSession` keep typed answers usable when voice runtime/STT is unavailable (verified in `voiceInterviewConsumer.test.tsx`, `voiceRouteIntegration.test.tsx`, and Chrome fetch check). |
| Interruption and recovery | PASS | Verified via `voiceConversationController.test.ts` (37 tests) and `voiceInterviewConsumer.test.tsx` (10 tests): playback interruption, manual transcript correction preserving draft, and single explicit submission without duplicate turns. |
| Accessibility (200% zoom, keyboard, alerts) | PASS (partial) | Verified `640x400` @ `2x` DPR (200% zoom) in Chrome 158 with `scrollWidth === innerWidth === 640` (no horizontal overflow), Tab focus traversal, and `role="alert"` / `role="status"` announcements in `p6IntegrityUi.test.tsx` & `integrityStatusPanel.test.tsx`. Interactive interview-route keyboard pass in Chrome hit `AuthContext` session-refresh fence (`Please sign in again`) on synthetic server. |
| Camera and microphone (physical) | NOT RUN | Requires physical camera/mic permission grant/deny and hardware disconnect/restore in interactive Chrome. |
| Fullscreen and tabs (physical) | NOT RUN | Requires interactive fullscreen entry/exit within and beyond 3s grace, tab switch, and reload in visible Chrome. |
| Face detection and fairness (physical) | NOT RUN | Requires physical camera with 1 face, leaving/returning (5s red, 8s terminate), 2 people, glasses, dim light, and backlighting. |
| Playback and background sound (physical) | NOT RUN | Requires physical speakers vs headphones, interviewer playback, candidate speech, and room noise. |

## Separate Live / Online Gates (Not Executed Offline)

- Firebase Google sign-in, Resend email delivery, MongoDB Atlas, live Groq/OpenRouter inference, deployed browser CSP headers, and a real authenticated 15-minute AI interview require online credentials and live infrastructure.
- **Observed runtime wiring note:** `ProcessingAuthorityContext` / `processingAuthority.ts` reads `/api/v1/account/profile`, whereas the mounted account profile route is `/api/v1/me` (documented in `docs/TEST_EVIDENCE/P5-BROWSER-TURN-LIFECYCLE.md`). No consent fixture or privacy guard bypass was used.
