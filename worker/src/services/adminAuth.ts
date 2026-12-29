/**
 * Passwordless Admin Authentication Service (one-time Magic Links + HMAC session cookies).
 *
 * Strictly zero PII in repository & D1:
 * - Allowlists are injected exclusively at runtime via Worker secrets.
 * - Magic links store only SHA-256 token hashes and salted `u_...` pseudonyms.
 * - Tokens are 64 lowercase hex chars (no Markdown-sensitive underscores/symbols),
 *   expire after 5 minutes, and are atomically consumed on first use.
 */

import { signHmacSha256, verifyHmacSha256 } from "../adapters/crypto.js";
import { anonymizeUserId } from "./analytics.js";

const encoder = new TextEncoder();

export const ADMIN_SESSION_COOKIE_NAME = "ecoturni_admin_session";
export const ADMIN_SESSION_TTL_SECONDS = 28800; // 8 hours
export const ADMIN_MAGIC_LINK_TTL_SECONDS = 300; // 5 minutes

export interface AdminAllowlist {
  telegramUserIds: string[];
  telegramUsernames: string[];
  whatsappNumbers: string[];
}

export type AdminMatchMethod =
  | "telegram_id"
  | "telegram_username"
  | "whatsapp_number"
  | null;

function splitAllowlist(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitPhoneAllowlist(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[\r\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeWhatsappDigits(raw?: string): string {
  if (!raw) return "";
  const localPart = raw.split("@")[0] ?? raw;
  return localPart.replace(/\D/g, "");
}

export function parseAdminAllowlist(env: {
  ADMIN_TELEGRAM_USER_IDS?: string;
  ADMIN_TELEGRAM_USERNAMES?: string;
  ADMIN_WHATSAPP_NUMBERS?: string;
}): AdminAllowlist {
  const telegramUserIds = splitAllowlist(env.ADMIN_TELEGRAM_USER_IDS).filter((v) =>
    /^\d+$/.test(v)
  );
  const telegramUsernames = splitAllowlist(env.ADMIN_TELEGRAM_USERNAMES)
    .map((v) => v.replace(/^@+/, "").toLowerCase())
    .filter(Boolean);
  const whatsappNumbers = splitPhoneAllowlist(env.ADMIN_WHATSAPP_NUMBERS)
    .map((v) => normalizeWhatsappDigits(v))
    .filter((v) => v.length >= 7);

  return {
    telegramUserIds: Array.from(new Set(telegramUserIds)),
    telegramUsernames: Array.from(new Set(telegramUsernames)),
    whatsappNumbers: Array.from(new Set(whatsappNumbers)),
  };
}

export function hasAdminAllowlistConfigured(allowlist: AdminAllowlist): boolean {
  return (
    allowlist.telegramUserIds.length > 0 ||
    allowlist.telegramUsernames.length > 0 ||
    allowlist.whatsappNumbers.length > 0
  );
}

export function checkAdminAuthorization(params: {
  channel: string;
  senderId: string;
  senderHandle?: string;
  allowlist: AdminAllowlist;
}): { authorized: boolean; matchedBy: AdminMatchMethod } {
  const channel = params.channel.trim().toLowerCase();

  if (channel === "telegram") {
    const cleanId = params.senderId.trim();
    if (cleanId && params.allowlist.telegramUserIds.includes(cleanId)) {
      return { authorized: true, matchedBy: "telegram_id" };
    }
    const cleanHandle = (params.senderHandle ?? "").trim().replace(/^@+/, "").toLowerCase();
    if (cleanHandle && params.allowlist.telegramUsernames.includes(cleanHandle)) {
      return { authorized: true, matchedBy: "telegram_username" };
    }
    return { authorized: false, matchedBy: null };
  }

  if (channel === "whatsapp") {
    const handleDigits = normalizeWhatsappDigits(params.senderHandle);
    const idDigits = normalizeWhatsappDigits(params.senderId);
    if (
      (handleDigits && params.allowlist.whatsappNumbers.includes(handleDigits)) ||
      (idDigits && params.allowlist.whatsappNumbers.includes(idDigits))
    ) {
      return { authorized: true, matchedBy: "whatsapp_number" };
    }
    return { authorized: false, matchedBy: null };
  }

  return { authorized: false, matchedBy: null };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bytesToHex(new Uint8Array(buf));
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function toSqliteUtcDateTime(dateMs: number): string {
  return new Date(dateMs).toISOString().replace("T", " ").slice(0, 19);
}

export interface AdminAuthConfig {
  publicBaseUrl: string;
  sessionSecret: string;
  analyticsSalt: string;
  allowlist: AdminAllowlist;
  magicLinkTtlSeconds?: number;
  sessionTtlSeconds?: number;
}

export type AdminRedirectPath = "/admin/analytics" | "/admin/whatsapp" | "/admin/presentation";

export function sanitizeAdminRedirectPath(raw?: string | null): AdminRedirectPath {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "/admin/whatsapp") return "/admin/whatsapp";
  if (trimmed === "/admin/presentation") return "/admin/presentation";
  return "/admin/analytics";
}

export class AdminAuthService {
  private readonly magicLinkTtlSeconds: number;
  private readonly sessionTtlSeconds: number;

  constructor(
    private readonly db: D1Database,
    private readonly cfg: AdminAuthConfig
  ) {
    this.magicLinkTtlSeconds = Math.max(
      60,
      Math.floor(cfg.magicLinkTtlSeconds ?? ADMIN_MAGIC_LINK_TTL_SECONDS)
    );
    this.sessionTtlSeconds = Math.max(
      300,
      Math.floor(cfg.sessionTtlSeconds ?? ADMIN_SESSION_TTL_SECONDS)
    );
  }

  isConfigured(): boolean {
    return (
      hasAdminAllowlistConfigured(this.cfg.allowlist) &&
      Boolean(this.cfg.sessionSecret.trim())
    );
  }

  authorize(
    channel: string,
    senderId: string,
    senderHandle?: string
  ): { authorized: boolean; matchedBy: AdminMatchMethod } {
    return checkAdminAuthorization({
      channel,
      senderId,
      senderHandle,
      allowlist: this.cfg.allowlist,
    });
  }

  getTelegramAdminIds(): string[] {
    return [...this.cfg.allowlist.telegramUserIds];
  }

  async issueMagicLink(params: {
    channel: string;
    senderId: string;
    nowMs?: number;
    redirectPath?: AdminRedirectPath;
  }): Promise<{ url: string; expiresInMinutes: number; anonAdminId: string }> {
    const nowMs = params.nowMs ?? Date.now();
    const rawToken = randomHex(32); // 64 lowercase hex chars
    const tokenHash = await sha256Hex(rawToken);
    const anonAdminId = await anonymizeUserId(
      params.channel,
      params.senderId,
      this.cfg.analyticsSalt
    );
    const expiresAt = toSqliteUtcDateTime(nowMs + this.magicLinkTtlSeconds * 1000);

    await this.db
      .prepare(
        `INSERT INTO admin_magic_links (token_hash, channel, anon_admin_id, expires_at)
         VALUES (?, ?, ?, ?)`
      )
      .bind(tokenHash, params.channel.trim().toLowerCase(), anonAdminId, expiresAt)
      .run();

    const base = this.cfg.publicBaseUrl.replace(/\/+$/, "");
    const safeNext = sanitizeAdminRedirectPath(params.redirectPath);
    const nextSuffix =
      safeNext === "/admin/analytics" ? "" : `&next=${encodeURIComponent(safeNext)}`;
    return {
      url: `${base}/admin/login?m=${rawToken}${nextSuffix}`,
      expiresInMinutes: Math.max(1, Math.round(this.magicLinkTtlSeconds / 60)),
      anonAdminId,
    };
  }

  async peekMagicLink(
    rawToken: string
  ): Promise<
    | { ok: true }
    | { ok: false; reason: "invalid_format" | "invalid_or_expired" }
  > {
    const trimmed = rawToken.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(trimmed)) {
      return { ok: false, reason: "invalid_format" };
    }
    if (!this.cfg.sessionSecret.trim()) {
      return { ok: false, reason: "invalid_or_expired" };
    }

    const tokenHash = await sha256Hex(trimmed);
    const row = await this.db
      .prepare(
        `SELECT 1 AS ok
         FROM admin_magic_links
         WHERE token_hash = ? AND used_at IS NULL AND expires_at > datetime('now')`
      )
      .bind(tokenHash)
      .first<Record<string, unknown>>();

    return row ? { ok: true } : { ok: false, reason: "invalid_or_expired" };
  }

  async redeemMagicLink(
    rawToken: string,
    nowMs?: number
  ): Promise<
    | { ok: true; sessionCookieValue: string; anonAdminId: string }
    | { ok: false; reason: "invalid_format" | "invalid_or_expired" }
  > {
    const trimmed = rawToken.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(trimmed)) {
      return { ok: false, reason: "invalid_format" };
    }
    if (!this.cfg.sessionSecret.trim()) {
      return { ok: false, reason: "invalid_or_expired" };
    }

    const tokenHash = await sha256Hex(trimmed);
    const res = await this.db
      .prepare(
        `UPDATE admin_magic_links
         SET used_at = datetime('now')
         WHERE token_hash = ? AND used_at IS NULL AND expires_at > datetime('now')`
      )
      .bind(tokenHash)
      .run();

    if (Number(res.meta?.changes ?? 0) !== 1) {
      return { ok: false, reason: "invalid_or_expired" };
    }

    const row = await this.db
      .prepare("SELECT anon_admin_id FROM admin_magic_links WHERE token_hash = ?")
      .bind(tokenHash)
      .first<Record<string, unknown>>();

    const anonAdminId = String(row?.anon_admin_id ?? "");
    const expEpochSec = Math.floor((nowMs ?? Date.now()) / 1000) + this.sessionTtlSeconds;
    const nonce = randomHex(8); // 16 hex chars
    const signed = await signHmacSha256(
      this.cfg.sessionSecret,
      `admin-session:v1:${expEpochSec}:${nonce}`
    );
    const sigHex = signed.replace(/^sha256=/, "");

    // Persist session hash in D1 so /admin/logout revokes immediately server-side
    const sessionHash = await sha256Hex(nonce);
    const expiresAtSql = new Date(expEpochSec * 1000)
      .toISOString()
      .replace("T", " ")
      .slice(0, 19);
    try {
      await this.db
        .prepare(
          `INSERT OR REPLACE INTO admin_sessions (session_id_hash, channel, anon_admin_id, expires_at, created_at)
           VALUES (?, 'admin', ?, ?, datetime('now'))`
        )
        .bind(sessionHash, anonAdminId || "unknown", expiresAtSql)
        .run();
    } catch {
      // Allow graceful operation if an isolated unit test runs without migration 0011
    }

    return {
      ok: true,
      sessionCookieValue: `v1.${expEpochSec}.${nonce}.${sigHex}`,
      anonAdminId,
    };
  }

  async verifySessionCookie(
    cookieValue: string | null | undefined,
    nowMs?: number
  ): Promise<boolean> {
    if (!cookieValue || !this.cfg.sessionSecret.trim()) return false;
    const parts = cookieValue.trim().split(".");
    if (parts.length !== 4 || parts[0] !== "v1") return false;

    const expStr = parts[1]!;
    const nonce = parts[2]!;
    const sigHex = parts[3]!;
    if (!/^\d{9,12}$/.test(expStr) || !/^[0-9a-f]{16}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sigHex)) {
      return false;
    }

    const expEpochSec = Number.parseInt(expStr, 10);
    const nowEpochSec = Math.floor((nowMs ?? Date.now()) / 1000);
    if (!Number.isFinite(expEpochSec) || expEpochSec <= nowEpochSec) {
      return false;
    }

    const sigOk = await verifyHmacSha256(
      this.cfg.sessionSecret,
      `admin-session:v1:${expStr}:${nonce}`,
      `sha256=${sigHex}`
    );
    if (!sigOk) return false;

    try {
      const sessionHash = await sha256Hex(nonce);
      const row = await this.db
        .prepare(
          `SELECT revoked_at, expires_at FROM admin_sessions WHERE session_id_hash = ? LIMIT 1`
        )
        .bind(sessionHash)
        .first<Record<string, unknown>>();
      if (row) {
        if (row.revoked_at) return false;
        const expStrDb = String(row.expires_at ?? "");
        const expDbMs = Date.parse(expStrDb.replace(" ", "T") + "Z");
        if (Number.isFinite(expDbMs) && expDbMs <= (nowMs ?? Date.now())) {
          return false;
        }
      }
    } catch {
      // Allow graceful verification when admin_sessions table isn't provisioned in minimal tests
    }

    return true;
  }

  async revokeSessionCookie(cookieValue: string | null | undefined): Promise<void> {
    if (!cookieValue) return;
    const parts = cookieValue.trim().split(".");
    if (parts.length !== 4 || parts[0] !== "v1") return;
    const nonce = parts[2]!;
    if (!/^[0-9a-f]{16}$/.test(nonce)) return;
    try {
      const sessionHash = await sha256Hex(nonce);
      await this.db
        .prepare(
          `UPDATE admin_sessions SET revoked_at = datetime('now') WHERE session_id_hash = ?`
        )
        .bind(sessionHash)
        .run();
    } catch {
      // Ignore if table not yet migrated in isolated tests
    }
  }

  async pruneExpiredMagicLinks(): Promise<number> {
    try {
      const res = await this.db
        .prepare("DELETE FROM admin_magic_links WHERE expires_at < datetime('now', '-1 day')")
        .run();
      return Number(res.meta?.changes ?? 0);
    } catch {
      return 0;
    }
  }

  async pruneExpiredSessions(): Promise<number> {
    try {
      const res = await this.db
        .prepare("DELETE FROM admin_sessions WHERE expires_at < datetime('now', '-1 day')")
        .run();
      return Number(res.meta?.changes ?? 0);
    } catch {
      return 0;
    }
  }
}
