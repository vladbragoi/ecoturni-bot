# -----------------------------------------------------------------------------
# EcoTurni WhatsApp Bridge - Google Cloud Always Free e2-micro VM
# Strictly adheres to GCP Always Free criteria:
#   - 1 non-preemptible e2-micro VM in us-west1 / us-central1 / us-east1
#   - 30 GB Standard Persistent Disk (pd-standard)
#   - Standard Network Tier (no premium static IP charges)
#   - Zero open inbound ports when paired with Cloudflare Tunnel (cloudflared)
# -----------------------------------------------------------------------------

locals {
  startup_script = <<-EOF
    #!/usr/bin/env bash
    set -euo pipefail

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

    cd "$APP_DIR/whatsapp-bridge"
    cat > .env <<'ENVEOF'
LISTEN_ADDR=:8090
DATA_DIR=/data
TZ=${var.timezone}
WORKER_WEBHOOK_URL=${var.worker_webhook_url}
BRIDGE_SHARED_SECRET=${var.bridge_shared_secret}
CLOUDFLARE_TUNNEL_TOKEN=${var.cloudflare_tunnel_token}
ENVEOF
    chmod 600 .env

    if [ -n "${var.cloudflare_tunnel_token}" ]; then
      docker compose --profile tunnel up -d --build
    else
      docker compose up -d --build
    fi
  EOF
}

resource "google_compute_instance" "whatsapp_bridge" {
  name         = var.instance_name
  machine_type = "e2-micro"
  zone         = var.gcp_zone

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
