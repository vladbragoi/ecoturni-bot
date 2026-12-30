---
name: ecoturni-verify-release
description: >-
  Runs the EcoTurni Bot 6-gate verification and release protocol (Worker typecheck/tests/D1 migrations/dry-run,
  Go WhatsApp bridge race tests and amd64 cross-compile, OpenTofu validation, privacy/secrets diff scan,
  GitHub Actions CI/CD watching on full 40-char SHA, zero-OOM GCP e2-micro bridge deployment, and live health check).
  Use this skill whenever preparing, verifying, committing, or deploying any code, migration, UI, bridge, or IaC change
  in the EcoTurni Bot repository.
---

# EcoTurni Bot — Verifica e Rilascio (Gate 0–6)

Procedura standard eseguibile per verificare ogni modifica prima e dopo il push su `main`, allineata con [AGENTS.md](../../../AGENTS.md) e [docs/ENGINEERING_STANDARDS.md](../../../docs/ENGINEERING_STANDARDS.md).

## Gate 0 — Controlli Pre-Modifica
1. Se tocchi HTML/CSS/JS client-side (`worker/src/web/*`, `docs/amia-presentation-deck.html`), attiva **prima** la skill `modern-web-guidance`.
2. Se tocchi `worker/wrangler.jsonc`, bindings, rotte Hono o migrazioni D1, consulta `workers-best-practices` / `wrangler`.
3. Se la modifica aggiunge nuove tabelle/colonne in `worker/migrations/`, crea **sempre** una nuova migrazione sequenziale immutabile (`NNNN_*.sql`) e aggiorna `worker/test/migrations.test.ts`.
4. Non eseguire **mai** `go build` all'interno della VM GCP `e2-micro` (1 GB RAM → OOM).

## Gate 1 — Verifiche Locali

### Cloudflare Worker (`worker/`)
```bash
cd worker
npm run typecheck
npm test
# Obbligatorio se tocchi worker/migrations/ o query D1:
npx wrangler d1 migrations apply ecoturni-db --local
npx wrangler deploy --dry-run
```
**Criterio di superamento:** exit code `0` su tutti i comandi, 0 errori TypeScript, 100% test verdi.

### Go WhatsApp Bridge (`whatsapp-bridge/`, solo se modificato)
```bash
cd whatsapp-bridge
go vet ./...
go test -race -v ./...
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags="-s -w" -o /tmp/ecoturni-bridge-amd64 .
ls -lh /tmp/ecoturni-bridge-amd64
```
**Criterio di superamento:** exit code `0`, 0 warning `go vet`, 0 data race, binario statico `linux/amd64` creato.

### Infrastruttura OpenTofu (`infra/`, solo se modificata)
```bash
tofu fmt -check -recursive infra/
for m in infra/cloudflare infra/gcp-free-vm infra/oci-free-vm; do
  (cd "$m" && tofu init -backend=false && tofu validate)
done
```
**Criterio di superamento:** `fmt` pulito e `Success! The configuration is valid.` su tutti e 3 i moduli.

## Gate 2 — Privacy, Segreti, CSP & Git Hygiene
```bash
git status -s
(git diff | grep -E "(\+?39\s?3[0-9]{8,}|@lid|BEGIN [A-Z ]*PRIVATE KEY|AIza[0-9A-Za-z_-]{35}|sk-or-v1-[0-9a-zA-Z]{20,}|ghp_[0-9A-Za-z]{36})" && echo "PRIVACY_HIT" || echo "PRIVACY_SCAN_CLEAN")
```
- Controlla che non compaiano file non voluti o state file locali (es. non toccare mai `infra/oci-free-vm/terraform.tfstate*`).
- Verifica `wc -c AGENTS.md` (`< 24000` byte) se hai aggiornato le regole.
- Se hai modificato `docs/amia-presentation-deck.html`, verifica che `worker/src/web/amiaPresentationDeck.ts` sia sincronizzato byte-for-byte e che gli hash SHA-256 nella CSP siano aggiornati e coperti da test.

## Gate 3 — Commit Esplicito & Push
```bash
git add <file1> <file2> ...   # Mai `git add -A` o `git add .`
git commit -m "<type>(<scope>): <descrizione concisa>"
git push origin main
git rev-parse HEAD            # Conserva lo SHA completo a 40 caratteri
```

## Gate 4 — Verifica CI/CD GitHub Actions (SHA 40 caratteri)
```bash
SHA="$(git rev-parse HEAD)"
gh run list --commit "$SHA" --limit 10
# Esegui per ogni workflow avviato (CI e, se presente, Deploy Cloudflare Worker):
gh run watch <run-id> --exit-status
```
**Criterio di superamento:** tutti i workflow conclusi con `success`.

## Gate 5 — Deploy Zero-OOM del Go Bridge su GCP `e2-micro` (solo se cambia `whatsapp-bridge/`)
```bash
PROJECT="gen-lang-client-0775906309"
ZONE="us-east1-b"
VM="ecoturni-wa-bridge"

gcloud compute scp --compress /tmp/ecoturni-bridge-amd64 "$VM:/tmp/ecoturni-bridge-amd64" \
  --project="$PROJECT" --billing-project="$PROJECT" --zone="$ZONE" --quiet

gcloud compute ssh "$VM" \
  --project="$PROJECT" --billing-project="$PROJECT" --zone="$ZONE" --quiet \
  --command 'set -e
sudo git -C /opt/ecoturni-bot pull --ff-only origin main
rm -rf /tmp/bridge-build && mkdir -p /tmp/bridge-build
cp /tmp/ecoturni-bridge-amd64 /tmp/bridge-build/ecoturni-bridge
cat <<"EOF" > /tmp/bridge-build/Dockerfile
FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata && \
    adduser -D -u 10001 -H bridge && \
    mkdir -p /data && chown 10001:10001 /data
WORKDIR /app
COPY ecoturni-bridge /usr/local/bin/ecoturni-bridge
RUN chmod 0755 /usr/local/bin/ecoturni-bridge
ENV DATA_DIR=/data \
    LISTEN_ADDR=:8090 \
    TZ=Europe/Rome
USER 10001:10001
VOLUME ["/data"]
EXPOSE 8090
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --retries=3 \
    CMD ["/usr/local/bin/ecoturni-bridge", "-healthcheck"]
ENTRYPOINT ["/usr/local/bin/ecoturni-bridge"]
EOF
sudo docker build -t whatsapp-bridge-whatsapp-bridge:latest /tmp/bridge-build
rm -rf /tmp/bridge-build /tmp/ecoturni-bridge-amd64
cd /opt/ecoturni-bot/whatsapp-bridge
sudo chown -R 10001:10001 data
sudo docker compose --profile caddy up -d --no-build --force-recreate whatsapp-bridge
sleep 22
sudo docker ps --format "{{.Names}} {{.Image}} {{.Status}}"
curl -fsS http://127.0.0.1:8090/health; echo ""'

rm -f /tmp/ecoturni-bridge-amd64
```
**Criterio di superamento:** `ecoturni-whatsapp-bridge` risulta `Up ... (healthy)` e `http://127.0.0.1:8090/health` restituisce `{"connected":true,"status":"ok"}` (senza campo `jid`).

## Gate 6 — Smoke Test Live del Worker
```bash
curl -fsS -w "\nHTTP %{http_code}\n" https://ecoturni-bot.vlad-bragoi.workers.dev/health
```
**Criterio di superamento:** `HTTP 200` con `"status":"ok"` e `"db":true` (verificare anche `workersAi`, `whatsappBridge`, `telegram`).

## Regola di Stop & Escalation
Se un gate fallisce:
- **Non** dichiarare il rilascio completato.
- Analizza e correggi il problema (rieseguendo da Gate 1).
- Se riguarda un incidente live su D1, webhook o pairing WhatsApp, consulta [docs/OPERATIONS_RUNBOOK.md](../../../docs/OPERATIONS_RUNBOOK.md).
