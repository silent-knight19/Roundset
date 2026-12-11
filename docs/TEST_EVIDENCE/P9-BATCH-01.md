# P9-BATCH-01 — Recent-history analytics and evidence-bound coaching

Baseline f4fd2a1e6b53050c284b7e0c8a1111b94294b740; PR #111 merged, all nine PR-head checks passed including CodeQL. Owner requested faster consolidated completion. Independent Phase 8 acceptance and production gates remain open. This batch uses only already-existing Phase 7 completed evaluation data; no dependency on private Phase 8 sources.

## Scope

One vertical slice: strict shared response contract, owner-scoped transactional service, bounded existing report fixture router, authenticated bounded browser client and explicitly composed dashboard panel. Recent 12 interview records by existing history ordering (one extra row detects truncation), not lifetime analytics; only completed receipt/epoch-bound detailed evaluation reports validated by existing report builder contribute. Missing detail, terminated and active interviews separate, never treated as zero. Same role/track/topic/difficulty/input mode/duration/main-question count cohorts, deterministic completion order, per-attempt mean and latest-vs-previous only with two comparable attempts. No normative mastery/readiness scores, cross-cohort ranking or new AI judgment. Latest unmet rubric criterion selected by normalized gap, using existing curated guidance only. No answer excerpts, question text, internal fields or new persisted records returned. Existing session/entitlement write fence, explicit test-only report composition, separate 12/min IP limiter with shared concurrency and flood guard, strict no-store and bounded 64 KiB response, fixed path, request/response validation, session fence, explicit unlock/refresh, pagehide/visibility/30-second clear. Dashboard opt-in prop defaults false; no production endpoint or public feature enablement.

## Tests

New pure aggregation/contract tests and browser client/panel tests; extended real disposable replica report HTTP journey for Free denial, current premium, own/foreign history, unknown query/origin, revoked premium, deletion state and legacy missing detail. Written, not locally executed; exact-head CI required. No new dependency, spend, provider dispatch, retention/entitlement policy or architecture change. Numeric sample cap and viewing window are existing-style fixture resource bounds, not production policy.

## Outstanding

P9-ANA-01/P9-COA-01 candidate slice, not production acceptance. Multi-round onsite execution, AI answer retry/coaching, full learning plans, broader skills, longer durations and production premium activation depend on approved contracts, quotas, privacy and actual runtime. Do not treat offline previews as executed sessions. Next major delivery batch should consolidate Phase 10 sandbox billing/admin/VIP, followed by Phase 11 release gates, with explicit owner decisions and end-to-end proof. Phase 8 gates remain in P8-FINAL-BATCH.md. No CI bypass or self-acceptance.
