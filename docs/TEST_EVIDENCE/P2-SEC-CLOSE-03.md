# P2-SEC-CLOSE-03 — F-04 isolated replay audit recovery

Baseline `9607f674173f8333ad216076c63e80d3fce07241`. Owner authorized remaining actionable P2 remediation. Offline implementation only; no change to auth.v1, ADR-028, dependencies, retention, providers, schemas, deployment or CI. Existing independent record permits F-04 offline deferral; P2 remains unaccepted.

## Operational candidate

From the root after a successful build, in the existing isolated auth operator configuration (loopback rs0/roundset_test, non-production, approved keys, all writers stopped):

```sh
node apps/api/dist/scripts/auth-operator.js reconcile-replay-audits all RECONCILE_REPLAY_AUDIT --exclusive-isolated-maintenance
```

Use the existing exclusive maintenance lock; never remove a stale lock until an authorized operator has verified no operation is active. No external provider or token issuance. The query uses primary majority reads, checks existing audit by targetId/eventType, orders outstanding markers by expiry and processes at most 100 per invocation; query timeout 5 seconds and existing CLI connection timeout 5 seconds. Each invocation verifies identity indexes. No IDs, secrets or provider error objects printed. Counts, oldest failed age and shortest failed TTL are aggregate metrics. Recheck durable majority-visible audit after any write or ambiguous acknowledgement; never retry a write on an unconfirmed acknowledgement within the batch. No session mutation or TTL extension.

Nonzero exit means failure, backlog beyond the batch, or unconfirmed execution. With writers still stopped, rerun bounded batches until a subsequent scan reports zero outstanding. On failures, investigate database availability and remaining TTL immediately; never interpret a zero scan after expiration as proof of earlier audit persistence. Do not erase markers or bypass the existing purge guard. The query has a bounded output, not a guaranteed bounded index scan; timeout is failure. Worst-case total runtime depends on per-operation database latency, not only the scan timeout. CLI output does not establish an SLA.

## Evidence to verify

Existing isolated replica-set deletion test now exercises an injected outage, absence of audit, actual recovered audit with synthetic lost acknowledgement, durable reread, idempotent rerun and purge blocking/release. Existing suite, lint/typecheck/build/audits and CodeQL required. No local test execution claimed.

## Still blocked

Production F-04 remains OPEN: actual outage may outlast a session's absolute TTL; a replay can occur immediately before expiry, and this isolated CLI cannot prevent loss in that interval. Need an approved durable retention/outage guarantee or revised design, production-safe operator authority, monitored cadence/alerting and real recovery/failover evidence. No scheduled job or production activation. A07b and FE03 remediations require independent acceptance; FE04 depends on accepted A07b. Real Google/Brevo/Atlas, deployment browser tests, retention and privacy policy/cleanup settlement remain unverified. Optional paid SMS is out of scope. No self-acceptance or merge.
