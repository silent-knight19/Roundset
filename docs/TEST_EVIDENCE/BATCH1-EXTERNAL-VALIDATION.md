# Batch 1 — external validation checkpoint (one owner handoff)

Task BATCH1-EXTERNAL-VALIDATION. Baseline a58ae65bc05665f3e2ba1c37b8c373ef506f57f8. Scope: RS-P00-03/04, RS-P04-01/03/04/06, RS-P05-01/03, RS-P11-01. The owner requested one complete authenticated AI/voice milestone, not repeated standalone utilities. Do not open another partial runtime PR merely because evidence is missing. No approval inferred for private egress, provider settings, migration or deployment; AGENTS.md still requires accepted dependencies.

## Verified results and main CI remediation

- PR #116 head 3f3c3194f6d9ee536bb54dd4c134932fce88663f passed all nine checks. Its merged main head failed Verify & Test Monorepo, job [150023642401](https://github.com/silent-knight19/Roundset/actions/jobs/150023642401), in voiceLabSecurityAndIsolation.test.ts: 30000ms timeout during a synchronous production build. 1133 tests passed, one timed out, 86 skipped. CodeQL language/actions, migration rehearsal and dependency audit passed. This is an observed timeout, not evidence that prohibited assets were present.
- The test now always builds the current web checkout rather than trusting stale dist/assets, uses a bounded 120-second child build timeout and a 150-second test deadline, retains every original assertion, and runs the existing recursive production isolation verifier through npm run build. No suppressed errors, widened runtime permissions, or disabled checks. Actual new-head CI required.
- Recovered historical native asset evidence from [PR #88 inventory job](https://github.com/silent-knight19/Roundset/actions/runs/48584055564/job/149285395161), head f380ce1abcc185d8d4459fe267ad7ed082f91ba5. Job success; pinned public model and npm bytes verified, native CPU synthesis with networking disabled, initialization 600 ms, syntheses 1648 and 1110 ms, nonempty WAV sizes 309644 and 220844 bytes, RSS 540737536 bytes. The [19-asset candidate manifest](p5-voice-asset-inventory-candidate.json) is reconstructed from the actual job log; SHA-256 independently recomputed to match runner output: fa63efbed45dd9a412a1b175e918fbfd5ce4db52ce899e934a484216771108c2. Current asset preparation script blob matches that run; Kokoro, Transformers, both ORT variants and VAD locked versions and integrity strings match. Overall lockfile and native smoke script have changed, so this is historical evidence, not exact-head native or browser approval. License entries are declarations, not completed legal review. Reverify bytes against current checkout and obtain owner-reviewed manifest before provisioning. Never substitute the candidate hash for approval.

## The only owner-side handoff before real activation

Return sanitized results together, not credentials. Existing owner policy principles O-02/05/06/09/10/11/12 remain recorded; do not ask for them again.

| Evidence | Required actual evidence |
|---|---|
| Groq | Account plan/free limits and reset windows (RPM/TPM/RPD/TPD/concurrency as available), exact qwen/qwen3.8-27b availability, no paid fallback or charges, provider privacy/data-retention setting (ZDR or explicitly accepted actual retention), current verified account identifier kept locally. Do not share keys. |
| MongoDB Atlas | Authorized free-tier replica-set database dedicated to testing, restricted network access, actual transaction and index evidence for P2/P3/claim/permit, uncertain commit, concurrency and month-end cases. Disposable CI is not Atlas. |
| Firebase / Brevo | Genuine authorized project and Google sign-in, verified email sender/free allowance/reset boundary and real registration/reset delivery, measured Argon2 memory. Keep credentials local. |
| Voice | Review actual candidate inventory and licenses, stage exact current bytes, run existing synthetic rehearsal, then physical Chrome same-origin asset/cache/egress and microphone/headset/speaker tests after approved runtime composition. |
| Privacy | Explicit approved immutable account, provider and browser-STT consent wording, retention/purge/backup policy, permitted source classes, actual bounded permit window and evidence expiry. Approve separate provider processing; browser speech vendor may receive audio; no raw audio/video retained by Roundset. Do not represent an unverified vendor policy as a guarantee. |

## Reuse existing rehearsal, no new prototype

From owner machine at approved checkout, install locked dependencies with npm ci. Retrieve only existing pinned revision using the workflow in .github/workflows/p5-voice-asset-evidence.yml (public asset, no candidate inputs). Review candidate manifest and licenses, then regenerate the inventory from actual bytes and compare to the reviewed manifest. If digest or content changes, stop and review; do not automatically trust a newly generated hash. Keep checkout/staging outside repository.

```sh
node apps/web/scripts/prepare-voice-assets.mjs inventory "$MODEL_CHECKOUT" > "$LOCAL_CANDIDATE_MANIFEST"
shasum -a 256 "$LOCAL_CANDIDATE_MANIFEST"
# After actual owner review, set REVIEWED_MANIFEST and REVIEWED_MANIFEST_SHA256.
node apps/web/scripts/prepare-voice-assets.mjs provision "$MODEL_CHECKOUT" "$REVIEWED_MANIFEST" "$REVIEWED_MANIFEST_SHA256" "$STAGED_VOICE_ASSETS"
```

Use existing syntheticBenchmarkCli.ts and RuntimeProviderBudgetConfig schema for verified account config; set actual values locally, never invent rate limits, approval booleans or evidence references. Required environment: ROUNDSET_GROQ_BENCHMARK_ENABLED=true, ROUNDSET_GROQ_SYNTHETIC_ENABLED=true, ROUNDSET_GROQ_PRIVATE_ENABLED=false, ROUNDSET_BENCHMARK_MONGODB_URI (authorized isolated replica DB), ROUNDSET_GROQ_BUDGET_CONFIG_JSON, ROUNDSET_GROQ_PROTOCOL_CONFIG_JSON and GROQ_API_KEY. The synthetic run is capped at nine calls with shared durable account admission. Do not execute until evidence and free-tier authorization exist.

```sh
ROUNDSET_P45_REHEARSAL_ENABLED=true node apps/web/scripts/p45-ai-voice-rehearsal.mjs "$MODEL_CHECKOUT" "$REVIEWED_MANIFEST" "$REVIEWED_MANIFEST_SHA256" "$STAGED_VOICE_ASSETS"
```

Return only sanitized ROUNDSET_P45 output or failure code. Separate provider-disabled genuine Google login and entitlement/history checks follow [MVP-BE-BATCH-05](MVP-BE-BATCH-05.md). This is not the real interview. Once evidence and independent prerequisite acceptance are available, finish versioned persistent recovery/outage/atomic refund, durable provider consent/withdrawal/drain, approved route composition and browser local assets in one dependency-aware implementation effort. Only then perform real authenticated 15-minute journey. No further isolated prototypes as a substitute for this milestone.

## Verification limits

Actual previous CI failure and historical native evidence verified via GitHub logs; exact-head remediation tests pending. No owner-machine, account, live provider, Atlas, private consent, full security alert inventory or browser evidence fabricated. No production runtime changes, storage/API changes, privacy flags or dependencies. Registry stages unchanged. Independent acceptance and owner merge remain required.
