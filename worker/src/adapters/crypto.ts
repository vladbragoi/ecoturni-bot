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

/** Derive a domain-separated subkey from a master secret using HMAC-SHA256. */
export async function deriveDomainSecret(
  masterSecret: string,
  domain: string
): Promise<string> {
  const sig = await signHmacSha256(masterSecret, `ecoturni-domain-v1:${domain}`);
  return sig.replace(/^sha256=/, "");
}

/** Sign canonical bridge request `${ts}.${METHOD}.${path}.${rawBody}` (HMAC v2). */
export async function signCanonicalBridgePayload(
  secret: string,
  timestampSec: number,
  method: string,
  path: string,
  rawBody: string
): Promise<string> {
  const canonical = `${timestampSec}.${method.toUpperCase()}.${path}.${rawBody}`;
  return signHmacSha256(secret, canonical);
}

/** Verify canonical bridge request signature (HMAC v2) with bounded clock skew. */
export async function verifyCanonicalBridgePayload(params: {
  secret: string;
  timestampHeader: string | null | undefined;
  method: string;
  path: string;
  rawBody: string;
  signatureHeader: string | null | undefined;
  maxSkewSec?: number;
  nowMs?: number;
}): Promise<boolean> {
  if (!params.secret || !params.timestampHeader || !params.signatureHeader) {
    return false;
  }
  const tsRaw = params.timestampHeader.trim();
  if (!/^\d+$/.test(tsRaw)) return false;
  const tsSec = Number(tsRaw);
  if (!Number.isSafeInteger(tsSec)) return false;

  const maxSkew = params.maxSkewSec ?? 300;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - tsSec) > maxSkew) return false;

  const expected = await signCanonicalBridgePayload(
    params.secret,
    tsSec,
    params.method,
    params.path,
    params.rawBody
  );
  return timingSafeStringEqual(params.signatureHeader.trim(), expected);
}

