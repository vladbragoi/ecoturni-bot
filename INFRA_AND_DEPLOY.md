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
| `BRIDGE_SHARED_SECRET` | Secret | Se usi WhatsApp | Segreto HMAC condiviso col Go Bridge (v1/v2) |
| `BRIDGE_REQUIRE_V2_HMAC` | Secret | Opzionale | Imposta `"true"` dopo aver aggiornato il Go Bridge al binario con firma canonica v2 |
| `WHATSAPP_BRIDGE_URL` | Secret | Se usi WhatsApp | URL HTTPS del Go Bridge (es. `https://wa-bridge.tuodominio.it`) |
| `TELEGRAM_BOT_TOKEN` | Secret | Opzionale | Per il canale Telegram nativo serverless |
| `TELEGRAM_WEBHOOK_SECRET` | Secret | Consigliato | Obbligatorio (fail-closed) per `/webhook/telegram` |
| `CALENDAR_SIGNING_SECRET` | Secret | Consigliato | Firma URL `/c/<token>` e `.ics` (altrimenti derivata via domain separation) |
| `ANALYTICS_SALT` | Secret | Consigliato | Salt stabile per pseudo-anonimizzazione analytics |
| `ADMIN_SESSION_SECRET` | Secret | Consigliato | Firma sessioni admin (altrimenti derivata via domain separation) |
| `ADMIN_TELEGRAM_USER_IDS` | Secret | Consigliato | ID immutabili Telegram degli admin abilitati a `/admin` e `/wa` |
| `PUBLIC_BASE_URL` | Variable | Consigliato | URL pubblico del Worker (es. `https://ecoturni-bot.<subdominio>.workers.dev`) |

Una volta configurati, ogni `git push` su `main` che modifica `worker/` aggiornerà automaticamente D1 e il Worker in produzione.

---

## 3. VM Gratuita in Europa per il Go WhatsApp Bridge (Oracle Cloud Always Free)

### Opzione 3A: Console Web OCI + script 1-comando (più veloce)
1. Su Oracle Cloud crea una VM Always Free **Ubuntu 24.04** (`VM.Standard.E2.1.Micro` 1 GB RAM oppure `VM.Standard.A1.Flex` ARM) in `eu-milan-1` o `eu-frankfurt-1`.
2. Se scegli la modalità HTTPS `caddy` (senza dominio né Cloudflare Tunnel), apri **TCP 80** e **TCP 443** nelle *Ingress Rules* della Security List della VCN.
3. Collegati via SSH alla VM e lancia:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/vladbragoi/ecoturni-bot/main/scripts/setup-oci-whatsapp-bridge.sh | sudo bash
   ```
   Lo script crea automaticamente 2 GB di swap (sulle VM da 1 GB), installa Docker dal repository ufficiale firmato, clona il repository, configura HTTPS (`caddy`, `tunnel` o `quick-tunnel`) e avvia il container non-root (`10001:10001`, `read_only`, `cap_drop: ALL`).
4. Effettua il pairing **senza mostrare QR code nei log**: invia `/wa` in chat privata Telegram al bot (da un account amministratore) e apri il link monouso `/admin/whatsapp` (QR SVG isolato o codice 8 cifre).
5. Imposta nei **Repository Secrets** di GitHub `WHATSAPP_BRIDGE_URL` e `BRIDGE_SHARED_SECRET` e lancia un deploy del Worker (`workflow_dispatch` su `Deploy Cloudflare Worker`).

### Opzione 3B: Provisioning automatico con OpenTofu / Terraform
```bash
cp infra/oci-free-vm/terraform.tfvars.example infra/oci-free-vm/terraform.tfvars
nano infra/oci-free-vm/terraform.tfvars

tofu -chdir=infra/oci-free-vm init
tofu -chdir=infra/oci-free-vm apply
tofu -chdir=infra/oci-free-vm output
```

> **Migrazione `terraform.tfstate` locale a backend remoto:** se disponi di un file locale non tracciato `infra/oci-free-vm/terraform.tfstate` (che contiene stato VCN/subnet OCI reale), **non eliminarlo**. Configura un blocco `backend "s3"` (compatibile Cloudflare R2 Free Tier 10 GB o OCI Object Storage) e migra in sicurezza con `tofu -chdir=infra/oci-free-vm init -migrate-state`. Vedi [docs/OPERATIONS_RUNBOOK.md](docs/OPERATIONS_RUNBOOK.md).

---

## 4. VM Gratuita Alternativa per il Go WhatsApp Bridge (GCP Always Free)

```bash
export BRIDGE_SECRET="$(tofu -chdir=infra/cloudflare output -raw bridge_shared_secret)"
export TUNNEL_TOKEN="$(tofu -chdir=infra/cloudflare output -raw whatsapp_tunnel_token)"

cp infra/gcp-free-vm/terraform.tfvars.example infra/gcp-free-vm/terraform.tfvars
nano infra/gcp-free-vm/terraform.tfvars

gcloud auth application-default login
tofu -chdir=infra/gcp-free-vm init
tofu -chdir=infra/gcp-free-vm apply
```

> **Sicurezza Zero-Porte:** attivando `enable_whatsapp_tunnel = true` in `infra/cloudflare/`, la VM apre solo connessioni in uscita tramite `cloudflared` (`TUNNEL_TOKEN` passato via ambiente, non visibile in `ps`) — nessuna porta HTTP/HTTPS aperta sul firewall.
