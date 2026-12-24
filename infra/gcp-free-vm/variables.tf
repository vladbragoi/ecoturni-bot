variable "gcp_project_id" {
  description = "Google Cloud Project ID where the Always Free e2-micro VM will run."
  type        = string
}

variable "gcp_region" {
  description = "GCP Always Free eligible US region (us-west1, us-central1, or us-east1)."
  type        = string
  default     = "us-west1"

  validation {
    condition     = contains(["us-west1", "us-central1", "us-east1"], var.gcp_region)
    error_message = "To stay within Google Cloud Always Free limits, gcp_region must be one of: us-west1, us-central1, us-east1."
  }
}

variable "gcp_zone" {
  description = "Compute Engine zone inside gcp_region."
  type        = string
  default     = "us-west1-b"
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

variable "worker_webhook_url" {
  description = "Public HTTPS URL of your Cloudflare Worker (e.g., https://ecoturni-bot.example.workers.dev)."
  type        = string
}

variable "bridge_shared_secret" {
  description = "HMAC-SHA256 shared secret matching BRIDGE_SHARED_SECRET on the Cloudflare Worker."
  type        = string
  sensitive   = true
}

variable "cloudflare_tunnel_token" {
  description = "Optional Cloudflare Tunnel token (from infra/cloudflare output) to expose the bridge via HTTPS with zero open firewall ports."
  type        = string
  default     = ""
  sensitive   = true
}

variable "timezone" {
  description = "IANA timezone for bridge logs and container runtime."
  type        = string
  default     = "Europe/Rome"
}
