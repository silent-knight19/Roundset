# Roundset v1 — finite release scope and completion contract

Status: Principal Architect-authored scope reconciliation, proposed for owner merge. Evidence baseline: `260764e0ddfbcddac8f4ded7cf9962ffec0f8928`. Task P11-STATUS-01. This is a planning/governance change only; no product behavior, provider access, privacy approval, release acceptance or merge permission is granted.

## Authority and finish line

The master roadmap sections 1, 5–7 and 9, canonical product requirements (legacy/01_PRODUCT_DECISIONS_AND_REQUIREMENTS.md), approved ADR-028 and Phase 4 decision register remain normative for behavior. This document and the registry are the authoritative *tracking* overlay after owner merge. Existing detailed tickets remain valid specifications; the historical tracker is not a numerical source. Do not treat an old requirement as dropped merely because a candidate cannot yet implement it. Where the roadmap conflicts with a later restricted contract (e.g. five follow-ups versus current maximum two, or 10–60 minutes versus restricted 15 minutes), record a specific gate, obtain a bounded owner/architect decision, and never silently change the contract. No new review cycle for already-closed invariants unless specific contradictory evidence appears.

**v1 finishes when every required registry unit is independently accepted at the applicable scope, current security/release evidence is valid, conditional gates are respected, and the owner authorizes the private recruiter deployment.** The free-core milestone is not final v1. No new discretionary feature, architecture rewrite, phase, dependency or metric is permitted merely to improve completion. Do not reopen accepted requirements for style or hypothetical concerns without evidence. A confirmed correctness/security regression must still be fixed; record it against the affected existing unit. A blocked feature remains in the denominator until an explicit owner-approved scope revision.

## Frozen product boundaries

- Private recruiter/demo-first, MERN TypeScript modular monolith, approved providers and contracts, ₹0 service spend except separately authorized optional SMS. No real billing, guaranteed commercial quotas, public-scale SLA, remote code execution, imported code execution or raw media retention.
- Google Firebase plus custom Express/Mongo email/password, email verification/reset, sessions/identity linking, account/profile/consent, phone mock, user-owned privacy rights. No paywall on privacy.
- Practice and Assessment both require camera, mic and fullscreen. Technical, behavioral, mixed and coding; role/stack/topics, editable weighted plan preview without questions, fixed/adaptive difficulty; natural voice, automatic turn detection and interruption, manual correction and typed fallback. Server owns deadline, quota, lifecycle, evaluation and integrity.
- Free one fixed 15-minute interview per India calendar month, completed overall /10 only; valid integrity termination consumes credit. Sandbox prices ₹250/10, ₹500/25, ₹1000/50 per monthly billing period, same premium features; paid/VIP 10–60 minutes after contract/validation. VIP invited, no app-level count cap, global capacity always applies.
- Preserve exact canonical integrity timings: normal 5 yellow then 2 red then next qualifying incident terminates; severe may jump to red; fullscreen 3s, device 30+45s, face absence 5+3s, multiple face red with robust confirmation, distinct persistent noise 10s silence reset, contextual gaze/paste, grouped incidents, 15-minute server cooldown. No guilt claims or raw media.
- Evidence-bound score 0–10 one decimal; concise correct answer eligible for 10; premium detailed Q/A, feedback/model answers, code review, transcript, PDF, upgrade unlock of earlier valid reports. Resume/JD and public GitHub tailoring; Java/JS/TS/Python/C++ Monaco workspace without execution; analytics, genuine AI coaching, skill trends, learning plan, multi-round mock onsite.
- Admin operational user/usage/plan/credit/integrity controls, audited privileged actions, VIP email invitations and revocation; provider-neutral sandbox billing, verified replay-safe webhooks, no real charges; no secret access or arbitrary unlogged private-data access.
- Real authenticated journeys, free-tier deployment, security/privacy/retention, recovery, accessibility, 15/30/60 minute soak, measured latency/capacity, truthful documentation and recruiter demonstration are release requirements, not optional polish.

## Fixed metrics and evidence

Registry rows are stable release units, **not effort estimates or individual PRs**. Each has equal weight 1. Phase percentages count units in that phase; overall counts all units (not an average of phase percentages). No fractional or subjective credit. Stages are ordered:
- backlog: no qualifying implementation; partial: some code or candidate exists but full row implementation not established.
- implemented: bounded row implementation exists in merged code with supporting source/test evidence; fixture-only implementation may qualify for a row explicitly measuring a bounded component, but never for an end-to-end row. This is not a test-pass or release claim.
- integrated: implemented and verified in its intended application or validation environment with actual evidence; mocks cannot prove a real provider/device workflow. Historical accepted foundation may use its own explicitly defined local scope.
- accepted: integrated plus applicable independent acceptance, exact-head test/security evidence and resolved or explicitly permitted conditional gates. No self-acceptance. Record the exact reviewed SHA, reviewer verdict and current release-gate disposition in a linked evidence document. No inference from merge alone.

Metrics are cumulative: implemented includes integrated/accepted; integrated includes accepted; accepted counts only accepted. Partial earns zero. A regression can demote an existing row. Blocker text must remain nonempty for every open row. The baseline is deliberately conservative and does not certify all historical code; each row links existing evidence. Future promotions require an evidence record including exact commit, actual tests and integration/acceptance where applicable. Registry validation verifies structure and evidence-file existence, not truth of the evidence; human independent review remains mandatory.

Run from repo root: `node scripts/project-status.mjs --print`, `node scripts/project-status.mjs --write`, `node scripts/project-status.mjs --check`. Quote current checked-out SHA with reported metrics. CI rejects stale generated output, malformed registry, and any v1 release-unit ID addition, removal or renumbering. An approved scope revision must update the validator's versioned inventory too. New tasks, splits, bug fixes and evidence tickets map onto existing IDs; they do not add denominator units. Scope revision requires explicit owner approval, numbered revision, rationale, old-to-new ID map and regenerated report; no automatic count manipulation. All implementation PRs identify affected IDs and either update statuses/evidence or explain why unchanged. The status registry is not a substitute for prerequisites in AGENTS.md.

## Completion sequence (one authorized batch at a time)

1. P45 runtime activation: consolidate owner O-01–O-12 decisions/evidence, real Groq account, privacy and browser assets; execute existing rehearsal, then normal authenticated 15-minute voice path. Close real auth/entitlement prerequisite gaps in the same dependency-aware plan; do not create more isolated variants.
2. P6/P7 core integrity, real scoring and Free/premium report journey. Validate actual hardware and authority; preserve all policy.
3. P10 sandbox administration, VIP, billing and P3 authorized paid-period/duration activation. Run integrated lifecycle and replay/race checks.
4. P8/P9 coding and personalization, premium coaching/analytics and multi-round; finish approved contracts and real user paths, not standalone preview candidates.
5. P11 privacy/security, browser/soak, deployment, documentation and demonstration; independent acceptance against existing gates. Reuse validation artifacts across phases rather than rerunning unrelated audits or multiplying tickets. A blocked dependency may be documented while working on genuinely independent, authorized work; no dependent production activation before prerequisites.

## Consolidated decisions needed to activate existing code

Use the existing Phase 4 final register and detailed baseline §15 for exact semantics. A decision is required once, recorded in the appropriate approved ADR/contract and reused; it is not a new feature or a reason to start another architecture review.

| Gate | Required closure / recommended direction where already documented |
|---|---|
| O-01/O-08, G-P2/P3/DB | Accepted shared transaction APIs, session/consent/claim write fences, uncertain-commit, real Atlas and edge tests. Reuse existing services. |
| O-02 | Approve exact recovery, finalization grace, minimum scoring coverage and refund proof; only verified bounded platform outage, never browser absence. Architecture's 120s maximum verified pause is a proposal, not permission to change current 0ms restricted policy. |
| O-03/O-07 | Actual free Groq model, protocol, durable shared provider-account budget, request/token windows, throughput and measured quality. Synthetic benchmark first; no paid fallback. |
| O-04/O-05 | Approve provider data controls, browser STT disclosure, all-of data classes, current owner/interview/version provenance, retention/export/purge and bounded post-permit withdrawal window; no false atomic HTTP-send guarantee. |
| O-06 | Approve canonical versioned route/DTO migration and required evaluation/coding/multi-topic/paid-duration amendments; no simultaneous incompatible authority. |
| O-09 | Recommended existing architect default: one nonterminal interview per user, with overdue reconciliation and actionable owned existing ID. Owner sign-off required. |
| O-10 | Existing business-effective startDecisionAt/month convention; recommended 5-minute preflight and 3-minute READY proposals, 90-second START lease subject to expiry; retain 30-second cutoff guard until measured. Owner approves final numeric policy and wording. |
| O-11 | Accept lazy bounded reconcile on next authenticated mutation with audited correction, not a background-worker guarantee on sleeping free hosting. |
| O-12 | Recommended existing quiesce/drain rollout; fail closed during policy revision, no admission under stale policy. |
| G-VOICE / P11 | Review pinned asset bytes/licenses and browser-local cache/egress; actual hardware tests and 15/30/60 min endurance under approved contracts. |

The owner authorized the seven product decisions on 2026-12-11, subject to documented gates. [Owner disposition and exact remaining decisions](TEST_EVIDENCE/BATCH1-OWNER-POLICY-01.md) supersede the earlier pending-principle wording only within the recorded limits. No approval of actual private processing, specific policy text, exact migration, remaining recovery parameters, or real-provider/deployment evidence is implied. The existing rehearsal command is the starting point, not a new prototype.

## Change control and present blockers

Owner approval is still required for actual privacy policy/retention/consent, provider budget evidence, remaining exact O-02 recovery parameters, O-06/O-10 migration and PLAN/Q1 limits, approved route/duration/coding/multi-topic contract amendments, conditional Cloudflare activation, sandbox provider selection if needed, and deployment. O-09/O-11/O-12 principles are owner-approved; actual implementation and acceptance remain required. Do not assume approval from this scope freeze. Owner-machine native browser tests and real account access cannot be replaced with CI. Phase 4 final decision register and P45 evidence remain the exact authority for activation. Independent review and actual CI remain required. No scope cuts have been made to force a release.
