# MVP-BE-01a — Shared transactional authorization fence

Baseline: `66985cec1f330974c5a49a7f4b4dbd121b6c6808`; task branch `task/mvp-be-01a-auth-fence`. Owner-authorized after PRs #34/#35 and combined CI 47673700444 passed.

## Implementation
- Internal shared fence accepts verified access claims and the caller's active ClientSession. Actual writes to existing user updatedAt and session lastUsedAt serialize with identity, consent, deletion and revocation writes. No transaction ownership or lifetime/refresh extension.
- Explicit null consent for existing StepUp actions; supplied policy ID/version requires current user acceptance and matching immutable consent event. Provider-specific privacy eligibility is not implemented by this P2 fence; it remains an integration gate.
- StepUp retains action checks, ticket consumption and identity/epoch increments within the same transaction. No schema, index, auth.v1, dependency or workflow changes.
- On any fence rejection the caller must abort the transaction; no external side effect may be performed inside a replayable callback.

## Verification plan
Unit guards plus isolated real Mongo replica-set tests (both stale snapshot orderings, deletion/suspension/revocation/consent, rollback, invalid authority). Existing CI names legacy integration tests explicitly, so the new test provisions its own disposable mongo:8.0 container in GitHub Actions ordinary npm test; local explicit execution uses RUN_AUTH_REPLICA_TESTS=true and the exact loopback test URI. No production connection. Races use independent connections and actual model mutations, not mocked write conflicts.
Final exact-head CI/CodeQL evidence is recorded in the PR handoff after execution, not asserted by this file. Independent acceptance required.
