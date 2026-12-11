#!/usr/bin/env bash
set -euo pipefail

# Idempotent local Roundset startup script (MongoDB 8.0 rs0 + API + Web)
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[1/4] Checking local MongoDB 8.0 replica set (roundset-mongo)..."
if ! docker ps --format '{{.Names}}' | grep -qx 'roundset-mongo'; then
  if docker ps -a --format '{{.Names}}' | grep -qx 'roundset-mongo'; then
    docker start roundset-mongo
  else
    docker run -d --name roundset-mongo -p 27017:27017 mongo:8.0 --replSet rs0 --bind_ip_all
  fi
  sleep 3
  docker exec roundset-mongo mongosh --quiet --eval "try { rs.status().ok } catch (e) { rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27017'}]}) }" >/dev/null
fi

echo "[2/4] Ensuring local cryptographic secrets in .env.local (never committed)..."
if [ ! -f ".env.local" ]; then
  cat > .env.local <<EOF
NODE_ENV=development
PORT=8787
WEB_ORIGIN=http://localhost:5173
MOCK_DATABASE=false
MONGODB_URI=mongodb://127.0.0.1:27017/roundset?replicaSet=rs0
AUTH_CHALLENGE_HMAC_KEY=$(openssl rand -hex 32)
REFRESH_HMAC_KEY=$(openssl rand -hex 32)
REFRESH_DIGEST_KEY=$(openssl rand -hex 32)
CSRF_HMAC_KEY=$(openssl rand -hex 32)
POLICY_ID=roundset-account-privacy
POLICY_CONSENT_VERSION=2026-12-11-v1
EOF
  chmod 600 .env.local
fi

echo "[3/4] Building shared contracts..."
npm run --workspace=@roundset/contracts build

echo "[4/4] Starting Roundset API (:8787) and Web (:5173)..."
set -a
source .env.local
if [ -f ".env" ]; then
  # Load non-empty optional provider keys without overriding local DB/keys
  grep -E '^(GROQ_API_KEY|GROQ_MODEL|RESEND_API_KEY|RESEND_FROM_EMAIL|EMAIL_PROVIDER|EMAIL_PROVIDER_LIVE_READY|FIREBASE_PROJECT_ID|ADMIN_BOOTSTRAP_EMAIL)=' .env | sed 's/^/export /' > /tmp/roundset-env-ext.sh || true
  source /tmp/roundset-env-ext.sh || true
  rm -f /tmp/roundset-env-ext.sh
fi
set +a

npm run dev:api &
API_PID=$!
npm run dev:web &
WEB_PID=$!

trap 'kill $API_PID $WEB_PID 2>/dev/null || true' EXIT INT TERM
wait $API_PID $WEB_PID
