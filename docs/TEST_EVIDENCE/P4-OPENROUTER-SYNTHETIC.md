# OpenRouter provider integration

Scope covers the synthetic question, follow-up and evaluation rehearsal under RS-P04-01. OpenRouter is independently selected and budgeted alongside Groq. The application server does not load the OpenRouter key or route candidate content to it. Groq production privacy gates and P45 voice handoff remain unchanged.

- Dispatch uses the existing MongoDB permit and accounting flow. OpenRouter has its own account namespace, attempts and usage. The ledger denies candidate transcript permits. Failed or unverified sends remain charged conservatively.
- Requests require a specific model ending in `:free` and one reviewed provider slug. Routing requests zero prompt, completion and per-request pricing, zero data retention, no data collection, required parameter support and no fallback. No paid model, auto model router, or plugin is configured.
- The adapter accepts one exact-model reply and requires consistent usage with zero reported cost. Malformed, mismatched, truncated, nonzero-cost and rate-limited responses stop the rehearsal. There are no retries.
- Zero Data Retention and price filters are request requirements. Account controls, upstream endpoint routing, model compatibility and live cost telemetry must still be verified.

## Run against synthetic inputs

Use an authorized replica-set database dedicated to the provider benchmark. Keep all credentials and verified configuration in the operator's environment. The CLI deliberately does not load secret values from project files or take candidate text.

| Environment variable | Value |
|---|---|
| `OPENROUTER_API_KEY` | Authorized server-only key |
| `ROUNDSET_OPENROUTER_BENCHMARK_ENABLED` | `true` after operator review |
| `ROUNDSET_OPENROUTER_SYNTHETIC_ENABLED` | `true` for the synthetic dispatch |
| `ROUNDSET_GROQ_PRIVATE_ENABLED` | `false` during the rehearsal |
| `ROUNDSET_BENCHMARK_MONGODB_URI` | URI for the verified benchmark replica set |
| `ROUNDSET_OPENROUTER_PROTOCOL_CONFIG_JSON` | `endpoint` = `https://openrouter.ai/api/v1/chat/completions`, measured `verifiedInputOverheadTokens`, and `protocol` containing `provider: "OPENROUTER"`, exact free `modelId`, reviewed `providerSlug`, `timeoutMs`, `maxRequestBytes`, `maxResponseBytes` and `maxOutputTokens` |
| `ROUNDSET_OPENROUTER_BUDGET_CONFIG_JSON` | Existing runtime budget envelope with `budget.provider` = `OPENROUTER`, exact account and verified limits, and matching `evidence.modelId` and `evidence.openRouterProviderSlug`. RPM and RPD cannot exceed 20 and 50. Use observed lower limits if applicable. |

```sh
npm run ai:openrouter --workspace=@roundset/api
npm run ai:openrouter --workspace=@roundset/api -- --quality
```

The default run uses four compiled fixtures and the optional quality suite uses five. The CLI prints sanitized metrics and case names. The Groq-specific voice handoff is unavailable for OpenRouter.

## Verification and release status

Protocol tests verify routing and bounds, wrong-model rejection, zero cost and terminal accounting. The disposable replica-set test exercises the application benchmark path with a simulated provider response and verifies the send claim, separate usage settlement, rejection of candidate data and no fallback after HTTP 429. No live credentials or live inference were used. RS-P04-01 remains implemented pending actual provider verification. Private activation needs provider-specific consent and retention approval and a server-backed grant. No production activation or independent acceptance is claimed.

References: [OpenRouter provider routing](https://openrouter.ai/docs/guides/routing/provider-selection), [free model limits](https://openrouter.ai/collections/free-models/).
