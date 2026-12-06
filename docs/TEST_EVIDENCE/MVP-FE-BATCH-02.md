# MVP-FE-BATCH-02 — Candidate frontend (offline contract integration)

Base: 4d08ef00a052b810d5e3a632393c8e3201f9ed3f. PRs 36–38 merged. Owner authorized scoped batch. No backend, auth architecture, contract, dependency, lockfile, CI or production security changes. No production voice activation.

The interview transport uses the 15 merged interview.v1 route schemas and status pairs. It binds requests to the existing authentication fence, validates response projections, uses stable UUID and immutable JSON per command, cancels at a bounded deadline, sanitizes failures and never automatically replays unknown mutations. No browser persistence. Real endpoint mounting and privacy/provider gates remain external prerequisites.

Exact-head CI evidence to be recorded on the draft PR. No local checkout or native browser evidence claimed. Independent review required; not accepted.
