# P45-INTEGRATION-BATCH — AI/voice completion and release gates

Baseline 807a011b72a7943116e01d1bd756c2fe8fefbf49. One owner-requested Phase 4/5 remediation and evidence batch. Existing private Groq runtime and browser voice activation remain fail-closed: the approved provider policy registry is empty, restricted local controller explicitly refuses new processing, and native browser asset approval is absent. No fabricated consent, quotas or provider evidence. No Cloudflare substitution, paid provider, new dependency or production mount.

## Changes
- Shared Groq bounded body reader observes abort/deadline per chunk, cancels stalled readers and releases locks; fixture, synthetic and private dispatchers cancel late-arriving bodies. Conservative usage accounting and no retry remain unchanged. Synthetic live path refuses simultaneous private enablement.
- Recognition stop now has a bounded 2-second completion watchdog; duplicate stops do not restart it, obsolete native callbacks fenced, fallback preserves editable transcript. Voice controller aborts immediately when turn ownership is lost, and voice consumer releases resources on document hide. Explicit answer submission remains; automatic pause submission is laboratory-only.
- One opt-in operator rehearsal verifies the previously reviewed pinned voice asset inventory and staged tree, then uses the existing durable synthetic Groq budget to run four lifecycle cases, synthesizes the three exact validated canonical question texts with native CPU Kokoro, and runs five evaluation quality cases. No private data, arbitrary prompt, credential forwarding to TTS or automatic retries. Local native child has restricted environment and remote model loading disabled; this is not an OS-level network sandbox. Existing native smoke workflow still exercises its network namespace. Native Node voice pack behavior and browser voice URL/cache paths differ; CPU pass is not browser acceptance.
- Tests cover stalled/late provider bodies, recognition stop timeout, hidden-document media release and exact synthetic handoff acceptance/denial. CI pending; no local native/provider results claimed.

## Single owner rehearsal command
Prerequisites: existing locked dependencies, explicit verified no-paid Groq account budget/protocol configuration (see syntheticBenchmarkCli.ts), reviewed manifest SHA-256, pinned model checkout and verified staged asset tree. Do not paste keys or create fake approval evidence. Execute from root:
```sh
ROUNDSET_P45_REHEARSAL_ENABLED=true node apps/web/scripts/p45-ai-voice-rehearsal.mjs \
  "$MODEL_CHECKOUT" "$REVIEWED_MANIFEST" "$REVIEWED_MANIFEST_SHA256" "$STAGED_VOICE_ASSETS"
```
Requires existing ROUNDSET_GROQ_BENCHMARK_ENABLED and ROUNDSET_GROQ_SYNTHETIC_ENABLED true, private flag off, verified budget/protocol JSON and credential supplied locally, not in Git. Maximum nine calls across two existing bounded suites, shared account admission may refuse; no retry. Successful output is numeric sanitized metrics and case labels; no WAV persistence. Failure is not success and should not be bypassed.

## Full remaining acceptance matrix
| Work | State |
|---|---|
| P4-AI-01 Groq adapter and mock | Implemented; live synthetic lifecycle and quality need owner-account proof |
| P4-AI-02 Cloudflare same-model fallback | OFF by approved D-02; explicit availability/policy/no-paid verification and owner authorization required |
| P4-AI-03 structured planner/rubrics/context | Existing restricted catalog, source binding and grouped scoring; genuine adaptive model quality not established |
| P4-INT-01/02 persistent state/recovery, quota and provider admission | Isolated CI evidence; actual user-private runtime unmounted; durable provider consent write fence and trusted live composition still required |
| P5-VOI-01 Kokoro, Silero, browser STT | Implemented native adapters; reviewed local browser asset/runtime closure outstanding; current dev adapter uses remote model paths |
| P5-VOI-02 controller handoff, barge-in, typed fallback, cleanup | Existing integration and new regressions; actual hardware/recognition and speaker echo unverified |
| P5-VOI-03 physical 15-minute authenticated real AI+voice journey | Pending; current approved limit two follow-ups, not five; test all allowed turns and exact deadline, no duplicate finalize/advance |
| P11-SOAK-01 30/60-minute soak | Requires approved duration/quota/attempt contracts, real provider and hardware; not silently enabled |

## Explicit release blockers
G-PROVIDER: current model/account free-tier limits, measured lifecycle/quality and durable budget settings. G-PRIVACY: owner-approved provider data controls, separate transcript/provider and browser speech vendor consent, source scopes, export/deletion/purge and post-permit withdrawal. G-POLICY: approved runtime/duration/credit/recovery and route activation. G-VOICE: pinned browser assets/license review; Kokoro 1.2.1 browser voice fetch/cache behavior is not proven to use the local staged pack; no network/CSP workaround. Real Chrome microphone/headset/speaker test, device removal, long pause, native restart, permission revoke, disconnect/reconnect, explicit correction, latency and memory measurements. Existing local runtime deliberately denies new processing; no production acceptance. Do not mark Phase 4 or 5 complete simply because this PR merges.

## Current consolidated activation checkpoint

See [BATCH1-EXTERNAL-VALIDATION](BATCH1-EXTERNAL-VALIDATION.md) for recovered native CI evidence, exact review-candidate inventory, current CI remediation and the single owner-side evidence handoff. Do not repeat the existing prototype or re-request previously approved policy principles. No private runtime activated.
