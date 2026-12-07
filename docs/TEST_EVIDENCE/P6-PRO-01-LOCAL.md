# P6-PRO-01 — local paste observation (partial)

Baseline 7b84e6bb274e26919c659fc9acdac9333ff45341. Owner requested full Phase 6; this independent, non-enforcing subtask builds on merged MVP D-09 (PR #49). No phase checkbox is changed. Scope: existing candidate workspace observation and regression tests only. No dependency, schema, route, authority, storage, provider, quota, or security gate changes.

A paste event inside the active candidate workspace sets a local boolean; no clipboard contents, size, source or text is read, captured, persisted or transmitted. Paste is never blocked or counted as cheating; outside-workspace events are ignored. Listener is scoped to active authenticated state and disposed on phase change/unmount; pagehide disables it. Existing optional readiness and voice ownership are preserved. Setup does not observe paste.

Tests: scoped occurrence, no clipboard access or prevention, inactive/active transitions, stale authentication. Existing readiness regressions remain. Local git checkout unavailable (DNS resolution failure, exit 128); exact-head GitHub Actions evidence pending at submission. No native hardware or browser claim.

Remaining dependencies: master roadmap P6 depends on P4–5; restricted runtime has no approved live private-data processing and native voice assets/acceptance are outstanding. Before enforcement, approve integrity contracts and policy semantics, durable server incident grouping/idempotency, clock and recovery interaction, atomic terminal transition and credit handling, cooldown admission, privacy/export/purge, and local MediaPipe assets and false-positive acceptance. No new production paths or simulated penalties are authorized here. Independent review required.
