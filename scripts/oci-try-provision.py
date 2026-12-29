#!/usr/bin/env python3
"""
Attempts to provision an Oracle Cloud Always Free Compute instance for the
EcoTurni Go WhatsApp Bridge (reusing an existing public subnet).

Designed to run on a schedule (e.g. twice daily via GitHub Actions).
Exits 0 cleanly on "Out of host capacity" or HTTP 429 so scheduled runs stay
noise-free; writes clear status output to GITHUB_STEP_SUMMARY when available.
Strictly reads all identifiers and credentials from environment variables.
"""

from __future__ import annotations

import base64
import os
import sys
import time
from typing import Any

import oci


def append_summary(lines: list[str]) -> None:
    text = "\n".join(lines) + "\n"
    print(text, end="")
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as fh:
            fh.write(text)


def decode_private_key(raw: str) -> str:
    value = raw.strip()
    if "BEGIN" in value and "PRIVATE KEY" in value:
        return value + "\n"
    decoded = base64.b64decode(value).decode("utf-8").strip()
    if "BEGIN" not in decoded or "PRIVATE KEY" not in decoded:
        raise ValueError("OCI_PRIVATE_KEY is not a valid PEM or base64-encoded PEM.")
    return decoded + "\n"


def build_cloud_init(
    repo_url: str,
    worker_webhook_url: str,
    bridge_shared_secret: str,
    timezone: str,
) -> str:
    script = f"""#!/usr/bin/env bash
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

# Add 2 GB swap on 1 GB Micro VMs to avoid OOM during Go Docker builds
MEM_MB="$(awk '/MemTotal/ {{print int($2/1024)}}' /proc/meminfo)"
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
  git clone "{repo_url}" "$APP_DIR"
else
  git -C "$APP_DIR" pull --ff-only
fi

PUBLIC_IP="$(curl -fsS https://api.ipify.org)"
BRIDGE_DOMAIN="wa-${{PUBLIC_IP//./-}}.sslip.io"

# OCI Ubuntu images include restrictive default iptables rules before REJECT
if command -v iptables >/dev/null 2>&1; then
  iptables -C INPUT -p tcp --dport 80 -j ACCEPT 2>/dev/null || iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT || iptables -I INPUT 1 -p tcp --dport 80 -j ACCEPT
  iptables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT || iptables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save || true
  fi
fi

cd "$APP_DIR/whatsapp-bridge"
cat > .env <<ENVEOF
LISTEN_ADDR=:8090
DATA_DIR=/data
TZ={timezone}
WORKER_WEBHOOK_URL={worker_webhook_url}
BRIDGE_SHARED_SECRET={bridge_shared_secret}
BRIDGE_DOMAIN=${{BRIDGE_DOMAIN}}
CLOUDFLARE_TUNNEL_TOKEN=
ENVEOF
chmod 600 .env

docker compose --profile caddy up -d --build
"""
    return base64.b64encode(script.encode("utf-8")).decode("ascii")


def get_instance_public_ip(
    compute: oci.core.ComputeClient,
    network: oci.core.VirtualNetworkClient,
    compartment_id: str,
    instance_id: str,
) -> str | None:
    attachments = compute.list_vnic_attachments(
        compartment_id=compartment_id,
        instance_id=instance_id,
    ).data
    for att in attachments:
        if att.lifecycle_state != "ATTACHED" or not att.vnic_id:
            continue
        vnic = network.get_vnic(att.vnic_id).data
        if vnic.public_ip:
            return str(vnic.public_ip)
    return None


def main() -> int:
    required = [
        "OCI_TENANCY_OCID",
        "OCI_USER_OCID",
        "OCI_FINGERPRINT",
        "OCI_PRIVATE_KEY",
        "OCI_SUBNET_OCID",
        "OCI_SSH_PUBLIC_KEY",
        "BRIDGE_SHARED_SECRET",
        "WORKER_WEBHOOK_URL",
    ]
    missing = [k for k in required if not os.environ.get(k, "").strip()]
    if missing:
        print(f"::error::Missing required env vars: {', '.join(missing)}")
        return 1

    tenancy_ocid = os.environ["OCI_TENANCY_OCID"].strip()
    compartment_ocid = os.environ.get("OCI_COMPARTMENT_OCID", tenancy_ocid).strip() or tenancy_ocid
    region = os.environ.get("OCI_REGION", "eu-milan-1").strip() or "eu-milan-1"
    subnet_ocid = os.environ["OCI_SUBNET_OCID"].strip()
    ssh_public_key = os.environ["OCI_SSH_PUBLIC_KEY"].strip()
    instance_name = os.environ.get("INSTANCE_NAME", "ecoturni-wa-bridge").strip() or "ecoturni-wa-bridge"
    repo_url = os.environ.get("REPO_URL", "https://github.com/vladbragoi/ecoturni-bot.git").strip()
    worker_webhook_url = os.environ["WORKER_WEBHOOK_URL"].strip().rstrip("/")
    bridge_shared_secret = os.environ["BRIDGE_SHARED_SECRET"].strip()
    timezone = os.environ.get("TZ", "Europe/Rome").strip() or "Europe/Rome"

    config: dict[str, Any] = {
        "user": os.environ["OCI_USER_OCID"].strip(),
        "fingerprint": os.environ["OCI_FINGERPRINT"].strip(),
        "tenancy": tenancy_ocid,
        "region": region,
        "key_content": decode_private_key(os.environ["OCI_PRIVATE_KEY"]),
    }
    oci.config.validate_config(config)

    identity = oci.identity.IdentityClient(config)
    compute = oci.core.ComputeClient(config)
    network = oci.core.VirtualNetworkClient(config)

    existing = compute.list_instances(
        compartment_id=compartment_ocid,
        display_name=instance_name,
    ).data
    active_states = {"PROVISIONING", "STARTING", "RUNNING"}
    for inst in existing:
        if inst.lifecycle_state in active_states:
            public_ip = get_instance_public_ip(compute, network, compartment_ocid, inst.id)
            if public_ip:
                dashed = public_ip.replace(".", "-")
                bridge_url = f"https://wa-{dashed}.sslip.io"
                append_summary(
                    [
                        "### Oracle Cloud Always Free VM già attiva",
                        f"- **Istanza:** `{instance_name}` (`{inst.shape}`, stato `{inst.lifecycle_state}`)",
                        f"- **IP Pubblico:** `{public_ip}`",
                        f"- **URL Caddy HTTPS:** `{bridge_url}`",
                    ]
                )
            else:
                append_summary(
                    [
                        "### Oracle Cloud Always Free VM già in avvio",
                        f"- **Istanza:** `{instance_name}` (`{inst.shape}`, stato `{inst.lifecycle_state}`)",
                    ]
                )
            return 0

    ads = identity.list_availability_domains(compartment_id=tenancy_ocid).data
    if not ads:
        print(f"::error::No availability domains returned for region {region}")
        return 1

    user_data_b64 = build_cloud_init(
        repo_url=repo_url,
        worker_webhook_url=worker_webhook_url,
        bridge_shared_secret=bridge_shared_secret,
        timezone=timezone,
    )

    candidates: list[dict[str, Any]] = [
        {"shape": "VM.Standard.A1.Flex", "ocpus": 1.0, "memory_in_gbs": 6.0},
        {"shape": "VM.Standard.E2.1.Micro"},
    ]

    results_summary: list[str] = [f"### Tentativo Oracle Cloud Always Free (`{region}`, {len(ads)} AD)"]

    for ad in ads:
        ad_name = ad.name
        for candidate in candidates:
            shape = candidate["shape"]
            images = compute.list_images(
                compartment_id=compartment_ocid,
                operating_system="Canonical Ubuntu",
                operating_system_version="24.04",
                shape=shape,
                sort_by="TIMECREATED",
                sort_order="DESC",
                limit=1,
            ).data
            if not images:
                msg = f"No Canonical Ubuntu 24.04 image found for shape {shape}"
                print(f"::warning::{msg}")
                results_summary.append(f"- `{ad_name}` / `{shape}`: {msg}")
                continue

            shape_config = None
            if shape == "VM.Standard.A1.Flex":
                shape_config = oci.core.models.LaunchInstanceShapeConfigDetails(
                    ocpus=candidate["ocpus"],
                    memory_in_gbs=candidate["memory_in_gbs"],
                )

            launch_details = oci.core.models.LaunchInstanceDetails(
                availability_domain=ad_name,
                compartment_id=compartment_ocid,
                display_name=instance_name,
                shape=shape,
                shape_config=shape_config,
                source_details=oci.core.models.InstanceSourceViaImageDetails(
                    source_type="image",
                    image_id=images[0].id,
                    boot_volume_size_in_gbs=50,
                ),
                create_vnic_details=oci.core.models.CreateVnicDetails(
                    subnet_id=subnet_ocid,
                    assign_public_ip=True,
                    display_name=f"{instance_name}-vnic",
                ),
                metadata={
                    "ssh_authorized_keys": ssh_public_key,
                    "user_data": user_data_b64,
                },
                freeform_tags={
                    "app": "ecoturni-bot",
                    "managed_by": "github-actions",
                },
            )

            try:
                launched = compute.launch_instance(launch_details).data
            except oci.exceptions.ServiceError as exc:
                err_msg = str(exc.message or "")
                if "out of host capacity" in err_msg.lower():
                    print(f"::notice::{shape} on {ad_name}: Out of host capacity")
                    results_summary.append(f"- `{ad_name}` / `{shape}`: `Out of host capacity`")
                    continue
                if exc.status == 429:
                    print(f"::warning::{shape} on {ad_name}: Rate limited (HTTP 429)")
                    results_summary.append(f"- `{ad_name}` / `{shape}`: `HTTP 429 (rate limited)`")
                    append_summary(results_summary)
                    return 0
                print(f"::error::{shape} launch failed: HTTP {exc.status} {exc.code} - {err_msg}")
                results_summary.append(f"- `{ad_name}` / `{shape}`: errore `HTTP {exc.status} {exc.code}`")
                append_summary(results_summary)
                return 1

            # Wait up to 120s for RUNNING and read public IP
            public_ip = None
            for _ in range(24):
                current = compute.get_instance(launched.id).data
                if current.lifecycle_state == "RUNNING":
                    public_ip = get_instance_public_ip(compute, network, compartment_ocid, launched.id)
                    break
                time.sleep(5)

            lines = [
                "### ✅ VM Oracle Cloud creata!",
                f"- **Shape:** `{shape}`",
                f"- **Region / AD:** `{region}` / `{ad_name}`",
            ]
            if public_ip:
                dashed = public_ip.replace(".", "-")
                bridge_url = f"https://wa-{dashed}.sslip.io"
                lines.append(f"- **IP Pubblico:** `{public_ip}`")
                lines.append(f"- **URL Caddy HTTPS (`WHATSAPP_BRIDGE_URL`):** `{bridge_url}`")
                lines.append(
                    f"- **Prossimo passo:** imposta `WHATSAPP_BRIDGE_URL={bridge_url}` nei GitHub Secrets, "
                    "lancia `Deploy Cloudflare Worker`, poi invia `/wa` in chat privata Telegram al bot "
                    "per aprire `/admin/whatsapp` ed effettuare il pairing (QR SVG o codice 8 cifre, zero log)."
                )
            else:
                lines.append("- **Nota:** VM avviata ma IP pubblico non ancora assegnato; controlla nella Console OCI.")
            append_summary(lines)
            return 0

    results_summary.append("\nNessuna capacità Always Free disponibile al momento; il prossimo check girerà automaticamente.")
    append_summary(results_summary)
    return 0


if __name__ == "__main__":
    sys.exit(main())
