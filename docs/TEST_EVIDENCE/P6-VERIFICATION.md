# Phase 6 integrity verification

Scope covers RS-P06-01 through RS-P06-03 on main baseline `e6e1e6b579eb6a14cdcdaeac1c8251ea121ccb17`. This is implementation and self-verification. Release stages remain unchanged.

## Changes

- Release camera and microphone resources on page hide and reset their displayed state. Suppress observations while the page is suspended. On page restore, refresh fullscreen and visibility and resume observations. Keep stale media grants and in-flight responses tied to their original lifecycle.
- Extend the existing real MongoDB controller test to assert an exact 900-second cooldown, unchanged cooldown and version after terminal replay through a reopened controller, and preservation of the consumed Free credit. The same test covers cross-user read denial, altered replay rejection, answer blocking during device recovery, device recovery, terminal state, evaluation denial and cooldown admission.
- No interview clock, integrity policy, provider, storage schema, API or deployment changes.

## Local checks

| Check | Result |
|---|---|
| Browser restore regression on the baseline | Exit 1, stale microphone displayed as LIVE after release |
| Phase 6 policy, normalizer, monitoring, UI and asset test files | Exit 0, 26 tests passed |
| `npm test` under Node 22.24.0 and npm 10.9.11 | Exit 0, 1,025 passed, 209 skipped |
| P6 controller integration with `RUN_AUTH_REPLICA_TESTS=true` and the repository's loopback test URI | Exit 0, 1 passed against a fresh MongoDB 7.0.26 replica set. Local MongoDB 8.0 could not start without the CPU topology files |
| `npm run lint`, `npm run typecheck`, `npm run build` | Exit 0. Bundle isolation passed |
| `npm audit --omit=dev`, `npm audit --include=dev` | Exit 0, zero npm advisory findings |

## Native browser probe

Staged the pinned MediaPipe runtime and verified the approved BlazeFace asset using `apps/web/scripts/prepare-integrity-assets.mjs provision` and `verify`. Loaded the unmodified production face adapter in headless Chrome for Testing 131.0.6778.33 on loopback. Drew blank, one-face, dimmed one-face (35% brightness), and two-face canvas video fixtures using crops from the scikit-image 0.25.2 public astronaut sample. Blank reported NO_FACE, both single-face fixtures reported ONE_FACE, two faces reported MULTIPLE_FACES, repeated frame reported NO_NEW_FRAME and the closed detector reported UNAVAILABLE. Chromium granted fake audio and video tracks. No candidate media was used or retained.

The unprotected probe observed a failed MediaPipe metrics request to `https://odml.pa.googleapis.com/v1/log`. The request payload was not examined. Repeating the probe with an enforced `connect-src 'self'` produced a browser policy violation for that URL and all expected detections still passed. Verify equivalent egress blocking on the actual interview origin, with only approved connection destinations, before live candidate use.

## Remaining acceptance gates

- Physical camera, microphone and headphones in current Chrome. Check permission denial, revocation, disconnection and recovery, dark and backlit rooms, glasses, head coverings, mobility and natural reading poses, and simultaneous AI playback. Measure false positives against the actual candidate journey. This probe used one public portrait and fake media tracks.
- Persistent other-speaker/background-voice detection remains unqualified. Unattributed RMS stays non-penalizing. The server's 10-second reset policy has automated coverage; the probe does not establish speaker discrimination. Gaze and paste stay review-only.
- Verify the production browser egress policy and obtain independent Phase 6 review. Admin integrity overrides remain a proposed product decision.
