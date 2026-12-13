# Continuous Completion Run Evidence

- **Branch:** `task/continuous-completion-run`
- **Baseline `origin/main` SHA:** `b0f2d14c0f3819c4390ffdb2f183c81692b00124` (Merge PR #128)
- **Toolchain:** Node `v22.23.5` / npm `10.9.9` (`/opt/homebrew/opt/node@22/bin`)
- **Browser:** Desktop Google Chrome (headless `--headless=new`)

## 1. Changed Files

- `apps/web/src/lib/voice/tts.ts` — Added `APPROVED_VOICE_FILES` (`af_bella`, `af_heart`, `am_michael`: `522240` bytes each, pinned SHA-256 digests from `docs/TEST_EVIDENCE/p5-voice-asset-inventory-candidate.json`), `sha256Hex()`, `isExpectedVoiceBytes()`, and updated `ensureLocalVoiceCached()` to verify both cached and fetched `.bin` bytes against exact byte length and SHA-256 digest, delete corrupt/stale `kokoro-voices` entries, and fail closed (`Corrupt local voice asset` / `Missing local voice asset`) with no remote fallback.
- `apps/web/src/tests/voiceTTS.test.ts` — Added regression tests for SHA-256 + byte-length validation, corrupt cache entry replacement, corrupt fetched `.bin` rejection, and unapproved voice rejection.
- `apps/web/scripts/p5-built-chrome-verify.mjs` — Reproducible built-app Chrome verification harness serving `apps/web/dist` with `connect-src 'self'` CSP and strict Zod-compliant synthetic API responses.

## 2. Production Voice Packaging Constraint (P5)

- `apps/web/src/lib/voice/processingAuthority.ts` gates `candidateVoiceRuntime` behind `import.meta.env.DEV`, so `apps/web/dist` uses `browserVoiceRuntime`.
- Bundling `kokoro-js@1.2.1` + `onnxruntime-web` into `apps/web/dist` embeds `'onnx-community/Kokoro-82M-v1.0-ONNX'` and emits `ort-wasm-simd-threaded.jsep-*.wasm` (~21.6 MB) into `dist/assets/`, which fails `apps/web/scripts/verify-bundle-isolation.mjs` and `apps/web/src/tests/voiceLabSecurityAndIsolation.test.ts`.
- Per governance rules, `verify-bundle-isolation.mjs` and `voiceLabSecurityAndIsolation.test.ts` were **not** weakened; enabling `candidateVoiceRuntime` in production builds remains blocked on an architect-approved bundle isolation allowlist + Vite asset-staging change.

## 3. Built-App Chrome Verification (`apps/web/dist`)

Command:
```bash
PATH="/opt/homebrew/opt/node@22/bin:$PATH" node apps/web/scripts/p5-built-chrome-verify.mjs
```
Observed output (Exit `0`):
- `q1Rendered`: `true`
- `integrityMonitoringActive`: `true`
- `openedVoiceWorkspace`: `false` / `voiceStarted`: `false` (`dist/` uses `browserVoiceRuntime`; headless Chrome without mic falls back to typed input)
- `submitted`: `{ "ok": true, "buttonText": "Done answering" }`
- `finalizeCount`: `1` (single `POST /finalize`, no duplicate turn writes)
- `q2RenderedAfterSubmit`: `true`
- `externalResponsesCount`: `0` (strict `connect-src 'self'` CSP enforced)

## 4. Disposable MongoDB Replica Set (`mongo:7.0.26`, `rs0`) Verification

All runs targeted disposable `mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0` with `RUN_AUTH_REPLICA_TESTS=true` (container removed after testing):
- `p2-processing-grant.integration.test.ts`, `p2-p4-consent-lifecycle.integration.test.ts`, `mvp-be-batch-04-controller.integration.test.ts`, `p6-integrity-controller.integration.test.ts`: **29 passed | 1 skipped (30)** (Exit `0`)
- `mvp-be-batch-02-entitlement.integration.test.ts`: **13 passed (13)** (Exit `0`)
- `mvp-be-batch-03-storage.integration.test.ts` + `e2e-full-platform.integration.test.ts` (sequential after clean DB drop): **9 passed (9)** (Exit `0`)

## 5. Live & Environment Blockers on This MacBook

- `.env` contains development placeholders (`MOCK_DATABASE=true`, `FIREBASE_PROJECT_ID=placeholder-roundset-dev`, `EMAIL_PROVIDER_LIVE_READY=false`, `RESEND_FROM_EMAIL=no-reply@example.test`, placeholder `GROQ_API_KEY`, no `OPENROUTER_API_KEY`).
- Live Firebase Google sign-in, Resend email delivery, Atlas, live Groq/OpenRouter candidate inference, F-04 production processing-grant activation (`!options.isProduction` in `profile.ts`), and `PrivateGroqQuestionRuntime.create()` `approvalSchema` sign-off remain **BLOCKED** pending owner credentials and approvals.
- Physical MacBook hardware checks (live mic/camera/headphones/speakers/200% zoom/real 15-minute live AI interview) require a live authenticated environment and physical user interaction.
