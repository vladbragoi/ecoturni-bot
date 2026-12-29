#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# EcoTurni Go WhatsApp Bridge - 1-Command Setup for Oracle Cloud Always Free VM
# Supports Ubuntu 22.04/24.04 on VM.Standard.E2.1.Micro (AMD 1 GB) or A1.Flex (ARM).
#
# Usage (interactive):
#   curl -fsSL https://raw.githubusercontent.com/vladbragoi/ecoturni-bot/main/scripts/setup-oci-whatsapp-bridge.sh | sudo bash
#
# Usage (non-interactive via env vars):
#   sudo WORKER_WEBHOOK_URL="https://ecoturni-bot.<subdominio>.workers.dev" \
#        EXPOSURE_MODE="caddy" \
#        bash scripts/setup-oci-whatsapp-bridge.sh
# -----------------------------------------------------------------------------
set -euo pipefail

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "[setup] Per favore esegui questo script con sudo (es. sudo bash $0)."
  exit 1
fi

REPO_URL="${REPO_URL:-https://github.com/vladbragoi/ecoturni-bot.git}"
APP_DIR="${APP_DIR:-/opt/ecoturni-bot}"
TZ="${TZ:-Europe/Rome}"
WORKER_WEBHOOK_URL="${WORKER_WEBHOOK_URL:-}"
BRIDGE_SHARED_SECRET="${BRIDGE_SHARED_SECRET:-}"
EXPOSURE_MODE="${EXPOSURE_MODE:-}"
BRIDGE_DOMAIN="${BRIDGE_DOMAIN:-}"
CLOUDFLARE_TUNNEL_TOKEN="${CLOUDFLARE_TUNNEL_TOKEN:-}"

export DEBIAN_FRONTEND=noninteractive

echo "[setup] 1/5: Preparazione sistema (swap su VM 1 GB + dipendenze)..."
MEM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
if [ "$MEM_MB" -lt 2048 ] && ! swapon --show | grep -q '/swapfile'; then
  if [ ! -f /swapfile ]; then
    fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
    chmod 600 /swapfile
    mkswap /swapfile
  fi
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo "[setup] Swap da 2 GB attivata per evitare OOM durante la build Go."
fi

apt-get update -y
apt-get install -y ca-certificates curl git openssl

echo "[setup] 2/5: Installazione Docker + Compose plugin (repository ufficiale firmato)..."
if ! command -v docker >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  ARCH="$(dpkg --print-architecture)"
  CODENAME="$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")"
  echo "deb [arch=${ARCH} signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${CODENAME} stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
fi

echo "[setup] 3/5: Download/aggiornamento repository EcoTurni..."
if [ ! -d "$APP_DIR/.git" ]; then
  git clone "$REPO_URL" "$APP_DIR"
else
  git -C "$APP_DIR" pull --ff-only
fi

echo "[setup] 4/5: Configurazione bridge..."
if [ -z "$WORKER_WEBHOOK_URL" ] && [ -r /dev/tty ]; then
  read -r -p "URL pubblico Cloudflare Worker (es. https://ecoturni-bot.tuosub.workers.dev): " WORKER_WEBHOOK_URL </dev/tty
fi
WORKER_WEBHOOK_URL="${WORKER_WEBHOOK_URL%/}"
if [ -z "$WORKER_WEBHOOK_URL" ]; then
  echo "[setup] ERRORE: WORKER_WEBHOOK_URL è obbligatorio."
  exit 1
fi

if [ -z "$EXPOSURE_MODE" ] && [ -r /dev/tty ]; then
  echo ""
  echo "Modalità di esposizione HTTPS:"
  echo "  1) caddy        - HTTPS automatico gratis con Let's Encrypt (wa-<ip>.sslip.io o dominio custom) [Consigliata su OCI]"
  echo "  2) tunnel       - Cloudflare Named Tunnel (zero porte aperte, richiede CLOUDFLARE_TUNNEL_TOKEN)"
  echo "  3) quick-tunnel - URL temporaneo trycloudflare.com (test rapido, zero porte aperte)"
  read -r -p "Scegli [1/2/3] (default 1): " MODE_CHOICE </dev/tty
  case "${MODE_CHOICE:-1}" in
    2) EXPOSURE_MODE="tunnel" ;;
    3) EXPOSURE_MODE="quick-tunnel" ;;
    *) EXPOSURE_MODE="caddy" ;;
  esac
fi
EXPOSURE_MODE="${EXPOSURE_MODE:-caddy}"

if [ "$EXPOSURE_MODE" = "caddy" ]; then
  PUBLIC_IP="$(curl -fsS https://api.ipify.org || true)"
  if [ -z "$BRIDGE_DOMAIN" ] && [ -n "$PUBLIC_IP" ]; then
    DEFAULT_DOMAIN="wa-${PUBLIC_IP//./-}.sslip.io"
    if [ -r /dev/tty ]; then
      read -r -p "Dominio per HTTPS Caddy (invio per usare ${DEFAULT_DOMAIN}): " INPUT_DOMAIN </dev/tty
      BRIDGE_DOMAIN="${INPUT_DOMAIN:-$DEFAULT_DOMAIN}"
    else
      BRIDGE_DOMAIN="$DEFAULT_DOMAIN"
    fi
  fi
  if [ -z "$BRIDGE_DOMAIN" ]; then
    echo "[setup] ERRORE: impossibile rilevare l'IP pubblico; specifica BRIDGE_DOMAIN."
    exit 1
  fi
  # Open TCP 80/443 in local iptables before the first REJECT rule (dynamic index)
  if command -v iptables >/dev/null 2>&1; then
    REJECT_LINE="$(iptables -L INPUT --line-numbers -n | awk '/REJECT/ {print $1; exit}' || true)"
    INSERT_POS="${REJECT_LINE:-1}"
    for port in 80 443; do
      if ! iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null; then
        iptables -I INPUT "$INSERT_POS" -m state --state NEW -p tcp --dport "$port" -j ACCEPT 2>/dev/null || \
          iptables -I INPUT 1 -p tcp --dport "$port" -j ACCEPT
      fi
    done
    if command -v netfilter-persistent >/dev/null 2>&1; then
      netfilter-persistent save || true
    fi
  fi
elif [ "$EXPOSURE_MODE" = "tunnel" ]; then
  if [ -z "$CLOUDFLARE_TUNNEL_TOKEN" ] && [ -r /dev/tty ]; then
    read -r -s -p "Inserisci CLOUDFLARE_TUNNEL_TOKEN: " CLOUDFLARE_TUNNEL_TOKEN </dev/tty
    echo ""
  fi
  if [ -z "$CLOUDFLARE_TUNNEL_TOKEN" ]; then
    echo "[setup] ERRORE: CLOUDFLARE_TUNNEL_TOKEN è obbligatorio per EXPOSURE_MODE=tunnel."
    exit 1
  fi
fi

GENERATED_SECRET=false
if [ -z "$BRIDGE_SHARED_SECRET" ]; then
  if [ -f "$APP_DIR/whatsapp-bridge/.env" ]; then
    EXISTING_SECRET="$(awk -F= '/^BRIDGE_SHARED_SECRET=/ {print substr($0, index($0,$2))}' "$APP_DIR/whatsapp-bridge/.env" || true)"
    if [ -n "$EXISTING_SECRET" ]; then
      BRIDGE_SHARED_SECRET="$EXISTING_SECRET"
    fi
  fi
fi
if [ -z "$BRIDGE_SHARED_SECRET" ]; then
  BRIDGE_SHARED_SECRET="$(openssl rand -hex 32)"
  GENERATED_SECRET=true
fi

cd "$APP_DIR/whatsapp-bridge"
mkdir -p data
chown -R 10001:10001 data 2>/dev/null || true
cat > .env <<EOF
LISTEN_ADDR=:8090
DATA_DIR=/data
TZ=${TZ}
WORKER_WEBHOOK_URL=${WORKER_WEBHOOK_URL}
BRIDGE_SHARED_SECRET=${BRIDGE_SHARED_SECRET}
BRIDGE_DOMAIN=${BRIDGE_DOMAIN}
CLOUDFLARE_TUNNEL_TOKEN=${CLOUDFLARE_TUNNEL_TOKEN}
EOF
chmod 600 .env

echo "[setup] 5/5: Avvio container Docker (profilo: ${EXPOSURE_MODE})..."
docker compose --profile "$EXPOSURE_MODE" up -d --build

echo ""
echo "=================================================================="
echo " ✅ EcoTurni WhatsApp Bridge avviato!"
echo "=================================================================="
if [ "$EXPOSURE_MODE" = "caddy" ]; then
  echo " 🌐 WHATSAPP_BRIDGE_URL : https://${BRIDGE_DOMAIN}"
  echo "    (Ricorda di aprire TCP 80 e 443 nella Security List della VCN su Oracle Cloud!)"
elif [ "$EXPOSURE_MODE" = "quick-tunnel" ]; then
  sleep 4
  QUICK_URL="$(docker logs ecoturni-cloudflared-quick 2>&1 | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -n 1 || true)"
  echo " 🌐 WHATSAPP_BRIDGE_URL : ${QUICK_URL:-controlla con: sudo docker logs ecoturni-cloudflared-quick}"
else
  echo " 🌐 WHATSAPP_BRIDGE_URL : <hostname configurato nel tuo Cloudflare Tunnel>"
fi

if [ "$GENERATED_SECRET" = true ]; then
  echo " 🔐 BRIDGE_SHARED_SECRET: generato e salvato in ${APP_DIR}/whatsapp-bridge/.env"
  echo "    Copialo in GitHub Secrets con:"
  echo "    sudo awk -F= '/^BRIDGE_SHARED_SECRET=/{print \$2}' ${APP_DIR}/whatsapp-bridge/.env"
fi

echo ""
echo " 📱 Per collegare WhatsApp la prima volta (zero QR nei log):"
echo "    Invia /wa in chat privata Telegram al bot da un account admin"
echo "    e apri il link monouso /admin/whatsapp (QR SVG o codice 8 cifre)."
echo "=================================================================="
