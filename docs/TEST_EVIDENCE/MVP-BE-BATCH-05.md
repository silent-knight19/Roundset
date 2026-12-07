# MVP-BE-BATCH-05 — private runtime integration
Baseline c9d15ada1b4767838acbc924df223c867c1daa98; 992 tests verified, merged PRs 55–60. Owner authorized isolated combined runtime. Existing controller remains sole lifecycle authority; actual AI runtime owns private admission, attempt increment, budget, one-use send and output validation. All external HTTP is injected in the combined test; persisted provider labels remain MOCK. No live provider activation.

## Ports
Question: actual store claim, attempt CAS, canonical source reconstruction, version-only CAS and controller atomic Q1/P3/event/receipt publication. Evaluation: actual completed event time, grouped immutable source reconstruction, owner-scoped read/project, one attempt CAS, version-only send CAS, authoritative closure. GET result and terminal replay read current data without provider dispatch. Expired evaluation reconciles using evaluation store expiry method, not a guessed attempt ID.

## Consent / activation
Architecture requires provider-specific consent; existing P2 general receipt is not sufficient. Explicit separate fixture audit grant only within loopback rs0 roundset_test and NODE_ENV=test. No provider-consent production schema or policy invented. Proposed owner decision: provider grant record keyed by userId/provider/model/policyRevision, immutable grant/withdrawal audit receipts, monotonically changing consent revision, allowed data classes, active/withdrawn status, transaction write fence shared with deletion and withdrawal; exact policy copy, policy ID/version, retention and export/purge semantics require approval. The restricted Google-only local composition below no longer requires mock email. Live private generation remains gated by approved consent and separate provider activation. No production enablement. 

## Restricted owner-local capability (provider disabled)
Separate roundset_local database, NODE_ENV=development, Google-only invite configuration, stable keys, no mock email, verified loopback rs0, actual required indexes and majority snapshot transaction. All 15 routes mount only after actual capability verification. Authenticated reads, committed replay and safe recovery/cleanup work; new interview processing and inference are denied with AI_PRIVACY_INELIGIBLE until approved. No live or synthetic provider flags are accepted in this capability. Google profile and general consent only; password, link, OTP, export and deletion routes remain unavailable in this mode. No provider-specific production policy has been fabricated. The local mode test creates only a separate DB in the disposable CI container and uses signed synthetic fixture claims and a seeded identity; actual Firebase credentials/login remain unverified.

## Owner-local startup (provider-disabled)
Prerequisites: Node 22, Docker, a separately authorized Firebase project with Google sign-in and localhost authorized, genuine Firebase Admin application-default credentials. Do not import roundset_test data. Keep private provider flags false.

From the checked-out task branch (or approved merged revision):
```sh
npm ci
npm run --workspace=@roundset/contracts build
npm run --workspace=@roundset/api build
docker run -d --name roundset-local-mongo -p 127.0.0.1:27017:27017 \
  -v roundset-local-data:/data/db mongo:8.0 --replSet rs0 --bind_ip_all
docker exec roundset-local-mongo mongosh --quiet --eval \
  'rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]})'
docker exec roundset-local-mongo mongosh --quiet --eval 'db.hello().isWritablePrimary'
```
The final command must report true. Existing container/volume: use docker start rather than reinitializing. Do not expose port 27017 outside loopback. Use a fresh dedicated local database; no cloud MongoDB or test database.

Required API settings (policy values must be the actual approved account policy; do not substitute fixture strings):
```dotenv
NODE_ENV=development
PORT=8787
WEB_ORIGIN=http://localhost:5173
INGRESS_MODE=LOCAL
TRUST_PROXY_HOPS=0
MOCK_DATABASE=false
MONGODB_URI=mongodb://127.0.0.1:27017/roundset_local?replicaSet=rs0
REGISTRATION_MODE=INVITE_ONLY
AUTH_DEV_MOCK_EMAIL=false
AUTH_DEV_GOOGLE_ENABLED=true
ROUNDSET_LOCAL_INTERVIEW_ENABLED=true
ROUNDSET_EVALUATION_RUNTIME_ENABLED=true
ROUNDSET_GROQ_PRIVATE_ENABLED=false
ROUNDSET_GROQ_SYNTHETIC_ENABLED=false
FIREBASE_PROJECT_ID=<authorized-project-id>
POLICY_ID=<approved-account-policy-id>
POLICY_CONSENT_VERSION=<approved-account-policy-version>
```
Set the following from an owner-only secret manager or environment file outside the repository (chmod 600): JWT_PRIVATE_KEY_PEM and JWT_PUBLIC_KEY_PEM (persistent matching Ed25519 PKCS#8/SPKI PEMs), AUTH_CHALLENGE_HMAC_KEY, REFRESH_HMAC_KEY, REFRESH_DIGEST_KEY, CSRF_HMAC_KEY (four independently generated 32-byte hex values). Never copy them to Vite. Use openssl genpkey -algorithm ED25519, openssl pkey -pubout, and openssl rand -hex 32 to generate secrets in a protected directory, not in source. GOOGLE_APPLICATION_CREDENTIALS must point to the authorized Firebase ADC JSON in an owner-only directory outside the repository, or use separately authorized ADC. No emulator. Do not put any Groq credential in this mode. Set multiline PEM variables using actual PEM contents, not literal backslash-n strings. Keep stable keys across restarts.

With the environment loaded from a trusted private configuration:
```sh
unset FIREBASE_AUTH_EMULATOR_HOST
node --env-file="$HOME/.config/roundset/local.env" apps/api/dist/server.js
```
The restricted startup validates primary replica, identity indexes and a majority transaction before binding loopback. Add an invitation for the actual owner Google email, only after index initialization (replace the placeholder interactively; do not commit it):
```sh
docker exec -it roundset-local-mongo mongosh roundset_local
```
In mongosh: `db.registrationAllowlist.insertOne({emailNormalized:"<verified-owner-email-lowercase>",createdBy:"owner-local",createdAt:new Date(),updatedAt:new Date()})`. Do not insert a synthetic user or session. Configure the web app using apps/web/.env.example: VITE_FIREBASE_GOOGLE_ENABLED=true, VITE_FIREBASE_PROJECT_ID, VITE_FIREBASE_API_KEY and VITE_FIREBASE_APP_ID (public Firebase configuration only). Run npm run dev:web; visit http://localhost:5173. Sign in via the existing Google flow. Verify authenticated GET /api/v1/entitlements/me and GET /api/v1/interviews, and verify POST /api/v1/interviews is denied with AI_PRIVACY_INELIGIBLE. No provider call is allowed. Do not enable a real interview UI or claim completed live interviews from this mode.

Shutdown: Ctrl+C on API and web processes; docker stop roundset-local-mongo. Keep the named volume for owner data. No data deletion or remote deployment is authorized.

## Proposed narrow consent/availability amendment — NOT implemented or approved
- Collection providerProcessingConsents: unique composite (userId, provider, modelId, providerPolicyRevision); fields policyId, policyVersion, providerPolicyRevision, allowedClasses (server-approved allowlist, initially only USER_TRANSCRIPT if owner approves), status GRANTED/WITHDRAWN, revision (monotonic integer), grantedAt, withdrawnAt, grantAuditEventId, withdrawalAuditEventId. No raw transcript. Indexes for owner lookup and unique scope; explicit export/purge retention decision required before persistence.
- Proposed GET /api/v1/me/provider-processing-consent and POST to the same path: strict command {action: GRANT|WITHDRAW, expectedRevision, policyId, policyVersion}; no client-provided provider/model/classes. Server binds the approved provider policy and exact model. Response: status, policyId/version, providerPolicyRevision, revision and candidate-safe availability (AVAILABLE or UNAVAILABLE with approved privacy/provider reason code). No credential or private provider metadata. Chat 1 and Chat 3 to agree exact DTO before approval; existing frozen contracts unchanged.
- Both grant/withdraw use P2 write fence and provider record CAS in the same majority transaction as immutable audit event. Admission/send/publication each use P2 plus the provider-specific authority, exact grant revision, allowed classes and approval validity. A withdrawal committed before a confirmed fence denies processing. Withdrawal after the last confirmed send fence cannot retract an external request already started; stale publication is denied. Do not assert atomic external revocation.
- Owner must supply approved policy ID/version and exact user-facing copy, permitted classes/model, provider evidence and approval expiry, retention/export/purge policy, and explicitly authorize live local activation. No actual provider activation or schema creation until approved.

## Verification interpretation
Fixture HTTP path exercises real controller + P2 + ledger + private runtime + evaluation, injected transport only; MOCK provider records are mandatory. Date-only clock tests and commit acknowledgement fault injection are isolated test instrumentation, not claims of real provider or OS process tests. Restricted local capability is tested against a separate database on the disposable replica with generated signing keys and seeded identities; real Firebase login/credential verification requires owner credentials.
