# EcoTurni per AMIA — Architettura di Alto Livello (IT, Security & DPO)

> *Panoramica architetturale, modello di sicurezza, privacy-by-design e percorso di industrializzazione da prototipo Free-Tier a piattaforma Enterprise per AMIA Verona.*

---

## 1. Sintesi Architetturale

EcoTurni è progettato come piattaforma **serverless edge multi-tenant**, ad alta resilienza e basso impatto infrastrutturale (Green IT). La logica di business è completamente separata dai canali di messaggistica (`ChannelAdapter`), dal motore AI (`FreeLLMRouter`) e dallo strato dati (SQL relazionale con migrazioni versionate).

```mermaid
flowchart LR
  subgraph CH["Canali di Accesso (Intercambiabili)"]
    WA["WhatsApp (Pilota: Go Bridge / Prod: Meta Cloud API)"]
    TG["Telegram (Webhook Serverless)"]
    WEB["Web / PDF Stampabile + iCal (.ics)"]
  end

  subgraph EDGE["Edge Core Serverless (Cloudflare Workers)"]
    SEC["Security Gate (HMAC v2, CSRF, Fail-Closed, Dedup)"]
    ORCH["Orchestratore Multi-Tenant & Privacy Scrubber"]
    DET["Motore Deterministico (Turni, Scambi, RFC 5545)"]
    AI["AI Router Resiliente (Circuit Breaker & Fallback)"]
  end

  subgraph DATA["Dati & Osservabilita (D1 SQLite - weur)"]
    DB["Tabelle Dominio Isolate per Gruppo"]
    KB["Base Conoscenza AMIA Verificata (is_verified=1, 755 voci)"]
    AN["Analytics Pseudo-Anonime (Zero-PII & Rollup)"]
  end

  WA -->|"HMAC-SHA256 v2"| SEC
  TG -->|"Webhook Secret"| SEC
  WEB -->|"URL firmati / Magic Link"| SEC
  SEC --> ORCH
  ORCH --> DET
  ORCH --> AI
  DET --> DB
  ORCH --> KB
  AI -->|"Solo dati pubblici verificati + framing XML"| KB
  ORCH --> AN
```

---

## 2. I 5 Pilastri Tecnologici

### 2.1 Disaccoppiamento Totale dei Canali (`ChannelAdapter`)
Il cuore applicativo comunica esclusivamente tramite un contratto JSON tipizzato e firmato, indipendente dal canale:
- **Prototipo attuale (costo €0):** Telegram nativo serverless + bridge Go statico pure-Go (`whatsmeow`, container ~35–128 MB RAM).
- **Produzione Enterprise AMIA:** sostituzione dell'adapter WhatsApp con le **WhatsApp Business Cloud API ufficiali di Meta** (con template approvati e SLA Meta), **senza riscrivere** orchestratore, calendario, base conoscenza o analytics.

### 2.2 AI Governata + Motore Deterministico (Zero Allucinazioni)
- **Date, rotazioni e scambi 100% deterministici:** nessun LLM decide chi è di turno o modifica il calendario. I turni vengono generati algoritmicamente e pubblicati in formato standard **RFC 5545 (`.ics`)** con line folding UTF-8 a 75 ottetti e promemoria serale (`VALARM -PT12H`).
- **Grounding verificato:** le risposte sulla raccolta differenziata si basano su regolamenti pubblici protetti dal flag `is_verified = 1` (le conferme di un singolo gruppo condominiale non possono sovrascrivere la conoscenza ufficiale globale) e su uno stradario indicizzato con ricerca *exact-first* (**755 voci AMIA Verona** già caricate (693 vie/HUB + 62 località su 1ª–8ª Circoscrizione)).
- **Difesa da prompt injection:** tutti i dati esterni/utente (`<regulation_data>`, `<street_directory>`, `<user_query>`) vengono incapsulati in delimitatori XML separati dalle istruzioni di sistema, con estrazione JSON validata da schema rigoroso.
- **Resilienza multi-provider:** `FreeLLMRouter` gestisce fallback automatico tra provider AI con **circuit breaker a TTL** (apertura dopo 2 errori consecutivi, cooldown 60s), deadline per richiesta (22s testo / 45s PDF) e telemetria `resolvedModel`.

### 2.3 Privacy-by-Design e Conformità GDPR
- **Isolamento multi-tenant rigoroso:** ogni gruppo/condominio/scala dispone di uno spazio logico separato (`group_id`) con token calendario univoci (`public_token`). Nessuna query può restituire membri, turni o nomi di un altro gruppo.
- **Chat private cieche ai dati di gruppo:** nei messaggi diretti (DM) il contesto passato all'LLM viene ripulito (`municipality = null`, zero gruppi, zero nuclei, zero turni); l'utente accede solo al proprio comune personale (`/comune`) e a regolamenti pubblici verificati.
- **Link web firmati e a scadenza:** le pagine calendario `/c/:token` e i feed `.ics` richiedono firma HMAC valida e non espongono numeri di telefono, JID o identificativi interni.
- **Analytics Zero-PII:** ogni evento è associato solo a hash pseudo-anonimi con salt crittografico dedicato (`ANALYTICS_SALT`), con rimozione forzata di chiavi PII (email, telefoni, testo dei messaggi, nomi nuclei) e aggregazione in rollup mensili permanenti.

### 2.4 Sicurezza e Hardening Enterprise-Grade
- **Autenticazione & Anti-Replay:** firma canonica **HMAC-SHA256 v2** (`<ts>.<METHOD>.<path>.<rawBody>`, finestra `±300s` contro replay attack) con fallback v1 controllato per migrazioni zero-downtime.
- **Fail-Closed e Idempotenza:** webhook Telegram bloccato (`503`) se privo di secret, cap espliciti `Content-Length`, validazione JSON rigorosa e deduplicazione atomica degli eventi in tabella `processed_events`.
- **Protezione Admin & Browser:** accesso passwordless tramite Magic Link monouso (nessun token accettato in query string `?token=`), sessioni revocabili persistite in `admin_sessions`, controlli CSRF same-origin su tutti i `POST`, header globali (`HSTS`, `nosniff`, `Permissions-Policy`), **CSP mirate con hash SHA-256** e QR code SVG renderizzato in `<img>` isolata (`data:image/svg+xml;base64,...`, zero QR nei log).
- **Hardening Infrastruttura Bridge:** immagine Docker minimale con utente non-root (`10001:10001`), filesystem `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`, limiti RAM (`GOMEMLIMIT=128MiB`, `mem_limit: 192m`), SQLite in modalità WAL e sonda `-healthcheck` nativa.

### 2.5 Infrastructure-as-Code, CI/CD e Qualità Verificata
- **Riproducibilità:** infrastruttura descritta con **OpenTofu / Terraform** (`infra/cloudflare`, `infra/gcp-free-vm`, `infra/oci-free-vm`), con validazione automatica in CI.
- **Qualità verificata in pipeline:** `CI` esegue typecheck TypeScript, **104 test Worker** (unit, integrazione, sicurezza, webhook, edge case e rollback transazionali), **11 migrazioni D1** applicate su DB pulito, `go vet`, **16 test Go con `-race`**, build statica `CGO_ENABLED=0` e `tofu validate`.
- **Monitoraggio:** endpoint `GET /health` con sonda attiva di readiness D1 (`SELECT 1`, HTTP `503` se degradato) e log strutturati redatti (`/c/[redacted]`, codici errore sanitizzati).

---

## 3. Flusso End-to-End e Isolamento Privacy

```mermaid
sequenceDiagram
  actor U as Cittadino (DM o Gruppo)
  participant C as Canale (WhatsApp / Telegram)
  participant W as Cloudflare Worker (Security Gate)
  participant R as Repository D1 (weur)
  participant L as AI Router (Fallback + Circuit Breaker)

  U->>C: Domanda o foto rifiuto / richiesta via
  C->>W: Webhook firmato (HMAC v2 / Secret Token)
  W->>W: Verifica firma, limiti body & anti-replay
  W->>R: claimProcessedEvent (deduplica idempotente)
  R-->>W: Evento nuovo accettato
  W->>R: Carica SOLO contesto consentito (zero gruppi in DM)
  R-->>W: Regolamento AMIA (is_verified=1) + match stradario/località (755 voci)
  W->>L: Prompt con framing XML dati non fidati
  L-->>W: Risposta formattata (con fallback automatico su errore/timeout)
  W->>C: Invio risposta al cittadino/gruppo
  W->>R: Record analytics pseudo-anonime (Zero-PII)
```

---

## 4. Matrice di Evoluzione: Prototipo Free-Tier → Produzione Enterprise AMIA

| Componente | Prototipo Attuale (€0 Free-Tier) | Produzione Enterprise AMIA |
|---|---|---|
| **Canale WhatsApp** | Bridge Go (`whatsmeow`) su VM Always Free con Caddy HTTPS. | **Meta WhatsApp Business Cloud API ufficiali** tramite nuovo adapter `ChannelAdapter` (nessuna modifica al core). |
| **Database & Residenza Dati** | Cloudflare D1 SQLite con hint regione Europa Occidentale (`weur`). | Database gestito con residenza dati certificata UE e valutazione qualificazione ACN/AgID in base ai requisiti dell'ente. |
| **Provider AI (LLM / Vision)** | OpenRouter Free + Cloudflare Workers AI (+ Gemini Free opzionale). | Endpoint Enterprise EU-hosted con **DPA firmato**, garanzia contrattuale **zero-data-retention** e nessun training sui dati inviati. |
| **Base Conoscenza AMIA** | Migrazioni SQL + regolamento verificato (`is_verified = 1`) + 755 voci (1ª–8ª Circoscrizione). | Pipeline di sincronizzazione automatica (API/CSV/CMS AMIA) con workflow di approvazione redazionale e audit log versioni. |
| **Accesso Amministrativo** | Magic Link monouso passwordless + sessioni revocabili D1. | Integrazione **SSO / OIDC / Entra ID** aziendale AMIA con ruoli (RBAC: Operatore, Comunicazione, DPO, IT Admin). |
| **Osservabilità & SLA** | `/health` con sonda D1, dashboard analytics anonima, GitHub Actions CI/CD. | SLA contrattuale, alerting proattivo (Pager/Teams/Email), metriche Prometheus/OpenTelemetry e backup automatici point-in-time. |
| **Dominio & Branding** | `workers.dev` + UI standard EcoTurni. | Dominio ufficiale AMIA (es. `assistente.amia...`), identità visiva coordinata e pagine web/iCal brandizzate. |

---

## 5. Checklist di Valutazione IT, Sicurezza e DPO

- [x] **Segregazione multi-tenant logica** garantita a livello repository e query SQL.
- [x] **Nessun dato personale nei log o nelle analytics** (`anon_user_id` pseudo-anonimizzato con salt dedicato, rimozione chiavi PII, redazione path `/c/[redacted]`).
- [x] **Zero dipendenza da AI per il calcolo dei turni** (motore deterministico + RFC 5545).
- [x] **Protezione della base conoscenza ufficiale** (`is_verified = 1` immutabile dai gruppi).
- [x] **Verifica crittografica su ogni ingresso** (HMAC v2 anti-replay, webhook fail-closed, CSRF, sessioni revocabili, CSP hash SHA-256).
- [x] **Copertura di test automatizzata e continua** (120 test verdi + migrazioni SQL verificate su DB pulito).
- [ ] **Attività pre-go-live Enterprise:** sottoscrizione DPA con provider cloud/AI UE, onboarding WhatsApp Business Cloud API Meta con numero verificato AMIA, configurazione SSO aziendale e definizione SLA/backup.

---

*Per i dettagli implementativi rivolti al team tecnico (migrazioni `0001..0011`, moduli interni, configurazione Docker/OpenTofu) consultare [ARCHITECTURE.md](ARCHITECTURE.md) e [OPERATIONS_RUNBOOK.md](OPERATIONS_RUNBOOK.md). Per la proposta commerciale e i KPI di pilota: [AMIA_PROPOSAL.md](AMIA_PROPOSAL.md).*
