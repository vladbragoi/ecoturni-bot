# EcoTurni AI Bot

Assistente condominiale **Zero-Admin** per la gestione automatizzata dei turni dei bidoni e della raccolta differenziata, progettato per girare al **100% nel Cloud gratuito** con **WhatsApp completamente intercambiabile**.

---

## Architettura

```text
[WhatsApp Gruppi/DM] <──> [Go whatsmeow Bridge (~35 MB RAM)] ──(HMAC)──┐
[Telegram Gruppi/DM] <──────────────────────── (Webhook HTTPS) ────────┼──> [Cloudflare Worker (Hono + Cron)]
[Web Calendar + iCal (.ics)] <──────────────── (HTTPS Pubblico) ───────┘      ├── D1 SQLite (Multi-Condominio)
                                                                              ├── Motore Calendario Deterministico
                                                                              ├── Censimento Ibrido & Nuclei Familiari
                                                                              ├── Scambio Turni Atomico
                                                                              └── LLM Router (Gemini Free <-> OpenRouter Free)
```

### Punti di forza
- **100% Cloud Gratuito (nessuna carta di credito per il Cervello):** Cloudflare Workers + Cloudflare D1 SQLite + Cron Triggers (ogni 15 minuti).
- **WhatsApp completamente intercambiabile:** il Cervello parla un protocollo JSON firmato `HMAC-SHA256` indipendente dal canale (`ChannelAdapter`). Include gia:
  1. **Go WhatsApp Bridge** (`whatsapp-bridge/`, binario statico pure-Go `whatsmeow` da ~35 MB RAM, ideale per GCP `e2-micro` Always Free, Oracle Cloud Always Free, Raspberry Pi o Home Assistant).
  2. **Adapter Telegram Nativo Serverless** (zero VM esterna richiesta — ottimo per test immediati o condomini su Telegram).
- **Zero-Admin & Censimento Automatico con Nuclei Familiari:**
  - Appena aggiunto a un gruppo, il bot legge i partecipanti, annuncia il censimento e contatta i membri in modo **ibrido** (DM scaglionati anti-spam + risposta diretta nel gruppo con `@menzione`).
  - Coppie e famiglie vengono raggruppate nello stesso **Nucleo Familiare** (`households`) -> **1 solo turno a rotazione** per appartamento. Proprietari non residenti o esentati vengono esclusi automaticamente.
- **Calendario Comunale Deterministico + AI Multimodale:**
  - Qualsiasi membro invia **foto o PDF del volantino del Comune** (o scrive giorni e frazioni).
  - L'LLM estrae regole settimanali/bisettimanali (settimane ISO pari/dispari), festivita e regolamento locale; dopo `/confermo`, il **motore deterministico** genera tutti i turni (zero allucinazioni sulle date).
- **AI Mirata (Privacy & Costo €0):** nei gruppi l'AI si attiva **solo su `@menzione`, risposta al bot o comandi `/`** — le normali chiacchiere di condominio vengono ignorate gia sul bridge.
- **Vista Web Stampabile (PDF) + Feed iCal (`.ics`):** ogni condominio riceve un link pubblico read-only (`/c/<token>`) senza esporre numeri di telefono, con stampa PDF dal browser e abbonamento diretto su Google/Apple Calendar.

---

## Setup Rapido (100% Gratuito)

> **Deploy Diretto & IaC (OpenTofu / Terraform + GitHub Actions CD):** per provisionare D1, Tunnel Zero-Trust, VM gratuita GCP `e2-micro` e deployare in **1 solo comando** (`bash scripts/deploy.sh`), consulta [INFRA_AND_DEPLOY.md](INFRA_AND_DEPLOY.md).

### 1. Deploy del Cervello su Cloudflare Workers (Free Tier)

```bash
# Metodo automatico (OpenTofu/Terraform + D1 + Segreti + Worker):
cp infra/cloudflare/terraform.tfvars.example infra/cloudflare/terraform.tfvars
export CLOUDFLARE_API_TOKEN="..."
export GEMINI_API_KEY="..."
bash scripts/deploy.sh
```

Oppure manualmente con Wrangler:
```bash
cd worker
npm install

# Crea il database D1 gratuito e copia il database_id in wrangler.jsonc
npx wrangler d1 create ecoturni-db
npx wrangler d1 migrations apply ecoturni-db --remote

# Imposta i segreti (almeno una chiave LLM gratuita: Gemini AI Studio o OpenRouter)
npx wrangler secret put GEMINI_API_KEY
# Opzionale fallback OpenRouter Free:
npx wrangler secret put OPENROUTER_API_KEY

# Segreto condiviso HMAC-SHA256 per il WhatsApp Bridge (es. `openssl rand -hex 32`)
npx wrangler secret put BRIDGE_SHARED_SECRET
npx wrangler secret put WHATSAPP_BRIDGE_URL

# Opzionale: canale Telegram nativo 100% serverless
# npx wrangler secret put TELEGRAM_BOT_TOKEN
# npx wrangler secret put TELEGRAM_WEBHOOK_SECRET

# Deploy su Cloudflare Workers
npm run deploy
```

Aggiorna `PUBLIC_BASE_URL` in `worker/wrangler.jsonc` con l'URL del tuo Worker (es. `https://ecoturni-bot.<tuo-account>.workers.dev`).

### 2. Avvio del WhatsApp Bridge in Go (VM Always Free / Docker / Raspberry Pi)

```bash
cd whatsapp-bridge
cp .env.example .env
# Imposta WORKER_WEBHOOK_URL, BRIDGE_SHARED_SECRET (e opzionale CLOUDFLARE_TUNNEL_TOKEN)
docker compose --profile tunnel up -d   # oppure `docker compose up -d` senza tunnel
docker compose logs -f
```

Per collegare WhatsApp in sicurezza (zero QR nei log), invia `/wa` in chat privata Telegram da un account amministratore e apri il link monouso `/admin/whatsapp` (QR SVG isolato o codice 8 cifre).

---

## Comandi e Interazioni nel Gruppo

| Azione / Comando | Descrizione |
|---|---|
| *Aggiunta al gruppo* o `/inizia` | Avvia il censimento automatico dei membri (annuncio + DM scaglionati) |
| `@Bot io e Giulia stiamo insieme, i turni li faccio io` | Registra coppia/famiglia come **1 solo nucleo** |
| `@Bot non partecipo` | Esenta il membro dalla rotazione |
| `@Bot` + *Foto/PDF calendario del Comune* | Estrae giorni, bidoni, bisettimanali e festività |
| `/confermo` / `/annulla` | Conferma o annulla modifiche in attesa (scadenza 30 minuti) |
| `/oggi` / `/prossimi` / `/mio` | Turni di oggi, prossimi 10 o il tuo prossimo turno |
| `/calendario` | Link firmato pagina Web stampabile PDF + feed `.ics` (solo gruppo) |
| `/dove <oggetto o via>` o *Foto rifiuto + `@Bot`* | Assistente AI differenziata & stradario porta a porta |
| `/regolamento [completo]` | Sintesi (default) o testo integrale del regolamento comunale |
| `/scambio [nome]` o `@Bot settimana prossima sono via` | Propone e conferma scambio turno atomico tra settimane diverse |
| `/fatto` | Segna il turno di oggi (o della sera prima dalle 16:00) come completato |
| `/nuclei [aggiungi|rimuovi <nome>]` | Stato censimento e gestione nuclei (inclusi condomini fuori gruppo) |
| `/promemoria HH:MM` | Configura l'orario del promemoria giornaliero del gruppo |
| `/comune <Nome|reset>` *(in DM)* | Imposta o cambia il comune personale per dubbi differenziata in privato |
| `/riepilogo [anno]` | Riepilogo annuale personale (o aggregato nel gruppo) |
| `/wa` / `/admin` *(solo admin in DM)* | Link monouso per pairing WhatsApp (zero QR nei log) o dashboard analytics anonima |
| `/silenzioso` / `/attiva` / `/muta` *(solo admin)* | Ingresso silenzioso (link WhatsApp o finestra Telegram), import calendario in DM e modalità muta totale |

---

## Documentazione

- [docs/ENGINEERING_STANDARDS.md](docs/ENGINEERING_STANDARDS.md) — Standard di buona programmazione, regole audit 6 specialisti, catalogo plugin/MCP e protocollo di verifica a 6 gate (vedi anche [AGENTS.md](AGENTS.md) e la skill [`.agents/skills/ecoturni-verify-release/SKILL.md`](.agents/skills/ecoturni-verify-release/SKILL.md)).
- [docs/AMIA_PROPOSAL.md](docs/AMIA_PROPOSAL.md) — Proposta strategica, commerciale e marketing di alto livello per **AMIA Verona**.
- [docs/amia-presentation-deck.html](docs/amia-presentation-deck.html) — Presentazione esecutiva interattiva offline (10 slide, zero CDN, esportabile in PDF 16:9) per l'incontro con **AMIA Verona**.
- [docs/ARCHITECTURE_EXECUTIVE.md](docs/ARCHITECTURE_EXECUTIVE.md) — Architettura di alto livello, GDPR, sicurezza e roadmap Enterprise per IT & DPO AMIA.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Architettura tecnica dettagliata, flussi dati, modello di sicurezza (HMAC v2, isolamento multi-tenant, CSP) e circuit breaker LLM.
- [docs/USER_GUIDE.md](docs/USER_GUIDE.md) — Guida completa in italiano per residenti e amministratori.
- [docs/OPERATIONS_RUNBOOK.md](docs/OPERATIONS_RUNBOOK.md) — Runbook operativo: rotazione segreti, migrazione state OpenTofu remoto e rebuild/deploy del bridge Go su GCP/OCI.
- [INFRA_AND_DEPLOY.md](INFRA_AND_DEPLOY.md) — Infrastruttura OpenTofu/Terraform Free Tier e pipeline CI/CD.

---

## Sviluppo e Test

```bash
# Test, typecheck & verifica migrazioni D1 locali (Cloudflare Worker)
cd worker
npm run typecheck
npm test
npx wrangler d1 migrations apply ecoturni-db --local

# Vet, race tests & build statico (Go WhatsApp Bridge)
cd ../whatsapp-bridge
go vet ./...
go test -race -v ./...
CGO_ENABLED=0 go build -o /tmp/ecoturni-bridge .
```

## Licenza

MIT License.
