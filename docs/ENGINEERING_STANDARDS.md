# EcoTurni Bot — Standard di Ingegneria, Plugin e Protocollo di Verifica

Questo manuale formalizza le **regole di buona programmazione**, le **convenzioni architetturali**, il **catalogo dei plugin/MCP utilizzati** e il **protocollo di verifica a 6 gate** adottati su **EcoTurni Bot** in seguito all'audit completo eseguito dal team multi-agente (6 specialisti).

> Per l'applicazione automatica nelle sessioni di coding agent, la sintesi sempre attiva risiede in [`AGENTS.md`](../AGENTS.md) e la procedura eseguibile nella skill [`.agents/skills/ecoturni-verify-release/SKILL.md`](../.agents/skills/ecoturni-verify-release/SKILL.md).

---

## 1. Principi Guida per Area (Audit 6 Specialisti)

| Specialista | Regole Non Negoziabili |
|---|---|
| **Cybersecurity Engineer** | • Separazione chiavi tramite `deriveDomainSecret`.<br>• Comunicazione Worker ↔ Bridge firmata **HMAC canonico v2** (`X-EcoTurni-Timestamp`, `X-EcoTurni-Signature-V2`, finestra `±300s`, fallback v1 temporaneo).<br>• Auth fail-closed ovunque (`calendarAuth`, webhook Telegram `503` senza secret, `adminAuth.authorize()` su `/admin`, `/analytics`, `/wa`, `/wa_code`, `/silenzioso`, `/attiva`, `/muta`).<br>• **Mai** `?token=` in query string su endpoint admin/analytics.<br>• Check CSRF same-origin su ogni `POST` admin; revoca sessioni in `admin_sessions` su logout.<br>• Deduplica webhook idempotente in `processed_events`; cap `Content-Length` (`413`).<br>• QR SVG sempre isolati in `<img src="data:image/svg+xml;base64,...">`; **mai** QR nei log.<br>• CSP mirate con hash SHA-256 esatti su `/c/:token` e deck AMIA.<br>• `/health` del bridge Go privo di `jid` e PII.<br>• Container non-root `10001:10001`, `read_only`, `cap_drop: ALL`, `no-new-privileges:true`. |
| **Senior Software Engineer** | • Moduli single-source-of-truth: `intentPatterns.ts`, `pendingActions.ts`, `web/html.ts`.<br>• Calendario 100% deterministico (`calendar/engine.ts`); nessuna data inventata dall'LLM.<br>• Migrazioni D1 sequenziali e immutabili (`0001..NNNN.sql`), `batch()` atomici, `PRAGMA foreign_keys = ON`.<br>• `replaceFutureShifts` multi-row preservando lo storico; `applySwap` atomico e simmetrico (`status != 'skipped'`).<br>• Matching comuni via `municipalitiesMatch` (zero collisioni substring); stradario exact-first + fallback località Fase 3.<br>• Bridge Go statico (`CGO_ENABLED=0`), SQLite WAL, shutdown con `sync.WaitGroup`, guard anti-race `sessionID` (`pairing.go`) e `silentJoinSuppress` (`main.go`), zero slice retention leak (`media_cache.go`). |
| **AI Engineer / FDE** | • `FreeLLMRouter`: `workers_ai` primario (`@cf/mistralai/mistral-small-3.1-24b-instruct` vision, `@cf/meta/llama-3.3-70b-instruct-fp8-fast` text, `@cf/qwen/qwen3.8-27b` fallback) + `openrouter` fallback.<br>• Circuit breaker a TTL (`threshold=2`, `cooldown=60s`); deadline per chiamata (`22s` testo / `45s` PDF).<br>• Validazione strict dentro al loop di fallback (`generateWithParser<T>`).<br>• Framing XML obbligatorio per input non fidati (`<regulation_data>`, `<street_directory>`, `<user_query>`).<br>• Parser JSON resistente a `<think>`, markdown fences e testo spurio.<br>• `maxTokens: 4096` per estrazione calendari; soglia anti-PDF scansionato (`>= 150` char non-whitespace).<br>• Scrubbing DM: `municipality: null` in `dmContext`.<br>• DM fast-path a 1 chiamata LLM (rifiuti, vie, località, follow-up ellittici) e resize immagini bridge a `768px`.<br>• UX presa in carico: `sendTyping` + messaggio progressivo modificabile in-place (`editMessage` con fallback `sendMessage`). |
| **Senior QA Engineer** | • Helper D1 condiviso `worker/test/helpers/d1.ts` (`node:sqlite`, foreign keys attive, migrazioni ordinate, `batch()` transazionale).<br>• Zero date time-bomb hardcoded e zero asserzioni tautologiche.<br>• Copertura obbligatoria per ogni cambio: migrazioni, flussi orchestrator, privacy DM/multi-tenant, HTTP/HMAC/CSRF/CSP, router LLM e test Go con `-race`. |
| **Cloud Engineer & Free Tier** | • `GET /health` sul Worker interroga D1 con `SELECT 1` (`503` se degradato).<br>• Throttle `syncTelegramWebhook` nel cron (ogni 6 ore).<br>• VM Free Tier 1 GB RAM: `GOMEMLIMIT=128MiB`, `mem_limit: 192m`, healthcheck `-healthcheck` senza `wget`.<br>• **Mai** compilare Go nella VM `e2-micro`: sempre cross-compile locale `linux/amd64` + immagine `alpine:3.21` con parità `Dockerfile`.<br>• Validazioni OpenTofu obbligatorie (`fmt`, `validate`); mai toccare `infra/oci-free-vm/terraform.tfstate*`. |
| **Functional Analyst & UX** | • Risposte chiare in italiano, formattazione WhatsApp/Telegram compatibile: solo `*grassetto*` singolo, `• ` piatto (niente sotto-elenchi rientrati), 6–9 righe ariose per evitare troncamenti.<br>• Zero leak tecnici nei messaggi ai residenti.<br>• Conferme esplicite (scadenza 30 min, solo richiedente) riproposte su messaggi intermedi.<br>• `/fatto` dalla sera prima (`>= 16:00`); iCal RFC 5545 (`VALARM -PT12H`, folding 75 ottetti).<br>• Modalità silenziosa (`remindersMuted`): silenzio totale nel gruppo finché non attivato da admin (`/attiva`). |

---

## 2. Convenzioni di Codice, Git e Documentazione

### 2.1 Struttura Repository
- `worker/src/adapters/` — adapter canale (`telegram.ts`, `bridge.ts`), `crypto.ts`.
- `worker/src/calendar/` — motore turnazione deterministico e generazione `.ics` RFC 5545.
- `worker/src/db/` — `repository.ts` (unica porta verso D1).
- `worker/src/llm/` — `router.ts` (provider-agnostic, circuit breaker, telemetria anonima).
- `worker/src/services/` — `orchestrator.ts`, `census.ts`, `onboarding.ts`, `swaps.ts`, `adminAuth.ts`, `analytics.ts`, `yearRecap.ts`, `intentPatterns.ts`, `pendingActions.ts`.
- `worker/src/web/` — viste HTML CSP-hardened (`calendarPage.ts`, `calendarAuth.ts`, `analyticsDashboard.ts`, `whatsappAdminPage.ts`, `amiaPresentationDeck.ts`, `html.ts`).
- `whatsapp-bridge/` — bridge pure-Go (`main.go`, `pairing.go`, `hmac.go`, `media_cache.go`, `image_resize.go`).
- `scripts/` — deploy (`deploy.sh`), setup VM (`setup-oci-whatsapp-bridge.sh`), seed dati pubblici (es. `seed_amia_verona_2026_extension.sql`).

### 2.2 Convenzioni Git
- **Conventional Commits:** `feat(scope): ...`, `fix(scope): ...`, `perf(scope): ...`, `sec(scope): ...`, `refactor(scope): ...`, `test(scope): ...`, `docs(scope): ...`, `chore(scope): ...`.
- **Staging esplicito:** elencare sempre i file modificati in `git add`, mai `git add -A` o `git add .`.
- **Niente dati sensibili in Git:** test, esempi, script seed e docs devono usare esclusivamente ID/numeri fittizi (es. `390001112222@s.whatsapp.net`).
- **SHA completo:** nelle verifiche GitHub Actions usare sempre `git rev-parse HEAD` (40 caratteri).

### 2.3 Allineamento Documentazione & Deck
- Quando si aggiorna `docs/amia-presentation-deck.html`, sincronizzare byte-for-byte `worker/src/web/amiaPresentationDeck.ts` mantenendo la funzione `renderAmiaPresentationAdminHtml` e verificare gli hash SHA-256 della CSP.
- Ogni nuovo comando utente o admin va riflesso in `README.md` e, se rilevante operativamente, in `docs/OPERATIONS_RUNBOOK.md`.

---

## 3. Catalogo Plugin, MCP Server e Skill

| Risorsa | Tipo | Utilizzo in EcoTurni Bot |
|---|---|---|
| **`github`** (`gh`) | Plugin OAuth | Gestione repository, commit push e monitoraggio workflow `CI` / `Deploy Cloudflare Worker` |
| **`google-cloud-agy-remote-beta`** (`gcloud`) | Plugin / CLI | Trasferimento binario precompilato (`scp`) e rollout sicuro del container bridge su GCP `e2-micro` |
| **`cloudflare` MCP** | MCP Server | `d1_studio` (ispezione read-only), `execute` (seed/query D1 in produzione), `docs`/`search` (documentazione piattaforma) |
| **`modern-web-guidance`** | Plugin + Skill | **Obbligatoria** prima di modificare HTML, CSS, JS client-side, accessibilità, dark mode o CSP |
| **`workers-best-practices`**, **`wrangler`**, **`workers-development`** | Skill Cloudflare | Sviluppo Worker, configurazione `wrangler.jsonc`, migrazioni D1 e dry-run |
| **`chrome-devtools-plugin`** | MCP Server | Verifica visuale, console, audit accessibilità (`a11y-debugging`) e performance (`web-perf`) delle viste web |
| **`context7`** | MCP Server | Documentazione API aggiornata di librerie esterne (Hono, Vitest, whatsmeow, ecc.) |
| **`gemini-api`** | MCP Server | Riferimenti ufficiali per Gemini Interactions API |
| **`ecoturni-verify-release`** | Skill locale | Runbook eseguibile di verifica e rilascio Gate 0–6 |

> **Nota di sicurezza plugin:** i file token gestiti dai plugin OAuth non vanno mai letti, stampati o copiati nel repository o nei log.

---

## 4. Matrice di Verifica per Tipo di Modifica

Ogni modifica deve superare i gate indicati prima del merge/chiusura task:

| Tipo di Modifica | Gate 0 (Design/Skill) | Gate 1 (Locale) | Gate 2 (Privacy/CSP) | Gate 3–4 (Push & CI/CD) | Gate 5 (Bridge VM) | Gate 6 (Live Health) |
|---|:---:|---|:---:|:---:|:---:|:---:|
| **Solo `worker/src/`** | `workers-best-practices` | `typecheck` + `npm test` + `deploy --dry-run` | Diff scan + zero PII | `CI` + `Deploy Cloudflare Worker` | — | `/health` 200 |
| **Nuova migrazione D1** | Immutabile `NNNN_*.sql` | `typecheck` + `npm test` + `d1 migrations apply --local` + `dry-run` | Verifica SQL senza PII | `CI` + `Deploy` (applica remote) | — | `/health` 200 (`db:true`) |
| **Solo `whatsapp-bridge/`** | Parità `Dockerfile` | `go vet` + `go test -race` + cross-build `amd64` | Zero JID/log PII | `CI` | SCP + Alpine build + `healthy` | `/health` VM & Worker |
| **UI / `worker/src/web/` / Deck** | `modern-web-guidance` | `typecheck` + `npm test` + `dry-run` | Sync deck + hash CSP | `CI` + `Deploy Cloudflare Worker` | — | `/health` + check visivo |
| **Infrastruttura `infra/`** | Limiti Free Tier | `tofu fmt -check` + `tofu validate` (3 moduli) | Nessun `.tfstate`/secret | `CI` (`iac-validate`) | — | Solo se applicato |
| **Solo Documentazione / Regole** | Coerenza col codice | `wc -c AGENTS.md` (`< 24 KB`) | Diff scan | `CI` (se triggerato) | — | — |
| **End-to-End (Worker + Bridge + DB)** | Tutti i precedenti | Worker + Go + D1 locale | Diff scan + CSP | `CI` + `Deploy Cloudflare Worker` | SCP + Alpine build + `healthy` | `/health` entrambi + test DM/gruppo |

---

## 5. Checklist Rapida Pre-Rilascio (Copia/Incolla)

- [ ] Skill pertinenti consultate (`modern-web-guidance` per UI, `workers-best-practices` per Worker/D1).
- [ ] Nuovi comportamenti coperti da test automatici (no date time-bomb, no asserzioni vuote).
- [ ] Privacy DM, isolamento multi-tenant e gate admin (`adminAuth.authorize()`) preservati.
- [ ] `worker/`: `npm run typecheck`, `npm test`, `wrangler deploy --dry-run` (e `d1 migrations apply --local` se DB toccato) verdi.
- [ ] `whatsapp-bridge/` (se toccato): `go vet`, `go test -race`, cross-compile `linux/amd64` verdi.
- [ ] Scansione `git diff` pulita (zero telefoni, Telegram ID personali, `@lid`, chiavi, token, `.tfstate`).
- [ ] Commit Conventional Commits con staging esplicito e push su `origin main`.
- [ ] Workflow GitHub Actions (`CI`, `Deploy Cloudflare Worker`) controllati su SHA completo 40-char → `success`.
- [ ] Se cambiato il bridge: deploy zero-OOM su VM `e2-micro` completato (`Up (healthy)`, `connected: true`, binario temp rimosso).
- [ ] `GET https://ecoturni-bot.vlad-bragoi.workers.dev/health` → `HTTP 200`, `"db":true`.
