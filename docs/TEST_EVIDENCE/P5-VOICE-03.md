# P5-VOICE-03 — authoritative voice-to-session handoff

Stacked on P5-VOICE-02 41fc3cad6a4010955c54c998aab94f4cd74a5c2d. The parent now records the exact question/sequence before voice submission, retains uncertainty during forced integrity/processing/deadline unmount and denies another writer until a newer authoritative question or terminal state resolves it. No transcript persistence, new API, quota/consent policy, or automatic retry. Voice-local cancellation does not prove server rollback. Explicit return to session recovery keeps existing contract.

Regression suite: six committed synthetic questions/answers, five advance operations, alternating VAD/manual interruption, stale audio callback, correction and double-click suppression; server timestamps progress through 14 minutes without wall-clock soak. Actual UI/controller/contract transport with mocked native media and simulated server responses, not live Groq or a physical browser. Forced processing access withdrawal during an unacknowledged finalize must not allow a replacement writer.

## Phase 5 acceptance evidence to collect separately
1. Run existing verified asset provision/verify workflow with reviewed manifest, exact pinned model weights, matching runtime and licenses. Do not use external model/network overrides in candidate production runtime.
2. Approved processing policy and owner/session-bound server authority must be available; current default registry empty and normal app composition lacks a real authority adapter. No production activation in this PR.
3. Chrome on supported hardware: record cold/warm model load, audio start latency, 15-minute real AI interview with five or more genuine follow-ups, repeated interruptions, explicit corrections, native STT restart, denial/device removal, reconnect and same-session recovery. Test headphones and speakers separately; note echo false positives and lost first words. Check DevTools network/CPU/memory and media release; never attach private transcripts or raw media.
4. Repeat 30/60-minute soak only after duration contract/AI policy is approved. Native speech recognition may require network/vendor processing; local ring buffer cannot replay raw frames into the standard browser Web Speech recognizer reliably, so no raw recording buffer introduced. No paid TTS.

CI required. Native/browser/hardware results remain unverified; no claim of full acceptance.
