# MVP-AI-BATCH-02 — restricted rubric fixtures

Scope: independent A/D offline validation foundation, based on main 4d08ef00a052b810d5e3a632393c8e3201f9ed3f.
The merged shared config is authoritative for role/track/topic compatibility.
Three fixed slots on the selected topic (34/33/33), shared PlanProposal.v1 shape and existing plan validator, unique concepts, canonical
question and criterion text, strict existing proposal parsers, deadline and
history validation. Follow-up is a fixed CLARIFY fixture for its parent,
not an independent scored main slot. Existing synthetic policy remains unchanged. The fixture composition reuses the existing
main and lower-trust prompt builders with immutable fixture templates and authoritative
config/slot/answer descriptors; raw answer text is limited to the follow-up user message. No network, database, route or provider activation.

These new exact-text competency/rubric fixtures require independent content
and scoring-policy acceptance before any live use. They are intentionally
not unrestricted adaptive questions. The difficulty label is validated but
question content does not vary by difficulty. No score reliability claim.

Test: apps/api/tests/mvp-ai-restricted.test.ts. Actual CI evidence belongs in
the draft PR after checks finish. Shared account admission is separate PR #40;
candidate-private dispatch and publication require the accepted P2/interview
transaction and privacy gates. No automatic fallback.

Synthetic benchmark procedure (not executed): after explicit owner approval,
verify account/model/retention, no-paid settings and effective quotas; use
only registered synthetic fixture sources; acquire shared account permit
per attempt; record sanitized latency, usage, finish reason, schema validity
and rate-limit count over a 15-minute session with at most six attempts
including evaluation. Report p50/p95, failure count, budget reconciliation
and aborts without prompts or raw bodies. No real candidate traffic.
