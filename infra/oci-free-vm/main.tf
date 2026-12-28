# -----------------------------------------------------------------------------
# EcoTurni WhatsApp Bridge - Oracle Cloud Always Free VM (Europe)
# Strictly adheres to OCI Always Free criteria:
#   - VM.Standard.E2.1.Micro (AMD 1 GB RAM + automatic 2 GB swap) OR
#     VM.Standard.A1.Flex (ARM Ampere, e.g. 1 OCPU / 6 GB RAM)
#   - 50 GB Boot Volume (covered by OCI Always Free 200 GB allowance)
#   - Exposure modes:
#       * caddy        -> Automatic Let's Encrypt HTTPS (wa-<ip>.sslip.io or custom domain)
#       * tunnel       -> Zero open web ports via Cloudflare Named Tunnel
#       * quick-tunnel -> Zero open web ports via temporary trycloudflare.com URL
# -----------------------------------------------------------------------------

data "oci_identity_availability_domains" "ads" {
  compartment_id = var.oci_tenancy_ocid
}

data "oci_core_images" "ubuntu_2404" {
  compartment_id           = var.oci_compartment_ocid
  operating_system         = "Canonical Ubuntu"
  operating_system_version = "24.04"
  shape                    = var.instance_shape
  sort_by                  = "TIMECREATED"
  sort_order               = "DESC"
}

resource "oci_core_vcn" "ecoturni" {
  compartment_id = var.oci_compartment_ocid
  display_name   = "${var.instance_name}-vcn"
  cidr_blocks    = ["10.42.0.0/16"]
  dns_label      = "ecoturnivcn"
}

resource "oci_core_internet_gateway" "ecoturni" {
  compartment_id = var.oci_compartment_ocid
  vcn_id         = oci_core_vcn.ecoturni.id
  display_name   = "${var.instance_name}-igw"
  enabled        = true
}

resource "oci_core_route_table" "ecoturni" {
  compartment_id = var.oci_compartment_ocid
  vcn_id         = oci_core_vcn.ecoturni.id
  display_name   = "${var.instance_name}-rt"

  route_rules {
    network_entity_id = oci_core_internet_gateway.ecoturni.id
    destination       = "0.0.0.0/0"
    destination_type  = "CIDR_BLOCK"
  }
}

resource "oci_core_security_list" "ecoturni" {
  compartment_id = var.oci_compartment_ocid
  vcn_id         = oci_core_vcn.ecoturni.id
  display_name   = "${var.instance_name}-sl"

  egress_security_rules {
    protocol    = "all"
    destination = "0.0.0.0/0"
  }

  ingress_security_rules {
    protocol = "6" # TCP
    source   = var.ssh_allowed_cidr
    tcp_options {
      min = 22
      max = 22
    }
  }

  dynamic "ingress_security_rules" {
    for_each = var.exposure_mode == "caddy" ? [80, 443] : []
    content {
      protocol = "6" # TCP
      source   = "0.0.0.0/0"
      tcp_options {
        min = ingress_security_rules.value
        max = ingress_security_rules.value
      }
    }
  }
}

resource "oci_core_subnet" "ecoturni" {
  compartment_id             = var.oci_compartment_ocid
  vcn_id                     = oci_core_vcn.ecoturni.id
  cidr_block                 = "10.42.1.0/24"
  display_name               = "${var.instance_name}-subnet"
  dns_label                  = "ecoturnisub"
  route_table_id             = oci_core_route_table.ecoturni.id
  security_list_ids          = [oci_core_security_list.ecoturni.id]
  prohibit_public_ip_on_vnic = false
}

locals {
  cloud_init_script = <<-EOF
    #!/usr/bin/env bash
    set -euo pipefail

    export DEBIAN_FRONTEND=noninteractive

    # Add 2 GB swap on 1 GB Micro VMs to avoid OOM during Go Docker builds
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

    if [ "$EXPOSURE_MODE" = "caddy" ]; then
      if [ -z "$BRIDGE_DOMAIN" ]; then
        PUBLIC_IP="$(curl -fsS https://api.ipify.org)"
        BRIDGE_DOMAIN="wa-$${PUBLIC_IP//./-}.sslip.io"
      fi
      # OCI Ubuntu images include restrictive default iptables rules before REJECT
      if command -v iptables >/dev/null 2>&1; then
        iptables -C INPUT -p tcp --dport 80 -j ACCEPT 2>/dev/null || iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT || iptables -I INPUT 1 -p tcp --dport 80 -j ACCEPT
        iptables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT || iptables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
        if command -v netfilter-persistent >/dev/null 2>&1; then
          netfilter-persistent save || true
        fi
      fi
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

resource "oci_core_instance" "whatsapp_bridge" {
  availability_domain = data.oci_identity_availability_domains.ads.availability_domains[0].name
  compartment_id      = var.oci_compartment_ocid
  display_name        = var.instance_name
  shape               = var.instance_shape

  dynamic "shape_config" {
    for_each = var.instance_shape == "VM.Standard.A1.Flex" ? [1] : []
    content {
      ocpus         = var.arm_ocpus
      memory_in_gbs = var.arm_memory_gb
    }
  }

  source_details {
    source_type             = "image"
    source_id               = data.oci_core_images.ubuntu_2404.images[0].id
    boot_volume_size_in_gbs = 50
  }

  create_vnic_details {
    subnet_id        = oci_core_subnet.ecoturni.id
    assign_public_ip = true
    display_name     = "${var.instance_name}-vnic"
  }

  metadata = {
    ssh_authorized_keys = var.ssh_public_key
    user_data           = base64encode(local.cloud_init_script)
  }

  freeform_tags = {
    app        = "ecoturni-bot"
    managed_by = "opentofu"
  }
}
