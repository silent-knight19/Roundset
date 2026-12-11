# Batch 1 — Atlas transaction evidence and approved policy (BATCH1-ATLAS-01)

Baseline 5e826ce6d402972ceafa8d549f781e3f59d85f32. Scope RS-P02-01, RS-P03-02, RS-P04-04, RS-P11-02. Owner authorized implementation of the consolidated privacy/recovery policy on 2026-12-11. Owner reports successful connectivity; exact sanitized result not supplied. Earlier supplied preflight at 7b197db7d8da8b3718291a646599cf02814248ce verified Groq model listing only; no inference, actual quotas, real login or email delivery established. Do not claim account integration or change release stage.

## Recorded policy decisions

90-day interview transcript, generated report and minimized security audit retention, subject to deletion obligations; no raw audio/video storage; Groq only, owner-confirmed ZDR and free plan, initial USER_TRANSCRIPT (answers and current-session context) only, separate explicit consent before document transmission. Withdrawal blocks new admissions, best-effort cancels admitted work and suppresses stale results; immediate access revocation with retryable verified purge; zero finalization grace, maximum 120 seconds verified platform pause, at most two recovery cycles; no paid fallback. Existing O-02 verified system failure refund proof, no browser absence credit, prior O-05/O-06/O-09/O-10/O-11/O-12 decisions preserved. This approval is not actual end-user consent, verified account quota or migration approval. Existing V1 remains fixed clock. No exact permit TTL, backup retention, browser STT vendor controls or approved immutable text inferred.

## Exact account/processing copy for owner review (not yet installed)

Proposed account policy metadata: roundset-account-privacy / 2026-12-11-v1. Draft: Roundset is an AI interview practice demo. We process your verified sign-in identity, account preferences, session and security information to operate and protect your account, and interview records and reports to provide practice and feedback. Google sign-in uses Firebase; email verification and recovery use Brevo; account and interview records are stored in MongoDB. Interview transcripts and reports are retained for up to 90 days, and minimized security audit records for up to 90 days subject to deletion and lawful retention obligations. Roundset does not store raw audio or video. You can request access/export and account deletion without payment. Deletion revokes access and initiates verified cleanup; completion may be delayed if an external provider is unavailable. Separate optional consent is required for AI processing and browser speech recognition. AI feedback can be inaccurate and is not an employment decision. This wording is a draft; do not present unimplemented retention, rights or deletion as operational guarantees.

Proposed provider policy metadata: roundset-groq-transcript / 2026-12-11-v1. Draft: If you separately consent, Roundset sends current interview answers and relevant session context to Groq's qwen/qwen3.8-27b model for question generation and feedback. The operator must verify Zero Data Retention before processing. Do not include sensitive information. Resume, job description or repository contents are not authorized by this consent. You may withdraw; new admissions are blocked after committed withdrawal, pending work is cancelled where possible, and stale results are not published. An already admitted request can still begin or finish transmission in a bounded window; transmitted data cannot be recalled. Browser speech recognition is separately optional: your browser or its speech provider may process microphone audio externally under its own terms; local speech synthesis is not proof of local speech recognition. Typed input is available instead. No raw media is stored by Roundset.

Exact wording, maximum post-permit delay, policy evidence validity, retention clock origins and backup/purge enforcement still require final review. No additions to the empty approved frontend registries or provider activation flags.

## Actual Atlas gate: operator-only suite

New apps/api/tests/batch1-atlas-transactions.integration.test.ts uses existing P2 authorization fence, transaction wrapper, real Free entitlement service and two Atlas connections. Does not loosen any disposable loopback fixture, invoke remote AI, use real user credentials/records or mount HTTP routes. It checks missing/wrong authority, deletion/revocation/consent write conflicts, 100 concurrent reserve attempts, stable replay and release/commit, rollback, injected lost commit acknowledgement after actual DB commit and India month rollover. Unknown commit is simulated at SDK boundary, not a claim of a real outage. Direct synthetic claims do not prove Firebase JWT/Origin/HTTP integration. Refund remains unimplemented in shared EntitlementService.

Use the same authorized M0 cluster with a **separate empty database** named roundset_batch1_test; scope a test DB user's access to this database and authorize only your current IP. No new paid infrastructure. Exclusive use by this test is required; no existing records, no automatic deletion of unrelated content, no dropDatabase. Indexes and empty collections remain; cleanup only exact generated IDs, including immutable synthetic receipts using native test-only deletion. If cleanup fails, stop and inspect locally. Do not point this at the application DB or ordinary roundset_test. From exact PR head and installed locked dependencies, in Bash:

```sh
read -rsp 'Dedicated Atlas test URI: ' ROUNDSET_BATCH1_ATLAS_URI
printf '\n'
export ROUNDSET_BATCH1_ATLAS_URI
RUN_BATCH1_ATLAS_TESTS=true npx --no-install vitest run apps/api/tests/batch1-atlas-transactions.integration.test.ts
result=$?
unset ROUNDSET_BATCH1_ATLAS_URI
printf 'ROUNDSET_ATLAS_TEST_EXIT=%s\n' "$result"
```

Do not share URI or raw driver errors. Return test summary and exit code only, with git rev-parse HEAD. CI runs target-guard test but live suite is skipped by default; explicit external Atlas invocation in CI is refused. No real Atlas run yet. Exact-head typecheck, lint, tests and independent review pending. No schema/API/runtime changes, no acceptance/stage changes, no merge/deployment authorization. Next existing rehearsal and genuine restricted Google flow remain required.