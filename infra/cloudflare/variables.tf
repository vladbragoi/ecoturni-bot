variable "cloudflare_api_token" {
  description = "Cloudflare API token (prefer setting CLOUDFLARE_API_TOKEN env var instead of passing here)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "cloudflare_account_id" {
  description = "Cloudflare Account ID where D1, Workers, and optional Tunnel will be provisioned."
  type        = string
}

variable "project_name" {
  description = "Base name for EcoTurni Cloudflare resources."
  type        = string
  default     = "ecoturni-bot"
}

variable "d1_database_name" {
  description = "Name of the Cloudflare D1 SQLite database."
  type        = string
  default     = "ecoturni-db"
}

variable "d1_primary_location_hint" {
  description = "Preferred D1 primary region (weur = Western Europe, eeur = Eastern Europe, wnam/enam = North America)."
  type        = string
  default     = "weur"
}

# --- Optional: Zero-Trust Cloudflare Tunnel for the Go WhatsApp Bridge (zero open firewall ports!) ---

variable "enable_whatsapp_tunnel" {
  description = "Provision a free Cloudflare Tunnel + DNS record exposing the Go WhatsApp bridge over HTTPS."
  type        = bool
  default     = false
}

variable "cloudflare_zone_id" {
  description = "Cloudflare Zone ID for your custom domain (required when enable_whatsapp_tunnel=true or worker_custom_domain is set)."
  type        = string
  default     = ""
}

variable "bridge_hostname" {
  description = "Full HTTPS hostname routed through Cloudflare Tunnel to the Go WhatsApp bridge (e.g., wa-bridge.example.com)."
  type        = string
  default     = ""
}

variable "bridge_origin_service" {
  description = "Internal origin URL reachable by cloudflared (default matches docker-compose service name)."
  type        = string
  default     = "http://whatsapp-bridge:8090"
}

# --- Optional: Custom Domain for the Cloudflare Worker ---

variable "worker_custom_domain" {
  description = "Optional custom hostname attached to the Worker (e.g., ecoturni.example.com). Leave empty to use *.workers.dev."
  type        = string
  default     = ""
}
