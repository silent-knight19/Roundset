# MVP-FE-01a — Asynchronous voice conversation controller

Base: `66985cec1f330974c5a49a7f4b4dbd121b6c6808`. Task branch: `task/mvp-fe-01a-async-voice`.
Scope: offline development laboratory only. No backend contracts, production routes, voice dependencies, CI or auth changes.

## Design and failure paths

- Injectable asynchronous turn source. The scripted adapter is explicitly development-only; legacy no-argument laboratory callers remain supported. Injected sources default to explicit finalization; the VoiceLab keeps its existing pause auto-submit and manual Send Answer behavior.
- A distinct requesting stage locks answers before asynchronous work; session generations and request ownership reject stale completions. Audio cancellation is independent from source abort. Stop/unmount abort the local request and release recognition/VAD/playback ownership. Source abort cannot guarantee remote rollback.
- A 30-second local request deadline and nonempty string (maximum 4000 characters) validation fail closed. No automatic retry, fabricated question or raw provider diagnostic. An unconfirmed operation stops the conversation; future real transport must reconcile authoritative state and idempotency.
- Regression coverage: duplicate submissions, delayed stop/restart, explicit pauses, old recognition callbacks, interruption and stale synthesis/playback, invalid/rejected/hung sources, disposal, and dev-only adapter/UI.
- Existing voice isolation tests and production bundle checks are unchanged.

## Evidence

The implementation is submitted for independent review, not accepted. Local checkout was unavailable because the execution container could not resolve github.com. Required Node 22 npm install/lint/typecheck/tests/build/audits, disposable MongoDB integration and CodeQL are verified against actual GitHub Actions logs after publication; exact-head results will be recorded in the draft PR handoff. No live browser, real AI provider or production voice verification is claimed. The existing model cache and native speech/ONNX behavior remain unchanged.
