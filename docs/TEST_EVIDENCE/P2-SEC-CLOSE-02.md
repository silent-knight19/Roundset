# P2-SEC-CLOSE-02 — Session contract and durability remediation

Base: 575e2f49e8b25d6877a06b5aca0d4aa393869417. Independent review of merged PRs #28 and #29: three medium, two low findings, no confirmed high/critical. Implementer scope F-01, F-02, F-03, F-05; F-04 remains a production-release gate requiring owner/reviewer disposition. No changes to API DTOs, indexes/schema, provider, dependencies, pricing, deployment, retention or phase acceptance.

- F-01: shared cookie-primary Bearer comparison ignores expired tokens even inside JOSE tolerance. Bearer-only logout rejects expired tokens. Existing logout mismatch message preserved; no change to global JWT verification tolerance.
- F-02: only authentic MAC/CSRF, active user/session and matching epoch reach anomaly auditing. Future generation or same-generation digest mismatch fails closed, records one immutable event per observed generation/reason, never exposes token/digest or revokes the session; duplicate is idempotent; other audit failure yields sanitized 503. Anomaly events use existing string eventId and metadata schema. Existing flood admission remains.
- F-03: reconciliation explicitly uses primary majority read concern on each of the three checks. Epoch monotonicity, terminal revocation, and transaction-fenced issuance make these predicates monotonic; conservative failure if durable state cannot be established. No transaction replay on ambiguous commit. Tests assert read options and inject loss of acknowledgement after a real majority commit or real abort in the isolated test DB; not a multi-node failover simulation.
- F-05: replay CAS has the same MongoDB server-clock expiry fence as rotation; test with lagging application clock and logically expired idle date, without relying on TTL.

## F-04 production operational gate (OPEN)

Revoke-first remains fail closed; do not rollback revocation on audit failure. Before live release, provide an authorized executable operator reconciliation job/runbook that scans replay-revoked session markers, identifies missing audit by targetId/eventType, invokes reconcileReplayAuditForSession for each within a bounded batch, checks durable audit persistence and reports failures/lag. Must execute before absolute session TTL, with a verified retention and outage recovery guarantee; any change to retention requires approved privacy policy. Current callable recovery method is not a scheduled job and no production guarantee is established. No paid worker proposed. Owner/reviewer must explicitly accept offline deferral; no production release until closed.

## Evidence

Regression tests and existing CI/replica-set workflow are used unchanged. Exact-head CI and independent review required. Historic CodeQL alert inventory and comprehensive history secret scan remain unverified; no scanner suppression. No claim of acceptance or live-provider readiness. 
