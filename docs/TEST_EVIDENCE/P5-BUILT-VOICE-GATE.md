# Built interview voice verification

Baseline `e80d8425957890da428b65d1daa36aaeceb680e4`. Scope covers RS-P05-01, RS-P05-02 and RS-P11-03. Release stages remain unchanged.

## Reproduction

Build the normal app and use an installed Chrome or Chromium with `CHROME_BIN` set if Chrome is outside its standard Mac path.

```sh
npm run build
node apps/web/scripts/p5-built-chrome-verify.mjs
node apps/web/scripts/p5-built-chrome-verify.mjs --require-local-voice
```

For the strict check, `ROUNDSET_VOICE_ASSET_DIR` can point at a separately provisioned, verified same-origin asset tree. Verify the tree with the existing provisioning tool before passing it to the script. The static test server does not approve assets or expose them in normal app runtime.

The typed check requires exactly one finalize, one advance and a rendered next question. Strict voice mode additionally requires the voice workspace and enable action, actual blob audio entering playback, observed local Kokoro voice and Silero/ORT asset responses, and zero external HTTP(S) requests or external connection violations observed by the page. It tracks attempts as well as blocked connections. It does not establish physical speaker separation, signal-level VAD accuracy, or all worker traffic. A successful default typed run cannot pass the strict voice check.

The fixture uses the correct separate history and snapshot shapes. Finalize closes the current question and advance commits the next, matching the real client flow. CDP observes the page before navigation.

## Observed results

On loopback with isolated Chrome for Testing 131.0.6778.33 and synthetic inputs, typed mode exited 0. It rendered question two after one finalize and one advance. Strict voice mode exited 1. It opened and enabled the voice workspace, then observed no local playback, no Kokoro voice file and no Silero or ORT asset response. It stopped without submitting a typed answer. No physical mic or live provider was used.

An isolated packaging experiment temporarily selected the candidate runtime in the build entry. The production verifier rejected `assets/ort-wasm-simd-threaded.jsep-B0T3yYHD.wasm`. The emitted bytes had SHA-256 `c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39`, matching the pinned Kokoro WASM inventory entry (21,596,019 bytes). The runtime JavaScript also embeds the pinned Kokoro model identifier, which the current verifier prohibits. The experiment did not change the production selector, checker, approved asset permissions, or runtime.

For production review, examine an exact manifest-bound staging and loader arrangement for the lazy runtime. Retain the global restrictions for laboratory code, unapproved URLs and unreviewed binaries. Under the approved design, rerun the strict check through the built route, then verify a known speech sample and the real device independently. The live 15-minute interview also requires approved production consent and provider verification.
