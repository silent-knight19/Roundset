# Phase 6 Integrity Integration Evidence

## Scope & Branch
- **Base `main`:** `d2b77fd` (includes merged PR #70 `9e3f25b` and PR #72 `d2b77fd`)
- **Branch:** `task/p6-integrity-integration`
- **Status:** Implemented and self-verified; pending independent Principal Architect review and owner merge approval.

## Implemented Components
1. **MediaPipe Face Monitoring & Self-Hosted Assets (`@mediapipe/tasks-vision@1.3.0`, Apache-2.0)**
   - Pinned `@mediapipe/tasks-vision` at exact `1.3.0` in `apps/web/package.json` and `package-lock.json` (`0` audit vulnerabilities).
   - `apps/web/scripts/prepare-integrity-assets.mjs` & `prepare-integrity-assets.test.mjs`: verifies `package-lock.json` integrity, SHA-256 of all 4 WASM/JS runtime files, and `blaze_face_short_range.tflite` (`229746` bytes, SHA-256 `b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f`) for same-origin `/integrity-assets/v1/` staging without polluting `dist/`.
   - `apps/web/src/lib/interview/localFaceMonitor.ts`: dynamic `loadMediaPipeFaceRuntime()`, `AbortSignal` cleanup for stale async initialization, confidence (`>= 0.65`) and bounding-box filtering, contextual head-pose/gaze boolean (`sampleWithContext`), and strict separation of `UNAVAILABLE` / `NO_NEW_FRAME` from `NO_FACE` / `ONE_FACE` / `MULTIPLE_FACES`. No biometric storage or raw frame upload.
2. **Shared Integrity Contracts (`@roundset/contracts`)**
   - `packages/contracts/src/interview/integrity.ts`: strict Zod schemas for `SubmitIntegrityObservationRequestSchema`, `IntegrityStatusProjectionSchema`, `GetIntegrityStatusResponseSchema`, `SubmitIntegrityObservationResponseSchema`.
   - `packages/contracts/src/interview/responses.ts`: added `INTEGRITY_COOLDOWN_ACTIVE` (with `cooldownDetails`) and `INTEGRITY_RECOVERY_REQUIRED` to `InterviewErrorCodeSchema`.
3. **Server-Side Normalizer & Persistent Integrity Service**
   - `apps/api/src/modules/integrity/normalizer.ts`: server-authoritative wall-clock duration tracking, `MAX_SAMPLE_GAP_MS = 5000` unknown-gap handling (missing network samples never converted into misconduct), `MULTI_FACE_CONFIRM_SAMPLES = 2` temporal stabilization, 10s silence reset for `BACKGROUND_VOICE`, contextual `REVIEW_ONLY` for `CLIPBOARD`/`GAZE`, and recovery state calculation.
   - `apps/api/src/modules/integrity/storageSchemas.ts` & `service.ts`: MongoDB collections `interviewIntegrity` (unique `{ userId: 1, interviewId: 1 }`) and `integrityCooldowns` (unique `{ userId: 1 }`), epoch + monotonic sequence + SHA-256 digest idempotency, bounded incident log (`max 50`), and atomic `TERMINATED_INTEGRITY` + cooldown persistence inside majority transactions.
4. **Interview Controller & HTTP Routes**
   - `apps/api/src/modules/interview/controller.ts`: checks `activeCooldownUntil` before quota reservation in `create()`, initializes epoch in `preflight()` / `publishQuestion()`, blocks `start()` / `advance()` / `finalize()` when `recoveryRequired` is true (`409 INTEGRITY_RECOVERY_REQUIRED`), and implements `getIntegrity()` and `observeIntegrity()`.
   - `apps/api/src/routes/interviews.ts`: mounts `GET /interviews/:id/integrity` and `POST /interviews/:id/integrity` behind auth, origin/fetch-metadata, flood shedder, and `integrityLimit` (120 req/min).
5. **Frontend Browser Monitoring & UI Integration**
   - `apps/web/src/lib/interview/integrityMonitor.ts`: single-owner camera/mic lifecycle (releasing mic cleanly when voice workspace owns it), fullscreen/visibility/device/permission listeners, scoped workspace `paste` boolean observation, passive RMS background noise detector with hysteresis (explicitly noting speaker-discrimination limitation vs Silero VAD), 1Hz sequential server observation loop, and full cleanup on unmount/`pagehide`/termination.
   - `apps/web/src/components/interview/IntegrityStatusPanel.tsx`, `InterviewSession.tsx`, `InterviewSessionPage.tsx`, `InterviewSetup.tsx`: server-authoritative warnings, recovery countdowns, disabled answer controls during recovery, termination screen without normal score, and cooldown enforcement on setup.

## Clock Architecture Note
- Preserved `INTERVIEW_MVP_POLICY.durationMs = 900_000` and `maxPlatformPauseMs = 0` without silently modifying frozen contracts. During `recoveryRequired`, candidate participation and voice playback are suspended while the hard server deadline remains authoritative.

## Automated Verification (Local)
- `npm run lint`: PASS (exit 0)
- `npm run typecheck`: PASS (exit 0)
- `npm test`: PASS (81 passed, 11 skipped — 11 replica-set/live-DB suites skipped locally without `RUN_AUTH_REPLICA_TESTS=true`; 888 passed, 171 skipped)
- `npm run build`: PASS (`verify-bundle-isolation.mjs` passed, 7 files checked)
- `npm audit --omit=dev` & `npm audit --include=dev`: PASS (0 vulnerabilities)
- `git diff --check`: PASS

## Remaining Gates
- Real MongoDB replica-set integration suite (`p6-integrity-controller.integration.test.ts`) and full GitHub Actions CI + CodeQL verification on PR push.
- Physical camera/microphone/headphone hardware validation in native Chrome (synthetic unit/jsdom tests do not replace hardware acoustic echo & lighting validation).
- Independent Principal Architect review and owner merge authorization.

## PR #74 corrective pass (exact prior head `a7a89c0ce4dfe801a328088aa2d39a283bdbdef0`)

- GitHub Actions PR run 47841934245 failed 1 test (982 passed, 76 skipped): the P6 replica test seeded consent fields without a matching immutable CONSENT_ACCEPTED audit receipt. Added an actual matching receipt and a negative missing-receipt assertion; the authorization fence is unchanged.
- Sequential integrity projection reads on the same MongoDB transaction session, READY preflight re-check in the UI, single readiness monitor in enforced mode, pending-device request cancellation and observation status reconciliation after a failed response. Question publication checks persistent recovery state. Added a READY reload regression. These are targeted corrective changes, not independent acceptance. Exact new-head CI required; physical-device and provider-activation gates remain.

## PR #74 false-positive and failure-path corrective pass

- A frame containing only rejected detections is UNKNOWN/UNAVAILABLE rather than confirmed NO_FACE. The pure energy classifier reports only NONE or TRANSIENT; no PERSISTENT warning can be inferred from unattributed RMS (candidate speech, AI echo, and environmental sound cannot be distinguished). The server policy and synthetic normalizer tests remain unchanged; actual distinct-speaker/background-noise qualification is a release gate.
- Preserve newer server projection versions against delayed refresh responses; add regression tests for low-quality detections, lost observation acknowledgement/sequence reconciliation, and late microphone grants after voice ownership changes. Correct readiness regression's selector to the real legacy panel label. No native media evidence or independent acceptance claimed.
