# Phase 0 execution evidence — 2026-12-02

Baseline 4dd95d1963e89fc57ea9bd778f9cb5878343b68f. Node 22.16.0, npm 10.9.2. Fresh archive tests: extracted supplied ZIPs into isolated temporary directory; ran npm test in each (uses node --test, no dependency installation needed). Conversation 7 pass/0 fail exit 0; TTS 4 pass/0 fail exit 0. Tests use loopback and injected mock provider calls; no external provider dispatch authorized. Hashes matched project manifest: conversation b426db75531602873507bb13dfb4efb0e6b650d55a806d14676a9b702b3e1e68; TTS 2c98296f8ca1d2cfcd5a0dfb9caddefce3098f4d343d9113c5c7f48eeb849b92; screenshot 6ab40363db041c8cb19985d9cfddfef54614df86cac65c2715141ea3f0f68d31.

Fresh accelerated scripted server test: start archive createAppServer with key empty, maxCalls 0, injected fetch that throws on external attempt; sequentially POST synthetic answer to loopback /api/reply with mode demo and history capped to 16 messages. Assert 200 and scripted-demo every turn. Reuse Node process for all cohorts; RSS includes HTTP client and previous runs. Sample after every response; no GC control. Nearest-rank p50/p95.

| Turns | Elapsed ms | p50 ms | p95 ms | RSS start bytes | End bytes | Sampled peak bytes |
|---:|---:|---:|---:|---:|---:|---:|
| 15 | 72 | 2.73 | 33.01 | 33656832 | 45334528 | 47157248 |
| 30 | 84 | 1.16 | 7.22 | 47169536 | 56172544 | 58441728 |
| 60 | 114 | 1.11 | 4.69 | 56172544 | 60760064 | 60760064 |

105/105 successful. RSS growth observed, not evidence of a leak or stability; no real minutes, audio, GPU or browser run. Browser probe via Playwright/Chromium with fake devices, loopback HTML: navigation failed ERR_BLOCKED_BY_ADMINISTRATOR; exit 1, no media or fullscreen assertions executed. No policy workaround attempted. Archive Aura mock race reproduced (see security review).

Repository clone attempt git ls-remote https://github.com/silent-knight19/Roundset.git HEAD failed DNS; no fresh monorepo npm install, lint, typecheck, build, audit or git diff --check locally. Historical [main CI 46045381809](https://github.com/silent-knight19/Roundset/actions/runs/46045381809) at baseline: both jobs success, 535 ordinary + 8 password + 25 identity/session + 5 OTP disposable replica-set tests = 573 as recorded in PR #15/#17; lint/typecheck/build/audits passed then. Not fresh audit clearance. Latest Dec 2 Dependabot workflow failure supersedes blanket clean dependency claim. Draft PR must obtain exact-head CI and independent acceptance separately.
