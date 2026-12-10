# P2-SEC-CLOSE-03-R2 — winning replay generation evidence

Baseline `ab7ae5636d9e9a65f593146d1e432217c48736fb`. Owner authorized Phase 2 implementation. Atomic existing-contract remediation, independent of the proposed P2-DESIGN-02 TTL migration. Prior #73 exact-evidence correction remains unchanged.

The prior stale-token revocation used a generation-greater-than CAS, but its audit described the generation from an earlier read. A concurrent authentic rotation could advance the generation before revocation, so metadata could be stale. The single conditional revocation now returns the actual post-image with majority write concern. The audit uses its persisted timestamp and winning generation, never a prior read. Same owner/epoch/status/expiry/server-clock guards, no successor issued, no write retry or restored session on audit failure. Missing post-image is normal denial; unusable timestamp is unavailable, not success.

Regression: simulated concurrent advance 2 -> 3 before revocation; assert exact audit metadata and timestamp; adapt existing CAS loser, normal denial and recovery fixtures; real disposable replica-set test compares persisted session and audit. Exact-head CI required; no local execution or dynamic multi-node race reproduction claimed.

No schema, index, retention, DTO, dependency, deployment or production changes. Full F-04 remains blocked by the proposed, not canonically frozen P2-DESIGN-02 amendment, retention and capacity policy and migration/failover evidence. Owner reports approval/proceed; no independent exact-design acceptance record located. No self-acceptance or merge.
