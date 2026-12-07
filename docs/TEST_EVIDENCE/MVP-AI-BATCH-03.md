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
