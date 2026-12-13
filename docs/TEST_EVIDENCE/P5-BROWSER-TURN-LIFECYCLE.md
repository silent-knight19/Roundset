# P5 browser turn lifecycle

Release unit RS-P05-02. Baseline `c7b39c015109f215dcbc6ec42281867ff22b5add`. Scope covers the production browser fallback already selected by the default processing authority. Kokoro, Silero, the provider budgets, approval policy and API contracts are unchanged.

The fallback now uses the existing recognition adapter for bounded restarts, cumulative transcript preservation and stale callback fencing. Editing releases dictation and keeps the corrected draft. Only explicit submission calls the turn source and a pending turn cannot submit again. Local English browser voices play interviewer text when available. Playback can be interrupted, is bounded, and cannot restart recognition after disposal. The visible question remains available when there is no local voice.

Three focused regressions failed against the baseline. The updated tests cover cumulative transcript across native restart, no submission after silence, single explicit submit, manual edit protection, local voice selection and interruption, and recognition teardown on revoked access. The browser interfaces are simulated in these tests.

## Outstanding integration

The default authority currently reads `/api/v1/account/profile`, while the mounted account profile endpoint is `/api/v1/me`. The account profile alone cannot issue a session-bound grant for private AI processing or separate browser speech consent. No account-consent substitution or new grant endpoint is included here. Finish the approved server grant with the existing provider/privacy work before exercising the normal authenticated browser path.

The existing key-driven interview provider composition also does not use the durable private Groq runtime. A configured credential alone is insufficient evidence for live provider activation. Reuse the bounded rehearsal and approved provider authority work in BATCH1-EXTERNAL-VALIDATION.md.

Actual Chrome recognition, speaker echo, Kokoro/Silero asset acceptance, automatic barge-in and the 15-minute authenticated journey still require live evidence. RS-P05-02 remains implemented. No independent acceptance is claimed.
