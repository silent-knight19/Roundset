# P8-CLOSE-02 — Phase 8 consolidated candidate audit and bounded remediation

Baseline 1fd0e99a1bb93a0f2523721e5f73b9428539360a, PR #107 merged, all nine exact-head PR checks passed. Main checks were incomplete at initial audit. Owner authorized consolidated audit/remediation. This is an implementation-side review, not independent acceptance.

## Findings and changes

- F-01 (medium, candidate-only resource/privacy lifecycle): deadline races did not dispose of an eventual transport response after abort. Both public repository protocol paths now cancel late response bodies and reject; synthetic regression on the live candidate. Native fetch normally honors abort, so no demonstrated production exploit.
- F-02 (medium, candidate-only cache lifecycle): a failed metadata/visibility revalidation left prior summaries resident until TTL; failed scans now evict matching repository summaries; cache hits verify entry identity and expiry again after the final network await. Regression public → private → public rebuild. No confirmed cross-account disclosure: every response already rechecked public visibility and service authorization.
- F-03 (medium, candidate-only parser resource bounds): malformed nested paragraphs could repeat descendant traversal and duplicate text; XML candidate now bounds element count (16,000 aggregate) and depth (64) and rejects nested paragraphs. Reject internal relationship paths outside existing allowlisted XML parts, traversal and control characters. DOMParser itself still has no hard memory cap.
- F-04 (low, candidate-only deadline semantics): timers can be delayed by synchronous parsing/browser scheduling. Monotonic elapsed-time check now rejects overdue results even before timer callback; does not preempt synchronous parser work.

## Acceptance matrix (roadmap Phase 8)

- Code persistence/reconnect: isolated versioned snapshot/finalization replica tests; textarea editor. Monaco absent. Actual coding question type and problem constraints absent. No semantic correctness/complexity or AI evaluation; only lexical prompts and descriptive facts. Not accepted for production.
- Resume PDF/DOCX: bounded browser code and synthetic ZIP/XML/worker mocks; actual native-browser PDF extraction, packaged workers, CSP and network interception, representative DOCX compatibility, hostile decompression and memory testing outstanding. Strict XML-only subset rejects embedded media and some normal documents. No hard memory guarantee. Not accepted.
- JD/topic allocation: strict candidate DTO and explicit reviewed three-slot preview; normal create interview contract still one topic, 15 minutes. No actual multi-topic runtime; reviewed skills are preferences not verified provenance. Not accepted.
- GitHub: fixed host, unauthenticated pinned tree/blob, hash binding, no code execution, bounded structured summaries. Tests use synthetic protocol; real network smoke, persistent/deployment-wide budget, DNS/proxy egress, concurrent visibility/ownership and cache policy unresolved. No production mount.
- Privacy/authorization: app.ts requires test environment and explicit composition for code/personalization/report routes. InterviewPage uses normal InterviewSetup; candidate upload UI excluded by build markers. Existing purge guard fails closed for code snapshot/submission records; it does not implement deletion/export. No approved private-source provenance/retention/export/purge or production paid authority. G-PRIVACY and G-POLICY require owner decisions. No raw source released to providers.
- Monaco 0.58.0 remains latest stable as checked 2026-12-11 (npm versions page); upstream changelog lists bundled DOMPurify 3.4.17. GHSA-hrxw-jjj6-2g2j affected range <3.5.0; no patched stable distribution verified. Actual Monaco exploitability is not established. Keep dependency absent, no exception or prerelease. Sources: https://www.npmjs.com/package/monaco-editor?activeTab=versions ; https://github.com/microsoft/monaco-editor/blob/main/CHANGELOG.md ; https://github.com/advisories/GHSA-hrxw-jjj6-2g2j .
- Evidence: prior PRs #98–107 and P8 evidence docs, actual source and checks; no new local test execution. New targeted tests written for all four findings; exact-head CI pending. No CI/security bypass or dependency changes. No deployment or merge authorization.

## Disposition

Phase 8 candidate implementation **REVIEWED WITH RELEASE BLOCKERS**, not ACCEPTED. Fixes proposed in this PR, not verified closed until tests and independent review. No new architecture, storage, live provider, public routes, quota/entitlement or privacy policy changes. Explicit next prerequisites: real browser/evidence harness; patched Monaco; owner-approved code/document provenance and privacy lifecycle; approved multi-topic/coding contracts and isolated end-to-end execution; deployment-wide GitHub budget. Phase 9 work that depends on accepted production Phase 8 must not be silently authorized.

## Owner-authorized validation batch (P8-VAL-01 / P8-VAL-02)

Added a separate temporary Vite build (no app mount, no production asset changes) and Chrome native-worker rehearsal, serving exact generated assets on loopback with a restrictive CSP including connect-src 'none', no sandbox disable, fresh temporary browser profile, synthetic PDF/DOCX only. Fourteen cases cover valid native text extraction, page/size limits, blank/corrupt documents, MIME/signature mismatch, external relationship, macro, encryption, expansion, DTD and cancellation. Page network events plus CSP violations are counted; worker-level CDP traffic is not fully intercepted, and browser background networking is not an OS-level network sandbox. The normal unit suite now also checks real Vite worker asset bundling without launching Chrome. Production verifier rejects the rehearsal marker. Browser script fails closed on missing/failed evidence; no raw text, document bytes or profile logs emitted. Local DNS prevents cloning/installing dependencies here. No actual native-browser pass claimed.

Run on the owner machine from repository root (after CI and branch checkout):
```sh
npm ci
npm run --workspace=@roundset/contracts build
ROUNDSET_CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node apps/web/scripts/p8-browser-resume-rehearsal.mjs
RUN_PUBLIC_GITHUB_REHEARSAL=true npx --no-install vitest run apps/api/tests/p8-public-github-live-rehearsal.test.ts
```

The GitHub rehearsal explicitly opts into fixed public octocat/Spoon-Knife (README.md confirmed through repository content lookup); no user data/token, raw source output or normal CI live egress. It tests the native network transport, exact blob binding and repeat summary; it is not evidence of deployment-wide budget admission. Both rehearsals remain unexecuted here. Privacy/lifecycle, approved multi-topic and coding contracts, Monaco and actual AI evaluation are separate gated batches. No additional dependencies or paid resources.

## Owner Mac rehearsal and diagnostic remediation

Owner supplied terminal output for the previous head f07b2e9ed552c8f4042a126c5acb6ea7dcf4f15e: npm ci reported 0 known vulnerabilities; contracts build passed. Two native Chrome runs each passed all 14 functional cases but reported 7 CSP violations and 0 observed external page requests. Overall rehearsal failed as designed. No root cause is established from counts alone. Both monorepo jobs and both language analysis jobs completed successfully; aggregate CodeQL check reported one new high-severity alert. The connector cannot retrieve the annotation endpoint. Added bounded categorized CSP diagnostics (directive, resource kind, generated asset name, line/column, approximate current test; no raw URI, sample or document text) and hardened the synthetic loopback server to pre-read a bounded generated-asset inventory before HTTP admission, validate exact Host, and never perform request-driven file reads. The existing strict CSP, zero-violation requirement and all checks are unchanged. This is precautionary hardening, not confirmed closure of the unidentified CodeQL finding. Repeat actual native run and inspect exact CodeQL annotation before merge. GitHub live rehearsal not yet evidenced. No production activation or policy change.
