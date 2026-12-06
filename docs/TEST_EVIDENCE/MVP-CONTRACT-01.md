# MVP-CONTRACT-01 — shared interview.v1 contracts

Owner explicitly authorized C-01–C-05, MVP-01–MVP-06 and scoped contract implementation on base 66985cec1f330974c5a49a7f4b4dbd121b6c6808, branch task/mvp-contract-01. Draft candidate only; no self-acceptance or merge.

## Wire inventory

All paths under /api/v1. All POSTs require extracted UUID Idempotency-Key (same key and canonical body on retries); all resource paths validate id / turnId with the exported parameter schemas. All GETs are read-only, never dispatch inference, and use empty query schema except history. HTTP authorization, ownership, no-store, strict Origin, quota, CAS, durable events, retry/admission, provider permits, idempotency and deadline enforcement belong to runtime tickets, not a Zod parser.

| Route | Request schema | Response schema / status |
| --- | --- | --- |
| GET /entitlements/me | InterviewEmptyQuery | GetEntitlementsMeResponse 200 |
| POST /interviews | CreateInterviewRequest | CreateInterviewResponse 201 |
| GET /interviews | ListInterviewsQuery | ListInterviewsResponse 200 |
| POST /interviews/:id/preflight | PreflightInterviewRequest | PreflightInterviewResponse 200 |
| POST /interviews/:id/start | StartInterviewRequest | StartInterviewResponse 200 / StartInterviewPendingResponse 202 |
| GET /interviews/:id | InterviewEmptyQuery | GetInterviewResponse 200 |
| POST /interviews/:id/turns/:turnId/finalize | FinalizeInterviewTurnRequest | FinalizeInterviewTurnResponse 200 |
| POST /interviews/:id/turns/:turnId/advance | AdvanceInterviewTurnRequest | AdvanceInterviewTurnResponse 200 / AdvanceInterviewTurnPendingResponse 202 |
| GET /interviews/:id/next | InterviewEmptyQuery | GetInterviewNextResponse 200 |
| POST /interviews/:id/resume | ResumeInterviewRequest | ResumeInterviewResponse 200 |
| POST /interviews/:id/reconcile | ReconcileInterviewRequest | ReconcileInterviewResponse 200 |
| POST /interviews/:id/complete | CompleteInterviewRequest | CompleteInterviewResponse 200 |
| POST /interviews/:id/abort | AbortInterviewRequest | AbortInterviewResponse 200 |
| POST /interviews/:id/evaluate | EvaluateInterviewRequest | EvaluateInterviewResponse 200 / EvaluateInterviewPendingResponse 202 |
| GET /interviews/:id/result | InterviewEmptyQuery | GetInterviewResultResponse 200 |

Every named schema ends with Schema in source. Existing success envelope data/meta.requestId, strict interview-specific error envelope error.code/message/requestId/details. Auth.v1 unchanged. Owner-approved Phase 4 technical semantics and backend MVP draft names (Config, Answer, Snapshot, Result, Entitlement) reconciled: single topic and mode TEXT/VOICE; expectedVersion maps server CAS version; expectedSequence refers only to publicSequence. No client-supplied owner, quota, clocks, grades or attempt counters. Public snapshot currentQuestion is the single question projection, not a second independently populated question field. Current question omitted by using null outside playable ACTIVE window; GET may show overdue persisted ACTIVE without dispatch or mutation. Receipt committedOutcome is historic; snapshot is current. Reconcile actions distinct from public lifecycle, optional receipt when no committed effect. Pending 202 never contains committed receipt. Evaluation 200 returns committed outcome and aggregate-only result for COMPLETED, pending 202 separate. GET result requires backend owner and completed eligibility before AVAILABLE. No report or events endpoint; durable event persistence remains required in backend.

## Explicit wire defaults for coordinator review

- Opaque ASCII resource IDs (1–64, matching Phase 4 identifier alphabet); UUID mutation key. No DB object identifier format imposed. UTC ISO timestamp, nonnegative safe integer version/sequence/revision, exact 15-minute committed deadline (zero pause). JS string length counts UTF-16 code units; whitespace-only answer rejected without altering submitted text.
- Candidate question type uses existing Phase 4 main types and closed follow-up kinds, no coding or transition answer slots. Text bounds reuse existing proposal limits (main 10–1200, follow-up 10–800). No private rubric or provenance.
- History limit 10 default per backend design, max 50; opaque base64url-compatible cursor 1–512, nextCursor null at end. History items include safe configuration, createdAt and nullable aggregate score only on COMPLETED; no question or transcript.
- pollAfter integer seconds 1–30 (transport hint only; not provider admission or retry authorization). Only owned active-slot error may contain activeInterviewId/currentStatus/allowedNextAction; bounded pollAfter on retry-class errors. Error text must be sanitized by runtime; validation alone cannot prove arbitrary text is safe.
- Free periodKey YYYY-MM in Asia/Kolkata; limit 1, reserved+consumed+available=1. Policy constants reflect approved values, not an implemented server limiter. No automatic fallback, uncertain-outcome refund or post-start cancellation refund. Real provider/account/privacy/evaluation semantics remain separate gates.
- Explicitly no new lifecycle enum, schema/DB model, dependency, lockfile, runtime or CI change. No extra policy decisions requested; transport naming/bounds above are implementation defaults for independent review.

## Evidence

Contract-specific Vitest tests cover catalog, bounds, strict input/output nesting, IDs, UTC clocks, replay/terminal/pending projections, entitlement arithmetic, aggregate results, owner-safe errors and pagination. Exact-head CI must be inspected before independent acceptance. No local full suite or provider operation claimed. Record actual checked run URLs and results in draft PR body after execution to avoid changing the tested SHA.
