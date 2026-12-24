output "d1_database_id" {
  description = "Cloudflare D1 database UUID (automatically consumed by scripts/deploy.sh)."
  value       = cloudflare_d1_database.ecoturni.id
}

output "d1_database_name" {
  description = "Cloudflare D1 database name."
  value       = cloudflare_d1_database.ecoturni.name
}

output "bridge_shared_secret" {
  description = "Generated HMAC-SHA256 shared secret for Worker <-> WhatsApp Bridge authentication."
  value       = random_bytes.bridge_shared_secret.hex
  sensitive   = true
}

output "telegram_webhook_secret" {
  description = "Generated secret token for X-Telegram-Bot-Api-Secret-Token verification."
  value       = random_bytes.telegram_webhook_secret.hex
  sensitive   = true
}

output "whatsapp_bridge_public_url" {
  description = "Public HTTPS URL of the Go WhatsApp bridge when enable_whatsapp_tunnel=true."
  value       = var.enable_whatsapp_tunnel ? "https://${var.bridge_hostname}" : ""
}

output "whatsapp_tunnel_token" {
  description = "Cloudflared connector token to pass as CLOUDFLARE_TUNNEL_TOKEN in whatsapp-bridge/.env."
  value       = var.enable_whatsapp_tunnel ? data.cloudflare_zero_trust_tunnel_cloudflared_token.whatsapp_bridge[0].token : ""
  sensitive   = true
}

output "worker_public_url" {
  description = "Configured custom Worker URL (or empty if using *.workers.dev)."
  value       = var.worker_custom_domain != "" ? "https://${var.worker_custom_domain}" : ""
}
