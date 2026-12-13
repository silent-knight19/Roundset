# Private provider composition

Baseline `b4af4ce0078652cb75acf1a4d874d73a593c39a2`. Affected release units RS-P04-04, RS-P04-06 and RS-P09-02.

The normal server composition passed a Groq credential into two direct transports. The interview adapter could send answer excerpts and evaluation evidence, and the coaching service could send original and revised answers. Neither path used the existing transaction-bound provider consent and budget controls. A configured credential is insufficient authorization.

The server now constructs the interview controller without a fixture provider. Without a mounted private runtime, it denies new interview processing with AI_PRIVACY_INELIGIBLE before reserving credit. Existing owner-checked reads and committed evaluation replay remain available. The coaching endpoint uses its existing LOCAL_RUBRIC result and sends no data to Groq. Synthetic scoring in the HTTP integration test is explicitly injected and accepted only under NODE_ENV=test. The bounded synthetic provider rehearsal and existing private provider implementation are unchanged.

Checks passed locally on a disposable MongoDB 7.0.26 replica set. The HTTP suite verified denial before credit reservation, denial of new evaluation, access to an existing interview, and LOCAL_RUBRIC coaching. Other flows in that suite used a synthetic interviewer and mock email. CI now runs this suite as its final test on the disposable MongoDB 8.0 container. The default test suite passed 1,029 tests with 209 skipped, and its production bundle isolation check passed.

Release stages remain unchanged. The default app still needs a session-bound processing projection backed by approved provider and browser-speech grants. Provider retention and capacity evidence, accepted transaction and consent controls, reviewed voice assets and a real authenticated interview remain open. No live provider calls or independent acceptance are claimed.
