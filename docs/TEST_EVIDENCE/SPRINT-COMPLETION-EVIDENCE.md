# Single-Agent Completion Sprint Evidence

- **Baseline `main` SHA:** `312d3aec979f4079642a319f66fa43fe89e93cbb` (PR #125 verified merged; CodeQL passed, CI running/checked)
- **Task branch:** `task/completion-sprint`
- **Toolchain:** Node `v22.23.5` / npm `10.9.9` (matching CI `node-version: 22`), macOS `27.2.1` (`26B131`), Google Chrome `158.0.8127.108`
- **Status:** Local voice/asset wiring, session-bound processing grant, and automated/replica-set verification completed. Live external provider/identity checks and physical MacBook Chrome hardware session are blocked on live credentials (`.env` contains development placeholders) and owner participation.

## Implemented Changes

1. **Server-backed, session-bound processing grant (`RS-P02-04`, `RS-P04-04`, `RS-P05-02`, `RS-P11-02`)**
   - Added `PostProcessingConsentRequestSchema`, `ProcessingGrantProjectionSchema`, `GetProcessingGrantResponseSchema`, and `PostProcessingConsentResponseSchema` in `packages/contracts/src/auth/requests.ts` and `responses.ts`.
   - Added `ProcessingGrantService` (`apps/api/src/modules/auth/privacy/processing-grant.service.ts`) backed by `processingConsents` collection, `fenceAuthorizedMutation()`, 30-second session-bound `validUntil` TTL, separate `AI_PROCESSING` (`roundset-groq-transcript` / `2026-12-11-v1`) and `BROWSER_SPEECH` consent scopes, and immutable audit events. Account profile (`GET /api/v1/me`) alone never grants private AI or browser speech.
   - Mounted `GET /api/v1/me/processing-grant` and `POST /api/v1/me/processing-consent` in `apps/api/src/routes/profile.ts` and wired `ProcessingGrantService` in `apps/api/src/app.ts` and `apps/api/src/server.ts` (fail-closed `processingCapabilities` default `false`).
   - Added `'processingConsents'` to `SCOPED` in `apps/api/src/modules/auth/privacy/purge-domain-guard.ts`.
   - Updated `apps/web/src/lib/interview/processingAuthority.ts` (`createDefaultProcessingAuthority`) to query `/api/v1/me/processing-grant` instead of `/api/v1/account/profile`.
   - **Replica-set test:** `apps/api/tests/p2-processing-grant.integration.test.ts` (passes against `mongo:7.0.26` `rs0`).
2. **Self-hosted voice asset wiring & bundle isolation (`RS-P05-01`, `RS-P05-02`)**
   - Updated `apps/web/src/lib/voice/vad.ts` defaults from `cdn.jsdelivr.net` to same-origin `/voice-assets/v1/vad/` and `/voice-assets/v1/ort/vad/` (and updated `apps/web/src/tests/voiceVAD.test.ts`).
   - Added `KokoroInitOptions` (`allowRemoteModels`, `localModelPath`, `wasmPaths`, `modelId`) in `apps/web/src/lib/voice/tts.ts` and wired `SELF_HOSTED_KOKORO_OPTIONS` / `SELF_HOSTED_VAD_OPTIONS` in `apps/web/src/lib/interview/candidateVoiceRuntime.ts`.
   - **Observed blocker for production `dist/` Kokoro activation:** `kokoro-js@1.2.1` hardcodes `https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/${e}.bin` internally and `onnxruntime-web` emits a 21.6 MB `.wasm` asset, which triggers `verify-bundle-isolation.mjs` and `voiceLabSecurityAndIsolation.test.ts`. Production `processingAuthority.ts` therefore retains `browserVoiceRuntime` in `dist/` until `kokoro-js` voice loading and bundle-isolation rules are architect-updated.

## Verification Results (Exact Commands & Exit Codes)

| Check | Exit Code | Result |
|---|---|---|
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run lint` | 0 | Clean |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run typecheck` | 0 | Clean (`@roundset/contracts`, `@roundset/api`, `@roundset/web`) |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm test` | 0 | 107 files passed (1,034 tests), 15 skipped (211 live/replica tests), 0 failed (includes `verify-voice-lock.test.mjs` passing under npm `10.9.9`) |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run build` | 0 | Clean; `verify-bundle-isolation.mjs` passed (17 files checked) |
| `RUN_AUTH_REPLICA_TESTS=true MONGODB_TEST_URI='mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0' npx vitest run apps/api/tests/p2-processing-grant.integration.test.ts apps/api/tests/mvp-be-batch-04-controller.integration.test.ts` | 0 | 2 files, 24 passed, 1 skipped (restricted local DB) |
| `RUN_AUTH_REPLICA_TESTS=true MONGODB_TEST_URI='mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0' npx vitest run apps/api/tests/p6-integrity-controller.integration.test.ts` | 0 | 1 file, 1 passed |
| Desktop Chrome 158 offline check (`/interview/int-offline-001`) | 0 | `AuthContext` authenticated cleanly (session-refresh fence resolved), MediaPipe `/integrity-assets/v1/` loaded `200`, `odml.pa.googleapis.com` blocked under `connect-src 'self'`, 200% zoom (`640x400` @ `2x` DPR) had `scrollWidth === innerWidth === 640` |
| `npm audit --omit=dev` & `npm audit --include=dev` | 0 | 0 vulnerabilities |
| `node scripts/project-status.mjs --check` & `git diff --check` | 0 | Clean |

## Remaining Blockers for Live 15-Minute Interview & Full v1

1. **Live credentials & external accounts:** `.env` contains development placeholders (`FIREBASE_PROJECT_ID=placeholder-roundset-dev`, `GROQ_API_KEY` 28-char placeholder, `EMAIL_PROVIDER_LIVE_READY=false`, `RESEND_FROM_EMAIL=no-reply@example.test`, `MOCK_DATABASE=true`). Live Groq/OpenRouter benchmark, MongoDB Atlas, Firebase Google Sign-in, and Resend email delivery require operator credentials.
2. **Production AI composition & consent gate:** `PrivateGroqQuestionRuntime.create()` requires `ROUNDSET_GROQ_PRIVATE_ENABLED=true`, valid `GROQ_API_KEY`, and operator `approvalSchema` evidence; `createProfileRouter` gates `/me` routes behind `!options.isProduction` pending P2-DESIGN-02 F-04 acceptance.
3. **Physical MacBook Chrome session:** Requires live authenticated session + physical camera/mic/headphone pass.
4. **Independent review & owner merge/deploy authorization:** Self-verification does not constitute independent acceptance.
