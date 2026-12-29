# EcoTurni Bot — Operations Runbook

## 1. Routine Health & Verification Checks

```bash
# Live Worker readiness (verifies D1 SELECT 1)
curl -fsS https://ecoturni-bot.vlad-bragoi.workers.dev/health

# Local Worker verification
cd worker && npm run typecheck && npm test
npx wrangler d1 migrations apply ecoturni-db --local

# Local Go WhatsApp Bridge verification
cd ../whatsapp-bridge && go vet ./... && go test -race -v ./...
CGO_ENABLED=0 go build -o /tmp/ecoturni-bridge .
```

## 2. Upgrading the Live Go WhatsApp Bridge Binary (GCP Always Free / OCI)

The Cloudflare Worker accepts **both** canonical HMAC v2 (`X-EcoTurni-Timestamp` + `X-EcoTurni-Signature-V2`) and legacy v1 (`X-EcoTurni-Signature`) until `BRIDGE_REQUIRE_V2_HMAC="true"` is enabled.

1. SSH into the bridge VM (`ecoturni-wa-bridge` on GCP `us-east1-b` or OCI VM).
2. Pull latest repo and rebuild with hardened Docker Compose settings:
   ```bash
   cd /opt/ecoturni-bot
   git pull --ff-only
   cd whatsapp-bridge
   sudo mkdir -p data && sudo chown -R 10001:10001 data
   sudo docker compose --profile caddy up -d --build
   sudo docker ps --format "table {{.Names}}\t{{.Status}}"
   ```
3. Verify `/health` does **not** return a `jid` field:
   ```bash
   curl -fsS http://127.0.0.1:8090/health
   ```
4. Once the updated bridge is confirmed healthy and forwarding webhooks with v2 headers, optionally lock the Worker to v2-only:
   ```bash
   cd worker
   printf "true" | npx wrangler secret put BRIDGE_REQUIRE_V2_HMAC
   ```

## 3. Migrating Untracked Local OCI OpenTofu State to Remote Backend

`infra/oci-free-vm/terraform.tfstate` and `.backup` are **intentionally untracked by Git** and hold live OCI networking state (VCN/subnet). **Do not delete them manually.**

1. Create a private bucket (e.g. Cloudflare R2 Free Tier 10 GB or OCI Object Storage).
2. Back up the local state file offline (`cp infra/oci-free-vm/terraform.tfstate ~/oci-tfstate-backup.json && chmod 600 ~/oci-tfstate-backup.json`).
3. Add a `backend "s3"` block in `infra/oci-free-vm/versions.tf` pointing to the private bucket.
4. Run:
   ```bash
   tofu -chdir=infra/oci-free-vm init -migrate-state
   tofu -chdir=infra/oci-free-vm plan
   ```
5. Confirm `No changes` before removing the local backup copy.

## 4. Rotating Secrets Safely

- **Telegram Webhook Secret:** rotate `TELEGRAM_WEBHOOK_SECRET`, deploy Worker, then run `POST /admin/telegram/sync-webhook` with `X-Telegram-Bot-Api-Secret-Token: <new>` (forces webhook re-registration).
- **Bridge Shared Secret:** generate `openssl rand -hex 32`, update `BRIDGE_SHARED_SECRET` on the Worker and `.env` on the bridge VM, then restart the bridge container (`docker compose --profile caddy up -d`).
- **Admin Session Secret:** rotate `ADMIN_SESSION_SECRET` (invalidates existing signed cookies immediately; users re-request `/admin` or `/wa`).
- **Calendar Signing Secret:** rotate `CALENDAR_SIGNING_SECRET` (invalidates old `/c/:token` links; groups re-run `/calendario`).
- **Analytics Salt:** keep `ANALYTICS_SALT` stable across deploys so longitudinal `anon_user_id` metrics and year-end recaps stay consistent.

## 5. Incident Response Cheatsheet

- **Worker returns `503` on `/health`:** D1 connectivity or migration issue. Check Cloudflare dashboard D1 status and recent `Deploy Cloudflare Worker` logs.
- **Telegram stops responding:** verify `TELEGRAM_WEBHOOK_SECRET` is set (webhook fails closed with `503` when unset), check `getWebhookInfo` via `POST /admin/telegram/sync-webhook` with admin auth.
- **WhatsApp disconnects:** Worker automatically sends a magic link to `ADMIN_TELEGRAM_USER_IDS`. Open `/admin/whatsapp` and re-pair (QR SVG or 8-digit code).
- **LLM timeouts / 429s:** `FreeLLMRouter` automatically trips the failing provider's circuit breaker for `60s` after `2` failures and falls back to the next configured provider.
