# MVP-FE-BATCH-02 — Candidate frontend (offline contract integration)

Base: 4d08ef00a052b810d5e3a632393c8e3201f9ed3f. PRs 36–38 merged. Owner authorized scoped batch. No backend, auth architecture, contract, dependency, lockfile, CI or production security changes. No production voice activation.

The interview transport uses the 15 merged interview.v1 route schemas and status pairs. It binds requests to the existing authentication fence, validates response projections, uses stable UUID and immutable JSON per command, cancels at a bounded deadline, sanitizes failures and never automatically replays unknown mutations. No browser persistence. Real endpoint mounting and privacy/provider gates remain external prerequisites.

Exact-head CI evidence to be recorded on the draft PR. No local checkout or native browser evidence claimed. Independent review required; not accepted.

## Implemented offline surface
- A: all 15 approved endpoint bindings, strict request/response/status validation, resource identity check, same-boundary bearer refresh, immutable per-command UUID/body, bounded deadline and local cancellation. No automatic uncertain replay.
- B/E: real entitlement/history/catalog, accessible setup and dashboard, bounded pagination, owned active-slot recovery, explicit preflight/abort. Private processing gate remains false in runtime because provider-specific approved consent text is unavailable.
- C/F: protected session/result routes, server snapshot clock and sequence, explicit immutable finalize and separate advance, bounded GET polling, explicit zero-provider reconciliation, same-key in-memory replay only after recovery checks, completion and aggregate evaluation UI. No browser storage. Local Stop waiting does not promise rollback.
- D: isolated type-only TurnSource consumer with deterministic injection, separate finalize/advance and fail-closed recovery; no production voice runtime import or microphone permission request. Native browser voice migration remains gated.
- G: responsive Tailwind layout, labeled controls, focus on committed question, status/error regions, no new motion dependencies. Browser/device and accessibility tooling remain unverified.

## Known integration gaps
The current merged API does not mount interview/entitlement routes. O-04/O-05 approved provider privacy and P4-INT-GATE are still open; production start, answer and evaluation actions are intentionally disabled. No fabricated user data or local scripted runtime.
The snapshot does not carry a durable closedTurnId/revision or operation identity for recovering generation after refresh when currentQuestion is null. Do not reconstruct an ID or answer from history; use zero-provider reconcile, terminal controls or seek authoritative recovery. A cross-owner contract decision is required for full refresh recovery. History is bounded to ten pages; no dedicated active-slot GET exists. No new policy changes requested. Local transport deadline 12 seconds and six-read polling cap are implementation bounds, not server policy.
Exact-head evidence is recorded in PR conversation rather than changing the tested SHA. Connector-only mode: git ls-remote failed DNS (exit 128); no local git diff --check or full secret scan claimed.
