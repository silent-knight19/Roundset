# Phase 2 — Identity & Authentication Closure Evidence (`PHASE_02_FINAL_CLOSURE`)

- **Baseline SHA (`origin/main`):** `64e0273c7c4a02cb74159d47340d5bef2896de0a`
- **Branch:** `feat/phase-2-closure`
- **Scope:** `RS-P02-01`, `RS-P02-02`, `RS-P02-03`, `RS-P02-04`

## 1. Implementation & Integration Changes

### Backend (`apps/api`)
- **Resend email runtime wiring** (`apps/api/src/config/env.ts`, `apps/api/src/modules/auth/email/index.ts`, `apps/api/src/modules/auth/email/resend-email.sender.ts`, `apps/api/src/modules/auth/email/budgeted-email.sender.ts`, `apps/api/src/modules/auth/email/types.ts`, `apps/api/src/modules/auth/password/runtime.ts`, `apps/api/src/server.ts`, `.env.example`):
  - Replaced Brevo with Resend (`https://api.resend.com/emails`, `RESEND_FREE_TIER_CAPS = { general: 60, recovery: 20 }`).
  - Added validated `EMAIL_PROVIDER` (`'mock' | 'resend'`, default `'mock'`), `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, and `EMAIL_PROVIDER_LIVE_READY` (`false` by default) to `EnvSchema`.
  - Enforced fail-closed production guards: `EMAIL_PROVIDER=mock` is forbidden when `NODE_ENV=production`; `EMAIL_PROVIDER_LIVE_READY=true` requires `EMAIL_PROVIDER=resend`, non-placeholder `RESEND_API_KEY` and `RESEND_FROM_EMAIL`, and `AUTH_CHALLENGE_HMAC_KEY`.
  - Updated `createPasswordAuthRuntime` and `startServer` to wire `createResendEmailSender` (with `BudgetedEmailSender`) when live Resend readiness is configured, while preserving isolated `MockEmailSender` in `AUTH_DEV_MOCK_EMAIL` local mode.

### Frontend (`apps/web`)
- **Phone verification UI integration** (`apps/web/src/lib/auth/authClient.ts`, `apps/web/src/pages/AccountSettingsPage.tsx`, `apps/web/src/tests/explicitIdentityFlows.test.tsx`):
  - Added `startPhoneVerification` (`POST /api/v1/auth/phone/start`) and `verifyPhoneCode` (`POST /api/v1/auth/phone/verify`) using existing `@roundset/contracts` schemas (`PhoneStartRequestSchema`, `PhoneVerifyRequestSchema`, `PhoneVerifyResponseSchema`).
  - Added Phone Verification section to `AccountSettingsPage` showing `phoneVerifiedAt` status, E.164 input, OTP verification step, and explicit disclosure that mock SMS is used in local development and real SMS delivery is disabled without separate authorization.

### Tests Added
- `apps/api/tests/resend-email.test.ts`: Added 24 Resend transport/budget tests and 3 environment-validation tests for `EMAIL_PROVIDER_LIVE_READY`, `EMAIL_PROVIDER=mock` production rejection, and valid live Resend configuration (27/27 tests passing).
- `apps/web/src/tests/explicitIdentityFlows.test.tsx`: Added mock phone verification start/verify flow test (40/40 tests passing).

## 2. Verification & Measured Evidence

### Disposable MongoDB 8.0 Replica Set (`mongo:8.0`, `rs0`)
- `RUN_AUTH_REPLICA_TESTS=true npx --no-install vitest run apps/api/tests/p2-auth-03b-live-mongodb.integration.test.ts` — **51/51 passed** (exit `0`).
- `RUN_LIVE_MONGODB_TESTS=true npx --no-install vitest run apps/api/tests/identity-live-mongodb.integration.test.ts apps/api/tests/p2-auth-04a-live-mongodb.integration.test.ts` — **33/33 passed** (28 + 5, exit `0`).
- `RUN_SESSION_RETENTION_REHEARSAL=true npx --no-install vitest run apps/api/tests/session-retention-rehearsal.integration.test.ts` — **1/1 passed** (exit `0`).

### Argon2id Memory & Latency (`Node v22.23.5`)
- Policy: `memoryCostKiB = 65536`, `timeCost = 3`, `parallelism = 1`, `hashLength = 32` (`5` samples).
- Measured RSS baseline: `15.08 MiB`, peak RSS: `79.55 MiB`, RSS delta: `64.47 MiB`.
- Average hash latency: `80.59 ms`; average verify latency: `77.91 ms`.

### Security & Static Checks
- `gitleaks detect --source . --no-git -v` — 0 leaks found (`~7.98 MB` scanned).
- `npm audit --omit=dev` and `npm audit --include=dev` — `0` vulnerabilities.

## 3. Genuine Remaining Blockers & Governance Gates

1. **MongoDB Atlas M0 (`batch1-atlas-transactions.integration.test.ts`)**: `beforeAll` failed with `Atlas test initialization failed; verify dedicated empty DB, scoped access, TLS and index permissions` against `roundset_batch1_test` (1 target-guard test passed, 7 live Atlas tests skipped, exit `1`). Requires owner IP allowlist / scoped DB user permissions on `roundset_batch1_test`.
2. **Live Resend Delivery**: Local `.env` contains placeholder `RESEND_API_KEY` (`re_placeholder_resend_api_key`) and `RESEND_FROM_EMAIL` (`no-reply@example.test`) with `EMAIL_PROVIDER_LIVE_READY=false`. Real Resend registration/reset delivery and free-tier allowance reset remain unverified.
3. **Live Firebase Google Chrome OAuth & Browser E2E**: Local `.env` has placeholder `FIREBASE_PROJECT_ID`, and `chrome_devtools` MCP could not connect (`DevToolsActivePort` missing; Chrome remote debugging not enabled, no Playwright installed). Live Google sign-in and interactive Chrome journeys remain unverified.
4. **Approved Policy Wording & Firebase Deletion Settlement**: `apps/web/src/lib/auth/consentPolicy.ts` intentionally remains empty (`approvedPolicies = []`) pending explicit owner approval of immutable policy text; `P2-AUTH-07b-R1` retains fail-closed quarantine for Google-linked deletion pending approved provider settlement (`P2-DESIGN-02`).
5. **F-04 Production Retention Migration & Independent Acceptance**: `P2-DESIGN-02` Amendment A migration/operator readiness requires explicit approval before live database activation, and all four Phase 2 release units require separate independent reviewer acceptance.
