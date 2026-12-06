# P2-AUTH-07b-R1 — Firebase cleanup uncertainty fence

Base c8c2b068c7b8166c483c6f905d9857009b1f6523; branch task/p2-auth-07b-r1. Scope A07b-01 only. A06 remains accepted; no schema, index, DTO, dependency, CI, frontend, retention or production changes. Draft candidate, not independently accepted.

## State and safety

- Existing PENDING_DELETION reserves canonical email and Firebase UID; app sessions remain revoked.
- Before any synthetic destructive submission, append a deterministic unique ACCOUNT_FIREBASE_CLEANUP intent (SYNTHETIC_CLEANUP_INTENT) using the existing majority-commit transaction helper. One account can win once; conflicts and ambiguous commits never submit.
- Intent without matching confirmation is quarantine, regardless of timeout, provider failure, process death or lock release. No retry, reset, elapsed-time escape or late completion callback. A diagnostic failure event is additional evidence, not the fence.
- Successful settled synthetic revocation/deletion appends matching immutable confirmation. Final local purge checks both records, matching requestId, and absence of failures in its transaction. Local transaction failure may retry local-only without sending a new destructive operation. Existing replay-marker checks remain.
- Real Firebase destructive calls removed from CLI; all Google-linked cleanup outside NODE_ENV=test fails closed, including pre-R1 unknown attempts. The test-only injected adapter models settled operations without hidden retries, not actual Firebase semantics. SDK promise resolution/cancellation is not certified as an external settlement guarantee. Existing local file lock still serializes same-path invocations; durable intent protects even separate invocations/connections. Application writers must still be stopped as documented.
- No retention policy changed. Quarantine retains current pending mappings until separately authorized safe recovery; never delete unresolved evidence. No live provider work or new operational recovery override. Password-only purge and admin bootstrap stay available.

## Required tests

Existing disposable replica-set suite includes revoke and delete timeout each followed by late success/failure, concurrent retry, two independent connections racing for first intent, fresh connection restart, persisted crash window, legacy failure, same-UID exchange denial before and after late completion, ownership retention, confirmed anonymization, local rollback/local-only retry, failed intent write, development linked-cleanup rejection and password-only purge. Mock-only tests do not prove provider settlement or real process termination. No new workflow or paid service.

## Evidence

Local checkout unavailable in current execution environment (GitHub DNS resolution failed; Docker not available). Initial candidate 5d633719 failed strict TypeScript (widened Mongoose outcome fields, exit 2); corrected with literal outcome types in 6d7a0595. Exact-head GitHub CI/CodeQL must be inspected; no local test pass claimed. Existing bounded export, replay-marker capacity, F-04 retention/recovery, actual provider settlement and distributed maintenance remain gates. No self-acceptance, no merge, no P2-FE-04 or Phase 3.
