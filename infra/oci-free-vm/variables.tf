variable "oci_tenancy_ocid" {
  type        = string
  description = "Oracle Cloud Tenancy OCID."
}

variable "oci_user_ocid" {
  type        = string
  description = "Oracle Cloud User OCID."
}

variable "oci_fingerprint" {
  type        = string
  description = "Fingerprint of the OCI API signing key."
}

variable "oci_private_key_path" {
  type        = string
  description = "Local filesystem path to the OCI API private key (.pem)."
}

variable "oci_region" {
  type        = string
  description = "OCI region (e.g. eu-milan-1 or eu-frankfurt-1)."
  default     = "eu-milan-1"
}

variable "oci_compartment_ocid" {
  type        = string
  description = "OCI Compartment OCID (can be the root tenancy OCID)."
}

variable "instance_name" {
  type        = string
  description = "Display name of the Always Free Compute instance."
  default     = "ecoturni-wa-bridge"
}

variable "instance_shape" {
  type        = string
  description = "Always Free OCI compute shape: VM.Standard.E2.1.Micro (AMD 1 GB) or VM.Standard.A1.Flex (ARM Ampere)."
  default     = "VM.Standard.E2.1.Micro"

  validation {
    condition     = contains(["VM.Standard.E2.1.Micro", "VM.Standard.A1.Flex"], var.instance_shape)
    error_message = "instance_shape must be VM.Standard.E2.1.Micro or VM.Standard.A1.Flex to stay within OCI Always Free."
  }
}

variable "arm_ocpus" {
  type        = number
  description = "Number of OCPUs when instance_shape is VM.Standard.A1.Flex (Always Free provides up to 4 OCPUs total)."
  default     = 1

  validation {
    condition     = var.arm_ocpus >= 1 && var.arm_ocpus <= 4
    error_message = "arm_ocpus must be between 1 and 4 to stay within OCI Always Free."
  }
}

variable "arm_memory_gb" {
  type        = number
  description = "RAM in GB when instance_shape is VM.Standard.A1.Flex (Always Free provides up to 24 GB total)."
  default     = 6

  validation {
    condition     = var.arm_memory_gb >= 1 && var.arm_memory_gb <= 24
    error_message = "arm_memory_gb must be between 1 and 24 to stay within OCI Always Free."
  }
}

variable "ssh_public_key" {
  type        = string
  description = "SSH public key installed on the Ubuntu instance for administration and QR code scan."
}

variable "ssh_allowed_cidr" {
  type        = string
  description = "CIDR allowed to connect on TCP port 22 (restrict to your IP/32 for tighter security)."
  default     = "0.0.0.0/0"

  validation {
    condition     = can(cidrhost(var.ssh_allowed_cidr, 0))
    error_message = "ssh_allowed_cidr must be a valid IPv4/IPv6 CIDR block."
  }
}

variable "exposure_mode" {
  type        = string
  description = "HTTPS exposure mode: caddy (Let's Encrypt + sslip.io or custom domain), tunnel (Cloudflare Named Tunnel), or quick-tunnel (temporary trycloudflare.com)."
  default     = "caddy"

  validation {
    condition     = contains(["caddy", "tunnel", "quick-tunnel"], var.exposure_mode)
    error_message = "exposure_mode must be one of: caddy, tunnel, quick-tunnel."
  }
}

variable "bridge_domain" {
  type        = string
  description = "Domain for Caddy automatic HTTPS (leave empty to auto-use wa-<public-ip-dashed>.sslip.io)."
  default     = ""
}

variable "cloudflare_tunnel_token" {
  type        = string
  description = "Cloudflare Named Tunnel token (required only when exposure_mode is 'tunnel')."
  default     = ""
  sensitive   = true
}

variable "worker_webhook_url" {
  type        = string
  description = "Public base URL of the Cloudflare Worker (e.g. https://ecoturni-bot.<subdomain>.workers.dev)."
}

variable "bridge_shared_secret" {
  type        = string
  description = "HMAC shared secret matching BRIDGE_SHARED_SECRET on the Cloudflare Worker."
  sensitive   = true
}

variable "timezone" {
  type        = string
  description = "Container timezone."
  default     = "Europe/Rome"
}

variable "repo_url" {
  type        = string
  description = "Git repository URL containing whatsapp-bridge/."
  default     = "https://github.com/vladbragoi/ecoturni-bot.git"
}
