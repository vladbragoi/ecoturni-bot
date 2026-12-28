# Infrastruttura (OpenTofu / Terraform) e Deploy Diretto

Questo progetto gestisce l'intera infrastruttura **100% Free Tier** come codice (compatibile sia con **OpenTofu >= 1.8** sia con **Terraform >= 1.8**) e automatizza il deploy diretto del Worker Cloudflare e delle migrazioni D1.

---

## Struttura IaC & Deploy

| Percorso | Cosa fa |
|---|---|
| `infra/cloudflare/` | Provisiona su Cloudflare Free Tier: **D1 SQLite (`weur`)**, segreti **HMAC-SHA256**, opzionale **Cloudflare Tunnel + DNS CNAME** per il bridge WhatsApp e opzionale **Custom Domain** per il Worker (Cloudflare Provider v5). |
| `infra/oci-free-vm/` | Provisiona una VM **Oracle Cloud Always Free in Europa (`eu-milan-1` / `eu-frankfurt-1`, `E2.1.Micro` o `A1.Flex`)** con swap, Docker, Go WhatsApp Bridge e HTTPS automatico (Caddy + `sslip.io` / dominio custom, Cloudflare Named Tunnel o Quick Tunnel). |
| `scripts/setup-oci-whatsapp-bridge.sh` | Script **1-comando** per configurare rapidamente il Go WhatsApp Bridge su una VM Ubuntu Always Free creata dalla Console Web Oracle Cloud. |
| `infra/gcp-free-vm/` | Provisiona opzionalmente una VM **Google Cloud Always Free (`e2-micro`, 30 GB Standard Disk, regione US idonea)** con Docker, Go WhatsApp Bridge e `cloudflared` gia configurati via startup script (zero porte aperte in ingresso). |
| `scripts/deploy.sh` | Script di **deploy diretto in 1 comando**: applica OpenTofu/Terraform, legge `d1_database_id`, esegue i test, applica le migrazioni D1 remote, carica i segreti su Wrangler, pubblica il Worker e verifica `GET /health`. |
| `.github/workflows/deploy.yml` | **CD automatico su GitHub Actions**: ad ogni push su `main` applica migrazioni D1 e pubblica il Worker (con opzione manuale `workflow_dispatch` per eseguire anche `tofu apply`). |

---

## 1. Deploy Diretto in 1 Comando (Locale)

### Prerequisiti
- Account gratuito [Cloudflare](https://dash.cloudflare.com/) (nessuna carta richiesta per Workers + D1 Free).
- **Cloudflare API Token** con permessi:
  - `Account -> Workers Scripts: Edit`
  - `Account -> D1: Edit`
  - `Account -> Account Settings: Read`
  - *(Solo se usi Tunnel / dominio custom)* `Account -> Cloudflare Tunnel: Edit`, `Zone -> DNS: Edit`
- Chiave gratuita LLM: [Google AI Studio (`GEMINI_API_KEY`)](https://aistudio.google.com/apikey) e/o [OpenRouter (`OPENROUTER_API_KEY`)](https://openrouter.ai/keys).
- [OpenTofu](https://opentofu.org/) (`tofu`) oppure `terraform`, più Node.js 22.

### Comandi

```bash
# 1. Configura le variabili Cloudflare (file locale ignorato da Git)
cp infra/cloudflare/terraform.tfvars.example infra/cloudflare/terraform.tfvars
nano infra/cloudflare/terraform.tfvars   # inserisci il tuo cloudflare_account_id

# 2. Esporta i token e lancia il deploy diretto completo
export CLOUDFLARE_API_TOKEN="il-tuo-cloudflare-api-token"
export GEMINI_API_KEY="la-tua-gemini-api-key"
# Opzionale:
# export OPENROUTER_API_KEY="la-tua-openrouter-key"
# export TELEGRAM_BOT_TOKEN="il-tuo-bot-token"

bash scripts/deploy.sh
```

Per i deploy successivi di solo codice (senza rieseguire OpenTofu):
```bash
export D1_DATABASE_ID="$(tofu -chdir=infra/cloudflare output -raw d1_database_id)"
bash scripts/deploy.sh --skip-infra
```

---

## 2. Deploy Automatico via GitHub Actions (CD)

Imposta nei **Repository Secrets** di GitHub (`Settings > Secrets and variables > Actions`):

| Secret / Variable | Tipo | Obbligatorio | Descrizione |
|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Secret | Si | Token API Cloudflare (permessi sopra) |
| `CLOUDFLARE_ACCOUNT_ID` | Secret | Si | Account ID Cloudflare |
| `D1_DATABASE_ID` | Secret | Si* | UUID del DB D1 (*creato automaticamente se lanci `workflow_dispatch` con `apply_opentofu=true`) |
| `GEMINI_API_KEY` | Secret | Consigliato | Chiave gratuita Gemini API |
| `OPENROUTER_API_KEY` | Secret | Opzionale | Fallback OpenRouter Free |
| `BRIDGE_SHARED_SECRET` | Secret | Se usi WhatsApp | Segreto HMAC condiviso col Go Bridge |
| `WHATSAPP_BRIDGE_URL` | Secret | Se usi WhatsApp | URL HTTPS del Go Bridge (es. `https://wa-bridge.tuodominio.it`) |
| `TELEGRAM_BOT_TOKEN` | Secret | Opzionale | Per il canale Telegram nativo serverless |
| `TELEGRAM_WEBHOOK_SECRET` | Secret | Opzionale | Secret token webhook Telegram |
| `PUBLIC_BASE_URL` | Variable | Consigliato | URL pubblico del Worker (es. `https://ecoturni-bot.<subdominio>.workers.dev`) |

Una volta configurati, ogni `git push` su `main` che modifica `worker/` aggiornerà automaticamente D1 e il Worker in produzione.

---

## 3. VM Gratuita in Europa per il Go WhatsApp Bridge (Consigliata — Oracle Cloud Always Free)

### Opzione 3A: Console Web OCI + script 1-comando (più veloce)
1. Su Oracle Cloud crea una VM Always Free **Ubuntu 24.04** (`VM.Standard.E2.1.Micro` 1 GB RAM oppure `VM.Standard.A1.Flex` ARM) in `eu-milan-1` o `eu-frankfurt-1`.
2. Se scegli la modalità HTTPS `caddy` (senza dominio né Cloudflare Tunnel), apri **TCP 80** e **TCP 443** nelle *Ingress Rules* della Security List della VCN.
3. Collegati via SSH alla VM e lancia:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/vladbragoi/ecoturni-bot/main/scripts/setup-oci-whatsapp-bridge.sh | sudo bash
   ```
   Lo script crea automaticamente 2 GB di swap (sulle VM da 1 GB), installa Docker, clona il repository, genera un `BRIDGE_SHARED_SECRET` sicuro se non fornito, configura HTTPS (`caddy` con `wa-<ip>.sslip.io` Let's Encrypt gratis, `tunnel` oppure `quick-tunnel`) e avvia il bridge.
4. Scansiona il QR code una volta dai log:
   ```bash
   sudo docker logs -f ecoturni-whatsapp-bridge
   ```
5. Imposta nei **Repository Secrets** di GitHub `WHATSAPP_BRIDGE_URL` e `BRIDGE_SHARED_SECRET` e lancia un deploy del Worker (`workflow_dispatch` su `Deploy Cloudflare Worker`).

### Opzione 3B: Provisioning automatico con OpenTofu / Terraform
```bash
cp infra/oci-free-vm/terraform.tfvars.example infra/oci-free-vm/terraform.tfvars
nano infra/oci-free-vm/terraform.tfvars

tofu -chdir=infra/oci-free-vm init
tofu -chdir=infra/oci-free-vm apply

# Mostra URL suggerito e comando per scansionare il QR code:
tofu -chdir=infra/oci-free-vm output
```

---

## 4. VM Gratuita Alternativa per il Go WhatsApp Bridge (GCP Always Free)

Se vuoi far girare il bridge WhatsApp in Cloud a **€0/mese** invece che su Raspberry Pi / Home Assistant:

```bash
# Recupera i segreti generati da Cloudflare IaC
export BRIDGE_SECRET="$(tofu -chdir=infra/cloudflare output -raw bridge_shared_secret)"
export TUNNEL_TOKEN="$(tofu -chdir=infra/cloudflare output -raw whatsapp_tunnel_token)"

# Configura la VM Always Free (us-west1, e2-micro, 30 GB Standard Disk)
cp infra/gcp-free-vm/terraform.tfvars.example infra/gcp-free-vm/terraform.tfvars
nano infra/gcp-free-vm/terraform.tfvars

gcloud auth application-default login
tofu -chdir=infra/gcp-free-vm init
tofu -chdir=infra/gcp-free-vm apply

# Apri i log della VM per scansionare il QR code di WhatsApp la prima volta:
eval "$(tofu -chdir=infra/gcp-free-vm output -raw ssh_command)"
```

> **Sicurezza Zero-Porte:** attivando `enable_whatsapp_tunnel = true` in `infra/cloudflare/`, la VM apre solo connessioni in uscita tramite `cloudflared` — non serve aprire porte HTTP/HTTPS sul firewall né gestire certificati TLS manualmente.
