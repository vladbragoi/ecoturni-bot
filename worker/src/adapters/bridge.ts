/**
 * Generic HTTP Bridge Channel Adapter.
 * Communicates with the tiny Go whatsmeow bridge (or any other external channel bridge)
 * using HMAC-SHA256 signed JSON HTTP requests.
 */

import type {
  ChannelAdapter,
  ChannelName,
  GroupParticipant,
  OutgoingMessage,
} from "../types/channel.js";
import { signHmacSha256 } from "./crypto.js";

export interface BridgePairingSnapshot {
  status: string;
  paired: boolean;
  connected: boolean;
  jid?: string;
  qrSvg?: string;
  qrExpiresAt?: string;
  pairCode?: string;
  pairCodeExpiresAt?: string;
  lastError?: string;
}

export type BridgeCallResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string };

export class HttpBridgeAdapter implements ChannelAdapter {
  readonly channel: ChannelName;
  private readonly baseUrl: string;
  private readonly sharedSecret: string;

  constructor(params: {
    channel: ChannelName;
    bridgeUrl: string;
    sharedSecret: string;
  }) {
    this.channel = params.channel;
    this.baseUrl = params.bridgeUrl.replace(/\/+$/, "");
    this.sharedSecret = params.sharedSecret;
  }

  private async postJsonDetailed<T>(
    path: string,
    body: Record<string, unknown>
  ): Promise<BridgeCallResult<T>> {
    if (!this.baseUrl) {
      console.error(
        JSON.stringify({
          message: "bridge_url_not_configured",
          channel: this.channel,
          path,
        })
      );
      return { ok: false, status: 503, error: "bridge_not_configured" };
    }

    const rawBody = JSON.stringify(body);
    const signature = await signHmacSha256(this.sharedSecret, rawBody);

    let resp: Response;
    try {
      resp = await fetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EcoTurni-Signature": signature,
        },
        body: rawBody,
      });
    } catch {
      console.error(
        JSON.stringify({
          message: "bridge_network_error",
          channel: this.channel,
          path,
        })
      );
      return { ok: false, status: 502, error: "bridge_unreachable" };
    }

    if (!resp.ok) {
      const errText = (await resp.text()).trim();
      console.error(
        JSON.stringify({
          message: "bridge_http_error",
          channel: this.channel,
          path,
          status: resp.status,
          body: errText.slice(0, 120),
        })
      );
      return {
        ok: false,
        status: resp.status,
        error: errText.slice(0, 120) || "bridge_http_error",
      };
    }

    return { ok: true, data: (await resp.json()) as T };
  }

  private async postJson<T>(path: string, body: Record<string, unknown>): Promise<T | null> {
    const res = await this.postJsonDetailed<T>(path, body);
    return res.ok ? res.data : null;
  }

  async sendMessage(msg: OutgoingMessage): Promise<boolean> {
    const res = await this.postJson<{ ok: boolean }>("/api/send", {
      chatId: msg.chatId,
      text: msg.text,
      replyToEventId: msg.replyToEventId,
      mentionUserIds: msg.mentionUserIds ?? [],
    });
    return Boolean(res?.ok);
  }

  async sendDirectMessage(externalUserId: string, text: string): Promise<boolean> {
    const res = await this.postJson<{ ok: boolean }>("/api/dm", {
      userId: externalUserId,
      text,
    });
    return Boolean(res?.ok);
  }

  async fetchGroupParticipants(chatId: string): Promise<GroupParticipant[]> {
    const res = await this.postJson<{ participants?: GroupParticipant[] }>(
      "/api/group-members",
      { chatId }
    );
    return res?.participants ?? [];
  }

  async getPairingStatus(): Promise<BridgeCallResult<BridgePairingSnapshot>> {
    return this.postJsonDetailed<BridgePairingSnapshot>("/api/pairing/status", {});
  }

  async startQrPairing(): Promise<BridgeCallResult<BridgePairingSnapshot>> {
    return this.postJsonDetailed<BridgePairingSnapshot>("/api/pairing/start", {});
  }

  async requestPairingCode(
    phone: string
  ): Promise<BridgeCallResult<BridgePairingSnapshot>> {
    return this.postJsonDetailed<BridgePairingSnapshot>("/api/pairing/code", { phone });
  }

  async logoutPairing(): Promise<BridgeCallResult<BridgePairingSnapshot>> {
    return this.postJsonDetailed<BridgePairingSnapshot>("/api/pairing/logout", {});
  }
}
