---
description: Regole di buona programmazione, convenzioni multi-agente, catalogo plugin/MCP e protocollo di verifica obbligatorio per EcoTurni Bot.
---

# AGENTS.md — Regole e Standard di Ingegneria di EcoTurni Bot

Queste regole sono sempre attive per tutto il repository `vladbragoi/ecoturni-bot` e recepiscono l'audit completo del team di 6 specialisti (Cybersecurity, Senior Software Engineer, AI Engineer/FDE, Senior QA, Cloud Engineer, Functional Analyst).

---

## 1. Profilo Progetto & Architettura

**EcoTurni Bot** è un assistente condominiale **Zero-Admin**, multi-tenant e multi-comune, progettato per funzionare al **100% su Free Tier**:

- **Cervello serverless (`worker/`):** TypeScript + Hono su **Cloudflare Workers**, **Cloudflare D1** (SQLite relazionale con migrazioni sequenziali `worker/migrations/0001..NNNN.sql`), **Cron Triggers** (ogni 15 minuti), **Workers AI** (primario) + **OpenRouter Free** (fallback), webhook nativo **Telegram**.
- **WhatsApp Bridge (`whatsapp-bridge/`):** binario pure-Go statico (`CGO_ENABLED=0`) basato su `whatsmeow` + SQLite WAL, eseguito come container non-root (`10001:10001`) dietro Caddy HTTPS o Cloudflare Tunnel su VM Free Tier (GCP `e2-micro` Always Free / Oracle Cloud Always Free).
- **Infrastruttura come codice (`infra/`):** OpenTofu/Terraform (`infra/cloudflare/`, `infra/gcp-free-vm/`, `infra/oci-free-vm/`) + GitHub Actions CI/CD (`.github/workflows/ci.yml`, `deploy.yml`).
- **Principio guida:** `ChannelAdapter` isola i canali; la generazione del calendario è **100% deterministica** (`worker/src/calendar/engine.ts`); l'LLM si occupa solo di comprensione linguistica, OCR/estrazione strutturata e classificazione rifiuti.

---

## 2. Standard di Qualità (Audit Team 6 Specialisti)

### 2.1 Cybersecurity Engineer
- **Derivazione chiavi e firme:** usare `deriveDomainSecret` per separare i domini di firma (`admin-session`, `calendar-signing`, ecc.). Le chiamate Worker ↔ Bridge usano **HMAC canonico v2** (`X-EcoTurni-Timestamp` + `X-EcoTurni-Signature-V2`, finestra `±300s`, fallback v1 solo finché `BRIDGE_REQUIRE_V2_HMAC` non è `"true"`).
- **Autenticazione fail-closed:**
  - `calendarAuth` deve fallire chiuso se la firma/scadenza non è valida.
  - **Mai** accettare `?token=` in query string su endpoint admin o analytics: solo cookie di sessione `HttpOnly`/`Secure`/`SameSite` o header dedicati.
  - Verificare **CSRF same-origin** su ogni `POST` admin (`isSameOriginPost`).
  - `/admin/logout` deve revocare la sessione in D1 (`admin_sessions`).
  - `/webhook/telegram` deve fallire chiuso (`503` se `TELEGRAM_WEBHOOK_SECRET` assente), limitare `Content-Length` (`413`), rispondere `400` su JSON invalido e deduplicare tramite `processed_events`.
  - `/admin/telegram/sync-webhook` richiede sempre autenticazione admin o secret Telegram valido.
- **Isolamento multi-tenant & privacy:**
  - Nessun gruppo può leggere o modificare dati di un altro gruppo.
  - In chat privata (DM) **mai** rivelare nomi di condomini, gruppi, nuclei o turni (solo domande pubbliche sulla raccolta differenziata, `/comune` personale, `/riepilogo` personale).
  - Flussi admin (`/admin`, `/analytics`, `/wa`, `/wa_code`, `/silenzioso`, `/attiva`, `/muta`) strettamente protetti da `adminAuth.authorize()`.
- **Hardening browser & container:**
  - QR code WhatsApp renderizzati **solo** come `<img src="data:image/svg+xml;base64,...">` (mai SVG inline non fidato, mai QR nei log).
  - CSP rigorose con **hash SHA-256 esatto** sugli script/stili consentiti (in particolare `/c/:token` e deck AMIA).
  - `GET /health` del bridge Go non deve **mai** esporre `jid`, numeri di telefono o dettagli di sessione.
  - Container Docker bridge: utente non-root `10001:10001`, `read_only`, `cap_drop: ALL`, `no-new-privileges:true`.
  - **Zero PII/segreti** (numeri di telefono reali, Telegram ID reali, `@lid`, chiavi private, token) in file tracciati Git, nei test o nei log.

### 2.2 Senior Software Engineer
- **Single Source of Truth:** riutilizzare i moduli condivisi (`worker/src/services/intentPatterns.ts`, `worker/src/services/pendingActions.ts`, `worker/src/web/html.ts`). Non duplicare regex di attivazione/privacy tra webhook e orchestrator.
- **D1 & concorrenza:**
  - Le migrazioni in `worker/migrations/` sono **sequenziali e immutabili** (mai modificare una migrazione già rilasciata; aggiungerne una nuova `NNNN_*.sql`).
  - Operazioni multi-step in `db.batch([...])` atomico; vincoli `PRAGMA foreign_keys = ON`.
  - `replaceFutureShifts` usa insert multi-row in batch preservando lo storico passato.
  - `applySwap` deve essere atomico (compare-and-swap) e simmetrico (`status != 'skipped'`).
  - Confronti tra comuni solo tramite `municipalitiesMatch` (mai substring naive).
  - Ricerca stradario exact-first (`extractStreetSearchTerms`) con fallback località/frazione (Fase 3, `extractLocalitySearchTerms`) **solo** se le fasi 1–2 restituiscono 0 righe.
- **Go Bridge (`whatsapp-bridge/`):**
  - Binario statico pure-Go (`CGO_ENABLED=0`), SQLite con `WAL` e `busy_timeout`, shutdown pulito con `sync.WaitGroup`.
  - Protezione anti-race su `pairing.go` (`sessionID uint64`) e su ingressi silenziosi da link (`silentJoinSuppress` mappa con TTL che sopprime `events.JoinedGroup` prima di `JoinGroupWithLink`).
  - Evitare slice retention leak in `media_cache.go` (copiare/azzerare correttamente i riferimenti rimossi).
  - Zero logging di codici invito, numeri di telefono o contenuti di chat.

### 2.3 AI Engineer / FDE
- **Routing LLM resiliente (`worker/src/llm/router.ts`):**
  - Ordine di default in produzione (`wrangler.jsonc`): `workers_ai,openrouter`.
  - Modelli Workers AI: vision primario `@cf/mistralai/mistral-small-3.1-24b-instruct`, fallback `@cf/qwen/qwen3.8-27b`, testo `@cf/meta/llama-3.3-70b-instruct-fp8-fast`.
  - Circuit breaker a TTL per provider (`threshold = 2`, `cooldown = 60s`) con helper `resetProviderCircuitBreakerForTests()`.
  - Deadline per richiesta (`22s` testo, `45s` PDF); `generateWithParser<T>` con validazione strict dentro al loop di fallback.
- **Prompt Safety & Estrazione:**
  - Incapsulare sempre dati non fidati in tag XML (`<regulation_data>`, `<street_directory>`, `<user_query>`).
  - Pulizia JSON resistente a tag `<think>...</think>`, markdown fences e testo spurio (brace scanner bilanciato).
  - `maxTokens: 4096` per estrazione di calendari comunali/esistenti (evita troncamenti JSON).
  - Soglia anti-PDF scansionato (`>= 150` caratteri non-whitespace) e sanitizzazione nomi file.
  - **Scrubbing DM:** in `parseUserIntent` per chat privata passare sempre `municipality: null` in `dmContext`.
- **Latenza & UX AI:**
  - **DM fast-path a 1 chiamata LLM** per rifiuti, vie, località e follow-up ellittici (es. *"E la lavatrice?"*), saltando `parseUserIntent` senza bypassare controlli privacy/regolamento/comune/riepilogo.
  - Resize immagini sul bridge Go a max **`768px`** (`maxLLMImageDimension = 768`).
  - Inviare subito indicatore di digitazione (`sendTyping`) e, su foto/PDF, un messaggio progressivo modificabile in-place (`sendMessageReturningId` + `editMessage`, con fallback automatico a `sendMessage`).

### 2.4 Senior QA Engineer
- Usare sempre l'helper condiviso `worker/test/helpers/d1.ts` (`node:sqlite`, `PRAGMA foreign_keys = ON`, `batch()` transazionale, applicazione ordinata di tutte le migrazioni `0001..latest`).
- **Vietate** date fisse "time-bomb" o asserzioni tautologiche (`|| true`).
- Ogni nuova feature, migrazione o bugfix deve includere test mirati:
  - Migrazioni → `worker/test/migrations.test.ts`
  - Flussi bot, privacy DM, staging silenzioso, fast-path → `worker/test/orchestrator.test.ts`
  - Adapter, HTTP, CSRF, CSP, HMAC → `worker/test/http.test.ts`, `worker/test/security-and-webhooks.test.ts`
  - Router LLM, circuit breaker, prompt → `worker/test/llm.test.ts`
  - Edge case dominio → `worker/test/unit-edge-cases.test.ts`
  - Bridge Go → `whatsapp-bridge/*_test.go` eseguiti con `-race`

### 2.5 Cloud Engineer & Free Tier
- `GET /health` sul Worker deve eseguire la sonda D1 `SELECT 1` e rispondere `503` se degradato.
- Throttle su `syncTelegramWebhook` nel cron (ogni 6 ore) per risparmiare subrequest.
- Bridge Go dimensionato per VM Free Tier da 1 GB RAM: `GOMEMLIMIT=128MiB`, `mem_limit: 192m`, healthcheck nativo `-healthcheck` (senza `wget`).
- **DIVIETO ASSOLUTO:** non eseguire **mai** `go build` all'interno della VM GCP `e2-micro` (1 GB RAM va in OOM). Cross-compilare sempre `CGO_ENABLED=0 GOOS=linux GOARCH=amd64` localmente e impacchettare in un'immagine `alpine:3.21` minimale con **esatta parità** del `whatsapp-bridge/Dockerfile` (`HEALTHCHECK`, `/usr/local/bin/ecoturni-bridge`, `EXPOSE 8090`, `DATA_DIR=/data`, `LISTEN_ADDR=:8090`, `TZ=Europe/Rome`, `USER 10001:10001`).
- Non modificare né eliminare mai file locali non tracciati di stato infrastrutturale (es. `infra/oci-free-vm/terraform.tfstate*`).

### 2.6 Functional Analyst & UX
- Lingua utente finale: **italiano naturale, chiaro e rispettoso**.
- Formattazione WhatsApp/Telegram obbligatoria:
  - Solo grassetto singolo `*testo*` (mai `**testo**`, mai `#` Markdown).
  - Elenchi puntati **piani** con `• ` (mai sotto-elenchi rientrati), risposte concise (idealmente 6–9 righe ariose per evitare troncamenti *"Continua a leggere"* su WhatsApp).
- **Zero leak tecnici** verso i residenti (mai citare nomi provider, HTTP 402/429 interni, stack trace o nomi di env var).
- Ogni azione mutante su calendario, regolamento, comune o nuclei richiede conferma esplicita (scadenza **30 minuti**, autorizzata solo dal richiedente) e viene riproposta se l'utente fa domande intermedie.
- `/fatto` valido anche dalla sera prima (`>= 16:00` locali); iCal conforme **RFC 5545** (folding 75 ottetti + `VALARM -PT12H`).
- **Modalità silenziosa (`remindersMuted = true`):** garantisce **zero messaggi nel gruppo** (nessun benvenuto, nessun censimento, nessun promemoria cron, nessuna notifica di auto-estensione, nessuna risposta a menzioni non-admin, nessun echo di conferme effettuate in DM).

---

## 3. Convenzioni Git & Documentazione

- **Commit:** formato Conventional Commits (`feat`, `fix`, `perf`, `sec`, `refactor`, `test`, `docs`, `chore`) con scope chiaro, es. `feat(onboarding): ...`, `fix(dm): ...`, `perf(ai,ux): ...`.
- **Staging esplicito:** usare sempre `git add <file1> <file2> ...` (mai `git add -A` o `git add .`) per evitare di committare artefatti temporanei o state file locali.
- **CI/CD verification:** interrogare GitHub Actions passando **sempre** lo SHA completo a 40 caratteri (`git rev-parse HEAD`).
- **Deck presentazione AMIA:** ogni modifica a `docs/amia-presentation-deck.html` richiede la sincronizzazione byte-for-byte in `worker/src/web/amiaPresentationDeck.ts` (preservando `renderAmiaPresentationAdminHtml`) e la verifica dell'hash CSP SHA-256.

---

## 4. Plugin, MCP Server e Skill Utilizzati

| Strumento / Plugin / MCP | Tipo | Ruolo nel progetto EcoTurni | Quando usarlo |
|---|---|---|---|
| `github` (`gh` CLI) | Plugin OAuth | Push, monitoraggio CI/CD (`gh run list/watch`), PR/issue | Ogni rilascio su `main` o debug workflow |
| `google-cloud-agy-remote-beta` (`gcloud`) | Plugin / CLI | Deploy binario Go su GCP Always Free `e2-micro` (`scp`/`ssh`) | Solo quando cambia `whatsapp-bridge/` |
| `cloudflare` MCP (`d1_studio`, `execute`, `docs`, `search`) | MCP Server | Query read-only (`d1_studio`), seed/aggiornamenti D1 (`execute`), documentazione Workers/D1 | Ispezione o aggiornamenti dati D1 (es. stradario AMIA) |
| `modern-web-guidance` | Plugin + Skill | Best practice HTML/CSS/JS moderne, accessibilità, dark mode, CSP | **OBBLIGATORIO prima** di toccare qualsiasi UI (`calendarPage.ts`, `analyticsDashboard.ts`, `whatsappAdminPage.ts`, `amia-presentation-deck.html`) |
| `workers-best-practices` / `wrangler` / `workers-development` | Skill Cloudflare | Configurazione Workers, bindings, D1 migrations, dry-run deploy | Modifiche a `worker/wrangler.jsonc`, bindings, rotte Hono o migrazioni |
| `chrome-devtools-plugin` | MCP Server | Audit visivo/a11y/LCP/console sulle pagine web servite | Modifiche UI/UX o debug layout/CSP |
| `context7` MCP | MCP Server | Documentazione aggiornata librerie (Hono, Vitest, whatsmeow, ecc.) | Dubbi API o aggiornamenti dipendenze |
| `gemini-api` MCP | MCP Server | Documentazione API Gemini Interactions (fallback/future estensioni) | Modifiche all'integrazione Gemini |
| `ecoturni-verify-release` | Skill locale | Runbook eseguibile dei Gate 0–6 (test, privacy scan, CI, deploy zero-OOM bridge) | **Prima di chiudere** ogni modifica/rilascio sul repository |

---

## 5. Protocollo di Verifica Obbligatorio (Gate 0–6)

Ogni modifica deve superare i gate applicabili **prima** di dichiarare il task completato (comandi completi nella skill `.agents/skills/ecoturni-verify-release/SKILL.md` e matrice dettagliata in `docs/ENGINEERING_STANDARDS.md`):

- **Gate 0 — Design & Plugin:** attivare le skill obbligatorie (`modern-web-guidance` per HTML/CSS/JS, `workers-best-practices` per Workers/D1) e rispettare isolamento multi-tenant, privacy DM e limiti Free Tier.
- **Gate 1 — Test & Build locali:**
  - `worker/`: `npm run typecheck`, `npm test`, `npx wrangler d1 migrations apply ecoturni-db --local` (se cambiano migrazioni/schema), `npx wrangler deploy --dry-run`.
  - `whatsapp-bridge/`: `go vet ./...`, `go test -race -v ./...`, cross-build statico `CGO_ENABLED=0 GOOS=linux GOARCH=amd64`.
  - `infra/`: `tofu fmt -check -recursive infra/` e `tofu validate` su tutti e 3 i moduli.
- **Gate 2 — Privacy, Segreti, CSP & Git Hygiene:** controllo `git status -s` (nessun file inatteso/state file), scansione `git diff` per escludere numeri reali, Telegram ID personali, `@lid`, chiavi private e segreti; se cambia HTML/deck, verifica sync byte-for-byte e hash CSP SHA-256.
- **Gate 3 — Commit & Push:** staging esplicito file per file, commit Conventional Commits, `git push origin main`, acquisizione SHA completo 40 caratteri.
- **Gate 4 — CI/CD GitHub Actions:** `gh run list --commit <FULL_40_CHAR_SHA> --limit 10` e `gh run watch <id> --exit-status` fino a `success` per **tutti** i workflow (`CI` e `Deploy Cloudflare Worker`).
- **Gate 5 — Deploy Bridge Go (solo se cambia `whatsapp-bridge/`):** upload via `gcloud compute scp` del binario precompilato, rebuild immagine `alpine:3.21` con parità `Dockerfile` (`HEALTHCHECK`), `chown 10001:10001 data`, restart Compose, verifica `Up (healthy)` + `{"connected":true,"status":"ok"}`, rimozione binario temporaneo locale e remoto.
- **Gate 6 — Smoke Test Live:** `curl -fsS https://ecoturni-bot.vlad-bragoi.workers.dev/health` → `HTTP 200` con `"db":true` (e verifica funzionale manuale sul canale se applicabile).
