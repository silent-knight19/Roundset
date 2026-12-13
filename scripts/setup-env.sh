#!/usr/bin/env bash
set -euo pipefail

# Secure interactive environment setup for Roundset (keeps all secrets local & out of Git).
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "Roundset Secure Environment Setup"
echo "Secrets are written locally to .env (chmod 600) and never committed."
echo ""

prompt_secret() {
  local var_name="$1"
  local label="$2"
  local val=""
  read -rsp "$label (leave empty to keep existing): " val
  printf '\n'
  eval "$var_name=\$val"
}

prompt_plain() {
  local var_name="$1"
  local label="$2"
  local default_val="${3:-}"
  local val=""
  if [ -n "$default_val" ]; then
    read -rp "$label [$default_val]: " val
    val="${val:-$default_val}"
  else
    read -rp "$label (leave empty to keep existing): " val
  fi
  eval "$var_name=\$val"
}

prompt_secret IN_MONGODB_URI "MongoDB Atlas Application URI"
prompt_secret IN_MONGODB_TEST_URI "Dedicated MongoDB Atlas Test URI"
prompt_secret IN_GROQ_API_KEY "Groq API Key (gsk_...)"
prompt_secret IN_RESEND_API_KEY "Resend API Key (re_...)"
prompt_plain IN_RESEND_FROM_EMAIL "Authorized Resend Sender Email"
prompt_plain IN_FIREBASE_PROJECT_ID "Firebase Project ID" "roundset-v1"
prompt_plain IN_GOOGLE_CREDS "Firebase Admin SDK JSON Path"
prompt_plain IN_VITE_FIREBASE_API_KEY "Public Firebase Web API Key (VITE_FIREBASE_API_KEY)"
prompt_plain IN_VITE_FIREBASE_APP_ID "Public Firebase Web App ID (VITE_FIREBASE_APP_ID)"
prompt_plain IN_ADMIN_EMAIL "Admin Bootstrap Email"

touch .env
chmod 600 .env

upsert_env() {
  local file="$1"
  local key="$2"
  local value="$3"
  [ -z "$value" ] && return 0
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    node -e '
      const fs = require("fs");
      const [file, key, val] = process.argv.slice(1);
      const lines = fs.readFileSync(file, "utf8").split("\n");
      const out = lines.map(l => l.startsWith(key + "=") ? `${key}=${val}` : l);
      fs.writeFileSync(file, out.join("\n"));
    ' "$file" "$key" "$value"
  else
    printf '%s=%s\n' "$key" "$value" >> "$file"
  fi
}

upsert_env .env "MONGODB_URI" "$IN_MONGODB_URI"
upsert_env .env "MONGODB_TEST_URI" "$IN_MONGODB_TEST_URI"
upsert_env .env "GROQ_API_KEY" "$IN_GROQ_API_KEY"
upsert_env .env "GROQ_MODEL" "qwen/qwen3.8-27b"
upsert_env .env "RESEND_API_KEY" "$IN_RESEND_API_KEY"
upsert_env .env "RESEND_FROM_EMAIL" "$IN_RESEND_FROM_EMAIL"
if [ -n "$IN_RESEND_API_KEY" ] && [ -n "$IN_RESEND_FROM_EMAIL" ]; then
  upsert_env .env "EMAIL_PROVIDER" "resend"
  upsert_env .env "EMAIL_PROVIDER_LIVE_READY" "true"
fi
upsert_env .env "FIREBASE_PROJECT_ID" "$IN_FIREBASE_PROJECT_ID"
upsert_env .env "GOOGLE_APPLICATION_CREDENTIALS" "$IN_GOOGLE_CREDS"
upsert_env .env "ADMIN_BOOTSTRAP_EMAIL" "$IN_ADMIN_EMAIL"
upsert_env .env "POLICY_ID" "roundset-account-privacy"
upsert_env .env "POLICY_CONSENT_VERSION" "2026-12-11-v1"

for key in AUTH_CHALLENGE_HMAC_KEY REFRESH_HMAC_KEY REFRESH_DIGEST_KEY CSRF_HMAC_KEY SANDBOX_WEBHOOK_SECRET; do
  if ! grep -q "^${key}=[a-fA-F0-9]\{64\}" .env 2>/dev/null; then
    upsert_env .env "$key" "$(openssl rand -hex 32)"
  fi
done

if [ -n "$IN_VITE_FIREBASE_API_KEY" ] || [ -n "$IN_VITE_FIREBASE_APP_ID" ]; then
  touch apps/web/.env.local
  chmod 600 apps/web/.env.local
  upsert_env apps/web/.env.local "VITE_FIREBASE_GOOGLE_ENABLED" "true"
  upsert_env apps/web/.env.local "VITE_FIREBASE_PROJECT_ID" "$IN_FIREBASE_PROJECT_ID"
  upsert_env apps/web/.env.local "VITE_FIREBASE_API_KEY" "$IN_VITE_FIREBASE_API_KEY"
  upsert_env apps/web/.env.local "VITE_FIREBASE_APP_ID" "$IN_VITE_FIREBASE_APP_ID"
fi

echo "Configuration updated securely in .env (and apps/web/.env.local if Firebase web keys provided)."
