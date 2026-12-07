# MVP-AI-BATCH-03 — Runtime budget

Base 177ff5de2f5f0f18b9ad8efa2c20816192aa4b79. Owner authorized implementation; no live Groq or private data.
Reuse the merged ledger transaction engine with separate runtime and isolated fixture
facades. Runtime admission accepts caller-owned session, explicit operator evidence
bound to account/model/policy, default-disabled environment switch, primary replica
set requirement, confirmed one-use synthetic send claim. Private reservations can
share a caller-owned transaction; private send is deliberately absent pending accepted
P2/interview/consent composition. No fetch/credentials here.

Runtime reserves through the latest lease (not admission); unresolved claimed
attempts retain concurrency and conservative token/request charges until known
settlement, even beyond rolling windows. Actual token overage freezes admission.
Unknown/ambiguous commit never returns authorization. Existing attempt/usage
retention stays unchanged pending approved deletion/retention and operator recovery.
Evidence is operator-supplied; actual account eligibility/limits were NOT verified.
No auto-unfreeze, no live dispatch, no schema migration of existing fixture data.

Tests: existing AI disposable replica-set suite extended with runtime factory denial,
caller transaction rollback, shared candidate/synthetic capacity, private send denial,
one-use claim and unknown-outcome/overage behavior. Exact CI evidence in draft PR.

## Synthetic Groq runtime
The same draft contains a separately committed actual Node fetch transport that is
private to SyntheticGroqRuntime. It takes only compiled-in synthetic fixtures,
never arbitrary prompts or caller-provided resolvers. Server-only GROQ_API_KEY,
fixed HTTPS endpoint, no redirects, no fallback, no automatic retry. Runtime
factory requires verified operator account evidence and ROUNDSET_GROQ_SYNTHETIC_ENABLED=true;
ordinary CI cannot instantiate it. This switch is NOT authorized for use yet.
The executable run() harness exercises canonical question + follow-up over
durable admission, reports only case/outcome/latency/usage, stops on failure and
has no candidate input. Evaluation case and full 15-minute workload remain gated.
For a separately approved benchmark, initialize the accepted ledger on the
authorized Mongo replica set, supply verified account limits/evidence and measured
input framing margin, configure fixed protocol/model/endpoint, load credentials
locally as environment variables, call SyntheticGroqRuntime.create(...).run().
Never put keys in the repository or in logs. Actual provider model availability,
free-tier limits, account identity, retention and tokenization remain unverified.
Unknown/malformed/429 outcomes fail closed and may require operator reconciliation.
