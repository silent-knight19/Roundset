# P2-AUTH-07b — implementation candidate

Base 7991cb638ebd52266250ade76f0a082225630c3b, branch task/p2-auth-07b. Independent baseline acceptance recorded separately. Scope: profile, consent, active devices, self-export, deletion request, isolated operator bootstrap and purge, negative/replica-set tests. Existing auth.v1 DTOs, identity models, dependencies and workflows unchanged. No production activation or provider/retention policy change.

- GET and PATCH /me use verified session authority, strict allowlist, no-store, bounded admission and shared transactional fences. Consent updates and immutable evidence are atomic. Profile reads and bounded export use snapshot authority; export uses existing per-IP/user durable quotas, projects only allowed fields and rejects overflow rather than silently truncating.
- Device listing filters current epoch and expiry; revocation checks owned target before ticket, consumes exact other-device proof and writes revocation/audit in one transaction. Self revoke clears cookies. No role or privilege supplied by the client.
- Delete request consumes action-bound proof, increments identity version/epoch and atomically revokes sessions, records durable pending status and Firebase cleanup intent. Shared deterministic active-admin anchor prevents write skew for concurrent last-admin deletion. Every future admin removal/demotion/suspension must use the same serialization invariant. Pending status reserves canonical email and provider UID.
- Operator bootstrap initial-only: verified account ID, fixed reason code, single unique immutable audit marker, epoch bump/revoke, no HTTP operation. Isolated loopback replica set only.
- Operator purge checks pending state, preserves existing replay markers until corresponding immutable audit exists, performs Firebase revoke/delete outside local transaction, holds mappings if provider failure/unconfirmed, then removes Phase 2 identities/session/challenge/ticket/pending registration/admission records and anonymizes user in transaction. No audit history deleted. Confirmed absent Firebase UID is idempotent. Re-invocation after DELETED does no provider work.

## Isolated maintenance runbook

Not a production job. Stop ALL application writers, use only the isolated loopback rs0 roundset_test configuration, authorized operator account and explicit exclusive maintenance; no emulator. Run from apps/api with approved local environment (do not put credentials on command line):

- `npx tsx src/scripts/auth-operator.ts bootstrap-admin <verified-user-id> INITIAL_ADMIN_BOOTSTRAP --exclusive-isolated-maintenance`
- `npx tsx src/scripts/auth-operator.ts purge-account <pending-user-id> DELETE_PENDING_ACCOUNT --exclusive-isolated-maintenance`

Bootstrap once; verify ADMIN_BOOTSTRAPPED audit, role, session epoch and revoked sessions. Deletion: HTTP request leaves durable ACCOUNT_DELETION_REQUESTED intent. No asynchronous worker claimed; the operator invokes purge, which requests revokeRefreshTokens and deleteUser, with bounded per-call deadline and one attempt per invocation. If Google linked, the explicitly enabled isolated Google project and ADC must be correct; missing/failed provider leaves status pending and UID/email reserved. On ambiguous error, inspect majority state and retry only in exclusive maintenance; no blind transaction replay. Check ACCOUNT_PURGED audit and DELETED tombstone, no remaining auth records. Do not execute provider cleanup against real users without authorization. If a surviving replay marker lacks its event, reconcile using existing trusted recovery method before purge. Stale local lock: verify no prior operator/process or unsettled provider action before manual removal. Local lock is not a distributed production lock. Do not restart app until exclusive maintenance is complete.

Production gate: operational durable replay recovery/retention (F-04), approved retention and deletion SLA, authorization and safe operator orchestration across instances, complete export path for >1000 consent records, all future domain handlers, live Firebase/Atlas validation and historical alert disposition. Do not claim production deletion or automated provider delivery. No paid cron. The local cleanup explicitly treats the Phase 2 registration allowlist record for the same canonical email as private account data, not a VIP entitlement. No production retention decision inferred.

## Tests

Real isolated MongoDB integration tests exercise strict profile allowlist, consent revision history, export ownership and rate cap, cross-session/foreign revocation, pending deletion, provider failure/retry, atomic bootstrap and concurrent last-admin deletion. Exact-head CI and independent review required. No local red baseline executed; no actual Firebase deletion or production mutation.

Initial candidate 51901d7 failed TypeScript because Mongoose CreateOptions does not accept writeConcern. Replaced that error-audit write with the existing majority-commit transaction helper. Added real-database replay marker preservation/reconciliation assertions. No test bypass or dependency change.
