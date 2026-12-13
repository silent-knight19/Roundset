# Enforceable Processing Consent, Withdrawal, and Account Deletion Evidence

- **Release units:** `RS-P02-04`, `RS-P04-04`, `RS-P04-06`, `RS-P11-02`
- **Baseline `origin/main` SHA:** `e6ce2d272930626bccffc1623b574597eee3fad0` (Merge PR #126)
- **Task branch:** `task/consent-withdrawal-deletion`
- **Toolchain:** Node `v22.23.5` / npm `10.9.9`, disposable `mongo:7.0.26` single-node replica set `rs0`

## Changes Implemented

1. **Server-side provider authority backed by `ProcessingGrantService` (`apps/api/src/modules/auth/privacy/processing-grant.service.ts`)**
   - Added `createProcessingProviderAuthority(connection, policyRevision)` which runs inside the caller's MongoDB transaction (`tx: ClientSession`) at admission, immediately before the durable send claim, and immediately before publishing the provider result.
   - Verifies `processingConsents.aiProcessing` (`policyId === 'roundset-groq-transcript'`, `version === '2026-12-11-v1'`, active `acceptedAt` newer than `withdrawnAt`), matching immutable `CONSENT_ACCEPTED` audit receipt in `securityAuditEvents`, active session, and binds `consentRevision: 'ai-' + ai.revision` into `PrivateAdmissionProof`.
   - Browser projections (`GET /api/v1/me/processing-grant`) are never trusted at the provider boundary; `BROWSER_SPEECH` consent and account privacy consent alone cannot authorize provider dispatch.
2. **Replica-set composition wiring (`apps/api/src/modules/interview/controller.ts`)**
   - Added `PersistentInterviewFixture.createConsentReplicaFixture(...)` (isolated `NODE_ENV === 'test'`, `roundset_test`, `127.0.0.1` `rs0`) wiring `PrivateGroqQuestionRuntime` to `createProcessingProviderAuthority`.
3. **Account deletion purge of `processingConsents` (`apps/api/src/modules/auth/privacy/purge-domain-guard.ts`, `apps/api/src/modules/auth/privacy/operator.ts`)**
   - Added optional `skipDomains` parameter to `assertNoUnhandledAccountData()` (defaulting to none, preserving the guard for all existing callers).
   - Updated `purgePendingAccount()` to delete `processingConsents` for `userId` inside the final purge transaction and then run `assertNoUnhandledAccountData()` without `skipDomains` to verify `processingConsents` and all other scoped domains are clear, while preserving immutable `securityAuditEvents`.
4. **Decisive replica-set test suite (`apps/api/tests/p2-p4-consent-lifecycle.integration.test.ts`)**
   - Covers: no consent, browser-speech-only consent, AI-only consent, withdrawal during an in-flight provider response preventing stale publication, concurrent consent mutations, read-only access to committed snapshots when new processing is unavailable, account data export, and idempotent `purgePendingAccount` with owner isolation and audit-trail preservation.

## Verification Results (Exact Commands & Exit Codes)

| Command | Exit Code | Result |
|---|---|---|
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" RUN_AUTH_REPLICA_TESTS=true MONGODB_TEST_URI='mongodb://127.0.0.1:27017/roundset_test?replicaSet=rs0' npx vitest run apps/api/tests/p2-processing-grant.integration.test.ts apps/api/tests/p2-p4-consent-lifecycle.integration.test.ts apps/api/tests/mvp-be-batch-04-controller.integration.test.ts` | 0 | 3 files, 28 passed, 1 skipped (restricted local DB) |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run lint` | 0 | Clean |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run typecheck` | 0 | Clean |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm test` | 0 | 107 files passed (1,034 tests), 16 skipped (215 live/replica tests), 0 failed |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run build` | 0 | Clean (`verify-bundle-isolation.mjs` passed) |
| `PATH="/opt/homebrew/opt/node@22/bin:$PATH" node scripts/project-status.mjs --check` | 0 | Clean |
| `git diff --check` | 0 | Clean |

## Remaining Blockers

- **Production route & runtime gates:** `createProfileRouter` keeps `/me` routes gated behind `!options.isProduction` pending P2-DESIGN-02 F-04 acceptance; `PrivateGroqQuestionRuntime.create()` requires `ROUNDSET_GROQ_PRIVATE_ENABLED=true`, valid `GROQ_API_KEY`, and operator `approvalSchema` evidence.
- **OpenRouter:** Remains synthetic-benchmark-only; no candidate data is routed to OpenRouter.
- **Live external services & independent acceptance:** Atlas, live Groq, Firebase Google Sign-in, Resend email delivery, and independent Principal Architect review remain open. Registry stages are unchanged.
