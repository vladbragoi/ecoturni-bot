# -----------------------------------------------------------------------------
# EcoTurni WhatsApp Bridge - Google Cloud Always Free e2-micro VM
# Strictly adheres to GCP Always Free criteria:
#   - 1 non-preemptible e2-micro VM in us-east1 / us-central1 / us-west1
#   - 30 GB Standard Persistent Disk (pd-standard)
#   - Standard Network Tier (no premium static IP charges)
#   - Exposure modes:
#       * caddy        -> Automatic Let's Encrypt HTTPS (wa-<ip>.sslip.io or custom domain)
#       * tunnel       -> Zero open web ports via Cloudflare Named Tunnel
#       * quick-tunnel -> Zero open web ports via temporary trycloudflare.com URL
# -----------------------------------------------------------------------------

locals {
  startup_script = <<-EOF
    #!/usr/bin/env bash
    set -euo pipefail

    export DEBIAN_FRONTEND=noninteractive

    # Add 2 GB swap on 1 GB e2-micro VMs to avoid OOM during Go Docker builds
    MEM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
    if [ "$MEM_MB" -lt 2048 ] && [ ! -f /swapfile ]; then
      fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
      chmod 600 /swapfile
      mkswap /swapfile
      swapon /swapfile
      grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    fi

    apt-get update -y
    apt-get install -y ca-certificates curl git openssl

    if ! command -v docker >/dev/null 2>&1; then
      curl -fsSL https://get.docker.com | sh
      systemctl enable --now docker
    fi

    APP_DIR="/opt/ecoturni-bot"
    if [ ! -d "$APP_DIR/.git" ]; then
      git clone "${var.repo_url}" "$APP_DIR"
    else
      git -C "$APP_DIR" pull --ff-only
    fi

    EXPOSURE_MODE="${var.exposure_mode}"
    BRIDGE_DOMAIN="${var.bridge_domain}"

    if [ "$EXPOSURE_MODE" = "caddy" ] && [ -z "$BRIDGE_DOMAIN" ]; then
      PUBLIC_IP="$(curl -fsS https://api.ipify.org)"
      BRIDGE_DOMAIN="wa-$${PUBLIC_IP//./-}.sslip.io"
    fi

    cd "$APP_DIR/whatsapp-bridge"
    cat > .env <<ENVEOF
LISTEN_ADDR=:8090
DATA_DIR=/data
TZ=${var.timezone}
WORKER_WEBHOOK_URL=${var.worker_webhook_url}
BRIDGE_SHARED_SECRET=${var.bridge_shared_secret}
BRIDGE_DOMAIN=$${BRIDGE_DOMAIN}
CLOUDFLARE_TUNNEL_TOKEN=${var.cloudflare_tunnel_token}
ENVEOF
    chmod 600 .env

    docker compose --profile "$EXPOSURE_MODE" up -d --build
  EOF
}

resource "google_compute_firewall" "whatsapp_bridge_https" {
  count         = var.exposure_mode == "caddy" ? 1 : 0
  name          = "${var.instance_name}-https"
  network       = "default"
  direction     = "INGRESS"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["ecoturni-wa-bridge"]

  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
}

resource "google_compute_instance" "whatsapp_bridge" {
  name         = var.instance_name
  machine_type = "e2-micro"
  zone         = var.gcp_zone
  tags         = ["ecoturni-wa-bridge"]

  boot_disk {
    initialize_params {
      image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
      size  = 30
      type  = "pd-standard"
    }
  }

  network_interface {
    network = "default"
    access_config {
      network_tier = "STANDARD"
    }
  }

  metadata = {
    enable-oslogin = "TRUE"
  }

  metadata_startup_script = local.startup_script

  scheduling {
    preemptible         = false
    automatic_restart   = true
    on_host_maintenance = "MIGRATE"
  }

  labels = {
    app        = "ecoturni-bot"
    managed_by = "opentofu"
  }
}
