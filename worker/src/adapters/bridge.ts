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

  private async postJson<T>(path: string, body: Record<string, unknown>): Promise<T | null> {
    if (!this.baseUrl) {
      console.error(
        JSON.stringify({
          message: "bridge_url_not_configured",
          channel: this.channel,
          path,
        })
      );
      return null;
    }

    const rawBody = JSON.stringify(body);
    const signature = await signHmacSha256(this.sharedSecret, rawBody);

    const resp = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-EcoTurni-Signature": signature,
      },
      body: rawBody,
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.error(
        JSON.stringify({
          message: "bridge_http_error",
          channel: this.channel,
          path,
          status: resp.status,
          body: errText.slice(0, 200),
        })
      );
      return null;
    }

    return (await resp.json()) as T;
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
}
