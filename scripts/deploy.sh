#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# EcoTurni Bot - One-Command Direct Deploy (OpenTofu/Terraform + Wrangler)
#
# Usage:
#   export CLOUDFLARE_API_TOKEN="..."
#   export GEMINI_API_KEY="..."                 # optional (or OPENROUTER_API_KEY)
#   bash scripts/deploy.sh                      # Full IaC + D1 migrations + Worker deploy
#   bash scripts/deploy.sh --skip-infra         # Fast code-only deploy using existing D1_DATABASE_ID
# =============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INFRA_DIR="${ROOT_DIR}/infra/cloudflare"
WORKER_DIR="${ROOT_DIR}/worker"

SKIP_INFRA=false
AUTO_APPROVE=false

for arg in "$@"; do
  case "$arg" in
    --skip-infra) SKIP_INFRA=true ;;
    --auto-approve|-y) AUTO_APPROVE=true ;;
    *) echo "Unknown argument: $arg"; exit 1 ;;
  esac
done

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  echo "[deploy] ERROR: CLOUDFLARE_API_TOKEN is not set."
  echo "Create a scoped API token in Cloudflare Dashboard (Workers Scripts Edit, D1 Edit, Account Settings Read, optional Cloudflare Tunnel + DNS Edit)."
  exit 1
fi

# Detect OpenTofu or Terraform
IAC_BIN=""
if command -v tofu >/dev/null 2>&1; then
  IAC_BIN="tofu"
elif command -v terraform >/dev/null 2>&1; then
  IAC_BIN="terraform"
fi

D1_DATABASE_ID="${D1_DATABASE_ID:-}"
D1_DATABASE_NAME="${D1_DATABASE_NAME:-ecoturni-db}"
BRIDGE_SHARED_SECRET="${BRIDGE_SHARED_SECRET:-}"
TELEGRAM_WEBHOOK_SECRET="${TELEGRAM_WEBHOOK_SECRET:-}"
WHATSAPP_BRIDGE_URL="${WHATSAPP_BRIDGE_URL:-}"
PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-}"
TELEGRAM_BOT_USERNAME="${TELEGRAM_BOT_USERNAME:-}"

# 1. Provision or sync Cloudflare infrastructure with OpenTofu / Terraform
if [ "$SKIP_INFRA" = false ]; then
  if [ -z "$IAC_BIN" ]; then
    echo "[deploy] ERROR: Neither 'tofu' nor 'terraform' found in PATH (or rerun with --skip-infra)."
    exit 1
  fi

  echo "[deploy] Step 1/5: Applying Cloudflare IaC with ${IAC_BIN}..."
  "$IAC_BIN" -chdir="$INFRA_DIR" init -upgrade
  if [ "$AUTO_APPROVE" = true ]; then
    "$IAC_BIN" -chdir="$INFRA_DIR" apply -auto-approve
  else
    "$IAC_BIN" -chdir="$INFRA_DIR" apply
  fi

  D1_DATABASE_ID="$("$IAC_BIN" -chdir="$INFRA_DIR" output -raw d1_database_id)"
  D1_DATABASE_NAME="$("$IAC_BIN" -chdir="$INFRA_DIR" output -raw d1_database_name)"
  BRIDGE_SHARED_SECRET="${BRIDGE_SHARED_SECRET:-$("$IAC_BIN" -chdir="$INFRA_DIR" output -raw bridge_shared_secret)}"
  TELEGRAM_WEBHOOK_SECRET="${TELEGRAM_WEBHOOK_SECRET:-$("$IAC_BIN" -chdir="$INFRA_DIR" output -raw telegram_webhook_secret)}"

  TF_BRIDGE_URL="$("$IAC_BIN" -chdir="$INFRA_DIR" output -raw whatsapp_bridge_public_url)"
  if [ -z "$WHATSAPP_BRIDGE_URL" ] && [ -n "$TF_BRIDGE_URL" ]; then
    WHATSAPP_BRIDGE_URL="$TF_BRIDGE_URL"
  fi

  TF_WORKER_URL="$("$IAC_BIN" -chdir="$INFRA_DIR" output -raw worker_public_url)"
  if [ -z "$PUBLIC_BASE_URL" ] && [ -n "$TF_WORKER_URL" ]; then
    PUBLIC_BASE_URL="$TF_WORKER_URL"
  fi
fi

if [ -z "$D1_DATABASE_ID" ] || [ "$D1_DATABASE_ID" = "00000000-0000-0000-0000-000000000000" ]; then
  echo "[deploy] ERROR: D1_DATABASE_ID is missing. Run without --skip-infra or export D1_DATABASE_ID."
  exit 1
fi

# 2. Generate temporary deployment Wrangler config (keeps tracked wrangler.jsonc clean)
DEPLOY_CONFIG="${WORKER_DIR}/.wrangler.deploy.jsonc"
SECRETS_FILE="$(mktemp)"
chmod 600 "$SECRETS_FILE"

cleanup() {
  rm -f "$DEPLOY_CONFIG" "$SECRETS_FILE"
}
trap cleanup EXIT

node -e '
const fs = require("node:fs");
const raw = fs.readFileSync(process.argv[1], "utf8");
// Strip // and /* */ JSONC comments while preserving string literals
const clean = raw.replace(
  /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
  (m) => (m.startsWith("\"") ? m : "")
);
const cfg = JSON.parse(clean);
cfg.d1_databases[0].database_id = process.argv[2];
cfg.d1_databases[0].database_name = process.argv[3];
if (process.argv[4]) {
  cfg.vars.PUBLIC_BASE_URL = process.argv[4];
}
if (process.argv[5]) {
  cfg.vars.TELEGRAM_BOT_USERNAME = process.argv[5];
}
fs.writeFileSync(process.argv[6], JSON.stringify(cfg, null, 2));
' "${WORKER_DIR}/wrangler.jsonc" "$D1_DATABASE_ID" "$D1_DATABASE_NAME" "$PUBLIC_BASE_URL" "$TELEGRAM_BOT_USERNAME" "$DEPLOY_CONFIG"

# 3. Install deps, typecheck, and run tests before touching production
echo "[deploy] Step 2/5: Verifying Worker build & tests..."
cd "$WORKER_DIR"
npm ci --silent
npm run typecheck
npm test

# 4. Apply remote D1 migrations
echo "[deploy] Step 3/5: Applying D1 SQL migrations remotely..."
npx wrangler d1 migrations apply "$D1_DATABASE_NAME" --remote -c "$DEPLOY_CONFIG"

# 5. Deploy Worker code
echo "[deploy] Step 4/5: Deploying Cloudflare Worker..."
npx wrangler deploy -c "$DEPLOY_CONFIG"

# 6. Sync runtime secrets in bulk (only non-empty secrets are pushed)
echo "[deploy] Step 5/5: Syncing Worker secrets..."
node -e '
const fs = require("node:fs");
const keys = [
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "BRIDGE_SHARED_SECRET",
  "BRIDGE_REQUIRE_V2_HMAC",
  "WHATSAPP_BRIDGE_URL",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_WEBHOOK_SECRET",
  "ANALYTICS_DASHBOARD_TOKEN",
  "ANALYTICS_SALT",
  "CALENDAR_SIGNING_SECRET",
  "ADMIN_TELEGRAM_USER_IDS",
  "ADMIN_TELEGRAM_USERNAMES",
  "ADMIN_WHATSAPP_NUMBERS",
  "ADMIN_SESSION_SECRET",
];
const out = {};
for (const k of keys) {
  if (process.env[k] && process.env[k].trim() !== "") {
    out[k] = process.env[k].trim();
  }
}
fs.writeFileSync(process.argv[1], JSON.stringify(out));
' "$SECRETS_FILE"

if [ "$(cat "$SECRETS_FILE")" != "{}" ]; then
  npx wrangler secret bulk "$SECRETS_FILE" -c "$DEPLOY_CONFIG"
fi

if [ -n "${ADMIN_TELEGRAM_USER_IDS:-}" ] && [ -z "${ADMIN_TELEGRAM_USERNAMES:-}" ]; then
  echo "[deploy] Immutable ADMIN_TELEGRAM_USER_IDS configured; removing mutable ADMIN_TELEGRAM_USERNAMES secret if present..."
  printf 'y\n' | npx wrangler secret delete ADMIN_TELEGRAM_USERNAMES -c "$DEPLOY_CONFIG" >/dev/null 2>&1 || true
fi

echo "[deploy] Deployment completed successfully!"
if [ -n "$PUBLIC_BASE_URL" ]; then
  echo "[deploy] Running healthcheck on ${PUBLIC_BASE_URL}/health ..."
  curl -fsS --retry 3 --retry-delay 2 --max-time 10 "${PUBLIC_BASE_URL%/}/health" && echo ""
fi
