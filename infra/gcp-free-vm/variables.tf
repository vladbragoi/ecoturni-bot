variable "gcp_project_id" {
  description = "Google Cloud Project ID where the Always Free e2-micro VM will run."
  type        = string
}

variable "gcp_region" {
  description = "GCP Always Free eligible US region (us-east1 has the lowest latency to Europe)."
  type        = string
  default     = "us-east1"

  validation {
    condition     = contains(["us-west1", "us-central1", "us-east1"], var.gcp_region)
    error_message = "To stay within Google Cloud Always Free limits, gcp_region must be one of: us-west1, us-central1, us-east1."
  }
}

variable "gcp_zone" {
  description = "Compute Engine zone inside gcp_region."
  type        = string
  default     = "us-east1-b"

  validation {
    condition     = startswith(var.gcp_zone, "${var.gcp_region}-")
    error_message = "gcp_zone must reside inside the selected Always Free gcp_region."
  }
}

variable "instance_name" {
  description = "Compute Engine VM name."
  type        = string
  default     = "ecoturni-wa-bridge"
}

variable "repo_url" {
  description = "Git repository URL containing the whatsapp-bridge directory."
  type        = string
  default     = "https://github.com/vladbragoi/ecoturni-bot.git"
}

variable "exposure_mode" {
  description = "HTTPS exposure mode: caddy (Let's Encrypt + sslip.io or custom domain), tunnel (Cloudflare Named Tunnel), or quick-tunnel (temporary trycloudflare.com)."
  type        = string
  default     = "caddy"

  validation {
    condition     = contains(["caddy", "tunnel", "quick-tunnel"], var.exposure_mode)
    error_message = "exposure_mode must be one of: caddy, tunnel, quick-tunnel."
  }
}

variable "bridge_domain" {
  description = "Domain for Caddy automatic HTTPS (leave empty to auto-use wa-<public-ip-dashed>.sslip.io)."
  type        = string
  default     = ""
}

variable "worker_webhook_url" {
  description = "Public HTTPS URL of your Cloudflare Worker (e.g., https://ecoturni-bot.example.workers.dev)."
  type        = string

  validation {
    condition     = startswith(var.worker_webhook_url, "https://")
    error_message = "worker_webhook_url must use https://."
  }
}

variable "bridge_shared_secret" {
  description = "HMAC-SHA256 shared secret matching BRIDGE_SHARED_SECRET on the Cloudflare Worker."
  type        = string
  sensitive   = true
}

variable "cloudflare_tunnel_token" {
  description = "Optional Cloudflare Tunnel token (required only when exposure_mode is 'tunnel')."
  type        = string
  default     = ""
  sensitive   = true
}

variable "timezone" {
  description = "IANA timezone for bridge logs and container runtime."
  type        = string
  default     = "Europe/Rome"
}
