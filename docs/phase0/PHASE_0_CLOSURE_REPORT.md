# Phase 0 — Feasibility validation and closure disposition

Date: 2026-12-02. Task P0-CLOSE-BATCH; implementation engineer (not independent reviewer). Source baseline `4dd95d1963e89fc57ea9bd778f9cb5878343b68f`. Owner authorized one feasibility batch, not merge/deploy. Branch `task/p0-feasibility-closure`. Scope: evidence and synthetic fixtures only; no application code or approved contracts changed. Status: PARTIALLY COMPLETE — EXTERNAL VALIDATION BLOCKED. Historical Phase 0 was sufficient to start implementation, per master roadmap §2; later mandatory acceptance gates are not waived.

## P0-01 AI capacity

Historical roadmap reports 16 successful Qwen calls, 4,281 input + 409 output = 4,690 tokens, median 651.5 ms, maximum 7,699 ms. Raw CSV is absent from the accessible repository tree and supplied prototype ZIPs; arithmetic checked, measurements not independently recomputed. No live calls made. The older archive defaults to GPT-OSS and its per-process cap is NOT an approved provider-account ledger. Do not use it for new live tests.

Public documentation checked 2026-12-02: [Groq models](https://console.groq.com/docs/models) lists qwen/qwen3.8-27b with 131,072 context and 16,384 completion limit; [rate limits](https://console.groq.com/docs/rate-limits) lists Free 30 RPM, 1,000 RPD, 8,000 TPM, 200,000 TPD. Actual account dashboard/other traffic may differ. [Structured outputs](https://console.groq.com/docs/structured-outputs) distinguishes best-effort and strict support; do not assume strict Qwen schema guarantee; validate against approved Zod contracts. [API reference](https://console.groq.com/docs/api-reference) documents streaming and reasoning settings; selected combination must be tested. [Data policy](https://console.groq.com/docs/your-data) describes default non-retention for inference with exceptions; O-04/O-05 account controls and privacy approval remain mandatory. [Cloudflare model](https://developers.cloudflare.com/workers-ai/models/qwen3.8-27b/) is listed; [pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) describes daily 10,000 neuron allowance and paid-plan overage. Listing does not prove account access or parity; D-02 flag remains OFF. No substitution, no automatic paid fallback.

### Illustrative capacity envelope, not a production limit

Assume 80% of published Groq aggregate caps usable: 24 RPM, 800 RPD, 6,400 TPM, 160,000 TPD, before other account consumption. Low/expected/high per 15 min: 8/16/28 total dispatches (includes planning, follow-ups, grading, compression, bounded repair/retries and finalization); mean per-dispatch input 350/800/1800, output 80/150/300. These are scenario assumptions, not measurements. Scale linearly by duration only as a first approximation; real context growth and reserved maximum completion may increase usage. Treat all dispatches, including retries, as charged; no free retry assumption. Account ledger uses conservative reservations, not these means.

| Minutes | Scenario | Requests | Input | Output | Total tokens | Sessions/day upper bound |
|---:|---|---:|---:|---:|---:|---:|
| 15 | low | 8 | 2800 | 640 | 3440 | 46 |
| 15 | expected | 16 | 12800 | 2400 | 15200 | 10 |
| 15 | high | 28 | 50400 | 8400 | 58800 | 2 |
| 30 | low | 16 | 5600 | 1280 | 6880 | 23 |
| 30 | expected | 32 | 25600 | 4800 | 30400 | 5 |
| 30 | high | 56 | 100800 | 16800 | 117600 | 1 |
| 45 | low | 24 | 8400 | 1920 | 10320 | 15 |
| 45 | expected | 48 | 38400 | 7200 | 45600 | 3 |
| 45 | high | 84 | 151200 | 25200 | 176400 | 0 |
| 60 | low | 32 | 11200 | 2560 | 13760 | 11 |
| 60 | expected | 64 | 51200 | 9600 | 60800 | 2 |
| 60 | high | 112 | 201600 | 33600 | 235200 | 0 |

Formula: floor(min(800/requests,160000/tokens)); hypothetical isolated account, no carryover, no guarantee. At expected 15 min 10/day and 60 min 2/day, i.e. 300 or 60 in a hypothetical 30-day month before minute limits and other traffic. Expected 15-min model uses 15,200 tokens; 10/25/50 such sessions consume 152k/380k/760k tokens per month; expected 60-min model uses 60,800, hence 608k/1.52M/3.04M per subscriber. Free one 15-min per calendar month; paid 10/25/50 per billing period; VIP no app-level count cap, all share account budget. Do not promise credits as provider SLA. At assumed simultaneous two dispatches per active interview in one minute: low 860, expected 1,900, high 4,200 tokens per interview; illustrative concurrency ceilings min(floor(24/2),floor(6400/tokens)) = 7/3/1 respectively, before in-flight reservation, provider latency and other traffic. Actual peak bursts, request/input/output caps and account state may lower this to zero. Enforce accepted P4 budget and permits, not static concurrency from this table.

Benchmark fixture is synthetic and offline only: [AI_BENCHMARK_FIXTURES.md](AI_BENCHMARK_FIXTURES.md). Future P4-SPIKE-01 execution: after accepted P4-AI-01b, explicit owner authorization, free account settings and same-account budget, run fixture variants through approved gated adapter, record attempt IDs without private content, time-to-first-token (stream only), complete latency, input/output and reserved tokens, status/429/timeout, cancellation, schema validation, follow-up relevance and rubric correctness. Aggregate p50/p95 using nearest-rank, failures separately; include actual 15-min workload and projected 30/45/60. No command for a non-existent accepted adapter; no direct HTTP bypass. Private data remains blocked by O-04/O-05 and P4-AI-01c.

## P0-02 and P0-03 voice and endurance

Archived ZIP SHA-256 values matched manifest; conversation 7/7 and TTS 4/4 Node tests freshly passed on Node 22.16.0. See [evidence](../TEST_EVIDENCE/phase-00.md). User-validated two barge-ins and 1052 ms displayed answer-to-audio in scripted WebGPU mode remain historical, not live LLM latency. Kokoro quality approved; Aura not required. Current main dev-only voice lab source and regression files inspected (conversationController, recognition, vad, tts, isolation tests). Tests cover normal flow, repeated interruptions, stale async generation, resumed speech during finalize window, typed fallback, initialization cancellation, permission failure and scoped detector teardown. Existing CI green at baseline, not a fresh browser run. Media device switching, real disconnection, acoustic echo, recognition restart lost syllables, actual GPU/WASM fallback, long-session memory and speech latency remain unverified. Browser vendor may process audio ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition)); require informed consent before real usage. No raw media storage.

Fresh accelerated loopback scripted HTTP runs of 15, 30, 60 turns completed 105/105; they took 72/84/114 ms, respectively. This measures archived server HTTP+script logic only, not 15/30/60 wall-clock minutes, WebGPU, speech recognition, or memory-leak freedom. Headless Chromium navigation to local fixture was blocked by environment policy (ERR_BLOCKED_BY_ADMINISTRATOR); did not bypass. Browser/hardware acceptance remains pending P5-VOI-03/P11-SOAK-01. Future run on target desktop and mobile: sample memory at start and every minute, record first audio/interruptions, failed/duplicate turns, recognition stops, background/network transitions, cleanup after stop; test 15, 30, 60 actual minutes and separately test device switching and reload/recovery once P4 controller exists.

## P0-04 integrity feasibility

No MediaPipe model executed; no camera or microphone access established. Browser probe blocked. Deterministic observations (subject to client tampering): fullscreen element/change, document visibility, track state/ended, permission denial, paste event; cannot prove cheating. Clipboard event is not general clipboard surveillance. MediaPipe face count/presence and pose are probabilistic; evaluate with labelled synthetic or consented clips (lighting, glasses, partial occlusion, natural movement, reading code, multiple people). VAD detects speech activity, not identity or distinct speaker; echo/noise confounds. Neither gaze nor background noise proves intent. Do not retain raw media or identify faces. Test confusion matrix per signal, incident grouping, event debounce, recovery/false positives with user consent. Keep exact legacy product policy: 5 yellow then 2 red then next qualifying violation terminates; severe may jump red; fullscreen ~3s grace; mic/camera pause 30s yellow then 45s red, terminate unresolved; absent face 5s red +3s; multiple faces red; distinct background incidents separated by 10s silence; 15-min server-enforced cooldown. No policy implementation or change in this branch. P6 owns authoritative event/timing tests; P11 owns browser/security/false-positive checks.

## P0-05 infrastructure

Reuse open [PR #17](https://github.com/silent-knight19/Roundset/pull/17) offline evidence at 4cf6d5f9570fe17be77b58a8930dab6e2d29e575, not merged/accepted. No duplicate P2 evidence file or cloud provisioning. Public research checked 2026-12-02:

| Service | Public evidence | Remaining gate |
|---|---|---|
| [Atlas](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/) | Free 512 MB incl indexes; baseline CI disposable MongoDB 8 replica set tests 38/38 | P2-SPIKE-01: authorized isolated free DB, narrowly allowlisted IP, transactions/rollback/indexes/competing writes; never reuse destructive loopback fixture against cloud |
| [Render](https://render.com/docs/free) | 750 free instance hours/workspace/month; 15-min idle sleep; ephemeral storage; [resource discussion](https://render.com/articles/from-side-project-to-production-scaling-your-first-app) 512 MB | Measure actual free compute RSS/Argon2 contention, cold wake/readiness, restart/recovery and spending controls |
| [Pages Functions](https://developers.cloudflare.com/pages/functions/pricing/) | Workers request quota, free reset midnight UTC | Actual same-origin proxy and separate Set-Cookie forwarding, no-store, ingress proof, direct Render denial, fail-closed routing, Chromium/Safari and CSP/COOP |
| [Firebase](https://firebase.google.com/docs/auth/limits) | No-cost Spark limits vary by configuration | Verify actual Spark project, approved domains, verified Google provider claims, revocation, collision and backend session exchange after A02 acceptance |
| [Brevo](https://help.brevo.com/hc/en-us/articles/208580669-FAQs-What-are-the-limits-of-the-Free-plan) | 300 daily sends published | Authorized sender/inbox delivery within five-minute OTP expiry, actual reset/remaining quota, shared-account budget; HTTP success is not delivery |

No external account accessed or configured. No actual cloud limit, live delivery, OAuth or deployed proxy validated. Actual dashboard and free-tier eligibility outrank public listings. P2-SPIKE-01 and P2-INT-01, P11-DPL-01 retain gates.

## P0-06 billing, VIP, admin

Design feasibility only; P3/P10 implement/test. Acceptance scenarios: atomic last-credit race (one reservation), duplicate event and replay (one transition), out-of-order events reconciled against authoritative provider status, invalid webhook signature rejected before state change, expiry/revocation of email-bound single-use VIP invite, wrong-recipient and concurrent redemption rejected, no role escalation or unauthorized audit reads, no secrets in audit, private report data withheld from free user, admin/VIP cannot bypass global budgets or cooldown. No gateway selected; sandbox only, no cards or charges. No actual billing, quota, invite or admin tests run because those components do not exist/are unaccepted.

## Closure matrix

Evidence applies to baseline above and immutable archives; new branch adds documentation only. PASS DOCUMENTED does not satisfy a mandatory live gate.

| Requirement | Status | Evidence / next phase |
|---|---|---|
| P0-01 historical short inference | PARTIALLY VERIFIED | Roadmap, raw CSV missing |
| P0-01 provider docs/capacity | PASS — DOCUMENTED FEASIBILITY | Official references, explicit assumptions |
| P0-01 live benchmark | BLOCKED — PREREQUISITE NOT ACCEPTED | P4-AI-01b then P4-SPIKE-01; owner free-account authorization |
| P0-02 archived unit tests | PASS — AUTOMATED VERIFIED | Fresh 11/11, loopback/mock only |
| P0-02 scripted voice | PARTIALLY VERIFIED | Historical user test, existing dev lab CI |
| P0-02 live voice/hardware | BLOCKED — HARDWARE REQUIRED | Browser policy blocked, P5 integration pending |
| P0-03 accelerated server turns | PASS — AUTOMATED VERIFIED | 105/105; not audio soak |
| P0-03 actual 15/30/60 min | DEFERRED — APPROVED LATER-PHASE GATE | P5/P11; recovery requires P4/P3 |
| P0-04 signal feasibility | PASS — DOCUMENTED FEASIBILITY | No detector accuracy claim |
| P0-04 detector/false positives | BLOCKED — HARDWARE REQUIRED | P6/P11, consented synthetic camera/audio |
| P0-05 disposable DB | PASS — AUTOMATED VERIFIED | Historical main CI 38 integration tests |
| P0-05 live account/HTTPS | BLOCKED — CREDENTIALS REQUIRED | P2-SPIKE-01, P2/P11 integration |
| P0-06 sandbox security | DEFERRED — APPROVED LATER-PHASE GATE | P3/P10 implementation required |

## Security and disposition

[Security review](SECURITY_REVIEW.md) records a reproduced archive-only quota race, new tar advisory dependency path, existing auth scanner debt and unmerged AI fixes. These prevent unqualified clearance; no production activation and no merge. No approved architecture changes. Independent reviewer and owner acceptance remain separate. This evidence batch is not Phase 0 full live validation. Owner next steps (2026-12-02 historical disposition): review separate PRs #16/#17, authorize a credential-free dependency remediation ticket, resolve outstanding independent acceptance, provide approved free accounts through secure configuration only when respective gates permit, run target-device tests. Do not paste credentials in chat or commit them.

## 2026-12-05 secured baseline addendum

PRs [#19](https://github.com/silent-knight19/Roundset/pull/19) and [#22](https://github.com/silent-knight19/Roundset/pull/22) are merged. This branch is updated against main `43dd9b3927c9e831ab86481c030c8c075043b7ae`. [Main CI](https://github.com/silent-knight19/Roundset/actions/runs/47528627802) and [CodeQL analysis](https://github.com/silent-knight19/Roundset/actions/runs/47528627782) completed successfully. This supersedes the earlier dependency-audit blocker only, not the historical evidence or unresolved authentication scanner dispositions. PR #17 remains separate and unaccepted, and the live provider, hardware, and later-phase gates in the closure matrix remain unchanged. No claim of full live feasibility or independent acceptance. This document's exact-head CI and review are separate.
