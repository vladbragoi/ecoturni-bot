/**
 * Group-Scoped Signed Calendar Access Control.
 *
 * Binds every calendar web link (/c/:publicToken?exp=&sig=) and iCal feed
 * (/c/:publicToken.ics?sig=) cryptographically to `(group.id, group.publicToken)`
 * so calendars can only be opened through links issued inside their own group.
 */

import { signHmacSha256, timingSafeStringEqual } from "../adapters/crypto.js";
import type { CondoGroup } from "../types/domain.js";

export const DEFAULT_CALENDAR_WEB_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

async function compactHmacHex(secret: string, payload: string): Promise<string> {
  const full = await signHmacSha256(secret, payload);
  return full.replace(/^sha256=/, "").slice(0, 32);
}

export async function buildSignedCalendarUrls(params: {
  baseUrl: string;
  group: Pick<CondoGroup, "id" | "publicToken">;
  signingSecret?: string;
  nowMs?: number;
  ttlSeconds?: number;
}): Promise<{ webUrl: string; icsUrl: string; expiresAtIso: string | null }> {
  const base = params.baseUrl.replace(/\/+$/, "");
  const secret = params.signingSecret?.trim() ?? "";
  if (!secret) {
    return {
      webUrl: `${base}/c/${params.group.publicToken}`,
      icsUrl: `${base}/c/${params.group.publicToken}.ics`,
      expiresAtIso: null,
    };
  }

  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const ttl = Math.max(60, Math.floor(params.ttlSeconds ?? DEFAULT_CALENDAR_WEB_TTL_SECONDS));
  const exp = nowSec + ttl;

  const [webSig, icsSig] = await Promise.all([
    compactHmacHex(secret, `cal-web:${params.group.id}:${params.group.publicToken}:${exp}`),
    compactHmacHex(secret, `cal-ics:${params.group.id}:${params.group.publicToken}`),
  ]);

  return {
    webUrl: `${base}/c/${params.group.publicToken}?exp=${exp}&sig=${webSig}`,
    icsUrl: `${base}/c/${params.group.publicToken}.ics?sig=${icsSig}`,
    expiresAtIso: new Date(exp * 1000).toISOString(),
  };
}

export async function verifyCalendarWebAccess(params: {
  group: Pick<CondoGroup, "id" | "publicToken">;
  expParam: string | null;
  sigParam: string | null;
  signingSecret?: string;
  nowMs?: number;
}): Promise<
  | { ok: true }
  | { ok: false; reason: "missing_signature" | "expired" | "invalid_signature" }
> {
  const secret = params.signingSecret?.trim() ?? "";
  if (!secret) return { ok: false, reason: "invalid_signature" };

  if (!params.expParam || !params.sigParam || !/^\d+$/.test(params.expParam)) {
    return { ok: false, reason: "missing_signature" };
  }

  const exp = Number(params.expParam);
  if (!Number.isSafeInteger(exp)) {
    return { ok: false, reason: "invalid_signature" };
  }

  const expected = await compactHmacHex(
    secret,
    `cal-web:${params.group.id}:${params.group.publicToken}:${exp}`
  );
  const sigMatches = await timingSafeStringEqual(params.sigParam.trim(), expected);
  if (!sigMatches) {
    return { ok: false, reason: "invalid_signature" };
  }

  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (exp < nowSec) {
    return { ok: false, reason: "expired" };
  }

  return { ok: true };
}

export async function verifyCalendarIcsAccess(params: {
  group: Pick<CondoGroup, "id" | "publicToken">;
  sigParam: string | null;
  signingSecret?: string;
}): Promise<{ ok: true } | { ok: false; reason: "missing_signature" | "invalid_signature" }> {
  const secret = params.signingSecret?.trim() ?? "";
  if (!secret) return { ok: false, reason: "invalid_signature" };

  if (!params.sigParam || !params.sigParam.trim()) {
    return { ok: false, reason: "missing_signature" };
  }

  const expected = await compactHmacHex(
    secret,
    `cal-ics:${params.group.id}:${params.group.publicToken}`
  );
  const sigMatches = await timingSafeStringEqual(params.sigParam.trim(), expected);
  return sigMatches ? { ok: true } : { ok: false, reason: "invalid_signature" };
}

export function renderCalendarAccessDeniedHtml(
  reason: "missing_signature" | "expired" | "invalid_signature"
): string {
  const heading =
    reason === "expired"
      ? "Link calendario scaduto"
      : "Accesso riservato al gruppo";
  const detail =
    reason === "expired"
      ? "Per motivi di privacy questo link al calendario condominiale è scaduto (validità 7 giorni). Richiedi un nuovo link scrivendo <strong>/calendario</strong> direttamente nel gruppo del tuo condominio."
      : "Questo calendario è accessibile esclusivamente tramite il link firmato generato all'interno del gruppo condominiale associato. Apri il gruppo e scrivi <strong>/calendario</strong> per ottenere un link valido.";

  return `<!DOCTYPE html>
<html lang="it">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <meta name="robots" content="noindex, nofollow" />
  <title>EcoTurni — ${heading}</title>
  <style>
    :root {
      --bg-light: #f6f8f7;
      --bg-dark: #0f1614;
      --card-light: #ffffff;
      --card-dark: #182320;
      --text-light: #16231f;
      --text-dark: #eaf2ef;
      --muted-light: #4e635b;
      --muted-dark: #9eb3ab;
      --border-light: #d7e2dd;
      --border-dark: #2a3c36;
      --accent-light: #146c53;
      --accent-dark: #5dd3aa;
      --bg: var(--bg-light);
      --card: var(--card-light);
      --text: var(--text-light);
      --muted: var(--muted-light);
      --border: var(--border-light);
      --accent: var(--accent-light);
      color-scheme: light dark;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: var(--bg-dark);
        --card: var(--card-dark);
        --text: var(--text-dark);
        --muted: var(--muted-dark);
        --border: var(--border-dark);
        --accent: var(--accent-dark);
      }
    }
    @supports (color: light-dark(white, black)) {
      :root {
        --bg: light-dark(var(--bg-light), var(--bg-dark));
        --card: light-dark(var(--card-light), var(--card-dark));
        --text: light-dark(var(--text-light), var(--text-dark));
        --muted: light-dark(var(--muted-light), var(--muted-dark));
        --border: light-dark(var(--border-light), var(--border-dark));
        --accent: light-dark(var(--accent-light), var(--accent-dark));
      }
    }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 1.5rem;
      background: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    main {
      max-width: 30rem;
      width: 100%;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 1rem;
      padding: 1.75rem;
      box-sizing: border-box;
    }
    .eyebrow {
      margin: 0 0 0.5rem;
      font-size: 0.8rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--accent);
    }
    h1 {
      margin: 0 0 0.75rem;
      font-size: 1.35rem;
      line-height: 1.25;
    }
    p {
      margin: 0;
      line-height: 1.55;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <main>
    <p class="eyebrow">🔒 Privacy EcoTurni</p>
    <h1>${heading}</h1>
    <p>${detail}</p>
  </main>
</body>
</html>`;
}
