/**
 * Web Crypto HMAC-SHA256 signing and constant-time secret verification.
 * Uses native Cloudflare Workers `crypto.subtle.timingSafeEqual` when available
 * and falls back to `node:crypto`'s `timingSafeEqual` (supported via nodejs_compat & Node.js).
 */

import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";

const encoder = new TextEncoder();

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Constant-time string comparison via SHA-256 fixed-length digest + timingSafeEqual. */
export async function timingSafeStringEqual(
  provided: string,
  expected: string
): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);

  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  return nodeTimingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

/** Compute `sha256=<hex>` HMAC signature for a raw payload string. */
export async function signHmacSha256(
  secret: string,
  payload: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return `sha256=${toHex(sig)}`;
}

/** Verify `X-EcoTurni-Signature: sha256=<hex>` in constant time. */
export async function verifyHmacSha256(
  secret: string,
  payload: string,
  providedHeader: string | null | undefined
): Promise<boolean> {
  if (!secret || !providedHeader) return false;
  const expected = await signHmacSha256(secret, payload);
  return timingSafeStringEqual(providedHeader.trim(), expected);
}
