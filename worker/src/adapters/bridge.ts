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
import { signCanonicalBridgePayload, signHmacSha256 } from "./crypto.js";
import { normalizeChatMarkdown } from "../web/html.js";

export interface BridgePairingSnapshot {
  status: string;
  paired: boolean;
  connected: boolean;
  jid?: string;
  botName?: string;
  qrSvg?: string;
  qrExpiresAt?: string;
  pairCode?: string;
  pairCodeExpiresAt?: string;
  lastError?: string;
}

export interface BridgeGroupJoinResult {
  ok: boolean;
  chatId: string;
  chatName: string;
  alreadyJoined: boolean;
  participants: GroupParticipant[];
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
    body: Record<string, unknown>,
    timeoutMs = 10_000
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
    const tsSec = Math.floor(Date.now() / 1000);
    const [signature, signatureV2] = await Promise.all([
      signHmacSha256(this.sharedSecret, rawBody),
      signCanonicalBridgePayload(this.sharedSecret, tsSec, "POST", path, rawBody),
    ]);

    let resp: Response;
    try {
      resp = await fetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EcoTurni-Signature": signature,
          "X-EcoTurni-Timestamp": String(tsSec),
          "X-EcoTurni-Signature-V2": signatureV2,
        },
        body: rawBody,
        signal: AbortSignal.timeout(timeoutMs),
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
        })
      );
      return {
        ok: false,
        status: resp.status,
        error: errText.slice(0, 120) || "bridge_http_error",
      };
    }

    try {
      return { ok: true, data: (await resp.json()) as T };
    } catch {
      return { ok: false, status: 502, error: "invalid_json" };
    }
  }

  private async postJson<T>(
    path: string,
    body: Record<string, unknown>,
    timeoutMs = 10_000
  ): Promise<T | null> {
    const res = await this.postJsonDetailed<T>(path, body, timeoutMs);
    return res.ok ? res.data : null;
  }

  async sendMessage(msg: OutgoingMessage): Promise<boolean> {
    const res = await this.postJson<{ ok: boolean; messageId?: string }>("/api/send", {
      chatId: msg.chatId,
      text: normalizeChatMarkdown(msg.text),
      replyToEventId: msg.replyToEventId,
      mentionUserIds: msg.mentionUserIds ?? [],
    });
    return Boolean(res?.ok);
  }

  async sendMessageReturningId(msg: OutgoingMessage): Promise<string | null> {
    const res = await this.postJson<{ ok: boolean; messageId?: string }>("/api/send", {
      chatId: msg.chatId,
      text: normalizeChatMarkdown(msg.text),
      replyToEventId: msg.replyToEventId,
      mentionUserIds: msg.mentionUserIds ?? [],
    });
    return res?.ok && typeof res.messageId === "string" && res.messageId.trim()
      ? res.messageId
      : null;
  }

  async sendTyping(chatId: string): Promise<void> {
    await this.postJson<{ ok: boolean }>("/api/typing", { chatId }, 3_000);
  }

  async editMessage(
    chatId: string,
    messageId: string,
    text: string
  ): Promise<boolean> {
    const res = await this.postJson<{ ok: boolean }>("/api/edit", {
      chatId,
      messageId,
      text: normalizeChatMarkdown(text),
    });
    return Boolean(res?.ok);
  }

  async sendDirectMessage(externalUserId: string, text: string): Promise<boolean> {
    const res = await this.postJson<{ ok: boolean; messageId?: string }>("/api/dm", {
      userId: externalUserId,
      text: normalizeChatMarkdown(text),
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

  async joinGroupWithInviteLink(
    inviteLink: string
  ): Promise<BridgeCallResult<BridgeGroupJoinResult>> {
    return this.postJsonDetailed<BridgeGroupJoinResult>(
      "/api/group-join-link",
      { inviteLink },
      25_000
    );
  }

  async getPairingStatus(): Promise<BridgeCallResult<BridgePairingSnapshot>> {
    return this.postJsonDetailed<BridgePairingSnapshot>("/api/pairing/status", {});
  }

  async getBotDisplayName(): Promise<string | null> {
    const res = await this.getPairingStatus();
    if (!res.ok) return null;
    const raw = typeof res.data.botName === "string" ? res.data.botName.trim() : "";
    return raw || null;
  }

  async startQrPairing(): Promise<BridgeCallResult<BridgePairingSnapshot>> {
    return this.postJsonDetailed<BridgePairingSnapshot>("/api/pairing/start", {}, 25_000);
  }

  async requestPairingCode(
    phone: string
  ): Promise<BridgeCallResult<BridgePairingSnapshot>> {
    return this.postJsonDetailed<BridgePairingSnapshot>(
      "/api/pairing/code",
      { phone },
      25_000
    );
  }

  async logoutPairing(): Promise<BridgeCallResult<BridgePairingSnapshot>> {
    return this.postJsonDetailed<BridgePairingSnapshot>("/api/pairing/logout", {});
  }
}
