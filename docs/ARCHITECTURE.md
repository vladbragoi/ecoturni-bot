# EcoTurni Bot — Architecture

EcoTurni Bot is a multi-tenant, **100% Free-Tier** condominium waste-rotation and recycling assistant built with strict tenant isolation, deterministic scheduling, and interchangeable messaging adapters.

## System Topology

```mermaid
flowchart LR
  TG["Telegram Groups & DMs"] -->|"HTTPS Webhook\n(X-Telegram-Bot-Api-Secret-Token)"| W["Cloudflare Worker\n(Hono + Cron every 15m)"]
  WA["WhatsApp Groups & DMs"] <-->|"whatsmeow\n(Go static binary)"| BR["Go WhatsApp Bridge\n(GCP e2-micro / OCI Free + Caddy HTTPS)"]
  BR <-->|"Canonical HMAC-SHA256 v2\n(+ v1 fallback)"| W
  WEB["Residents & Admins Browser"] -->|"Signed /c/:token & /c/:token.ics\nMagic-Link /admin/*"| W
  W --> D1["Cloudflare D1 SQLite\n(migrations 0001..0011)"]
  W --> LLM["FreeLLMRouter\n(Circuit Breaker + Deadlines)"]
  LLM --> OR["OpenRouter Free"]
  LLM --> WAI["Cloudflare Workers AI"]
  LLM --> GEM["Gemini Free (optional)"]
```

## Key Subsystems

### 1. Cloudflare Worker (`worker/src/`)
- **HTTP Entrypoint (`index.ts`)**: Hono router with global security headers (`X-Content-Type-Options: nosniff`, `Strict-Transport-Security`, `Permissions-Policy`), scoped CSP policies (`CALENDAR_PRINT_SCRIPT_CSP_HASH` strictly on `/c/:token`, `img-src data:` strictly on `/admin/whatsapp`), D1 readiness check on `/health`, same-origin CSRF checks on admin `POST` routes, and webhook deduplication (`processed_events`).
- **Orchestrator (`services/orchestrator.ts`)**: Coordinates group & DM flows, delegates regex/copy to `services/intentPatterns.ts` and pending-action TTL/authorization (30 minutes, requester-scoped) to `services/pendingActions.ts`.
- **Deterministic Calendar Engine (`calendar/engine.ts`, `calendar/ical.ts`)**: Generates weekly/biweekly shifts with zero LLM date hallucination and exports RFC 5545 `.ics` feeds with 75-octet UTF-8 line folding, CRLF sanitization, deterministic `UID`s, and evening-before `VALARM` (`-PT12H`).
- **Repository (`db/repository.ts`)**: Strict multi-group isolation, exact-first street schedule lookup, subset-safe `municipalitiesMatch`, atomic SQL `rotation_order`, batched multi-row `replaceFutureShifts`, atomic compare-and-swap symmetric `applySwap`, and protection of curated `municipal_regulations.is_verified` rows.
- **LLM Router (`llm/router.ts`)**: Configurable provider order with module-level TTL circuit breaker (`threshold = 2`, `cooldown = 60s`), request-level deadlines (`22s` text / `45s` PDF), XML untrusted-data framing (`<regulation_data>`, `<street_directory>`, `<user_query>`), `<think>`/fence-safe JSON extraction, `generateWithParser<T>` retry inside fallback loop, and scrubbed PDF filenames.

### 2. Go WhatsApp Bridge (`whatsapp-bridge/`)
- Pure-Go `whatsmeow` binary with SQLite WAL (`_pragma=journal_mode(WAL)`), non-root container (`10001:10001`), `read_only: true`, `cap_drop: [ALL]`, `GOMEMLIMIT=128MiB`, `mem_limit: 192m`, and native `-healthcheck` flag.
- Pre-download group activation gating (passes confirmations, cancellations, and relevant PDFs), `GetFileLength()` caps (5 MiB image / 8 MiB doc), `15s` download timeout, bounded semaphore (`2`), and bounded outbound webhook queue (`16`) with `sync.WaitGroup` shutdown drain.
- Canonical HMAC-SHA256 v2 signing/verification (`<ts>.<METHOD>.<path>.<rawBody>`, ±300s clock skew) with backward-compatible v1 fallback.
- Zero QR codes in logs: pairing happens via `/admin/whatsapp` inside an isolated `<img src="data:image/svg+xml;base64,...">` element or via 8-digit pairing code.

### 3. Security & Privacy Model
- **Domain-separated fallback secrets**: `deriveDomainSecret(master, domain)` separates `calendar-signing`, `analytics-salt`, and `admin-session` when dedicated secrets are absent.
- **Fail-closed verification**: `calendarAuth` rejects empty signing secrets; `/webhook/telegram` returns `503` when `TELEGRAM_WEBHOOK_SECRET` is unset; `/admin/telegram/sync-webhook` requires webhook secret or admin auth unconditionally.
- **Revocable admin sessions**: `/admin/login` redeems one-time magic links atomically and persists session hashes in `admin_sessions`; `/admin/logout` revokes them immediately. Query-string `?token=` auth is rejected with `401` on all endpoints.
- **Strict DM & multi-tenant privacy**: DMs never expose group names, member lists, shifts, or group municipalities to users or to `parseUserIntent`. Group-level `/confermo` cannot overwrite curated public `municipal_regulations`.
- **Anonymous analytics**: Uses salted hashes (`anon_user_id`, `anon_group_id`), strips PII metadata keys, stores permanent monthly rollups independent of raw event retention, and sanitizes all error codes.

## Database Schema Evolution (`worker/migrations/`)
- `0001_initial.sql`: Core schema (`groups`, `households`, `members`, `collection_rules`, `holiday_overrides`, `shifts`, `shift_swaps`) — cleaned of duplicate columns.
- `0002`–`0003`: `pending_action_json`, `waste_rules_summary`.
- `0004`–`0006`: Anonymous analytics events, permanent monthly rollups, year-end recap snapshots.
- `0007`–`0010`: Admin magic links, DM municipality preferences, `municipal_regulations`, `municipal_street_schedules`.
- `0011_hardening_and_indexes.sql`: `processed_events`, `admin_sessions`, query indexes (`idx_members_household`, `idx_shifts_date`, `idx_shifts_household_date`), and `municipal_regulations.is_verified`.
