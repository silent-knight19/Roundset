# Roundset — Zero-Cost Deployment & Local Startup Guide

## 1. Local Full-Stack Startup (Reproducible Demo)

Use the idempotent startup script to boot a local MongoDB 8.0 replica set (`rs0`), generate local cryptographic secrets in `.env.local` (gitignored), build `@roundset/contracts`, and start both API (`http://127.0.0.1:8787`) and Web (`http://localhost:5173`):

```bash
./scripts/start-local.sh
```

### Optional Live Provider Overrides (`.env`)
To enable real external providers in local or deployed environments, set these non-placeholder values in `.env` (never commit `.env`):
- `MONGODB_URI` / `MONGODB_TEST_URI`: MongoDB Atlas M0 connection string (ensure your current IP is added in Atlas Network Access).
- `GROQ_API_KEY`: Groq free-tier API key (`qwen/qwen3.8-27b`, Zero Data Retention enabled).
- `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `EMAIL_PROVIDER=resend`, `EMAIL_PROVIDER_LIVE_READY=true`: Resend transactional email delivery.
- `FIREBASE_PROJECT_ID=roundset-v1` + `GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json` + `VITE_FIREBASE_*` web config for live Google Sign-In.
- `ADMIN_BOOTSTRAP_EMAIL`: Verified email address automatically promoted to `ADMIN` on startup when no admin exists.

---

## 2. Production Build & Verification

```bash
npm ci
npm run build
npm run typecheck
npm run lint
```

- `apps/api/dist/index.js`: Compiled Node.js Express API (`NODE_ENV=production`).
- `apps/web/dist/`: Static Vite SPA with verified bundle isolation (`node apps/web/scripts/verify-bundle-isolation.mjs`).

---

## 3. Zero-Cost Hosting Architecture (₹0/month)

- **Database**: MongoDB Atlas M0 (512 MB free tier, `rs0` replica set).
- **Backend (`@roundset/api`)**: Free-tier Node 22 container (e.g., Render Free Web Service or Fly.io free tier) with:
  - `NODE_ENV=production`
  - `MOCK_DATABASE=false`
  - `INGRESS_MODE=SINGLE_ORIGIN` (or `PAGES_PROXY` with `EDGE_AUTH_SECRET_CURRENT`)
  - Explicit `JWT_PRIVATE_KEY_PEM`, `JWT_PUBLIC_KEY_PEM`, `REFRESH_HMAC_KEY`, `REFRESH_DIGEST_KEY`, `CSRF_HMAC_KEY`, `AUTH_CHALLENGE_HMAC_KEY`
  - `POLICY_ID=roundset-account-privacy`, `POLICY_CONSENT_VERSION=2026-12-11-v1`
- **Frontend (`@roundset/web`)**: Cloudflare Pages or Vercel Hobby (₹0) proxying `/api/v1/*` to the API origin so `HttpOnly` refresh cookies remain first-party same-origin.
- **Health & Readiness**:
  - `GET /api/v1/healthz` (liveness)
  - `GET /api/v1/readyz` (database & keyring readiness)
