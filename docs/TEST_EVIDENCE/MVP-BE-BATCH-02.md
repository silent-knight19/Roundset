# MVP-BE-BATCH-02 — P3 restricted entitlement slice

Pinned base: 4d08ef00a052b810d5e3a632393c8e3201f9ed3f. PRs #36 and #37 merged; exact main CI 47675493362 and CodeQL passed. The P3 engine is a separate acceptance unit. P4 write activation is not authorized before independent P3 acceptance.

## Schema disposition
Uses only existing roadmap usagePeriods and usageLedger, unique userId/periodKey and opId. Free internal key YYYY-MM@Asia/Kolkata, wire YYYY-MM per merged contract. Active reservation mapping is a single bounded reservation ID; operation ID is a deterministic SHA-256 of owner/reservation/kind; ledger stores immutable effect (delta is change in reserved+consumed). No TTL, refund, adjustment, paid plan or new user fields. Ledger and counters share caller transaction and existing P2 fence. Release permits stale consent for safe pre-start cleanup, still requires active owner/session. Runtime write methods are not mounted. GET is owner-scoped read-only in isolated runtime.

## Acceptance gates
P4 interview collections and write paths require independent acceptance of P3, and exact storage schema/retention disposition; no activation or private inference. No live provider, no new auth schema, no contract changes. P3 service initialize verifies unique indexes before writes; actual integration must initialize before enabling controller. Tests include synthetic real replica-set fixtures, 100 overlapping reservations, rollback, both accounts, rollover and injected lost commit acknowledgement after real commit. The latter is not a real network partition. Existing CI runs new disposable container via normal npm test. Exact-head results recorded in PR after execution.
