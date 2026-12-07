# MVP-AI-BATCH-04 — private question admission/transport composition

Base a898b05a094ab7aad5ae27361e6fec433e9ead0d. Owner authorized implementation, not private egress.
Actual P2 fence and accepted runtime ledger are called by the service itself,
with Chat 2's real claim CAS port and source/consent/publication ports on the same
ClientSession. Admission, fresh pre-send claim, and publication are separate
confirmed transactions; HTTP never runs inside them. START_BUNDLE in READY
maps to the initial canonical QUESTION only (deterministic plan, no extra call).
Attempt ordinal uses monotonic interview-wide count + 1; no duplicate counter.

Production factory requires separate private activation, account/policy-bound
privacy/retention/consent and revocation-window evidence, server-only credentials,
and authoritative consent/source/claim/publication composition. It is unmounted.
A post-fence revocation can still race physical HTTP; no atomicity claim.
Current Chat 2 store is test-only and lacks production provider consent, full
history/source resolver and completed claim authority. Test port implementations
must not be installed as production ports. No private provider calls performed.
