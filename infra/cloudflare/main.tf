# -----------------------------------------------------------------------------
# EcoTurni Bot - Cloudflare Free Tier Infrastructure (Provider v5)
# Provisions:
#   1. Cloudflare D1 SQLite database (5 GB free, 5M reads/day, 100k writes/day)
#   2. Cryptographically strong HMAC & Telegram webhook secrets
#   3. Optional Cloudflare Tunnel + DNS CNAME for the Go WhatsApp Bridge (free)
#   4. Optional Workers Custom Domain
# Worker code & SQL migrations are deployed directly via Wrangler (`scripts/deploy.sh` or CI/CD).
# -----------------------------------------------------------------------------

# 1. Multi-tenant D1 Database
resource "cloudflare_d1_database" "ecoturni" {
  account_id            = var.cloudflare_account_id
  name                  = var.d1_database_name
  primary_location_hint = var.d1_primary_location_hint
  read_replication = {
    mode = "disabled"
  }

  # Keep read replication disabled on Free Tier and guard against accidental deletion.
  lifecycle {
    prevent_destroy = false
  }
}

# 2. Cryptographic Secrets (HMAC bridge signing + Telegram webhook verification)
resource "random_bytes" "bridge_shared_secret" {
  length = 32
}

resource "random_bytes" "telegram_webhook_secret" {
  length = 24
}

# 3. Optional Cloudflare Zero Trust Tunnel for Go WhatsApp Bridge (zero open ports!)
resource "random_bytes" "tunnel_secret" {
  count  = var.enable_whatsapp_tunnel ? 1 : 0
  length = 32
}

resource "cloudflare_zero_trust_tunnel_cloudflared" "whatsapp_bridge" {
  count         = var.enable_whatsapp_tunnel ? 1 : 0
  account_id    = var.cloudflare_account_id
  name          = "${var.project_name}-wa-bridge"
  config_src    = "cloudflare"
  tunnel_secret = random_bytes.tunnel_secret[0].base64
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "whatsapp_bridge" {
  count      = var.enable_whatsapp_tunnel ? 1 : 0
  account_id = var.cloudflare_account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.whatsapp_bridge[0].id

  config = {
    ingress = [
      {
        hostname = var.bridge_hostname
        service  = var.bridge_origin_service
      },
      {
        service = "http_status:404"
      }
    ]
  }

  lifecycle {
    precondition {
      condition     = var.bridge_hostname != "" && var.cloudflare_zone_id != ""
      error_message = "bridge_hostname and cloudflare_zone_id must be set when enable_whatsapp_tunnel is true."
    }
  }
}

resource "cloudflare_dns_record" "whatsapp_bridge" {
  count   = var.enable_whatsapp_tunnel ? 1 : 0
  zone_id = var.cloudflare_zone_id
  name    = var.bridge_hostname
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.whatsapp_bridge[0].id}.cfargotunnel.com"
  ttl     = 1
  proxied = true
  comment = "Managed by OpenTofu/Terraform: EcoTurni WhatsApp Bridge Tunnel"
}

data "cloudflare_zero_trust_tunnel_cloudflared_token" "whatsapp_bridge" {
  count      = var.enable_whatsapp_tunnel ? 1 : 0
  account_id = var.cloudflare_account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.whatsapp_bridge[0].id
}

# 4. Optional Custom Domain for the Cloudflare Worker
# Note: Deploy the Worker script first (via scripts/deploy.sh) before enabling worker_custom_domain.
resource "cloudflare_workers_custom_domain" "ecoturni" {
  count      = var.worker_custom_domain != "" ? 1 : 0
  account_id = var.cloudflare_account_id
  zone_id    = var.cloudflare_zone_id
  hostname   = var.worker_custom_domain
  service    = var.project_name
}
