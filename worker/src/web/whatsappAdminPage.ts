/**
 * Dedicated Authenticated WhatsApp Bridge Pairing Dashboard (/admin/whatsapp).
 *
 * Security design:
 * - Zero QR codes or pairing codes are written to logs or external messaging apps (unless admin explicitly requests /wa_code).
 * - Inline SVG QR code is strictly sanitized before embedding.
 * - Zero <script> tags so strict CSP (`default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'`) applies.
 */

import type { BridgePairingSnapshot } from "../adapters/bridge.js";
import { escapeHtml } from "./html.js";

function svgToDataUri(svg: string): string {
  const bytes = new TextEncoder().encode(svg.trim());
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

function formatExpiryItalian(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat("it-IT", {
      timeZone: "Europe/Rome",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      day: "2-digit",
      month: "2-digit",
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

export function isSafeInlineQrSvg(svg?: string): boolean {
  if (!svg) return false;
  const trimmed = svg.trim();
  if (!trimmed.startsWith("<svg ") || !trimmed.endsWith("</svg>")) return false;
  if (trimmed.length > 150_000) return false;
  if (trimmed.indexOf("</svg>") !== trimmed.length - 6) return false;
  if (/<\s*(script|foreignObject|iframe|object|embed|image|style|animate|set|use|meta|form|a\b)/i.test(trimmed)) return false;
  if (/\b(href|xlink:href|style)\s*=/i.test(trimmed)) return false;
  if (/\bon[a-z]+\s*=/i.test(trimmed)) return false;
  return true;
}

const NOTICE_MESSAGES: Record<string, string> = {
  qr_ready: "✅ Nuovo QR Code generato solo in memoria. Scansiona entro ~45 secondi.",
  code_ready: "✅ Codice a 8 cifre generato solo in memoria. Inseriscilo su WhatsApp entro ~2 minuti.",
  logged_out: "ℹ️ Sessione WhatsApp scollegata correttamente.",
};

const ERROR_MESSAGES: Record<string, string> = {
  invalid_phone: "Numero non valido. Inserisci il prefisso internazionale completo (es. +39 3XX XXXXXXX).",
  already_paired: "Il bridge ha già un numero WhatsApp collegato. Scollegalo prima se vuoi cambiarlo.",
  bridge_unreachable: "Bridge WhatsApp momentaneamente non raggiungibile. Riprova tra qualche secondo.",
  bridge_not_configured: "Bridge WhatsApp non configurato (verifica WHATSAPP_BRIDGE_URL e BRIDGE_SHARED_SECRET).",
  pairing_failed: "Operazione di abbinamento non riuscita. Verifica lo stato e riprova.",
  logout_failed: "Impossibile completare la disconnessione in questo momento.",
};

function whatsappAdminStyles(): string {
  return `
    :root {
      --bg: #f4f7f6;
      --surface: #ffffff;
      --surface-alt: #edf3f0;
      --border: #d2dfda;
      --text: #13201c;
      --muted: #4a6058;
      --brand: #0f6b53;
      --brand-soft: #e2f3ec;
      --ok-bg: #dff4e8;
      --ok-fg: #0f5a33;
      --err-bg: #fde8e8;
      --err-fg: #8f1d1d;
      --blk-bg: #fef3d6;
      --blk-fg: #7c4d00;
      color-scheme: light dark;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1412;
        --surface: #16201d;
        --surface-alt: #1e2c28;
        --border: #2a3c36;
        --text: #eaf3f0;
        --muted: #9cb2aa;
        --brand: #58d6ac;
        --brand-soft: #16372c;
        --ok-bg: #123624;
        --ok-fg: #7de4ae;
        --err-bg: #3f1818;
        --err-fg: #f79b9b;
        --blk-bg: #3b2d0d;
        --blk-fg: #f7cf72;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font: 15px/1.5 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .page { max-width: 60rem; margin: 0 auto; padding: 1.5rem 1.25rem 3rem; }
    .eyebrow { margin: 0; font-size: 0.78rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: var(--brand); }
    h1 { margin: 0.25rem 0 0; font-size: 1.65rem; }
    h2 { margin: 0 0 0.75rem; font-size: 1.1rem; }
    .banner {
      margin-top: 0.9rem;
      padding: 0.75rem 0.95rem;
      border-radius: 0.75rem;
      border: 1px solid var(--border);
      background: var(--surface-alt);
      font-size: 0.9rem;
    }
    .banner.ok { background: var(--ok-bg); color: var(--ok-fg); border-color: transparent; }
    .banner.err { background: var(--err-bg); color: var(--err-fg); border-color: transparent; }
    .nav {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      align-items: center;
      margin-top: 1rem;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.45rem 0.85rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.88rem;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
    }
    .pill.active { background: var(--brand); color: #fff; border-color: var(--brand); }
    @media (prefers-color-scheme: dark) {
      .pill.active { color: #0a1f18; }
    }
    .pill.danger { background: var(--err-bg); color: var(--err-fg); border-color: transparent; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(17.5rem, 1fr));
      gap: 1rem;
      margin-top: 1.1rem;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 1rem;
      padding: 1.25rem;
    }
    .meta { color: var(--muted); font-size: 0.88rem; margin: 0.4rem 0; }
    .status-row { display: flex; flex-wrap: wrap; gap: 0.65rem; align-items: center; margin-top: 0.5rem; }
    .badge {
      display: inline-block;
      padding: 0.25rem 0.65rem;
      border-radius: 999px;
      font-size: 0.8rem;
      font-weight: 700;
    }
    .badge.ok { background: var(--ok-bg); color: var(--ok-fg); }
    .badge.warn { background: var(--blk-bg); color: var(--blk-fg); }
    .badge.err { background: var(--err-bg); color: var(--err-fg); }
    .input {
      width: 100%;
      padding: 0.6rem 0.75rem;
      border-radius: 0.6rem;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font: inherit;
      margin: 0.5rem 0 0.75rem;
    }
    .code-box {
      margin-top: 0.9rem;
      padding: 0.9rem 1rem;
      border-radius: 0.75rem;
      background: var(--brand-soft);
      border: 1px solid var(--border);
      text-align: center;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 1.65rem;
      font-weight: 800;
      letter-spacing: 0.14em;
    }
    .qr-frame {
      margin: 0.9rem auto 0;
      padding: 16px;
      background: #ffffff;
      border-radius: 12px;
      border: 1px solid var(--border);
      max-width: 280px;
    }
    .qr-frame svg { display: block; width: 100%; height: auto; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.88em; }
    ol.steps { margin: 0.65rem 0 0; padding-left: 1.25rem; color: var(--muted); font-size: 0.88rem; }
  `;
}

export function renderWhatsappAdminPageHtml(params: {
  snapshot: BridgePairingSnapshot | null;
  bridgeConfigured: boolean;
  bridgeError?: string;
  notice?: string;
  errorCode?: string;
}): string {
  const snap = params.snapshot;
  const noticeText = params.notice ? NOTICE_MESSAGES[params.notice] : undefined;
  const errKey = params.errorCode || (!params.bridgeConfigured ? "bridge_not_configured" : undefined);
  const errorText = errKey ? ERROR_MESSAGES[errKey] ?? ERROR_MESSAGES.pairing_failed : params.bridgeError;

  const statusBadge = !params.bridgeConfigured
    ? `<span class="badge err">Non configurato</span>`
    : !snap
      ? `<span class="badge err">Bridge irraggiungibile</span>`
      : snap.paired && snap.connected
        ? `<span class="badge ok">Collegato e online</span>`
        : snap.paired
          ? `<span class="badge warn">Collegato (riconnessione...)</span>`
          : snap.status === "awaiting_code"
            ? `<span class="badge warn">In attesa di codice 8 cifre</span>`
            : snap.status === "awaiting_qr"
              ? `<span class="badge warn">In attesa scansione QR</span>`
              : `<span class="badge err">Non ancora abbinato</span>`;

  const jidHtml =
    snap?.paired && snap.jid
      ? `<span class="meta">Numero abbinato: <code>+${escapeHtml(snap.jid)}</code></span>`
      : "";

  const pairCodeHtml = snap?.pairCode
    ? `<div class="code-box" aria-label="Codice di abbinamento WhatsApp">${escapeHtml(snap.pairCode)}</div>
       <ol class="steps">
         <li>Apri WhatsApp sul telefono dedicato al bot.</li>
         <li>Vai su <strong>Dispositivi collegati → Collega un dispositivo</strong>.</li>
         <li>Tocca <strong>Collega con il numero di telefono invece</strong> e inserisci il codice sopra.</li>
       </ol>
       ${snap.pairCodeExpiresAt ? `<p class="meta">Scadenza stimata (ora italiana): <code>${escapeHtml(formatExpiryItalian(snap.pairCodeExpiresAt))}</code></p>` : ""}`
    : "";

  const safeQrHtml = isSafeInlineQrSvg(snap?.qrSvg)
    ? `<div class="qr-frame"><img src="${svgToDataUri(snap!.qrSvg!)}" alt="WhatsApp QR Code" style="width:100%;height:auto;display:block;" /></div>
       <p class="meta" style="text-align:center;">Scansiona da <strong>WhatsApp → Dispositivi collegati</strong>. Se scade, rigenera il QR.</p>
       ${snap?.qrExpiresAt ? `<p class="meta" style="text-align:center;">Scadenza stimata (ora italiana): <code>${escapeHtml(formatExpiryItalian(snap.qrExpiresAt))}</code></p>` : ""}`
    : "";

  const feedbackHtml = [
    noticeText ? `<div class="banner ok" role="status">${escapeHtml(noticeText)}</div>` : "",
    errorText ? `<div class="banner err" role="alert">⚠️ ${escapeHtml(errorText)}</div>` : "",
  ]
    .filter(Boolean)
    .join("");

  return `<!DOCTYPE html>
<html lang="it">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <meta name="robots" content="noindex, nofollow" />
  <title>EcoTurni — Gestione WhatsApp Bridge</title>
  <style>${whatsappAdminStyles()}</style>
</head>
<body>
  <main class="page">
    <header>
      <p class="eyebrow">📱 EcoTurni · Amministrazione Sicura</p>
      <h1>WhatsApp Bridge — Abbinamento Protetto</h1>
      <p class="banner">
        🔒 <strong>Zero QR nei log:</strong> i QR code e i codici a 8 cifre vengono tenuti esclusivamente nella RAM temporanea del bridge e trasmessi solo su questa pagina admin protetta via HTTPS + HMAC.
      </p>
      <nav class="nav" aria-label="Navigazione admin">
        <a class="pill" href="/admin/analytics">📊 Analytics</a>
        <a class="pill active" href="/admin/whatsapp">📱 WhatsApp Bridge</a>
        <a class="pill" href="/admin/whatsapp">🔄 Aggiorna stato</a>
        <a class="pill" href="/admin/presentation">📑 Presentazione AMIA</a>
        <a class="pill" href="/admin/presentation/download" download="ecoturni-amia-verona-presentazione.html">⬇ Scarica HTML</a>
        <form method="post" action="/admin/logout" style="display:inline;margin-inline-start:auto;">
          <button type="submit" class="pill">Esci</button>
        </form>
      </nav>
    </header>

    ${feedbackHtml}

    <section class="card" style="margin-top:1.1rem;">
      <h2>Stato connessione</h2>
      <div class="status-row">
        ${statusBadge}
        ${jidHtml}
        ${snap ? `<span class="meta">Stato bridge: <code>${escapeHtml(snap.status)}</code></span>` : ""}
      </div>
      ${snap?.lastError ? `<p class="meta">Ultimo evento: <code>${escapeHtml(snap.lastError)}</code></p>` : ""}
    </section>

    ${
      snap?.paired
        ? `<section class="card" style="margin-top:1rem;">
            <h2>Gestione sessione attiva</h2>
            <p class="meta">Il bot è già collegato a WhatsApp. Se desideri sostituire il numero, scollega prima la sessione corrente.</p>
            <details style="margin-top:0.75rem;">
              <summary class="pill danger" style="display:inline-flex;cursor:pointer;">Scollega numero WhatsApp</summary>
              <p class="meta" style="margin:0.65rem 0;">⚠️ Confermi di voler scollegare il numero WhatsApp di produzione? I gruppi smetteranno di ricevere risposte finché non effettui un nuovo abbinamento.</p>
              <form method="post" action="/admin/whatsapp/logout">
                <button type="submit" class="pill danger">Conferma scollegamento</button>
              </form>
            </details>
          </section>`
        : `<div class="grid">
            <section class="card">
              <h2>1. Codice a 8 cifre (consigliato da smartphone)</h2>
              <p class="meta">Non serve un secondo schermo: inserisci il numero dedicato al bot con prefisso internazionale.</p>
              <form method="post" action="/admin/whatsapp/pair-code">
                <label class="meta" for="wa-phone">Numero WhatsApp del bot</label>
                <input id="wa-phone" class="input" type="tel" name="phone" placeholder="+39 3XX XXXXXXX" autocomplete="off" required />
                <button type="submit" class="pill active">Genera codice 8 cifre</button>
              </form>
              ${pairCodeHtml}
            </section>

            <section class="card">
              <h2>2. QR Code SVG (in memoria)</h2>
              <p class="meta">Genera un QR code fresco valido circa 45 secondi, visibile solo qui (mai nei log Docker).</p>
              <form method="post" action="/admin/whatsapp/qr" style="margin-top:0.75rem;">
                <button type="submit" class="pill active">Genera / Aggiorna QR Code</button>
              </form>
              ${safeQrHtml}
            </section>
          </div>`
    }
  </main>
</body>
</html>`;
}
